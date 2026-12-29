import type { Firmware, ValidatorCommand, ValidatorFilter, ValidatorState, ValidatorTransfer } from '../validator-api.ts'
import type { TftpFolder } from '../tftp/files.ts'
import { CertificateRequired, normalizeOrigin, ValidatorClient, ValidatorError } from './client.ts'
import { profiles, type Profile, type Vault } from './config.ts'
import { download, filename, localDestination, type LocalDestination } from './download.ts'
import { watchFiles, type MonitorSettings } from './monitor.ts'
import { collectFiles, executeRemoval, removalPlan, type RemovalPlan } from './removal.ts'

type Source = Pick<ValidatorClient, 'list' | 'download' | 'remove' | 'actionStatus'>
type Options = {
  settings: string
  storage: Vault
  chooseSave(name: string): Promise<string | undefined>
  folder(): TftpFolder | undefined
  refresh(): void
  notify?(name: string, folder: string): void
  dismiss?(): void
  emit(state: ValidatorState): void
  client?: (profile: Profile) => Source
  interval?: number
  pollInterval?: number
}
type Job = {
  file: Firmware
  transfer: ValidatorTransfer
  destination: TftpFolder | LocalDestination
  abort: AbortController
  resume?: CertificateRequired['resumeDownload']
}
type Challenge = {
  origin: string
  fingerprint: string
  owner?: AbortSignal
  accept(): Promise<void>
  reject(): void
}
const defaults: ValidatorFilter = { search: '', validator: '', all: false, latest: true }
const limit = 50
const noFolder = 'Выберите папку на вкладке TFTP.'
const noConnection = 'Укажите адрес валидатора и API-ключ.'
const invalid = 'Некорректный запрос к валидатору.'
const jobKey = (id: number, local = false) => (local ? 'local:' : 'tftp:') + id
const inProgress = ({ transfer }: Job) => transfer.status === 'active' || transfer.status === 'queued'

function filter(value: ValidatorFilter): ValidatorFilter {
  if (!value || typeof value.search !== 'string' || value.search.length > 256 || /\p{Cc}/u.test(value.search) ||
    !['', 'ESR', 'MES', 'ME', 'XPON'].includes(value.validator) ||
    typeof value.all !== 'boolean' || typeof value.latest !== 'boolean') throw new ValidatorError(invalid)
  return { search: value.search.trim(), validator: value.validator, all: value.all, latest: value.latest }
}

function describe(error: unknown) {
  // Native filesystem and HTTP errors may contain local paths or signed URLs.
  return error instanceof ValidatorError || (error instanceof Error && 'code' in error && typeof error.code === 'number')
    ? error.message : 'Операция не выполнена. Проверьте подключение и права на запись в выбранную папку.'
}

