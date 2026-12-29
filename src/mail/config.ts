import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { InboxAccount, MailAccount } from './api.ts'
import { readPrivate, writePrivate } from '../shared/private-file.ts'
import { MailError, type SmtpProfile } from './transport.ts'

export type Vault = Pick<Electron.SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'> &
  Partial<Pick<Electron.SafeStorage, 'getSelectedStorageBackend'>>

export function validHeader(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
}

function domain(value: string) {
  if (!value || /[\s\\/:@?#%]/u.test(value)) return ''
  const ascii = domainToASCII(value)
  return ascii.length <= 253 && ascii.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? ascii : ''
}

// Only accept one plain address. Names, groups and additional recipients must
// never be inferred by a MIME parser from a header provided by the renderer.
export function mailbox(value: string) {
  const invalid = 'Проверьте адрес электронной почты. Укажите его без имени и угловых скобок.'
  if (!validHeader(value, 512)) throw new MailError(invalid)
  const [local, rawDomain, extra] = value.trim().split('@')
  const host = domain(rawDomain)
  if (extra !== undefined || !host || local.length > 64 || local.length + 1 + host.length > 254 ||
    !/^[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]+$/i.test(local) || /(^\.|\.\.|\.$)/.test(local)) throw new MailError(invalid)
  return local + '@' + host
}

export function sameServer(a: MailAccount, b: MailAccount) {
  return a.host === b.host && a.port === b.port && a.security === b.security
}

type Login = InboxAccount & { password: string; pin?: string }
type Protocol = 'SMTP' | 'IMAP'

export function credentials(protocol: Protocol, input: InboxAccount, password: string, previous?: Login): Login {
  if (!input || !validHeader(input.host, 512)) throw new MailError('Укажите имя сервера ' + protocol + '.')
  const raw = input.host.trim()
  const host = isIP(raw) ? raw : domain(raw)
  const { port } = input
  if (!host) throw new MailError('Введите имя сервера без протокола и порта.')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MailError('Порт должен быть от 1 до 65535.')
  if (!validHeader(input.login, 512) || !input.login.trim()) throw new MailError('Введите логин ' + protocol + '.')
  const login = input.login.trim()
  const prior = previous?.host === host && previous.port === port ? previous : undefined
  if (password === '' && prior?.login === login) password = prior.password
  if (!validHeader(password, 4096) || !password) throw new MailError('Введите пароль ' + protocol + '.')
  return { host, port, login, password, pin: prior?.pin }
}

export function profile(input: MailAccount, password: string, previous?: SmtpProfile): SmtpProfile {
  const security = input?.security
  if (security !== 'tls' && security !== 'starttls') throw new MailError('Выберите TLS или STARTTLS.')
  if (!validHeader(input.name, 256)) throw new MailError('Проверьте имя отправителя.')
  const auth = credentials('SMTP', input, password, previous?.security === security ? previous : undefined)
  return { ...auth, security, from: mailbox(input.from), name: input.name.trim() }
}

export function mailStore(file: string, storage: Vault) {
  return accountStore<SmtpProfile>(file, storage, 'SMTP', saved => ({
    ...profile(saved, saved.password), pin: saved.pin,
  }))
}

// Keep the password, endpoint and approved certificate in one sealed record.
// Check the protocol inside the ciphertext even when files are copied or renamed.
export function accountStore<T extends Login>(file: string, storage: Vault, protocol: Protocol, restore: (saved: T) => T) {
  const scope = protocol.toLowerCase() + '/1'
  const available = async () => await storage.isAsyncEncryptionAvailable() &&
    (process.platform !== 'linux' || storage.getSelectedStorageBackend?.() !== 'basic_text')
  function write(data: string) {
    try { writePrivate(file, data) }
    catch { throw new MailError('Не удалось записать настройки почты.') }
  }
  return {
    forget() { write('{}') },
    async save(account: T, signal: AbortSignal) {
      let encrypted: Buffer
      try {
        if (!await available()) return false
        const plain = JSON.stringify({ ...account, scope })
        encrypted = await storage.encryptStringAsync(plain)
        if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.includes(plain)) throw Error()
      } catch {
        throw new MailError('Не удалось защитить пароль ' + protocol + '. Проверьте системное хранилище.')
      }
      signal.throwIfAborted()
      write(JSON.stringify({ secret: encrypted.toString('base64') }))
      return true
    },
    async load(): Promise<T | undefined> {
      try {
        const data = JSON.parse(readPrivate(file, 256 * 1024))
        if (!Object.keys(data).length) return
        if (typeof data.secret !== 'string' || !await available()) throw Error()
        const decrypted = await storage.decryptStringAsync(Buffer.from(data.secret, 'base64'))
        const saved = JSON.parse(decrypted.result)
        if (saved.scope !== scope || (saved.pin !== undefined &&
          (typeof saved.pin !== 'string' || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(saved.pin)))) throw Error()
        return restore(saved)
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw new MailError('Не удалось открыть настройки ' + protocol + '. Проверьте системное хранилище или войдите заново.')
      }
    },
  }
}
