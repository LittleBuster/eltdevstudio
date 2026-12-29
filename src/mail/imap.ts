import { connect } from 'node:tls'
import { ImapFlow, type FetchMessageObject } from 'imapflow'
import PostalMime from 'postal-mime'
import type { InboxAccount, InboxBatch, InboxItem } from '../mail-api.ts'
import { receiveFile, type ReceivedFile } from './attachments.ts'
import { MailError, verifyPeer } from './transport.ts'

export type InboxProfile = InboxAccount & { password: string; pin?: string }
export type ReceivedMessage = { uid: number; text: string; files: ReceivedFile[] }
export class LoginRejected extends MailError {}
type ListQuery = { action: 'list'; before?: number; validity?: string; previous?: { validity: string; uid: number } }
type Query = ListQuery | { action: 'read'; uid: number; validity: string }
const limit = 32 * 1024 * 1024
const preview = 1024 * 1024
const refresh = 'Состав ящика изменился. Обновите список входящих писем.'

function label(value = '') {
  return value.slice(0, 2048).replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim()
}

function item({ uid, envelope, flags, size, internalDate }: FetchMessageObject): InboxItem {
  const sender = envelope?.from?.[0]
  return {
    uid, subject: label(envelope?.subject), from: label(sender?.name), address: label(sender?.address),
    date: new Date(envelope?.date ?? internalDate ?? 0).getTime() || 0,
    unread: !flags?.has('\\Seen'), size: size ?? 0,
  }
}

async function list(client: ImapFlow, validity: string, count: number, { before, previous }: ListQuery): Promise<InboxBatch> {
  // UIDs can have gaps and a cursor may have been expunged. Ask IMAP for the
  // last sequence number below it, then fetch at most one page of envelopes.
  let end = count
  if (before === 1) end = 0
  else if (before && count) {
    const found = await client.search({ uid: '1:' + (before - 1) }, { returnOptions: ['MAX'], strict: true })
    if (!found) throw new MailError('Не удалось получить предыдущие письма.')
    end = (Array.isArray(found) ? found.at(-1) : found.max) ?? 0
  }
  // After sleep more than one page may have arrived. Catch up on this same
  // read-only connection so a matching letter doesn't fall between polls.
  const items: InboxItem[] = []
  while (end > 0) {
    const start = Math.max(1, end - 99)
    const rows = await client.fetchAll(start + ':' + end, { uid: true, all: true })
    const upper = items.at(-1)?.uid ?? before
    const page = rows.filter(row => row.uid && (!upper || row.uid < upper)).map(item).sort((a, b) => b.uid - a.uid)
    items.push(...page)
    end = start - 1
    if (!page.length || previous?.validity !== validity || page.at(-1)!.uid <= previous.uid) break
  }
  return { items, validity, more: end > 0 && !!items.length }
}

// HTML-only mail is reduced to text. Never instantiate a document or load URLs.
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function plain(html: string) {
  let hidden = ''
  const text = html.replace(/<[^<>]*>|[^<>]+|[<>]/g, part => {
    const tag = /^<\s*(\/?)\s*([a-z0-9]+)/i.exec(part)
    if (hidden) {
      if (tag?.[1] && tag[2].toLowerCase() === hidden) hidden = ''
      return ''
    }
    if (!tag) return part.startsWith('<') ? '' : part.replace(/\s+/g, ' ')
    const name = tag[2].toLowerCase()
    if (!tag[1] && ['head', 'script', 'style'].includes(name)) hidden = name
    return ['br', 'div', 'p', 'li', 'tr', 'h1', 'h2', 'h3'].includes(name) ? '\n' : ' '
  })
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (original, entity: string) => {
    if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? original
    const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : original
  }).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function read(client: ImapFlow, uid: number): Promise<ReceivedMessage> {
  const metadata = await client.fetchOne(uid, { size: true }, { uid: true })
  if (!metadata || metadata.uid !== uid) throw new MailError(refresh)
  const tooLarge = 'Для просмотра подходят письма размером до 32 МиБ вместе с вложениями.'
  if ((metadata.size ?? 0) > limit) throw new MailError(tooLarge)
  // ImapFlow uses BODY.PEEK[] for source; keep a hard cap even if SIZE was wrong.
  const row = await client.fetchOne(uid, { source: { maxLength: limit + 1 } }, { uid: true })
  if (!row || row.uid !== uid || !row.source) throw new MailError(refresh)
  if (row.source.length > limit) throw new MailError(tooLarge)
  try {
    const mail = await PostalMime.parse(row.source, { maxPartCount: 500, maxNestingDepth: 30 })
    // Keep arbitrarily large plain text and HTML out of the renderer and IPC.
    const raw = mail.text || mail.html || ''
    const part = raw.slice(0, preview)
    const text = (mail.text ? part : plain(part)) + (raw.length > preview ? '\n\n… Показано начало письма.' : '')
    const files = mail.attachments.map(receiveFile)
    return { uid, text, files }
  } catch {
    throw new MailError('Не удалось разобрать содержимое письма.')
  }
}

export async function imap(profile: InboxProfile, query: Query, signal: AbortSignal): Promise<InboxBatch | ReceivedMessage> {
  const { host, port, login, password } = profile
  if (!login || !password) throw new MailError('Укажите логин и пароль IMAP.')
  const cursor = query.action === 'read' ? query.uid : query.before
  if ((query.action === 'read' || cursor !== undefined) &&
      (!Number.isInteger(cursor) || !cursor || cursor < 1 || cursor > 0xffffffff || !query.validity))
    throw new MailError(refresh)
  const cancelled = new MailError('Подключение к IMAP отменено.')
  if (signal.aborted) throw cancelled
  const client = new ImapFlow({
    host, port, secure: true, auth: { user: login, pass: password }, logger: false,
    disableCompression: true, disableBinary: true, disableAutoIdle: true, disableAutoEnable: true,
    connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    maxLiteralSize: query.action === 'read' ? limit + 1 : 1024 * 1024,
    maxResponseSize: query.action === 'read' ? limit + 1024 * 1024 : 2 * 1024 * 1024,
    transport: {
      // Hand over the TLS socket only after approval, before even a PREAUTH greeting.
      connect({ servername }, ready) {
        const socket = connect({ host, port, servername, rejectUnauthorized: false, minVersion: 'TLSv1.2' }, () => {
          try {
            verifyPeer(socket, profile)
            ready()
          } catch (error) {
            socket.destroy(error as Error)
          }
        })
        return socket
      },
    },
  })
  const close = () => client.close()
  client.on('error', close)
  signal.addEventListener('abort', close, { once: true })
  try {
    await client.connect()
    const box = await client.mailboxOpen('INBOX', { readOnly: true })
    const validity = box.uidValidity?.toString()
    if (!validity || (query.validity !== undefined && query.validity !== validity)) throw new MailError(refresh)
    if (query.action === 'read') return await read(client, query.uid)
    return await list(client, validity, box.exists, query)
  } catch (error) {
    if (signal.aborted) throw cancelled
    if (error instanceof MailError) throw error
    if ((error as { authenticationFailed?: boolean })?.authenticationFailed)
      throw new LoginRejected('IMAP-сервер отклонил вход. Проверьте логин и пароль.')
    throw new MailError('Не удалось получить почту. Проверьте адрес и порт IMAP с TLS.')
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
