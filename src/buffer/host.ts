import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ErrorLogger } from '../diagnostics/api.ts'
import * as core from './core/index.ts'
import { type Activity, type SessionClient } from './core/index.ts'
import { DirectBoard } from './direct.ts'
import { vmSpeedTestTool } from './screen.ts'
import { vmProjects } from './vm-projects.ts'
import type { BufferRequest, BufferState, IndexStatus } from './api.ts'
import type { Modes, Peer } from './transport.ts'

type Target = NonNullable<BufferState['target']>
type Options = {
  root: string
  logError?: ErrorLogger
  storage: Parameters<typeof core.createServices>[1]
  version: string
  path: string
  args: string[]
  automatic?: {
    initial?: number
    retry?: number
    heartbeat?: number
    timeout?: number
    timing?: Record<string, number>
  }
  bind(id: string): Target
  unbind(): void
  send(id: string, text: string): void
  copy(text: string): Promise<void>
  releases(): Promise<void>
  notify(state: BufferState): void
}
type Owner = { client?: SessionClient; closed?: boolean; embedded?: boolean }
const noTarget = 'Подключите канал MCP в нужной вкладке Eltex Developer Studio.'
const busy = 'Канал уже занят. Дождитесь окончания операции.'
const plain: Modes = { snapshotOnly: false, sessionEditsOnly: false }
const liveTransfer = new Set(['testing', 'sending', 'receiving'])
const transferNames = { test: 'Проверка буфера SPICE', receive: 'Приём кода', send: 'Передача кода' }
const invitationLifetime = 115_000

