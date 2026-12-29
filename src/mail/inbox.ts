import { randomUUID } from 'node:crypto'
import { fold, type InboxAccount, type InboxBatch, type InboxCommand, type InboxItem,
  type InboxState, type MailCertificate, type MailFolder } from '../mail-api.ts'
import { attachmentPreviews, saveAttachment, type FileActions } from './attachments.ts'
import { accountStore, credentials, validHeader, type Vault } from './config.ts'
import { imap, LoginRejected, type InboxProfile, type ReceivedMessage } from './imap.ts'
import { CertificateRequired, MailError } from './transport.ts'

type Options = FileActions & {
  settings: string
  storage: Vault
  transport?: typeof imap
  updated?: (state: InboxState) => void
  notify?: (folder: MailFolder, newest: InboxItem, count: number) => void
  dismiss?: (id?: string) => void
}
type Stored = InboxProfile & { folders: MailFolder[] }
type Query = Parameters<typeof imap>[1]
type Challenge = { certificate: MailCertificate; candidate: InboxProfile; remember: boolean; query: Query }
const invalid = 'Некорректный запрос к входящей почте.'
const reserved = ['входящие', 'все входящие', 'без папки']
const folderKey = (name: string) => name.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase()

function folder(id: string, name: string, contains: string, folders: MailFolder[], notify = false): MailFolder {
  if (typeof notify !== 'boolean') throw new MailError(invalid)
  if (!validHeader(name, 64) || !name.trim()) throw new MailError('Укажите название папки до 64 символов.')
  if (!validHeader(contains, 256) || !contains.trim()) throw new MailError('Укажите часть темы письма до 256 символов.')
  const key = folderKey(name.trim())
  if (reserved.includes(key) || folders.some(f => f.id !== id && folderKey(f.name) === key))
    throw new MailError('Папка с таким названием уже есть.')
  const rule = { id, name: name.trim(), contains: contains.trim() }
  return notify ? { ...rule, notify } : rule
}

function restore(data: Stored): Stored {
  const folders: MailFolder[] = []
  if (!Array.isArray(data.folders) || data.folders.length > 64) throw Error()
  for (const { id, name, contains, notify } of data.folders) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || folders.some(f => f.id === id)) throw Error()
    folders.push(folder(id, name, contains, folders, notify))
  }
  return { ...credentials('IMAP', data, data.password), pin: data.pin, folders }
}

function sameAccount(a: InboxAccount, b: InboxAccount) {
  return a.host === b.host && a.port === b.port && a.login === b.login
}

// UIDs are stable only within one UIDVALIDITY. Retain older pages on refresh
// when the latest page still overlaps them, but never leave a gap in the list.
function merge(old: InboxBatch | undefined, batch: InboxBatch, append: boolean): InboxBatch {
  if (!old || old.validity !== batch.validity) return batch
  if (append) return { ...batch, items: old.items.concat(batch.items) }
  const oldest = batch.items.at(-1)?.uid
  if (!batch.more || !oldest || !old.items.length || oldest > old.items[0].uid) return batch
  const tail = old.items.filter(item => item.uid < oldest)
  return tail.length ? { ...batch, items: batch.items.concat(tail), more: old.more } : batch
}

