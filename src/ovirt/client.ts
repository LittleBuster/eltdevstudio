import { MAX_VV } from '../vm/vv.ts'
import { UntrustedPeer } from './tls.ts'

const invalidAddress = 'Укажите HTTPS-адрес сервера oVirt без логина и пароля.'
const invalidReply = 'Некорректный ответ oVirt. Проверьте адрес сервера и версию API.'
const tooLarge = 'Ответ oVirt слишком большой.'
const tokenPath = '/sso/oauth/token'
const vmsPath = '/api/vms'
const browserLogin = 'Сервер перенаправляет на страницу входа. Уточните, разрешён ли прямой вход в API oVirt.'
const cancelled = 'Запрос к oVirt отменён.'

// A copied VM Portal link is accepted, but no path, query or fragment from it
// may influence where credentials go. Never follow links from API responses.
export function normalizeAddress(input: string): string {
  const value = typeof input === 'string' ? input.trim() : ''
  const target = value.replace(/^https:\/\//i, '')
  if (
    !target ||
    target.length > 4096 ||
    /[\\\s\x00-\x1f\x7f]/.test(target) ||
    !/^(?:\[[a-f\d:.]+\]|[^/:@?#%]+)(?::\d+)?(?:[/?#]|$)/i.test(target)
  )
    throw Error(invalidAddress)
  let url: URL
  try {
    url = new URL('https://' + target)
  } catch {
    throw Error(invalidAddress)
  }
  if (
    url.username ||
    url.password ||
    url.port === '0' ||
    !/^\/(?:ovirt-engine(?:\/.*)?)?$/.test(url.pathname)
  )
    throw Error(invalidAddress)
  return url.origin
}

export function isVmId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
}

type Data = Record<string, unknown>
function object(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collection(data: Data, key: string): Data[] {
  // The engine can encode an empty collection as an empty object.
  if (!Object.keys(data).length) return []
  const rows = data[key]
  if (!Array.isArray(rows) || !rows.every(object)) throw Error(invalidReply)
  return rows
}

class ReplyError extends Error {}

// oVirt may return { error_code, error } with HTTP 200. OAuth providers
// usually send { error, error_description } with 4xx. Either form may echo
// credentials: only display our own fixed messages, never the received text.
function signInHint(status: number, reply: Data): string {
  const code = reply.error_code ?? reply.error
  const description = [reply.error, reply.error_description].filter((v) => typeof v === 'string').join(' ')
  if (/no (valid )?profile found|provide username(, password)? and profile/i.test(description))
    return 'SSO не нашёл профиль входа. Сверьте его с полем Profile на портале oVirt.'
  if (/password (has |is )?expired/i.test(description))
    return 'Срок действия пароля истёк. Смените его через портал.'
  if (/account (is |has |temporarily )?(disabled|locked|expired)/i.test(description))
    return 'Учётная запись заблокирована или срок её действия истёк. Обратитесь к администратору.'
  if (
    /account is not fully set up|additional authentication required|(?:otp|mfa) (?:is )?required/i.test(
      description,
    )
  )
    return 'Требуется дополнительная проверка. Войдите через портал и откройте файл .vv.'
  if (/servers cannot be reached/i.test(description))
    return 'SSO не может связаться с сервером авторизации. Повторите попытку позже.'
  switch (code) {
    case 'invalid_client':
    case 'unauthorized_client':
    case 'unsupported_grant_type':
      return 'SSO не разрешил приложению прямой вход. Уточните доступ к API или откройте файл .vv из портала.'
    case 'invalid_scope':
      return 'SSO не разрешил запрошенный доступ к API oVirt. Обратитесь к администратору.'
    case 'server_error':
    case 'temporarily_unavailable':
      return 'Ошибка службы SSO. Повторите попытку позже.'
    case 'invalid_request':
      return 'SSO отклонил запрос токена. Проверьте адрес oVirt и формат логина.'
  }
  if (/invalid (user )?credentials|authentication failed|verify your login information/i.test(description))
    return 'SSO отклонил учётные данные. Проверьте логин, профиль входа и пароль.'
  if (code === 'invalid_grant') return 'SSO отклонил вход по паролю. Проверьте логин, профиль входа и пароль.'
  if (code === 'access_denied')
    return 'SSO отказал в доступе. Уточните, разрешён ли вашей учётной записи вход через API.'
  if (status === 403) return 'Доступ к службе SSO запрещён. Уточните разрешения на вход через API.'
  return 'SSO не выдал токен. Проверьте логин, профиль, пароль и доступ к API.'
}

function signInError(status: number, reply: Data) {
  const http = status >= 400 ? ' (HTTP ' + status + ')' : ''
  return new ReplyError('Не удалось войти в oVirt через SSO' + http + '. ' + signInHint(status, reply))
}

function apiResource(path: string) {
  if (path === vmsPath) return 'списка виртуальных машин'
  return path.includes('/graphicsconsoles') ? 'консоли SPICE' : 'состояния виртуальной машины'
}

// Limit decompressed bytes, including chunked replies without a Content-Length.
async function readJson(response: Response, max: number, signal: AbortSignal): Promise<Data> {
  if (!response.body) throw new ReplyError(invalidReply)
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (Number(response.headers.get('content-length')) > max) throw new ReplyError(tooLarge)
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if ((size += value.byteLength) > max) throw new ReplyError(tooLarge)
      chunks.push(value)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (/^\s*<(?:!doctype html|html)/i.test(text)) throw new ReplyError(browserLogin)
    const result: unknown = JSON.parse(text)
    if (!object(result)) throw new ReplyError(invalidReply)
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export class OvirtClient {
  #base: string
  #username: string
  #password: string
  #request: typeof fetch
  #token?: string

  constructor(address: string, username: string, password: string, request: typeof fetch = fetch) {
    this.#base = normalizeAddress(address) + '/ovirt-engine'
    this.#username = username.trim()
    this.#password = password
    this.#request = request
    if (!this.#username || !this.#password) throw Error('Укажите логин и пароль oVirt.')
  }

  async #send(path: string, init: RequestInit, max: number, abort?: AbortSignal): Promise<Data | null> {
    const timeout = AbortSignal.timeout(15000)
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout
    try {
      signal.throwIfAborted()
      const response = await this.#request(this.#base + path, {
        ...init,
        signal,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
      })
      const status = response.status
      if (!response.redirected && !signal.aborted) {
        if (path === tokenPath && [400, 401, 403].includes(status)) {
          // A proxy can replace the JSON with an empty body or a plain error.
          const details = await readJson(response, max, signal).catch(() => ({}))
          throw signInError(status, details)
        }
        if (response.ok) return await readJson(response, max, signal)
      }
      void response.body?.cancel().catch(() => {})
      signal.throwIfAborted()
      if (response.redirected || (status >= 300 && status < 400)) throw new ReplyError(browserLogin)
      if (status === 401) return null
      if (status === 403)
        throw new ReplyError('Недостаточно прав для запроса ' + apiResource(path) + ' (HTTP 403).')
      if (status === 404) throw new ReplyError('Не найден API oVirt, виртуальная машина или её консоль.')
      if (status === 409) throw new ReplyError('Консоль сейчас недоступна. Обновите состояние машины.')
      throw new ReplyError('Ошибка oVirt (HTTP ' + status + ').')
    } catch (e) {
      if (abort?.aborted) throw Error(cancelled)
      if (timeout.aborted) throw Error('Время ожидания ответа oVirt истекло.')
      if (e instanceof ReplyError) throw e
      if (e instanceof SyntaxError) throw Error(invalidReply)
      if (e instanceof UntrustedPeer) throw e
      if (e instanceof Error) {
        switch (e.message) {
          case 'net::ERR_CERT_AUTHORITY_INVALID':
            throw new UntrustedPeer()
          case 'net::ERR_CERT_COMMON_NAME_INVALID':
            throw Error('Имя сервера не совпадает с сертификатом. Проверьте адрес oVirt.')
          case 'net::ERR_CERT_DATE_INVALID':
            throw Error(
              'Срок действия сертификата сервера не подходит. Проверьте системную дату и сертификат oVirt.',
            )
          case 'net::ERR_NAME_NOT_RESOLVED':
            throw Error(
              'Не удалось найти сервер oVirt. Проверьте адрес, DNS и подключение к корпоративной сети.',
            )
          case 'net::ERR_CONNECTION_REFUSED':
            throw Error('Сервер отклонил соединение. Проверьте адрес и порт HTTPS.')
        }
      }
      // Electron rejects a manual redirect. Never expose the raw error, URL,
      // failed JSON, authorization header, ticket or error body to the renderer.
      if (e instanceof Error && /redirect/i.test(e.message)) throw Error(browserLogin)
      throw Error('Не удалось связаться с oVirt. Проверьте адрес, сеть и сертификат сервера.')
    }
  }

  async #login(signal?: AbortSignal) {
    const result = await this.#send(
      tokenPath,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password',
          scope: 'ovirt-app-api',
          username: this.#username,
          password: this.#password,
        }).toString(),
      },
      64 * 1024,
      signal,
    )
    const token = result?.access_token
    if (
      !result ||
      result.error ||
      result.error_code ||
      result.error_description ||
      typeof token !== 'string' ||
      !/^[\x21-\x7e]+$/.test(token)
    )
      throw signInError(200, result ?? {})
    this.#token = token
    return token
  }

  async #api(suffix: string, max: number, signal?: AbortSignal, action = false) {
    const path = vmsPath + suffix
    // Only reissue a request after an explicit 401. Never replay a console
    // action after an ambiguous failure (timeout, lost connection, etc.).
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = this.#token ?? (await this.#login(signal))
      const result = await this.#send(
        path,
        {
          method: action ? 'POST' : 'GET',
          headers: {
            Accept: 'application/json',
            Version: '4',
            Filter: 'true',
            Authorization: 'Bearer ' + token,
            ...(action && { 'Content-Type': 'application/json' }),
          },
          body: action ? '{}' : undefined,
        },
        max,
        signal,
      )
      if (result) return result
      if (this.#token === token) this.#token = undefined
    }
    throw Error('API oVirt повторно отклонил токен SSO при запросе ' + apiResource(path) + ' (HTTP 401).')
  }

  async list(signal?: AbortSignal) {
    const data = await this.#api('', 16 * 1024 * 1024, signal)
    return collection(data, 'vm').map(({ id, name, status }) => {
      if (
        !isVmId(id) ||
        typeof name !== 'string' ||
        typeof status !== 'string' ||
        !/^[a-z_]{1,48}$/i.test(status)
      )
        throw Error(invalidReply)
      const title = name
        .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .trim()
        .slice(0, 256)
      return { id: id.toLowerCase(), name: title || id, status: status.toLowerCase() }
    })
  }

  async connectionFile(vmId: string, signal?: AbortSignal): Promise<string> {
    if (!isVmId(vmId)) throw Error('Некорректный идентификатор виртуальной машины.')
    const path = '/' + vmId
    const vm = await this.#api(path, MAX_VV, signal)
    if (!isVmId(vm.id) || vm.id.toLowerCase() !== vmId.toLowerCase()) throw Error(invalidReply)
    if (vm.status === 'down') throw Error('Виртуальная машина выключена.')
    if (vm.status !== 'up') throw Error('Виртуальная машина не готова к подключению.')
    const consoles = path + '/graphicsconsoles'
    const active = await this.#api(consoles + '?current=true', MAX_VV, signal)
    const spice = collection(active, 'graphics_console').find((c) => c.protocol === 'spice')
    if (!spice) throw Error('У этой виртуальной машины нет доступной консоли SPICE.')
    if (typeof spice.id !== 'string' || !/^[a-z\d_-]{1,128}$/i.test(spice.id)) throw Error(invalidReply)
    const action = consoles + '/' + spice.id + '/remoteviewerconnectionfile'
    const data = await this.#api(action, MAX_VV * 2, signal, true)
    const file = data.remote_viewer_connection_file
    if (typeof file !== 'string' || !file || Buffer.byteLength(file) > MAX_VV)
      throw Error('oVirt не вернул корректный файл подключения .vv.')
    return file
  }
}
