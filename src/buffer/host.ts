import { randomUUID } from 'node:crypto'
import core, { type Activity, type SessionClient } from './core/index.cjs'
import { DirectBoard } from './direct.ts'
import type { BufferRequest, BufferState, IndexStatus } from '../buffer-api.ts'
import type { Modes, Peer } from './transport.ts'

type Target = NonNullable<BufferState['target']>
type Options = {
  root: string
  storage: unknown
  version: string
  path: string
  args: string[]
  bind(id: string): Target
  unbind(): void
  send(id: string, text: string): void
  copy(text: string): Promise<void>
  releases(): Promise<void>
  notify(state: BufferState): void
}
type Owner = { client?: SessionClient; closed?: boolean }
const noTarget = 'Подключите канал MCP в нужной вкладке Eltex Developer Studio.'
const busy = 'Канал уже занят. Дождитесь окончания операции.'
const plain: Modes = { snapshotOnly: false, sessionEditsOnly: false }
const liveTransfer = new Set(['testing', 'sending', 'receiving'])
const transferNames = { test: 'Проверка буфера SPICE', receive: 'Приём кода', send: 'Передача кода' }
const invitationLifetime = 115_000

export function createHost(options: Options) {
  const { root, storage, version, path, args } = options
  const services = core.createServices(root, storage)
  const store = core.makeStore(root)
  const updates = core.createUpdates(version)
  const peers = new Set<Owner>()
  let target: Target | null = null
  let lastInviteId = ''
  let invitation: { token: string; expires: number; timer: NodeJS.Timeout } | undefined
  let board = new DirectBoard(() => {
    throw Error(noTarget)
  })
  let transfer = core.createApp(board, { platform: 'darwin', store })
  let transferLog: Activity | undefined
  let probing: AbortController | undefined
  let inFlight: Owner | undefined
  let watching = false
  let indexStatus: IndexStatus | null = null
  let indexTime = 0
  let remembered = false
  let disposed = false
  let pending = false
  let warning = ''
  let serverError = ''
  let credentialsBusy = false
  try {
    remembered = services.hasToken()
  } catch {
    warning = 'Не удалось проверить сохранённый вход.'
  }

  function owner() {
    return [...peers].find((peer) => peer.client?.active())
  }
  function channelBusy() {
    return !!(inFlight || transferLog || probing || owner())
  }
  function currentInvitation() {
    if (invitation && Date.now() < invitation.expires && !channelBusy()) return invitation.token
  }
  function clearInvitation() {
    if (!invitation) return
    clearTimeout(invitation.timer)
    invitation = undefined
    notify()
  }
  function observeInvitation(text: string) {
    // Match the exact register prefix and 512-byte read limit used by createEditClient.
    const id =
      text.startsWith('B512 EDIT ') && Buffer.byteLength(text) <= 512
        ? /^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec(text.trimEnd())?.[1]
        : undefined
    if (!id) return clearInvitation()
    // A replay of the register must neither renew the timeout nor reopen the prompt.
    if (id === lastInviteId) return
    lastInviteId = id
    clearInvitation()
    // Keep an offer received during a local status query until the channel is idle.
    if (owner()) return
    invitation = {
      token: randomUUID(),
      expires: Date.now() + invitationLifetime,
      timer: setTimeout(clearInvitation, invitationLifetime).unref(),
    }
    notify()
  }
  async function snapshot(extra: Partial<BufferState> = {}): Promise<BufferState> {
    const current = transfer,
      previousLog = transferLog
    const state = await current({ action: 'state' })
    if (current !== transfer) return snapshot()
    if (previousLog !== transferLog) return snapshot(extra)
    if (transferLog && !liveTransfer.has(state.phase)) {
      transferLog.finish(state.phase === 'done' ? 'done' : state.phase === 'error' ? 'error' : 'cancelled')
      transferLog = undefined
      // A polling client may observe completion before the timer. The renderer
      // still needs the terminal state even if the transfer is now idle.
      notify()
    }
    const session = !!owner()
    if (!session) indexStatus = null
    if (session && watching && Date.now() - indexTime >= 1500) {
      indexStatus = services.indexMonitor.watch(true)
      indexTime = Date.now()
    }
    const { update } = await updates({ action: 'updateState' })
    if (current !== transfer) return snapshot()
    let saved = false
    try {
      saved = services.vault.exists()
    } catch {
      warning = 'Не удалось проверить сохранённый снимок.'
    }
    const token = currentInvitation()
    return {
      path,
      args,
      target,
      ...(token ? { invitation: token } : {}),
      session,
      clients: peers.size - (probing ? 1 : 0),
      busy: !!inFlight,
      probing: !!probing,
      transfer: state,
      indexStatus,
      entries: services.entries(),
      update,
      remembered,
      saved,
      ...(serverError || warning ? { error: serverError || warning } : {}),
      ...extra,
    }
  }
  function notify() {
    if (pending || disposed) return
    pending = true
    queueMicrotask(async () => {
      pending = false
      const value = await snapshot()
      if (!disposed) options.notify(value)
    })
  }
  const timer = setInterval(() => {
    if (transferLog || inFlight || (owner() && watching)) notify()
  }, 300)
  timer.unref()

  function log(action: string, status: 'done' | 'error' = 'done') {
    services.activity.begin(action).finish(status)
  }
  function disconnect() {
    if (!target) return
    target = null
    clearInvitation()
    // Revoke the old register before cancellation. In particular a STOP from
    // the old job must never be written to a newly selected VM.
    board.close()
    probing?.abort()
    for (const peer of peers) {
      peer.client?.close()
      peer.client = undefined
    }
    if (watching) services.indexMonitor.watch(false)
    indexStatus = null
    indexTime = 0
    transferLog?.finish('cancelled')
    transferLog = undefined
    void transfer({ action: 'cancel' })
    transfer = core.createApp(board, { platform: 'darwin', store })
    options.unbind()
    log('Канал SPICE отключён')
    notify()
  }
  function connect(id: string) {
    if (target?.id === id) return
    if (target) throw Error('Сначала отключите прежний канал MCP.')
    target = options.bind(id)
    board = new DirectBoard((text) => {
      clearInvitation()
      options.send(id, text)
    })
    transfer = core.createApp(board, { platform: 'darwin', store })
    log('Канал SPICE подключён')
    notify()
  }
  function reject(action: string, message: string): never {
    log(action, 'error')
    notify()
    throw Error(message)
  }
  async function invoke(
    peer: Owner,
    modes: Modes,
    name: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    report: (s: string) => void,
  ) {
    if (!target || disposed || peer.closed) return reject('Канал MCP недоступен', noTarget)
    const current = owner()
    if (current && current !== peer) return reject('Сессия занята', 'Сессия открыта в другом клиенте Codex.')
    if (inFlight || transferLog) return reject('Канал занят', busy)
    signal.throwIfAborted()
    inFlight = peer
    const sessionBoard = name === 'start_edit_session' || name === 'end_edit_session' ? board : undefined
    if (sessionBoard) clearInvitation()
    try {
      peer.client ??= core.createSessionClient(board, {
        ...services,
        ...modes,
        store,
        viewer: async () => (target ? 'detected' : 'not_seen'),
      })
      const call = peer.client
      const answer = call(name, params, signal, report)
      notify()
      const result = await answer
      if (peer.closed || call !== peer.client) throw Error('Сеанс завершён.')
      return result
    } finally {
      if (sessionBoard === board) clearInvitation()
      inFlight = undefined
      notify()
    }
  }
  function createPeer(modes: Modes): Peer {
    const peer: Owner = {}
    peers.add(peer)
    notify()
    return {
      call: (...args) => invoke(peer, modes, ...args),
      close() {
        peer.closed = true
        peer.client?.close()
        peers.delete(peer)
        notify()
      },
    }
  }
  async function probe() {
    if (probing || inFlight || transferLog) throw Error(busy)
    if (owner()) throw Error('Проверку выполняйте до начала сессии MCP.')
    const control = (probing = new AbortController())
    const peer: Owner = {}
    peers.add(peer)
    try {
      return await invoke(peer, plain, 'check_connection', {}, control.signal, () => {})
    } finally {
      probing = undefined
      peer.client?.close()
      peers.delete(peer)
      notify()
    }
  }
  async function update(action: BufferRequest['action'], text?: string, remember?: boolean) {
    if (credentialsBusy) throw Error('Проверка обновлений уже выполняется.')
    credentialsBusy = true
    try {
      if (action === 'signout') {
        await updates({ action: 'updateLogout' })
        await services.forgetToken()
        remembered = false
      } else if (action === 'authorize') {
        const { update } = await updates({ action: 'updateLogin', text })
        if (['current', 'available', 'empty'].includes(update.status)) {
          if (remember) await services.saveToken(text!)
          else await services.forgetToken()
          remembered = !!remember
        }
      } else {
        const { update } = await updates({ action: 'updateState' })
        const saved = remembered && !update.authorized ? await services.loadToken() : null
        if (saved) await updates({ action: 'updateLogin', text: saved })
        else await updates({ action: 'updates' })
      }
    } finally {
      credentialsBusy = false
    }
  }
  async function request(msg: BufferRequest) {
    try {
      const { action, text } = msg
      if (text !== undefined && (typeof text !== 'string' || Buffer.byteLength(text) > core.LIMIT))
        throw Error('Лимит текста — 256 КиБ.')
      switch (action) {
        case 'state':
          return snapshot()
        case 'connect':
          connect(msg.id ?? '')
          break
        case 'disconnect':
          disconnect()
          break
        case 'probe':
          return snapshot({ text: await probe() })
        case 'clearMcpLog':
          services.clearLog()
          break
        case 'forgetProject':
          if (inFlight) throw Error(busy)
          await services.vault.forget()
          log('Сохранённый снимок удалён')
          break
        case 'indexWatch':
          watching = msg.watch === true
          indexTime = 0
          if (!watching) services.indexMonitor.watch(false)
          break
        case 'updates':
        case 'signout':
        case 'authorize':
          await update(action, text, msg.remember === true)
          break
        case 'openRelease':
          await options.releases()
          break
        case 'copy':
          if (!text) throw Error('Нет текста для копирования.')
          await options.copy(text)
          break
        case 'result': {
          const current = transfer
          const result = await current({ action })
          return snapshot(current === transfer ? { text: result.text } : {})
        }
        case 'test':
        case 'send':
        case 'receive':
        case 'clear':
        case 'reset':
        case 'cancel': {
          if (action === 'cancel' && probing) {
            probing.abort()
            break
          }
          if (action !== 'cancel' && action !== 'clear') {
            if (inFlight || transferLog) throw Error(busy)
            if (owner()) throw Error('Сначала завершите сессию MCP в Codex.')
            if (action !== 'reset' && !target) throw Error(noTarget)
          }
          const current = transfer
          if (action === 'send' || action === 'receive' || action === 'test') {
            transferLog = services.activity.begin(transferNames[action])
          }
          const reply = await current({ action, text })
          if (current !== transfer) break
          if (reply.error) {
            if (!liveTransfer.has(reply.phase)) {
              transferLog?.finish('error')
              transferLog = undefined
            }
            throw Error(reply.error)
          }
          if (action === 'reset') log('Сброс профиля передачи')
          break
        }
        default:
          throw Error('Неизвестная команда.')
      }
      notify()
      return snapshot()
    } catch (error) {
      return snapshot({ error: error instanceof Error ? error.message : 'Операция не выполнена.' })
    }
  }
  return {
    createPeer,
    request,
    get target() {
      return target
    },
    get busy() {
      return channelBusy()
    },
    get invitation() {
      return currentInvitation()
    },
    receive(id: string, text: string) {
      if (target?.id !== id) return
      board.accept(text)
      observeInvitation(text)
      if (text.startsWith('B512 STOP ') && owner()?.client?.revoke(text.trim())) {
        log('Сессия MCP завершена на гостевой машине')
        notify()
      }
    },
    lost(id: string) {
      if (target?.id === id) disconnect()
    },
    unavailable() {
      serverError = 'Не удалось запустить локальный канал Codex.'
      notify()
    },
    close() {
      disposed = true
      clearInterval(timer)
      disconnect()
    },
  }
}