export function createInbox(options: Options) {
  const store = accountStore(options.settings, options.storage, 'IMAP', restore)
  const transport = options.transport ?? imap
  const lifetime = new AbortController()
  const { signal } = lifetime
  let current: InboxProfile | undefined
  let saved = false
  let folders: MailFolder[] = []
  let list: InboxBatch | undefined
  const previews = attachmentPreviews()
  let message: ReceivedMessage | undefined
  let updated: number | undefined
  let loadError: string | undefined
  let busy = false
  let pending: Challenge | undefined
  let latestUid = 0
  let timer: NodeJS.Timeout | undefined
  let background: Promise<InboxState> | undefined
  let paused: string | undefined
  const restored = store.load().then(data => {
    if (!data || signal.aborted) return
    const { folders: rules, ...account } = data
    folders = rules
    current = account
    saved = true
    // Prime the UID cursor even if the user never opens the mail tab.
    if (watching()) poll()
  }).catch((e: MailError) => { loadError = e.message })

  function state(error?: string): InboxState {
    return {
      account: current && { host: current.host, port: current.port, login: current.login },
      saved, fingerprint: current?.pin, certificate: pending && { ...pending.certificate },
      folders, items: list?.items ?? [], more: list?.more ?? false, updated, error,
      // Only metadata crosses IPC. Save and preview use the original decoded bytes.
      body: message && { uid: message.uid, text: message.text, files: message.files.map(f => ({ ...f.info })) },
    }
  }

  function setMessage(next?: ReceivedMessage) {
    previews.clear()
    message = next
  }

  function reset() {
    clearTimeout(timer)
    options.dismiss?.()
    latestUid = 0
    paused = undefined
    setMessage()
    pending = current = list = updated = loadError = undefined
    folders = []
    saved = false
  }

  function watching() {
    return !signal.aborted && !paused && !pending && !!current && folders.some(f => f.notify)
  }

  function schedule() {
    clearTimeout(timer)
    if (watching()) timer = setTimeout(poll, 60_000).unref()
  }

  function poll() {
    if (!watching()) return
    if (busy) return schedule()
    background = perform({ action: 'refresh' })
    void background.then(result => {
      background = undefined
      if (signal.aborted) return
      if (result.error) schedule()
      options.updated?.(result)
    })
  }

  function arrivals(batch: InboxBatch) {
    // A first sync or a new UIDVALIDITY establishes a silent baseline. A
    // deletion must never move the high-water mark back. Older pages skip this.
    const newest = batch.items[0]?.uid ?? 0
    if (list?.validity !== batch.validity) {
      latestUid = newest
      options.dismiss?.()
      return
    }
    const previous = latestUid
    latestUid = Math.max(latestUid, newest)
    if (!options.notify || newest <= previous) return
    const rules = folders.filter(f => f.notify)
    const groups = new Map<MailFolder, { newest: InboxItem; count: number }>()
    for (const item of batch.items) {
      if (item.uid <= previous) break
      const subject = fold(item.subject)
      const rule = rules.find(f => subject.includes(fold(f.contains)))
      if (!rule) continue
      const group = groups.get(rule)
      if (group) group.count++
      else groups.set(rule, { newest: item, count: 1 })
    }
    for (const [rule, group] of groups) options.notify(rule, group.newest, group.count)
  }

  async function exchange(candidate: InboxProfile, remember: boolean, query: Query) {
    let response
    try {
      response = await transport(candidate, query, signal)
      signal.throwIfAborted()
    } catch (e) {
      // A bad saved password should never trigger a loop of login attempts.
      if (e instanceof LoginRejected && candidate === current) paused = e.message
      if (!(e instanceof CertificateRequired) || signal.aborted) throw e
      pending = { certificate: e.certificate, candidate, remember, query }
      return state()
    }
    if (query.action === 'read' && (!('uid' in response) || response.uid !== query.uid)) throw new MailError(invalid)
    if (candidate !== current) {
      const changed = !current || !sameAccount(current, candidate)
      const persisted = remember && await store.save({ ...candidate, folders: changed ? [] : folders }, signal)
      signal.throwIfAborted()
      if (!persisted && (saved || loadError)) store.forget()
      if (changed) reset()
      current = candidate
      saved = persisted
      loadError = undefined
    }
    if ('items' in response) {
      if (query.action === 'list' && !query.before) {
        paused = undefined
        arrivals(response)
        schedule()
      }
      if (list?.validity !== response.validity) setMessage()
      list = merge(list, response, query.action === 'list' && !!query.before)
      if (message && !list.items.some(item => item.uid === message?.uid)) setMessage()
      updated = Date.now()
    } else setMessage(response)
    return state()
  }

  async function updateFolders(cmd: Extract<InboxCommand, { action: 'folder' | 'deleteFolder' }>, account: InboxProfile) {
    const index = folders.findIndex(f => f.id === cmd.id)
    if ((cmd.id !== undefined || cmd.action === 'deleteFolder') && index < 0) throw new MailError('Папка не найдена.')
    const next = [...folders]
    if (cmd.action === 'deleteFolder') next.splice(index, 1)
    else {
      if (index < 0 && next.length >= 64) throw new MailError('Можно создать до 64 папок.')
      next[index < 0 ? next.length : index] = folder(cmd.id ?? randomUUID(), cmd.name, cmd.contains, folders,
        cmd.notify === undefined ? folders[index]?.notify : cmd.notify)
    }
    // Rules are local. Never create, move or delete anything on the IMAP server.
    if (saved && !await store.save({ ...account, folders: next }, signal))
      throw new MailError('Не удалось сохранить папки. Проверьте системное хранилище.')
    signal.throwIfAborted()
    if (index >= 0) options.dismiss?.(folders[index].id)
    folders = next
    schedule()
  }

  async function request(cmd: InboxCommand): Promise<InboxState> {
    await restored
    if (signal.aborted) return state('Почтовый клиент закрыт.')
    if (!cmd) return state(invalid)
    if (cmd.action === 'state') return state(loadError || paused)
    if (background) {
      if (cmd.action === 'refresh') return background
      await background
      if (signal.aborted) return state('Почтовый клиент закрыт.')
    }
    return perform(cmd)
  }

  async function perform(cmd: InboxCommand): Promise<InboxState> {
    if (busy) return state('Дождитесь завершения текущей операции.')
    busy = true
    try {
      if (cmd.action === 'forget') {
        store.forget()
        reset()
      } else if (cmd.action === 'reject') {
        if (pending?.candidate === current && current)
          paused = 'Проверка почты приостановлена. Обновите входящие для повторной проверки сертификата.'
        pending = undefined
        schedule()
        return state(paused)
      } else if (cmd.action === 'trust') {
        const cert = pending?.certificate
        if (!pending || !cert || cmd.host !== cert.host || cmd.port !== cert.port || cmd.fingerprint !== cert.fingerprint)
          return state('Сертификат изменился. Проверьте отпечаток ещё раз.')
        const { candidate, query, remember } = pending
        pending = undefined
        return await exchange({ ...candidate, pin: cert.fingerprint }, remember, query)
      } else if (pending) {
        return state('Подтвердите или отклоните сертификат IMAP.')
      } else if (cmd.action === 'configure') {
        if (typeof cmd.remember !== 'boolean') return state(invalid)
        const candidate = credentials('IMAP', cmd.account, cmd.password, current)
        return await exchange(candidate, cmd.remember, { action: 'list' })
      } else if (!current) return state('Сначала настройте IMAP-сервер.')
      else if (cmd.action === 'refresh') {
        const previous = list && folders.some(f => f.notify) ? { validity: list.validity, uid: latestUid } : undefined
        return await exchange(current, saved, { action: 'list', previous })
      }
      else if (cmd.action === 'more') {
        const before = list?.items.at(-1)?.uid
        if (list?.more && before) return await exchange(current, saved, { action: 'list', before, validity: list.validity })
      } else if (cmd.action === 'read') {
        if (!list?.items.some(item => item.uid === cmd.uid)) return state('Обновите список входящих писем.')
        return await exchange(current, saved, { action: 'read', uid: cmd.uid, validity: list.validity })
      } else if (cmd.action === 'saveAttachment' || cmd.action === 'openAttachment') {
        const file = message && message.uid === cmd.uid && message.files.find(f => f.info.id === cmd.id)
        if (!file) return state('Вложение недоступно. Откройте письмо заново.')
        if (cmd.action === 'openAttachment') {
          await previews.show(file, options.preview, signal)
        } else {
          const path = await options.chooseSave(file.info.name)
          if (!path) return state()
          await saveAttachment(path, file.content, signal)
          return { ...state(), notice: 'Вложение сохранено.' }
        }
      } else if (cmd.action === 'folder' || cmd.action === 'deleteFolder') {
        await updateFolders(cmd, current)
      } else return state(invalid)
      return state()
    } catch (e) {
      if (e instanceof MailError) return state(e.message)
      if (cmd.action === 'openAttachment') return state('Не удалось открыть вложение. Попробуйте сохранить файл.')
      if (cmd.action === 'saveAttachment') return state('Не удалось сохранить вложение. Проверьте доступ к папке.')
      return state('Не удалось выполнить операцию IMAP.')
    } finally {
      busy = false
    }
  }

  return {
    request,
    close() {
      lifetime.abort()
      reset()
    },
  }
}
