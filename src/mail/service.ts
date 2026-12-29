import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import type { MailAttachment, MailCertificate, MailCommand, MailDraft, MailReceipt, MailState } from './api.ts'
import { mailbox, mailStore, profile, sameServer, validHeader, type Vault } from './config.ts'
import { CertificateRequired, MailError, smtp, type Envelope, type SmtpProfile } from './transport.ts'

type Options = {
  settings: string
  storage: Vault
  pick(): Promise<string[]>
  transport?: typeof smtp
}
type Attachment = { file: MailAttachment; content: Buffer }
type Challenge = { certificate: MailCertificate; candidate: SmtpProfile; remember: boolean; message?: Envelope }
const invalid = 'Некорректный запрос к почтовому клиенту.'
const changed = 'Файл изменился. Прикрепите его заново.'

function envelope(draft: MailDraft, files: Attachment[]): Envelope {
  const seen = new Set<string>()
  function addresses(field: string) {
    if (!validHeader(field, 32_768)) throw new MailError('Проверьте список получателей.')
    const result: string[] = []
    for (const token of field.split(/[,;]/)) {
      if (!token.trim()) continue
      const address = mailbox(token)
      if (seen.has(address)) continue
      seen.add(address)
      if (seen.size > 100) throw new MailError('Можно указать до 100 получателей.')
      result.push(address)
    }
    return result
  }
  if (!draft || !validHeader(draft.subject, 998)) throw new MailError('Проверьте тему письма.')
  if (typeof draft.text !== 'string' || Buffer.byteLength(draft.text) > 2 * 1024 ** 2 || draft.text.includes('\0'))
    throw new MailError('Проверьте текст письма. Максимальный размер — 2 МиБ.')
  const to = addresses(draft.to), cc = addresses(draft.cc), bcc = addresses(draft.bcc)
  if (!seen.size) throw new MailError('Укажите хотя бы одного получателя.')
  return {
    to, cc, bcc, subject: draft.subject, text: draft.text,
    attachments: files.map(({ file, content }) => ({ filename: file.name, content })),
  }
}

// Only the native picker supplies paths. Snapshot the bytes once, before the
// user clicks Send, and never expose a path or a file handle to the renderer.
async function attach(files: Attachment[], paths: string[], signal: AbortSignal) {
  if (files.length + paths.length > 20) throw new MailError('Можно прикрепить до 20 файлов.')
  let remaining = 20 * 1024 ** 2 - files.reduce((total, { file }) => total + file.size, 0)
  const additions: Attachment[] = []
  for (const path of paths) {
    signal.throwIfAborted()
    const name = basename(path)
    if (!validHeader(name, 255) || !name.trim() || name.includes('\\')) throw new MailError('Проверьте имя файла.')
    const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await fd.stat()
      if (!stat.isFile()) throw new MailError('Выберите обычный файл.')
      if (stat.size > remaining) throw new MailError('Общий размер вложений не должен превышать 20 МиБ.')
      remaining -= stat.size
      const content = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < stat.size) {
        signal.throwIfAborted()
        const { bytesRead } = await fd.read(content, offset, stat.size - offset)
        if (!bytesRead) throw new MailError(changed)
        offset += bytesRead
      }
      const after = await fd.stat()
      if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) throw new MailError(changed)
      additions.push({ file: { id: randomUUID(), name, size: stat.size }, content })
    } finally {
      await fd.close()
    }
  }
  signal.throwIfAborted()
  files.push(...additions)
}

