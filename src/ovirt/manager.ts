import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import type { OvirtProfile, OvirtRequest, OvirtState, OvirtVm } from '../ovirt-api.ts'
import { OvirtClient } from './client.ts'
import { OvirtProfiles, validateVmId } from './profiles.ts'
import { inspectPeer, trustedFetch, UntrustedPeer, type OvirtTrust } from './tls.ts'
import { parseVV } from '../vv.ts'

type Prepared = Awaited<ReturnType<OvirtProfiles['prepare']>>
type Approval = { id: string; draft: Prepared; peer: OvirtTrust; timer: NodeJS.Timeout }
const listMaxAge = 30_000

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
  if (error instanceof UntrustedPeer) return 'Проверьте сертификат сервера в разделе «Подключения».'
  return error instanceof Error && !('code' in error) ? error.message : 'Ошибка подключения к oVirt.'
}

export class OvirtManager {
  private sessions = new Map<string, { client: OvirtClient; machines: OvirtVm[]; listedAt: number }>()
  private restoring = new Map<string, Promise<void>>()
  private lifetime = new AbortController()
  private pending?: AbortController
  #approval?: Approval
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
    this.takeApproval()
    this.lifetime.abort()
    this.pending?.abort()
    this.sessions.clear()
  }

  private takeApproval() {
    const approval = this.#approval
    this.#approval = undefined
    if (approval) clearTimeout(approval.timer)
    return approval
  }

  private savedTrust({ id, address }: { id?: string; address: string }) {
    if (id && this.profiles.get(id).address === address) return this.profiles.trust(id)
  }

  // Only an interactive operation can create a single-use certificate prompt.
  // The actual draft and certificates stay in this process until the user decides.
  private async ask(draft: Prepared, signal: AbortSignal): Promise<OvirtState> {
    signal.throwIfAborted()
    const peer = await inspectPeer(draft.address, signal)
    signal.throwIfAborted()
    const previous = this.savedTrust(draft)?.fingerprint
    const cert = new X509Certificate(peer.leaf)
    const issuer =
      cert.issuer
        .split('\n')
        .find((line) => line.startsWith('CN='))
        ?.slice(3) || cert.issuer
    const id = randomUUID()
    const timer = setTimeout(() => this.takeApproval(), 180_000).unref()
    this.#approval = { id, draft, peer, timer }
    return {
      ...this.state(),
      certificate: {
        id,
        address: draft.address,
        previous,
        fingerprint: peer.fingerprint,
        issuer: issuer.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, 256),
        expires: cert.validToDate.getTime(),
      },
    }
  }

  private client(address: string, username: string, password: string, peer?: OvirtTrust) {
    return new OvirtClient(address, username, password, peer ? trustedFetch(address, peer) : this.requestHttp)
  }

  private async login(draft: Prepared, signal: AbortSignal, approved?: OvirtTrust) {
    signal.throwIfAborted()
    const peer = approved ?? this.savedTrust(draft)
    const client = this.client(draft.address, draft.username, draft.password, peer)
    let machines: OvirtVm[]
    try {
      machines = await client.list(signal)
    } catch (error) {
      if (error instanceof UntrustedPeer && !approved) return this.ask(draft, signal)
      throw error
    }
    signal.throwIfAborted()
    const profile = await this.profiles.save(draft, signal, peer)
    if (!this.lifetime.signal.aborted)
      this.sessions.set(profile.id, { client, machines, listedAt: performance.now() })
    return this.state(profile.id)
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
    if (existing) existing.listedAt = -Infinity // A failed refresh must not make an older list look current.
    const client =
      existing?.client ??
      this.client(address, username, await this.profiles.password(id), this.savedTrust(profile))
    signal.throwIfAborted()
    const machines = await client.list(signal)
    signal.throwIfAborted()
    // A login, edit or deletion may have overtaken the startup request.
    const current = this.profiles.get(id)
    if (this.sessions.get(id) !== existing || address !== current.address || username !== current.username)
      throw Error('Настройки сервера изменились. Обновите список.')
    this.sessions.set(id, { client, machines, listedAt: performance.now() })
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
      if (req?.type !== 'state' && req?.type !== 'accept') this.takeApproval()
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
        case 'accept':
        case 'save':
        case 'list': {
          this.pending?.abort()
          const op = (this.pending = new AbortController())
          try {
            if (req.type === 'accept') {
              const approval = this.takeApproval()
              if (!approval || req.id !== approval.id)
                throw Error('Запрос подтверждения истёк. Повторите вход.')
              return await this.login(approval.draft, op.signal, approval.peer)
            }
            if (req.type === 'list') {
              const profile = this.profiles.get(req.id)
              const session = this.sessions.get(req.id)
              // Reuse a freshly loaded list, but never a SPICE ticket. An
              // explicit refresh always asks the engine for current status.
              if (!req.refresh && session && performance.now() - session.listedAt < listMaxAge)
                return this.state(req.id)
              try {
                // Reuse a pending startup login rather than prompting Keychain twice.
                await (this.restoring.get(req.id) ?? this.refresh(profile, op.signal))
              } catch (error) {
                if (!(error instanceof UntrustedPeer)) throw error
                op.signal.throwIfAborted()
                const draft = await this.profiles.prepare({ ...profile, remember: profile.saved })
                return await this.ask(draft, op.signal)
              }
              op.signal.throwIfAborted()
              return this.state(req.id)
            }
            // Validate credentials before replacing a working profile on disk.
            return await this.login(await this.profiles.prepare(req.draft), op.signal)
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
    const profiles = this.profiles.list().filter((p) => p.saved)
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
