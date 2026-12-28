import { X509Certificate } from 'node:crypto'
import { checkServerIdentity, TLSSocket } from 'node:tls'
import { promisify } from 'node:util'
import MailComposer from 'nodemailer/lib/mail-composer'
import SMTPConnection from 'nodemailer/lib/smtp-connection'
import type { MailAccount, MailCertificate } from '../mail-api.ts'

export type SmtpProfile = MailAccount & { password: string; pin?: string }
export type Envelope = {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  attachments: { filename: string; content: Buffer }[]
}
type Result = { accepted: string[]; rejected: string[] }

export class MailError extends Error {}

export class CertificateRequired extends MailError {
  certificate: MailCertificate
  constructor(certificate: MailCertificate) {
    super('Проверьте отпечаток сертификата почтового сервера.')
    this.certificate = certificate
  }
}

const unknownIssuer = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_UNTRUSTED',
])

// Verify the actual socket before SMTP or IMAP authentication. A probe on a
// different connection would let the peer change between checks.
export function verifyPeer(socket: unknown, { host, port, pin }: Pick<SmtpProfile, 'host' | 'port' | 'pin'>) {
  if (!(socket instanceof TLSSocket) || !socket.encrypted || socket.destroyed)
    throw new MailError('Почтовый сервер не установил защищённое соединение.')
  socket.disableRenegotiation()
  const peer = socket.getPeerCertificate()
  if (!peer.raw) throw new MailError('Почтовый сервер не предоставил сертификат.')
  if (checkServerIdentity(host, peer)) throw new MailError('Сертификат выдан для другого адреса.')
  const leaf = new X509Certificate(peer.raw)
  const now = Date.now()
  if (now < leaf.validFromDate.getTime() || now >= leaf.validToDate.getTime())
    throw new MailError('Срок действия сертификата истёк или ещё не наступил.')
  if (!socket.authorized && !unknownIssuer.has(String(socket.authorizationError)))
    throw new MailError('Не удалось проверить сертификат почтового сервера.')
  if ((!socket.authorized || pin) && leaf.fingerprint256 !== pin)
    throw new CertificateRequired({
      host, port, fingerprint: leaf.fingerprint256, changed: !!pin,
      issuer: leaf.issuer, subject: leaf.subject, expires: leaf.validToDate.toISOString(),
    })
}

// SMTP replies can contain secrets or arbitrary server text. Expose only local messages.
function failure(error: unknown, sending: boolean) {
  if (error instanceof MailError) return error
  const { code, responseCode } = (error ?? {}) as SMTPConnection.SMTPError
  if (code === 'EAUTH') return new MailError('SMTP-сервер отклонил вход. Проверьте логин и пароль.')
  if (code === 'ETLS') return new MailError('Не удалось включить TLS. Проверьте порт и режим шифрования.')
  if (responseCode === 552) return new MailError('SMTP-сервер отклонил письмо. Проверьте размер вложений.')
  if (code === 'EENVELOPE') return new MailError('SMTP-сервер отклонил адрес отправителя или получателей.')
  if (code === 'EMESSAGE' || code === 'ESTREAM') return new MailError('Не удалось передать письмо SMTP-серверу.')
  if (sending) return new MailError('Нет подтверждения от сервера. Перед повторной отправкой проверьте, дошло ли письмо.')
  if (code === 'ETIMEDOUT') return new MailError('Время ожидания ответа SMTP-сервера истекло.')
  return new MailError('Не удалось подключиться к SMTP. Проверьте адрес, порт и режим шифрования.')
}

export async function smtp(profile: SmtpProfile, message: Envelope | undefined, signal: AbortSignal): Promise<Result> {
  const { host, port, security, login, password, from, name } = profile
  const cancelled = new MailError('Подключение к SMTP отменено.')
  if (signal.aborted) throw cancelled
  if (!login || !password) throw new MailError('Укажите логин и пароль SMTP.')
  const client = new SMTPConnection({
    host, port, secure: security === 'tls', requireTLS: true,
    // Let Node report private CAs, then enforce certificate checks before login below.
    tls: {
      rejectUnauthorized: false, minVersion: 'TLSv1.2',
      checkServerIdentity: (_, peer) => checkServerIdentity(host, peer),
    },
    connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000, socketCloseTimeout: 1000,
  })
  // Connection failures and cancellation can occur in any phase, outside the
  // callback for the current command. Close the same socket on all exit paths.
  const interrupted = Promise.withResolvers<never>()
  const wait = <T>(command: Promise<T>) => Promise.race([command, interrupted.promise])
  const cancel = () => interrupted.reject(cancelled)
  signal.addEventListener('abort', cancel, { once: true })
  client.on('error', interrupted.reject)
  client.once('end', () => interrupted.reject(new Error()))
  let sending = false
  try {
    await wait(promisify(client.connect.bind(client))())
    verifyPeer(client._socket, profile)
    if (!client.allowsAuth) throw new MailError('SMTP-сервер не предлагает вход по логину и паролю.')
    await wait(promisify(client.login.bind(client))({ user: login, pass: password }))
    if (!client.authenticated) throw new MailError('SMTP-сервер не подтвердил вход.')
    if (!message) return { accepted: [], rejected: [] }

    const { to, cc, bcc, subject, text, attachments } = message
    // Bcc is exclusively an envelope recipient, never a message header.
    const mail = new MailComposer({
      from: { name, address: from }, to, cc, subject, text, attachments,
      disableFileAccess: true, disableUrlAccess: true,
    }).compile()
    const envelope = { from, to: [...to, ...cc, ...bcc] }
    sending = true
    const { accepted, rejected } = await wait(promisify(client.send.bind(client))(envelope, mail.createReadStream()))
    return { accepted, rejected }
  } catch (error) {
    throw failure(error, sending)
  } finally {
    signal.removeEventListener('abort', cancel)
    client.close()
  }
}