export function createMail(options: Options) {
  const store = mailStore(options.settings, options.storage)
  const transport = options.transport ?? smtp
  const lifetime = new AbortController()
  const { signal } = lifetime
  let current: SmtpProfile | undefined
  let saved = false
  let busy = false
  let pending: Challenge | undefined
  const files: Attachment[] = []
  const history: MailReceipt[] = []
  let loadError: string | undefined
  const restored = store.load().then(account => {
    if (signal.aborted) return
    current = account
    saved = !!account
  }).catch((e: MailError) => { loadError = e.message })

  function state(error?: string, sent?: MailReceipt): MailState {
    let account
    if (current) {
      const { host, port, security, login, name, from } = current
      account = { host, port, security, login, name, from }
    }
    return {
      account, saved, fingerprint: current?.pin, certificate: pending && { ...pending.certificate },
      pendingSend: !!pending?.message,
      attachments: files.map(({ file }) => ({ ...file })), history: [...history], error, sent,
    }
  }

  async function exchange(candidate: SmtpProfile, remember: boolean, message?: Envelope) {
    let result
    try {
      result = await transport(candidate, message, signal)
      signal.throwIfAborted()
    } catch (e) {
      // Only a certificate challenge, raised before AUTH, can resume a send.
      if (!(e instanceof CertificateRequired) || signal.aborted) throw e
      pending = { certificate: e.certificate, candidate, remember, message }
      return state()
    }
    let sent
    if (message) {
      if (!result.accepted.length) throw new MailError('Сервер отклонил всех получателей.')
      sent = { date: Date.now(), subject: message.subject, accepted: result.accepted, rejected: result.rejected }
      history.unshift(sent)
      if (history.length > 30) history.pop()
      if (!sent.rejected.length) files.length = 0
    }
    if (candidate !== current) {
      try {
        const persisted = remember && await store.save(candidate, signal)
        signal.throwIfAborted()
        if (!persisted && (saved || loadError)) store.forget()
        if (current && (!sameServer(current, candidate) || candidate.login !== current.login)) history.length = 0
        current = candidate
        saved = persisted
        loadError = undefined
      } catch (e) {
        // A storage error after SMTP acceptance must not turn a delivery into a retry.
        if (sent) return state('Не удалось сохранить новый сертификат SMTP.', sent)
        throw e
      }
    }
    return state(undefined, sent)
  }

  async function request(cmd: MailCommand): Promise<MailState> {
    await restored
    if (signal.aborted) return state('Почтовый клиент закрыт.')
    if (!cmd) return state(invalid)
    if (cmd.action === 'state') return state(loadError)
    if (busy) return state('Дождитесь завершения текущей операции.')
    busy = true
    try {
      if (cmd.action === 'forget') {
        store.forget()
        pending = current = loadError = undefined
        saved = false
        history.length = files.length = 0
      } else if (cmd.action === 'reject') {
        pending = undefined
      } else if (cmd.action === 'trust') {
        const cert = pending?.certificate
        if (!pending || !cert || cmd.host !== cert.host || cmd.port !== cert.port || cmd.fingerprint !== cert.fingerprint)
          return state('Сертификат изменился. Проверьте отпечаток ещё раз.')
        const { candidate, message, remember } = pending
        pending = undefined
        return await exchange({ ...candidate, pin: cert.fingerprint }, remember, message)
      } else if (pending) {
        return state('Подтвердите или отклоните сертификат SMTP.')
      } else if (cmd.action === 'configure') {
        if (typeof cmd.remember !== 'boolean') return state(invalid)
        return await exchange(profile(cmd.account, cmd.password, current), cmd.remember)
      } else if (cmd.action === 'clear') {
        files.length = 0
      } else if (cmd.action === 'attach') {
        await attach(files, await options.pick(), signal)
      } else if (cmd.action === 'remove') {
        const index = files.findIndex(({ file }) => file.id === cmd.id)
        if (index >= 0) files.splice(index, 1)
      } else if (cmd.action === 'send' || cmd.action === 'verify') {
        if (!current) return state('Сначала настройте SMTP-сервер.')
        return await exchange(current, saved, cmd.action === 'send' ? envelope(cmd.draft, files) : undefined)
      } else return state(invalid)
      return state()
    } catch (e) {
      if (e instanceof MailError) return state(e.message)
      return state(cmd.action === 'attach' ? 'Не удалось прочитать файл.' : 'Не удалось выполнить операцию SMTP.')
    } finally {
      busy = false
    }
  }

  return {
    request,
    close() {
      lifetime.abort()
      pending = current = undefined
      saved = false
      files.length = history.length = 0
    },
  }
}
