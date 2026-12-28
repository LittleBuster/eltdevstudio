import { X509Certificate } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import type { Firmware, ValidatorFilter } from '../validator-api.ts'

const invalidReply = 'Некорректный ответ валидатора. Проверьте адрес сервера и версию API.'
const unavailable = 'Нет связи с валидатором. Проверьте адрес и подключение к сети.'
const invalidCertificate = 'Не удалось проверить сертификат сервера.'
const wrongSize = 'Размер скачиваемого файла отличается от указанного в каталоге.'
const unknownIssuer = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_UNTRUSTED',
])

export class ValidatorError extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

export class CertificateRequired extends ValidatorError {
  origin: string
  fingerprint: string
  resumeDownload?: () => Promise<AsyncIterable<Buffer>>
  constructor(origin: string, fingerprint: string) {
    super('Проверьте отпечаток сертификата сервера.')
    this.origin = origin
    this.fingerprint = fingerprint
  }
}

export function normalizeOrigin(input: string) {
  const target = typeof input === 'string' ? input.trim().replace(/^https:\/\//i, '') : ''
  const url = URL.parse('https://' + target)
  if (
    !url || url.username || url.password || url.port === '0' || target.length > 4096 ||
    /[\s\\\p{Cc}]/u.test(target) ||
    !/^(?:\[[a-f\d:.]+\]|[^/:@?#%]+)(?::\d+)?(?:\/(?:apidocs|api\/v2)\/?|\/)?(?:[?#].*)?$/i.test(target)
  ) throw new ValidatorError('Укажите HTTPS-адрес валидатора без логина и пароля.')
  return url.origin
}

// For private PKI a server may only send its leaf. Explicit trust covers
// exactly that certificate at one origin, even across a future CA change.
function verify(socket: TLSSocket, url: URL, pin?: string) {
  const peer = socket.getPeerCertificate()
  if (!peer.raw || !peer.fingerprint256) throw new ValidatorError(invalidCertificate)
  if (checkServerIdentity(url.hostname.replace(/^\[|\]$/g, ''), peer))
    throw new ValidatorError('Сертификат выдан для другого адреса.')
  const leaf = new X509Certificate(peer.raw)
  const now = Date.now()
  if (now < leaf.validFromDate.getTime() || now >= leaf.validToDate.getTime())
    throw new ValidatorError('Срок действия сертификата истёк или ещё не наступил.')
  if (!socket.authorized && !unknownIssuer.has(String(socket.authorizationError)))
    throw new ValidatorError(invalidCertificate)
  if ((pin || !socket.authorized) && peer.fingerprint256 !== pin)
    throw new CertificateRequired(url.origin, peer.fingerprint256)
}

type Method = 'GET' | 'DELETE'

function httpError(status: number, api: boolean, method: Method) {
  if (status >= 300 && status < 400) return new ValidatorError('Сервер ответил перенаправлением. Проверьте адрес.', status)
  if (!api) return new ValidatorError('Хранилище не выдало файл (HTTP ' + status + '). Повторите скачивание.', status)
  if (status === 401) return new ValidatorError('Валидатор отклонил API-ключ. Проверьте его в настройках.', status)
  if (status === 403 && method === 'DELETE')
    return new ValidatorError('Удаление запрещено. Проверьте API-ключ. Чужие файлы могут удалять только администраторы.', status)
  if (status === 403) return new ValidatorError('Проверьте API-ключ. Возможно, он отозван или у него нет доступа.', status)
  if (status === 404) return new ValidatorError('Файл или адрес API не найден.', status)
  return new ValidatorError('Валидатор вернул ошибку HTTP ' + status + '.', status)
}

function failure(error: unknown, signal: AbortSignal) {
  if (error instanceof ValidatorError) return error
  if (signal.aborted) return new ValidatorError('Запрос отменён.')
  // Never forward an HTTP parser error, a reply body or a signed URL to IPC.
  return new ValidatorError(unavailable)
}

function send(method: Method, url: URL, signal: AbortSignal, pin?: string, key?: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method, signal, agent: false, rejectUnauthorized: false,
      headers: { Accept: key ? 'application/json' : '*/*', 'Accept-Encoding': 'identity' },
    })
    const timeout = () => req.destroy(new ValidatorError('Время ожидания ответа истекло.'))
    const timer = setTimeout(timeout, 20_000)
    req.once('close', () => clearTimeout(timer))
    req.once('error', (error) => reject(failure(error, signal)))
    req.once('response', (res) => {
      clearTimeout(timer)
      if (res.statusCode !== 200 || (res.headers['content-encoding'] ?? 'identity') !== 'identity') {
        res.destroy()
        return reject(res.statusCode === 200 ? new ValidatorError(invalidReply) : httpError(res.statusCode ?? 0, !!key, method))
      }
      res.setTimeout(30_000, timeout)
      resolve(res)
    })
    // agent:false guarantees a fresh socket. Do not flush headers or even
    // attach the credential until this very socket passes verification.
    req.once('socket', (socket) => {
      socket.once('secureConnect', () => {
        if (req.destroyed || signal.aborted) return
        try {
          verify(socket as TLSSocket, url, pin)
          if (key) req.setHeader('X-API-Key', key)
          req.end()
        } catch (error) {
          req.destroy(failure(error, signal))
        }
      })
    })
  })
}

