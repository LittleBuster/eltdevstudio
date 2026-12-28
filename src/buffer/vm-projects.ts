import { setTimeout as delay } from 'node:timers/promises'
import type { VmFolder, VmFolders, VmProjectState } from '../codex-api.ts'
import type { SessionClient } from './core/index.cjs'

export type VmProjects = {
  readonly state: VmProjectState | undefined
  select(folder?: VmFolder, retry?: boolean): void
  list(): Promise<VmFolders>
  resolve(id: string): VmFolder
  waitReady(signal: AbortSignal): Promise<void>
}
type Channel = {
  current(): SessionClient | undefined
  unavailable(): string | undefined
  busy(): boolean
  read(client: SessionClient): Promise<VmFolders>
  switchTo(client: SessionClient, id: string): Promise<void>
  notify(): void
}

const missing = 'Папка недоступна на этой ВМ. Проверьте «Папки Studio» в Buffer512 и привязку проекта.'
const offline = 'На Ubuntu запустите Buffer512 и включите «Автоприём MCP».'
const interrupted = 'Связь с ВМ прервалась. Проверьте версию Buffer512 и повторите попытку.'

// One pinned SPICE channel. The guest renews its key after switching roots.
// A successful switch receipt is not enough: verify the folder on the new key.
export function vmProjects(channel: Channel) {
  let desired: VmFolder | undefined
  let confirmed: { client: SessionClient; list: VmFolders } | undefined
  let offered: typeof confirmed
  let pending: Promise<void> | undefined
  let failed: { client?: SessionClient; message: string } | undefined
  let interruptions = 0
  let switched = false
  let revision = 0

  function ready(client?: SessionClient) {
    if (!client || !desired || confirmed?.client !== client) return false
    const list = confirmed.list
    return list.active === desired.id && list.folders.some(f => f.id === desired?.id && f.path === desired.path)
  }
  function state(): VmProjectState | undefined {
    if (!desired) return
    const client = channel.current()
    if (failed && (!failed.client || failed.client === client))
      return { status: 'error', message: failed.message }
    const unavailable = channel.unavailable()
    if (unavailable) return { status: 'error', message: unavailable }
    if (!client) return { status: 'waiting', message: switched ? 'Ждём новую сессию Buffer512.' : offline }
    if (!pending && ready(client)) return { status: 'ready' }
    return { status: 'switching', message: 'Проверяем папку в Buffer512…' }
  }
  async function read(client: SessionClient) {
    const list = await channel.read(client)
    if (channel.current() !== client) throw Error(interrupted)
    confirmed = { client, list }
    return list
  }
  async function synchronize(client: SessionClient, folder: VmFolder, version: number) {
    try {
      const list = confirmed?.client === client ? confirmed.list : await read(client)
      if (version !== revision || channel.current() !== client) return
      interruptions = 0
      if (ready(client)) {
        switched = false
        return
      }
      if (!list.folders.some(f => f.id === folder.id && f.path === folder.path)) throw Error(missing)
      if (switched) throw Error('Buffer512 не подтвердил смену папки. Проверьте проект на ВМ.')
      // Don't let a delayed reply for A unlock B, even when the user jumps back to A.
      confirmed = offered = undefined
      switched = true
      await channel.switchTo(client, folder.id)
    } catch (error) {
      if (version !== revision) return
      if (channel.current() !== client) {
        // Old guests can close a session on an unknown control request.
        // Bound retries instead of causing an endless reconnect cycle.
        if (++interruptions >= 2) failed = { message: interrupted }
      } else {
        failed = { client, message: error instanceof Error ? error.message : missing }
      }
    }
  }
  // Called on channel events, not from the renderer. The most recent project
  // wins, while any command already on the wire is allowed to finish once.
  function refresh() {
    const client = channel.current()
    if (confirmed?.client !== client) confirmed = undefined
    if (offered?.client !== client) offered = undefined
    if (failed?.client && failed.client !== client) {
      failed = undefined
      switched = false
    }
    if (!desired || pending || failed || !client || channel.busy() || channel.unavailable() || ready(client)) return
    pending = synchronize(client, desired, revision).finally(() => {
      pending = undefined
      channel.notify()
    })
    channel.notify()
  }
  return {
    refresh,
    get state() {
      return state()
    },
    select(folder?: VmFolder, retry = false) {
      if (!retry && folder?.id === desired?.id && folder?.path === desired?.path) return
      desired = folder
      revision++
      failed = undefined
      interruptions = 0
      switched = false
      if (retry) confirmed = undefined
      refresh()
      channel.notify()
    },
    async waitReady(signal: AbortSignal) {
      // The first tool call in a new chat may arrive before the guest has
      // rotated its key. Wait for this selection only, never for a later one.
      const version = revision
      const deadline = Date.now() + 15000
      while (true) {
        signal.throwIfAborted()
        if (version !== revision) throw Error('Выбран другой проект.')
        const status = state()
        if (!status || status.status === 'ready') return
        if (status.status === 'error' || (status.status === 'waiting' && !switched))
          throw Error(status.message || offline)
        if (Date.now() >= deadline) throw Error('Buffer512 ещё не подтвердил папку на ВМ. Повторите запрос позже.')
        await delay(80, undefined, { signal })
      }
    },
    async list() {
      offered = undefined
      if (pending) await pending
      const client = channel.current()
      const reason = channel.unavailable()
      if (reason || !client) throw Error(reason || offline)
      if (channel.busy()) throw Error('Подождите завершения операции MCP.')
      const list = await read(client)
      offered = { client, list }
      return list
    },
    resolve(id: string) {
      const folder = offered?.list.folders.find(f => f.id === id)
      if (!folder || offered?.client !== channel.current()) throw Error('Обновите список папок на ВМ.')
      return folder
    },
  }
}
