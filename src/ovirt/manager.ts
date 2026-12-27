import { createHash } from 'node:crypto'
import type { OvirtProfile, OvirtRequest, OvirtState, OvirtVm } from '../ovirt-api.ts'
import { OvirtClient } from './client.ts'
import { OvirtProfiles, validateVmId } from './profiles.ts'
import { parseVV } from '../vv.ts'

export type OvirtTarget = {
  profileId: string
  vmId: string
  displayKey: string
  title: string
  server: string
}

// A renewed ticket may point at a different hypervisor or port. The VM's
// identity is stable across migrations, but not across changes of account.
function displayKey(p: OvirtProfile, vmId: string) {
  return createHash('sha256')
    .update(JSON.stringify([p.id, p.address, p.username, vmId]))
    .digest('hex')
}

function message(error: unknown) {
  return error instanceof Error && !('code' in error) ? error.message : 'Ошибка подключения к oVirt.'
}

export class OvirtManager {
  private sessions = new Map<string, { client: OvirtClient; machines: OvirtVm[] }>()
  private restoring = new Map<string, Promise<void>>()
  private lifetime = new AbortController()
  private pending?: AbortController
  private profiles: OvirtProfiles
  private requestHttp: typeof fetch
  private open: (target: OvirtTarget, automatic: boolean) => void

  constructor(
    profiles: OvirtProfiles,
    requestHttp: typeof fetch,
    open: (target: OvirtTarget, automatic: boolean) => void,
  ) {
    this.profiles = profiles
    this.requestHttp = requestHttp
    this.open = open
  }

  close() {
    this.lifetime.abort()
    this.pending?.abort()
    this.sessions.clear()
  }

  private state(id?: string): OvirtState {
    return {
      profiles: this.profiles.list(),
      signedIn: [...this.sessions.keys()],
      id,
      machines: id ? this.sessions.get(id)?.machines : undefined,
    }
  }

  private async refresh(profile: OvirtProfile, signal: AbortSignal) {
    const { id, address, username } = profile
    const existing = this.sessions.get(id)
    const client =
      existing?.client ??
      new OvirtClient(address, username, await this.profiles.password(id), this.requestHttp)
    signal.throwIfAborted()
    const machines = await client.list(signal)
    signal.throwIfAborted()
    // A login, edit or deletion may have overtaken the startup request.
    const current = this.profiles.get(id)
    if (this.sessions.get(id) !== existing || address !== current.address || username !== current.username)
      throw Error('Настройки сервера изменились. Обновите список.')
    this.sessions.set(id, { client, machines })
  }

  private connect(profile: OvirtProfile, vmId: string, automatic: boolean) {
    const vm = this.sessions.get(profile.id)?.machines.find((m) => m.id === vmId)
    if (!vm) throw Error('Машина недоступна. Обновите список.')
    if (vm.status !== 'up') throw Error('Виртуальная машина не запущена.')
    this.open(
      {
        profileId: profile.id,
        vmId,
        displayKey: displayKey(profile, vmId),
        title: vm.name,
        server: new URL(profile.address).host,
      },
      automatic,
    )
  }

  // Fetch only when the viewer is ready, including every explicit retry.
  // Never cache a SPICE ticket or expose it to the renderer.
  async ticket(target: OvirtTarget, signal: AbortSignal) {
    const { profileId, vmId } = target
    const check = () => {
      if (displayKey(this.profiles.get(profileId), vmId) !== target.displayKey)
        throw Error('Профиль изменился. Откройте машину через «Подключения».')
    }
    check()
    const session = this.sessions.get(profileId)
    if (!session) throw Error('Войдите на сервер в разделе «Подключения».')
    const vv = await session.client.connectionFile(vmId, signal)
    signal.throwIfAborted()
    check()
    if (session.client !== this.sessions.get(profileId)?.client)
      throw Error('Вход изменился. Повторите подключение.')
    return parseVV(vv)
  }

  async request(req: OvirtRequest): Promise<OvirtState> {
    try {
      switch (req?.type) {
        case 'state':
          return this.state()
        case 'cancel':
          this.pending?.abort()
          return this.state()
        case 'remove':
          this.profiles.remove(req.id)
          this.sessions.delete(req.id)
          return this.state()
        case 'auto': {
          const vmId = validateVmId(req.vmId)
          if (typeof req.enabled !== 'boolean') throw Error('Некорректный выбор.')
          if (req.enabled && !this.sessions.get(req.id)?.machines.some((m) => m.id === vmId))
            throw Error('Обновите список машин.')
          this.profiles.auto(req.id, vmId, req.enabled)
          return this.state(req.id)
        }
        case 'connect':
          this.connect(this.profiles.get(req.id), validateVmId(req.vmId), false)
          return this.state(req.id)
        case 'save':
        case 'list': {
          this.pending?.abort()
          const op = (this.pending = new AbortController())
          try {
            if (req.type === 'list') {
              // Opening the dialog during startup shouldn't prompt Keychain
              // twice or race a second login for the same profile.
              await (this.restoring.get(req.id) ?? this.refresh(this.profiles.get(req.id), op.signal))
              op.signal.throwIfAborted()
              return this.state(req.id)
            }
            // Validate credentials before replacing a working profile on disk.
            const draft = await this.profiles.prepare(req.draft)
            op.signal.throwIfAborted()
            const client = new OvirtClient(draft.address, draft.username, draft.password, this.requestHttp)
            const machines = await client.list(op.signal)
            op.signal.throwIfAborted()
            const profile = await this.profiles.save(draft, op.signal)
            if (!this.lifetime.signal.aborted) this.sessions.set(profile.id, { client, machines })
            return this.state(profile.id)
          } finally {
            if (op === this.pending) this.pending = undefined
          }
        }
        default:
          throw Error('Некорректный запрос oVirt.')
      }
    } catch (error) {
      return { ...this.state(), error: message(error) }
    }
  }

  async startup() {
    const skipped: string[] = []
    const { signal } = this.lifetime
    const profiles = this.profiles.list().filter((p) => p.saved && p.autoConnect.length)
    await Promise.all(
      profiles.map(async (profile) => {
        try {
          const loading = this.refresh(profile, signal)
          this.restoring.set(profile.id, loading)
          await loading
          const current = this.profiles.get(profile.id)
          const machines = this.sessions.get(profile.id)!.machines
          for (const id of profile.autoConnect) {
            if (!current.autoConnect.includes(id)) continue
            const vm = machines.find((m) => m.id === id)
            if (!vm) skipped.push(profile.name + ' · машина недоступна')
            else if (vm.status !== 'up')
              skipped.push(vm.name + ' · ' + (vm.status === 'down' ? 'выключена' : 'не готова'))
            else this.connect(current, id, true)
          }
        } catch (error) {
          skipped.push(profile.name + ' · ' + message(error))
        } finally {
          this.restoring.delete(profile.id)
        }
      }),
    )
    if (signal.aborted || !skipped.length) return
    return (
      'Автоподключение пропущено. ' +
      skipped.slice(0, 2).join(' · ') +
      (skipped.length > 2 ? ' (ещё ' + (skipped.length - 2) + ')' : '')
    )
  }
}