function metadata(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, 2048) : ''
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function firmware(value: unknown): Firmware {
  if (!value || typeof value !== 'object') throw new ValidatorError(invalidReply)
  const row = value as Record<string, unknown>
  const { id, filename, size, status } = row
  if (
    status !== 'approved' || !positiveId(id) ||
    typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
    typeof filename !== 'string' || filename.length > 4096 || /[\\:\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(filename) ||
    filename.split('/').some((part) => !part.trim() || part === '.' || part === '..')
  ) throw new ValidatorError(invalidReply)
  return {
    id, filename, size, user: metadata(row.user), validator: metadata(row.validator),
    created_at: metadata(row.created_at), version: metadata(row.version),
    comment: metadata(row.comment), etag: metadata(row.etag).replace(/^"([^"]+)"$/, '$1'),
  }
}

async function* stream(res: IncomingMessage, expected: number, signal: AbortSignal): AsyncIterable<Buffer> {
  let total = 0
  try {
    for await (const chunk of res) {
      signal.throwIfAborted()
      total += chunk.length
      if (total > expected) throw new ValidatorError(wrongSize)
      yield chunk
    }
    if (total !== expected) throw new ValidatorError(wrongSize)
  } catch (error) {
    throw failure(error, signal)
  } finally {
    res.destroy()
  }
}

export class ValidatorClient {
  #origin: string
  #key: string
  #pins: Record<string, string>

  constructor(origin: string, key: string, pins: Record<string, string>) {
    this.#origin = normalizeOrigin(origin)
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key))
      throw new ValidatorError('Проверьте формат API-ключа.')
    this.#key = key
    this.#pins = pins
  }

  async #json(path: string, signal: AbortSignal, method: Method = 'GET'): Promise<unknown> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    try {
      const url = new URL('/api/v2' + path, this.#origin)
      const res = await send(method, url, deadline, this.#pins[this.#origin], this.#key)
      let total = 0
      const chunks: Buffer[] = []
      for await (const chunk of res) {
        total += chunk.length
        if (total > 8 * 1024 * 1024) throw new ValidatorError('Ответ валидатора слишком большой.')
        chunks.push(chunk)
      }
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        throw new ValidatorError(invalidReply)
      }
    } catch (error) {
      if (!signal.aborted && deadline.aborted) throw new ValidatorError('Время ожидания ответа истекло.')
      throw failure(error, signal)
    }
  }

  async list(filter: ValidatorFilter, page: number, limit: number, signal: AbortSignal): Promise<Firmware[]> {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1)
      throw new ValidatorError('Проверьте номер и размер страницы.')
    const params = new URLSearchParams({
      sort: 'id', order: 'desc', page: String(page), limit: String(limit),
      show_all: String(filter.all), latest: String(filter.latest),
    })
    if (filter.search) params.set('search', filter.search)
    if (filter.validator) params.set('validator', filter.validator)
    const result = await this.#json('/files?' + params, signal)
    if (!Array.isArray(result) || result.length > limit) throw new ValidatorError(invalidReply)
    return result.map(firmware)
  }

  async remove(fileId: number, signal: AbortSignal): Promise<number> {
    if (!positiveId(fileId)) throw new ValidatorError('Некорректный идентификатор файла.')
    // DELETE queues a server-side operation. Never replay it after a lost response.
    const result = await this.#json('/files/' + fileId, signal, 'DELETE')
    if (!result || typeof result !== 'object' || !('action_id' in result) || !positiveId(result.action_id))
      throw new ValidatorError(invalidReply)
    return result.action_id
  }

  async actionStatus(actionId: number, signal: AbortSignal): Promise<'created' | 'processing' | 'success' | 'error'> {
    if (!positiveId(actionId)) throw new ValidatorError('Некорректный идентификатор действия.')
    const result = await this.#json('/actions/status/' + actionId, signal)
    const status = result && typeof result === 'object' && 'status' in result ? result.status : null
    if (status !== 'created' && status !== 'processing' && status !== 'success' && status !== 'error')
      throw new ValidatorError(invalidReply)
    return status
  }

  async download(file: Firmware, signal: AbortSignal): Promise<AsyncIterable<Buffer>> {
    if (!positiveId(file.id) || !Number.isSafeInteger(file.size) || file.size < 0)
      throw new ValidatorError(invalidReply)
    const result = await this.#json('/files/url/download/' + file.id, signal)
    const raw = result && typeof result === 'object' && 'url' in result ? result.url : null
    const url = typeof raw === 'string' && raw.length <= 32768 && !/[\s\\\p{Cc}]/u.test(raw) ? URL.parse(raw) : null
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || url.port === '0')
      throw new ValidatorError('Валидатор вернул некорректную ссылку для скачивания.')
    // Issuing a signed link records a download in the server audit log.
    // Resume the same link after storage TLS approval, within its one-hour lifetime.
    const expires = Date.now() + 55 * 60_000
    const open = async (): Promise<AsyncIterable<Buffer>> => {
      if (Date.now() >= expires) return this.download(file, signal)
      try {
        const res = await send('GET', url, signal, this.#pins[url.origin])
        const length = res.headers['content-length']
        if (length !== undefined && Number(length) !== file.size) {
          res.destroy()
          throw new ValidatorError(wrongSize)
        }
        return stream(res, file.size, signal)
      } catch (error) {
        if (error instanceof CertificateRequired) error.resumeDownload = open
        throw failure(error, signal)
      }
    }
    return open()
  }
}
