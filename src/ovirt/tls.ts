import { X509Certificate } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity, connect, type DetailedPeerCertificate, type PeerCertificate } from 'node:tls'

export type OvirtTrust = { fingerprint: string; ca: string; leaf: string }

export class UntrustedPeer extends Error {
  constructor() {
    super('Сертификат сервера oVirt изменился или не подтверждён.')
  }
}

const wrongName = 'Сертификат oVirt выдан для другого адреса.'
const wrongDate = 'Срок действия сертификата oVirt истёк или ещё не наступил.'
const invalid = 'Не удалось проверить цепочку сертификатов oVirt.'
const unavailable = 'Не удалось установить защищённое соединение с oVirt.'

function endpoint(address: string) {
  const url = URL.parse(address)
  if (url?.protocol !== 'https:' || url.origin !== address || url.port === '0')
    throw Error('Некорректный HTTPS-адрес oVirt.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return { host, port: Number(url.port || 443), servername: isIP(host) ? '' : host }
}

function failure(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return Error('Проверка соединения с oVirt прервана.')
  if (error instanceof UntrustedPeer) return error
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'CERT_HAS_EXPIRED':
    case 'CERT_NOT_YET_VALID':
      return Error(wrongDate)
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return Error(wrongName)
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_GET_ISSUER_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'CERT_UNTRUSTED':
      return new UntrustedPeer()
    default:
      return Error(unavailable)
  }
}

function describe(host: string, peer: DetailedPeerCertificate): OvirtTrust {
  if (checkServerIdentity(host, peer)) throw Error(wrongName)
  const now = Date.now()
  const leaf = new X509Certificate(peer.raw)
  let current = peer
  for (let depth = 0; depth < 16; depth++) {
    const cert = new X509Certificate(current.raw)
    if (!(cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime())) throw Error(wrongDate)
    if (cert.toString().length > 65536) throw Error(invalid)
    const issuer = current.issuerCertificate
    if (!issuer || issuer === current) {
      // A server omitting the root must supply a complete chain before we
      // can propose local trust. Do not silently promote a leaf to a CA.
      if (cert.subject !== cert.issuer || !cert.verify(cert.publicKey)) throw Error(invalid)
      return { fingerprint: leaf.fingerprint256, leaf: leaf.toString(), ca: cert.toString() }
    }
    current = issuer
  }
  throw Error(invalid)
}

function verified(host: string, { ca, fingerprint }: OvirtTrust) {
  return {
    ca,
    rejectUnauthorized: true,
    checkServerIdentity: (_server: string, peer: PeerCertificate) =>
      checkServerIdentity(host, peer) ??
      (peer.fingerprint256 === fingerprint ? undefined : new UntrustedPeer()),
  }
}

// The first connection only reads the certificate chain. No HTTP, credentials
// or other application bytes are sent in either diagnostic handshake.
export async function inspectPeer(address: string, signal: AbortSignal): Promise<OvirtTrust> {
  const target = endpoint(address)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  function handshake(trust?: OvirtTrust): Promise<OvirtTrust> {
    return new Promise((resolve, reject) => {
      if (deadline.aborted) return reject(failure(null, deadline))
      const options = trust ? verified(target.host, trust) : { rejectUnauthorized: false }
      let socket
      try {
        socket = connect({ ...target, ...options })
      } catch {
        return reject(Error(unavailable))
      }
      const stop = () => socket.destroy(failure(null, deadline))
      deadline.addEventListener('abort', stop, { once: true })
      socket.once('close', () => deadline.removeEventListener('abort', stop))
      socket.once('error', (e) => reject(failure(e, deadline)))
      socket.once('secureConnect', () => {
        try {
          if (trust && !socket.authorized) throw new UntrustedPeer()
          resolve(trust ?? describe(target.host, socket.getPeerCertificate(true)))
        } catch (e) {
          const message = e instanceof Error ? e.message : ''
          reject(Error(message === wrongDate || message === wrongName ? message : invalid))
        } finally {
          socket.destroy()
        }
      })
    })
  }
  const candidate = await handshake()
  return handshake(candidate)
}

function responseBody(response: IncomingMessage) {
  const chunks = response[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await chunks.next()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch {
        controller.error(Error(unavailable))
      }
    },
    cancel() {
      response.destroy()
    },
  })
}

// Deliberately only supports the GET and string POST requests in OvirtClient.
// Each call owns its TLS socket. No other profile can reuse a TLS session or
// inherit the private CA, and the leaf pin is checked on every new request.
export function trustedFetch(address: string, trust: OvirtTrust): typeof fetch {
  const { host, servername } = endpoint(address)
  const tls = verified(host, trust)
  return async (input, init: RequestInit = {}) => {
    const url = typeof input === 'string' || input instanceof URL ? URL.parse(String(input)) : null
    const { method = 'GET', body } = init
    if (
      !url ||
      url.origin !== address ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith('/ovirt-engine/') ||
      !((method === 'GET' && body == null) || (method === 'POST' && typeof body === 'string'))
    )
      throw Error('Недопустимый запрос к oVirt.')
    const headers: Record<string, string> = {}
    try {
      new Headers(init.headers).forEach((value, key) => {
        if (!['accept', 'authorization', 'content-type', 'filter', 'version'].includes(key)) throw Error()
        headers[key] = value
      })
    } catch {
      throw Error('Недопустимые заголовки запроса oVirt.')
    }
    const signal = init.signal ?? AbortSignal.timeout(15000)
    if (signal.aborted) throw failure(null, signal)
    return new Promise<Response>((resolve, reject) => {
      try {
        const req = request(url, { ...tls, servername, agent: false, signal, method, headers }, (res) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400) {
            res.destroy()
            return reject(Error('Redirect'))
          }
          try {
            const headers = new Headers()
            for (const key of ['content-length', 'content-type']) {
              const value = res.headers[key]
              if (typeof value === 'string') headers.set(key, value)
            }
            const body = status === 204 || status === 205 ? null : responseBody(res)
            if (!body) res.resume()
            resolve(new Response(body, { status, headers }))
          } catch {
            res.destroy()
            reject(Error(unavailable))
          }
        })
        req.on('error', (error) => reject(failure(error, signal)))
        req.end(body)
      } catch {
        reject(Error(unavailable))
      }
    })
  }
}