export function createValidator(options: Options) {
  const store = profiles(options.settings, options.storage)
  const clientFor = options.client ?? ((p: Profile) => new ValidatorClient(p.origin, p.key, p.pins))
  const lifetime = new AbortController()
  const { signal } = lifetime
  let account: Profile | undefined
  let saved = false
  let revision = 0
  let error: string | undefined
  let loading = false
  let files: Firmware[] = []
  let current = defaults
  let page = 1
  let pending: Challenge | undefined
  let removal: RemovalPlan | undefined
  let target = options.folder()
  let monitoring: ValidatorState['monitor']
  let watcher: ReturnType<typeof watchFiles> | undefined
  const deferred = new Map<number, Firmware>()
  let stopPolling: AbortController | undefined
  let pollTimer: NodeJS.Timeout | undefined
  let progressTimer: NodeJS.Timeout | undefined
  let running = false
  const jobs = new Map<string, Job>()
  const restored = store.load().then((profile) => {
    if (signal.aborted) return
    account = profile
    saved = !!profile
    const previous = store.monitor
    if (!profile || !previous) return
    if (!target || target.path !== previous.folder || target.identity !== previous.identity)
      throw new ValidatorError('Папка TFTP недоступна или изменилась. Проверьте папку и включите мониторинг заново.')
    current = filter(previous.filter)
    monitor(profile, current, previous)
  }).catch((e) => { error = describe(e) })

  function state(): ValidatorState {
    return {
      revision, origin: account?.origin ?? '', configured: !!account, saved, folder: target?.path ?? '',
      filter: current, page, more: files.length === limit, files, loading, error,
      notifications: account?.notifications === true,
      monitor: monitoring && { ...monitoring },
      removal: removal && { ...removal.state, preview: [...removal.state.preview] },
      // Keep Stop accessible if a background download needs a trust decision.
      certificate: pending && removal?.state.phase !== 'running'
        ? { origin: pending.origin, fingerprint: pending.fingerprint } : undefined,
      transfers: Array.from(jobs.values(), ({ transfer }) => ({ ...transfer })).reverse(),
    }
  }
  function publish() {
    clearTimeout(progressTimer)
    progressTimer = undefined
    if (signal.aborted) return
    revision++
    options.emit(state())
  }
  function progress() {
    if (!progressTimer && !signal.aborted) progressTimer = setTimeout(publish, 120)
  }

  function requireTrust(e: CertificateRequired, profile: Profile, retry: () => Promise<void>, reject = () => {},
    owner?: AbortSignal) {
    if (pending || signal.aborted) throw e
    // Never carry a destructive confirmation across a trust change.
    if (removal && ['preparing', 'confirm'].includes(removal.state.phase)) {
      removal.abort.abort()
      removal = undefined
    }
    pending = {
      origin: e.origin, fingerprint: e.fingerprint, reject, owner,
      async accept() {
        const pins = { ...profile.pins, [e.origin]: e.fingerprint }
        if (Object.keys(pins).length > 32) throw new ValidatorError('Слишком много сертификатов. Укажите адрес и ключ заново.')
        if (account === profile && saved && !await store.save({ ...profile, pins }))
          throw new ValidatorError('Системное хранилище недоступно.')
        signal.throwIfAborted()
        Object.assign(profile.pins, pins)
        pending = undefined
        await retry()
      },
    }
  }

  async function search(profile: Profile, query: ValidatorFilter, number: number) {
    if (!Number.isSafeInteger(number) || number < 1) throw new ValidatorError(invalid)
    const changing = profile !== account
    try {
      const result = await clientFor(profile).list(query, number, limit, signal)
      signal.throwIfAborted()
      if (changing) {
        // Only a successful authenticated request can replace a working key.
        const stored = await store.save(profile, true)
        if (!stored) store.forget()
        if (account?.origin !== profile.origin) options.dismiss?.()
        account = profile
        saved = stored
        removal = undefined
        jobs.clear()
      }
      files = result
      current = query
      page = number
    } catch (e) {
      if (!(e instanceof CertificateRequired)) throw e
      requireTrust(e, profile, () => search(profile, query, number))
    }
  }

  function cancel(job: Job) {
    if (inProgress(job)) {
      if (pending?.owner === job.abort.signal) pending = undefined
      job.resume = undefined
      job.abort.abort()
      job.transfer.status = 'cancelled'
    }
  }
  function hasTransfers() {
    return running || Array.from(jobs.values()).some(inProgress)
  }
  function stop() {
    if (stopPolling && pending?.owner === stopPolling.signal) pending = undefined
    stopPolling?.abort()
    stopPolling = undefined
    clearTimeout(pollTimer)
    monitoring = undefined
    watcher = undefined
    deferred.clear()
    for (const job of jobs.values()) if (job.transfer.auto) cancel(job)
    // Closing Studio aborts the workers, but is not a request to stop monitoring.
    if (!signal.aborted) store.saveMonitor(undefined)
  }
  function reset() {
    options.dismiss?.()
    removal?.abort.abort()
    removal = undefined
    stop()
    for (const job of jobs.values()) cancel(job)
    jobs.clear()
    pending = undefined
    account = undefined
    saved = false
    files = []
    current = defaults
    page = 1
  }

  function removing() {
    return !!removal && removal.state.phase !== 'done'
  }
  function checkDownloads(plan: RemovalPlan) {
    for (const job of jobs.values()) {
      if (inProgress(job) && plan.ids.has(job.file.id))
        throw new ValidatorError('Файл из списка на удаление скачивается. Дождитесь окончания загрузки или отмените её.')
    }
  }
  async function prepareRemoval(profile: Profile, cmd: Extract<ValidatorCommand, { action: 'delete' | 'deleteAll' }>) {
    const selected = cmd.action === 'delete' ? files.find(file => file.id === cmd.id) : undefined
    if (cmd.action === 'delete' && !selected) throw new ValidatorError('Обновите список прошивок.')
    const plan = removal = removalPlan(cmd.action === 'deleteAll')
    if (plan.state.all) publish()
    try {
      await collectFiles(plan, clientFor(profile), selected, progress)
      if (plan !== removal) return
      checkDownloads(plan)
      if (plan.ids.size) plan.state.phase = 'confirm'
      else {
        plan.state.phase = 'done'
        plan.state.message = 'У вас нет одобренных файлов для удаления.'
      }
    } catch (e) {
      if (plan !== removal) return
      removal = undefined
      if (!(e instanceof CertificateRequired)) throw e
      requireTrust(e, profile, () => prepareRemoval(profile, cmd))
    }
  }

  async function removeFiles(plan: RemovalPlan, profile: Profile) {
    try {
      // Do not change trust for an already confirmed set of server-side IDs.
      const client = clientFor({ ...profile, pins: { ...profile.pins } })
      const deleted = await executeRemoval(plan, client, progress, options.pollInterval)
      if (plan !== removal) return
      // If the refresh fails, still hide confirmed deletions. A successful
      // refresh also reveals the previous version of a deleted latest file.
      files = files.filter(file => !deleted.has(file.id))
      const refresh = async (n: number) => (await client.list(current, n, limit, plan.abort.signal))
        .filter(file => !deleted.has(file.id))
      const result = await refresh(page)
      if (plan !== removal) return
      if (page > 1 && !result.length) {
        const next = plan.state.all ? 1 : page - 1
        const previous = await refresh(next)
        if (plan !== removal) return
        page = next
        files = previous
      } else files = result
    } catch (e) {
      if (plan !== removal) return
      error = 'Обновите список прошивок. ' + describe(e)
    } finally {
      if (plan === removal) {
        plan.ids.clear()
        plan.state.phase = 'done'
        publish()
      }
    }
  }

  async function save(file: Firmware) {
    const prior = jobs.get(jobKey(file.id, true))
    if (prior && inProgress(prior)) return
    // Only the main process can choose a local path. Never accept one from IPC.
    const path = await options.chooseSave(filename(file))
    if (!path || signal.aborted) return
    const destination = await localDestination(path)
    if (!signal.aborted) add(file, false, destination)
  }
  function add(file: Firmware, auto: boolean, local?: LocalDestination) {
    if (removal?.state.phase === 'running' && removal.ids.has(file.id)) return
    if (auto && watcher?.superseded(file)) return
    const destination = local ?? target
    if (!destination) throw new ValidatorError(noFolder)
    const key = jobKey(file.id, !!local)
    const prior = jobs.get(key)
    if (prior) {
      if (inProgress(prior) && !(auto && prior.transfer.auto && prior.transfer.status === 'queued')) {
        // The same server ID can be re-uploaded while its old revision is streaming.
        if (auto) deferred.set(file.id, file)
        return
      }
      jobs.delete(key)
    }
    const transfer: ValidatorTransfer = {
      id: file.id, name: local?.name ?? filename(file), path: file.filename, total: file.size, local: !!local,
      auto, bytes: 0, status: 'queued',
    }
    jobs.set(key, { file, transfer, destination, abort: new AbortController() })
    trimHistory()
  }
  function trimHistory(keep = 100) {
    const finished = Array.from(jobs).filter(([, job]) => !inProgress(job))
    for (const [key] of finished.slice(0, Math.max(0, finished.length - keep))) jobs.delete(key)
  }
  async function runQueue() {
    if (running || pending || !account || signal.aborted) return
    for (const [id, file] of deferred) {
      const prior = jobs.get(jobKey(id))
      if (prior && inProgress(prior)) continue
      deferred.delete(id)
      if (watcher) add(file, true)
    }
    const job = Array.from(jobs.values()).find(item => {
      if (item.transfer.status !== 'queued') return false
      // Another ID with the same destination may have finished while this job waited.
      if (!item.transfer.auto || !watcher?.superseded(item.file)) return true
      cancel(item)
      progress()
      return false
    })
    if (!job) return
    const { file, transfer, abort } = job
    const profile = account
    running = true
    transfer.status = 'active'
    publish()
    try {
      const source = job.resume ? { download: job.resume } : clientFor(profile)
      job.resume = undefined
      await download(source, job.destination, file, abort.signal, (name, bytes) => {
        transfer.name = name
        transfer.bytes = bytes
        progress()
      }, transfer.auto)
      transfer.status = 'done'
      if (!transfer.local) options.refresh()
      if (transfer.auto && monitoring && watcher && !abort.signal.aborted) {
        watcher.commit(file)
        checkpoint()
        // A notification failure must not invalidate an already published file.
        if (profile.notifications) {
          try { options.notify?.(transfer.name, job.destination.path) } catch {}
        }
      }
    } catch (e) {
      if (abort.signal.aborted) transfer.status = 'cancelled'
      else if (e instanceof CertificateRequired && !pending) {
        transfer.status = 'queued'
        requireTrust(e, profile, async () => {
          if (!abort.signal.aborted) job.resume = e.resumeDownload
        }, () => {
          // Declining trust must not prompt again for every queued file.
          for (const item of jobs.values()) cancel(item)
          stop()
        }, abort.signal)
      } else {
        transfer.status = 'error'
        transfer.error = describe(e)
      }
    } finally {
      running = false
      trimHistory()
      publish()
      void runQueue()
    }
  }

  function checkpoint() {
    const previous = store.monitor
    if (!previous || !watcher || !monitoring) return
    try {
      watcher.checkpoint(catalog => store.saveMonitor({ ...previous, catalog }))
    } catch (e) {
      // Keep the checkpoint dirty to retry on the next poll without losing work.
      monitoring.error = describe(e)
    }
  }

  function monitor(profile: Profile, query: ValidatorFilter, previous?: MonitorSettings) {
    if (!target) throw new ValidatorError(noFolder)
    if (monitoring) throw new ValidatorError('Сначала остановите мониторинг.')
    const poll = watchFiles(clientFor(profile), query, previous?.catalog)
    if (!previous) store.saveMonitor({ folder: target.path, identity: target.identity, filter: query })
    watcher = poll
    const controller = stopPolling = new AbortController()
    const watch = monitoring = { filter: { ...query, latest: false } } as NonNullable<ValidatorState['monitor']>
    async function check() {
      if (controller.signal.aborted) return
      if (!pending) {
        try {
          const fresh = await poll(controller.signal)
          if (controller.signal.aborted) return
          watch.lastCheck = Date.now()
          watch.error = undefined
          checkpoint()
          for (const file of fresh) add(file, true)
          void runQueue()
          if (fresh.length && !loading && !removing() && page === 1 && current.search === query.search &&
            current.all === query.all && current.validator === query.validator) {
            const before = current
            const previousRemoval = removal
            const result = await clientFor(profile).list(before, 1, limit, controller.signal)
            if (!controller.signal.aborted && before === current && removal === previousRemoval) files = result
          }
        } catch (e) {
          if (controller.signal.aborted) return
          watch.error = describe(e)
          if (e instanceof CertificateRequired && !pending)
            requireTrust(e, profile, async () => { clearTimeout(pollTimer); await check() }, stop, controller.signal)
        }
        publish()
      }
      if (!controller.signal.aborted) pollTimer = setTimeout(check, options.interval ?? 10_000).unref()
    }
    void check()
  }

  async function command(cmd: ValidatorCommand) {
    if (!cmd || typeof cmd.action !== 'string') throw new ValidatorError(invalid)
    if (cmd.action === 'confirmDelete' || cmd.action === 'dismissDelete' || cmd.action === 'stopDelete') {
      const plan = removal
      if (!plan || !account || plan.state.token !== cmd.token) throw new ValidatorError('Подтверждение устарело.')
      if (cmd.action === 'dismissDelete' && plan.state.phase !== 'running') {
        plan.abort.abort()
        removal = undefined
        return
      }
      if (cmd.action === 'stopDelete' && plan.state.all && plan.state.phase === 'running') {
        plan.state.stopped = true
        return
      }
      if (cmd.action !== 'confirmDelete' || plan.state.phase !== 'confirm' || pending) throw new ValidatorError(invalid)
      try {
        checkDownloads(plan)
      } catch (e) {
        removal = undefined
        throw e
      }
      plan.state.phase = 'running'
      void removeFiles(plan, account)
      return
    }
    if (removing() && !['stop', 'cancel'].includes(cmd.action))
      throw new ValidatorError('Завершите удаление файлов или отмените его.')
    if (cmd.action === 'forget') {
      store.forget()
      reset()
      return
    }
    if (cmd.action === 'reject') {
      pending?.reject()
      pending = undefined
      return
    }
    if (cmd.action === 'trust') {
      if (!pending || cmd.origin !== pending.origin || cmd.fingerprint !== pending.fingerprint)
        throw new ValidatorError('Сертификат изменился. Повторите подключение.')
      return pending.accept()
    }
    if (pending) throw new ValidatorError('Сначала проверьте сертификат сервера.')
    if (cmd.action === 'configure') {
      if (monitoring || hasTransfers())
        throw new ValidatorError('Остановите мониторинг и дождитесь завершения загрузок.')
      const origin = normalizeOrigin(cmd.origin)
      const key = typeof cmd.key === 'string' ? cmd.key.trim() : ''
      if (!key) throw new ValidatorError(noConnection)
      const pins = account?.origin === origin ? { ...account.pins } : {}
      const profile: Profile = { origin, key, pins }
      if (account?.origin === origin && account.notifications) profile.notifications = true
      return search(profile, defaults, 1)
    }
    if (!account) throw new ValidatorError(noConnection)
    switch (cmd.action) {
      case 'notifications': {
        if (typeof cmd.enabled !== 'boolean') throw new ValidatorError(invalid)
        if (saved && !await store.save({ ...account, notifications: cmd.enabled }))
          throw new ValidatorError('Не удалось сохранить уведомления. Проверьте системное хранилище.')
        signal.throwIfAborted()
        account.notifications = cmd.enabled
        if (!cmd.enabled) options.dismiss?.()
        return
      }
      case 'delete':
      case 'deleteAll':
        return prepareRemoval(account, cmd)
      case 'search':
        return search(account, filter(cmd.filter), cmd.page)
      case 'monitor':
        return monitor(account, filter(cmd.filter))
      case 'stop':
        return stop()
      case 'save':
      case 'download': {
        const file = files.find((item) => item.id === cmd.id)
        if (!file) throw new ValidatorError('Обновите список прошивок.')
        return cmd.action === 'save' ? save(file) : add(file, false)
      }
      case 'retry': {
        const job = jobs.get(jobKey(cmd.id, cmd.local))
        if (!job || !['cancelled', 'error'].includes(job.transfer.status)) throw new ValidatorError(invalid)
        if (job.transfer.auto && watcher?.superseded(job.file))
          throw new ValidatorError('У этой прошивки уже есть более новая версия.')
        return job.transfer.local ? save(job.file) : add(job.file, job.transfer.auto && !!monitoring && job.destination === target)
      }
      case 'cancel': {
        const job = jobs.get(jobKey(cmd.id, cmd.local))
        if (job && inProgress(job)) {
          cancel(job)
          if (job.transfer.auto && watcher) {
            watcher.commit(job.file)
            checkpoint()
          }
        }
        return
      }
      case 'clear':
        return trimHistory(0)
      default:
        throw new ValidatorError(invalid)
    }
  }

  return {
    async request(cmd: ValidatorCommand) {
      await restored
      if (signal.aborted || cmd?.action === 'state') return state()
      const blocking = ['configure', 'search', 'trust', 'forget', 'save', 'notifications'].includes(cmd?.action)
        || (cmd?.action === 'retry' && !!cmd.local)
      if (loading && cmd?.action !== 'cancel' && cmd?.action !== 'stop')
        return { ...state(), error: 'Дождитесь завершения запроса к валидатору.' }
      error = undefined
      if (blocking) {
        loading = true
        publish()
      }
      try {
        await command(cmd)
      } catch (e) {
        error = describe(e)
      } finally {
        if (blocking) loading = false
        publish()
        void runQueue()
      }
      return state()
    },
    folderChanged() {
      const next = options.folder()
      if (target === next) return
      if (monitoring || Array.from(jobs.values()).some(job => !job.transfer.local && inProgress(job))) {
        try { stop() } catch (e) { error = describe(e) }
        for (const job of jobs.values()) if (!job.transfer.local) cancel(job)
        error ??= 'Папка TFTP изменилась. Загрузки в TFTP остановлены.'
      }
      target = next
      publish()
      void runQueue()
    },
    close() {
      lifetime.abort()
      clearTimeout(progressTimer)
      reset()
    },
  }
}