export function createHost(options: Options) {
  const { root, storage, version, path, args, automatic } = options
  const intervals = { initial: 300, retry: 5000, heartbeat: 10000, timeout: 12000, ...automatic }
  const services = core.createServices(root, storage, options.logError)
  const store = core.makeStore(root)
  const updates = core.createUpdates(version)
  const peers = new Set<Owner>()
  // The key can be negotiated before Codex (or even its local MCP server) starts.
  const background: Owner = {}
  let backgroundPolicy: Modes = { ...plain }
  const paused = new Set<string>()
  let wakeup: NodeJS.Timeout | undefined
  let pairing: { id: string; controller: AbortController; done: Promise<void> } | undefined
  let offered = ''
  let discovery: 'initial' | 'probing' | 'passive' = 'initial'
  let missed = 0
  let manualReply: string | undefined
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
    if (background.client?.active()) return background
    return [...peers].find((peer) => peer.client?.active())
  }
  function autoState(): BufferState['auto'] {
    if (!automatic || !target) return
    // ACTIVE can arrive before E512 finishes releasing the register. Publish
    // readiness only once a first folder query can run immediately.
    if (pairing) return 'pairing'
    const access = owner()?.client?.access()
    if (access === 'both' || access === 'both_git') return 'connected'
    return access === 'manual' ? 'manual' : 'searching'
  }
  function channelBusy() {
    return !!(inFlight || transferLog || probing || owner())
  }
  const projectLink = vmProjects({
    current: () => autoState() === 'connected' ? owner()?.client : undefined,
    unavailable() {
      if (autoState() === 'manual') return 'Для выбора папки включите «Автоприём MCP» на ВМ.'
      const peer = owner()
      if (peer && peer !== background && !peer.embedded) return 'Канал занят внешним клиентом Codex.'
    },
    busy: () => !!(inFlight || transferLog || probing),
    read: client => control(client, signal => client.folders(signal)),
    switchTo: (client, id) => control(client, async signal => {
      await client.selectFolder(id, signal)
      const current = owner()
      if (current?.client === client) {
        release(current)
        // Ubuntu will announce a fresh EDIT. FIND recovers a lost invitation.
        schedule()
      }
    }),
    notify,
  })
  async function control<T>(client: SessionClient, operation: (signal: AbortSignal) => Promise<T>) {
    const current = owner()
    if (!current || current.client !== client || disposed) throw Error(noTarget)
    if (inFlight || transferLog || probing) throw Error(busy)
    inFlight = current
    notify()
    try {
      return await operation(AbortSignal.timeout(20000))
    } finally {
      inFlight = undefined
      if (offered) schedule(0)
      notify()
    }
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
    if (automatic) {
      observeAuto(id, text)
      return
    }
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
  function schedule(delay = intervals.retry) {
    clearTimeout(wakeup)
    if (!automatic || !target || disposed) return
    wakeup = setTimeout(() => void poll(), delay).unref()
  }
  function release(peer: Owner) {
    peer.client?.close()
    peer.client = undefined
    manualReply = undefined
    missed = 0
    indexStatus = null
    indexTime = 0
  }
  function observeAuto(id: string | undefined, text: string) {
    const current = owner()
    const client = current?.client
    const line = text.length <= 512 ? text.trimEnd() : ''
    if (client?.accept(line)) {
      manualReply = undefined
      missed = 0
      notify()
      return
    }
    if (pairing && line === 'B512 STOP ' + pairing.id) pairing.controller.abort()
    if (!id) {
      offered = ''
      // Do not repeatedly overwrite text copied in Ubuntu after the first FIND.
      // The next guest startup announces EDIT even while discovery is passive.
      const manual = /^(?:T51 |C512 |B512 (?:READY|CHECK|SHARE) )/.test(text)
      const copied = discovery !== 'initial' && !/^(?:B512 |E512 )/.test(text)
      if (!current && !pairing && !inFlight && !transferLog && (manual || copied)) discovery = 'passive'
      return
    }
    if (id === pairing?.id || client?.owns(id)) return
    // A restarted guest may announce a new session without ever sending STOP.
    // Never replay an interrupted tool call on its replacement.
    pairing?.controller.abort()
    if (current) release(current)
    discovery = 'probing'
    offered = id
    schedule(0)
    notify()
  }
  function pair(id: string) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(intervals.timeout)])
    const done = invoke(background, plain, 'start_edit_session', {}, signal, () => {})
      .then(reply => {
        if (pairing?.controller !== controller || signal.aborted) return
        missed = 0
        manualReply = background.client?.access() === 'manual' ? reply : undefined
      })
      .catch(() => {
        // The guest may have exited halfway through the exchange. Ask again with a fresh FIND.
        if (pairing?.controller === controller) release(background)
      })
      .finally(() => {
        if (pairing?.controller !== controller) return
        pairing = undefined
        schedule(offered ? 0 : owner() ? intervals.heartbeat : intervals.retry)
        notify()
      })
    pairing = { id, controller, done }
    notify()
  }
  async function poll() {
    if (!automatic || !target || disposed || pairing) return
    if (transferLog || probing || inFlight) return schedule(300)
    const client = owner()?.client
    if (client) {
      const result = await client.heartbeat(AbortSignal.timeout(3000))
      const current = owner()
      if (!current || client !== current.client) return
      if (result === 'alive') missed = 0
      if ((result === 'missed' || result === 'unresolved') && !inFlight && ++missed >= 2) {
        release(current)
        log('Потеряна связь с Buffer512 на ВМ', 'error', result === 'unresolved'
          ? 'Не удалось восстановить обмен. Повторно ищу Buffer512 без повтора команды.'
          : 'Buffer512 не ответил на две проверки связи подряд.')
        notify()
        return schedule(0)
      }
      return schedule(intervals.heartbeat)
    }
    if (offered) {
      const id = offered
      offered = ''
      return pair(id)
    }
    // Only the guest register is used. A fresh nonce makes repeated probes visible
    // even when the previous clipboard owner is still the SPICE client.
    if (discovery === 'passive') return
    discovery = 'probing'
    schedule()
    await board.write('B512 FIND ' + randomBytes(12).toString('base64url')).catch(() => {})
  }
  async function snapshot(extra: Partial<BufferState> = {}): Promise<BufferState> {
    const current = transfer,
      previousLog = transferLog
    const state = await current({ action: 'state' })
    if (current !== transfer) return snapshot()
    if (previousLog !== transferLog) return snapshot(extra)
    if (transferLog && !liveTransfer.has(state.phase)) {
      if (state.phase === 'error') transferLog.finish('error', state.message)
      else transferLog.finish(state.phase === 'done' ? 'done' : 'cancelled')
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
    const auto = autoState()
    return {
      path,
      args,
      target,
      ...(auto && { auto }),
      ...(auto === 'manual' && { autoCode: /^Код сверки (\d{8})\./.exec(manualReply ?? '')?.[1] }),
      ...(auto === 'connected' && { autoGit: owner()?.client?.access() === 'both_git' }),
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
      if (disposed) return
      projectLink.refresh()
      const value = await snapshot()
      if (!disposed) options.notify(value)
    })
  }
  const timer = setInterval(() => {
    if (transferLog || inFlight || (owner() && watching)) notify()
  }, 300)
  timer.unref()

  function log(action: string, status: 'done' | 'error' = 'done', message?: string) {
    services.activity.begin(action).finish(status, message)
  }
  function disconnect() {
    if (!target) return
    target = null
    clearInvitation()
    // Revoke the old register before cancellation. In particular a STOP from
    // the old job must never be written to a newly selected VM.
    board.close()
    clearTimeout(wakeup)
    pairing?.controller.abort()
    pairing = undefined
    offered = ''
    release(background)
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
    discovery = 'initial'
    board = new DirectBoard((text) => {
      clearInvitation()
      offered = ''
      options.send(id, text)
    })
    transfer = core.createApp(board, { platform: 'darwin', store })
    log('Канал SPICE подключён')
    schedule(intervals.initial)
    notify()
  }
  function reject(action: string, message: string): never {
    log(action, 'error', message)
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
    const binding = board
    const speedTest = name === vmSpeedTestTool.name
    if (speedTest) {
      if (!modes.embedded) throw Error('Тест скорости доступен только во встроенном Codex.')
      if (!params || Object.getPrototypeOf(params) !== Object.prototype || Object.keys(params).length)
        throw Error('Тест скорости с ВМ не принимает параметров.')
      // Discovery and a folder change may still be negotiating the grant.
      // Let them finish on the pinned board, without driving any window.
      const negotiating = () => !owner() || !!pairing || inFlight === background
      if (target && automatic && negotiating()) {
        report('Ожидаю автоматическое подключение Buffer512 на ВМ…')
        const until = Date.now() + Math.min(intervals.timeout, 8000)
        while (binding === board && !peer.closed && !disposed && !transferLog && negotiating() && Date.now() < until) {
          await delay(80, undefined, { signal })
        }
      }
    }
    if (!speedTest && peer !== background && pairing) await pairing.done
    if (binding !== board) throw Error(noTarget)
    if (!target || disposed || peer.closed) return reject('Канал MCP недоступен', noTarget)
    const current = owner()
    if (current && current !== background && current !== peer)
      return reject('Сессия занята', 'Сессия открыта в другом клиенте Codex.')
    if (inFlight || transferLog) return reject('Канал занят', busy)
    signal.throwIfAborted()
    if (speedTest && !current)
      throw Error('Нет активной сессии Buffer512. Проверьте, что на ВМ запущен Buffer512 с автоприёмом MCP.')
    // Never use a previous guest session or an unrelated local snapshot for
    // a bound chat. Check here as well as in the chat guard, after any await.
    const bindingState = projectLink.state
    if (modes.embedded && bindingState && !speedTest) {
      if (bindingState.status !== 'ready') throw Error(bindingState.message || 'Папка на ВМ ещё не подключена.')
      if (['open_project', 'close_project', 'list_files', 'read_file', 'grep', 'find_symbol'].includes(name))
        throw Error('Для привязанной папки используйте project_tree, read_source, search_code или find_definition.')
    }
    if (name.startsWith('__studio_')) throw Error('Неизвестный инструмент MCP.')
    if (peer !== background && current === background) {
      // Hand over the negotiated client exactly once, with this peer's own access policy.
      peer.client?.close()
      backgroundPolicy.snapshotOnly = modes.snapshotOnly
      backgroundPolicy.sessionEditsOnly = modes.sessionEditsOnly
      backgroundPolicy.embedded = modes.embedded
      peer.client = background.client
      background.client = undefined
    }
    if (peer !== background && automatic && name === 'start_edit_session' &&
        params && Object.getPrototypeOf(params) === Object.prototype && !Object.keys(params).length) {
      if (current && manualReply) return manualReply
      if (!current) {
        discovery = 'initial'
        schedule(0)
        return 'Studio ищет Buffer512 на ВМ. На Ubuntu выберите папку и включите «Автоприём MCP».'
      }
    }
    inFlight = peer
    const sessionBoard = name === 'start_edit_session' || name === 'end_edit_session' ? board : undefined
    if (sessionBoard) clearInvitation()
    try {
      if (!peer.client) {
        const policy = { ...modes }
        if (peer === background) backgroundPolicy = policy
        peer.client = core.createSessionClient(board, {
          ...services,
          get snapshotOnly() { return policy.snapshotOnly },
          // Automatic chat edits must never fall back to a one-off guest
          // transfer, even if a preconnected session drops after handoff.
          get sessionEditsOnly() { return policy.sessionEditsOnly || policy.embedded === true },
          get boundProject() { return !!(policy.embedded && projectLink.state) },
          timing: automatic?.timing,
          store,
          viewer: async () => (target ? 'detected' : 'not_seen'),
        })
      }
      const call = peer.client
      const answer = speedTest ? call.speedTest(signal, report) : call(name, params, signal, report)
      notify()
      const result = await answer
      if (peer.closed || call !== peer.client) throw Error('Сеанс завершён.')
      return result
    } finally {
      if (sessionBoard === board) clearInvitation()
      inFlight = undefined
      if (automatic && peer !== background && !owner() && !pairing) schedule(offered ? 0 : intervals.retry)
      notify()
    }
  }
  function createPeer(modes: Modes): Peer {
    const peer: Owner = { embedded: modes.embedded }
    peers.add(peer)
    notify()
    return {
      call: (...args) => invoke(peer, modes, ...args),
      close() {
        peer.closed = true
        if (owner() === peer) {
          release(peer)
          schedule(intervals.initial)
        } else peer.client?.close()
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
      if (text !== undefined && typeof text !== 'string') throw Error('Ожидается текст.')
      if (text !== undefined && Buffer.byteLength(text) > core.LIMIT)
        throw Error('Недостаточно памяти для передачи одним сообщением. Разделите текст на части.')
      switch (action) {
        case 'state':
          return snapshot()
        case 'connect':
          connect(msg.id ?? '')
          paused.delete(msg.id ?? '')
          break
        case 'disconnect':
          if (target) paused.add(target.id)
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
              transferLog?.finish('error', reply.error)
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
    projectLink,
    request,
    available(id: string) {
      if (automatic && !disposed && !target && !paused.has(id)) connect(id)
    },
    forget(id: string) {
      paused.delete(id)
    },
    get auto() {
      return autoState()
    },
    get target() {
      return target
    },
    get busy() {
      // An idle auto session can be re-established after an application update.
      return !!(inFlight || transferLog || probing || (owner() && autoState() !== 'connected'))
    },
    get invitation() {
      return currentInvitation()
    },
    receive(id: string, text: string) {
      if (target?.id !== id) return
      board.accept(text)
      observeInvitation(text)
      const current = owner()
      if (text.startsWith('B512 STOP ') && current?.client?.revoke(text.trim())) {
        if (automatic) release(current)
        schedule(intervals.initial)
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
