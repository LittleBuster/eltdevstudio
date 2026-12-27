import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { OvirtDraft, OvirtProfile } from '../ovirt-api.ts'
import { isVmId, normalizeAddress } from './client.ts'
import type { OvirtTrust } from './tls.ts'

type Vault = Pick<
  Electron.SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'
>
type Stored = Omit<OvirtProfile, 'saved' | 'fingerprint'> & { secret?: string; trust?: OvirtTrust }
type Prepared = OvirtDraft & { password: string }

const maxBytes = 4 * 1024 * 1024
const maxAuto = 16
const stale = 'Настройки сервера изменились. Повторите попытку.'

export function validateVmId(id: string) {
  if (!isVmId(id)) throw Error('Некорректный идентификатор виртуальной машины.')
  return id.toLowerCase()
}

function validText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)
  )
}

function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0')
}

function certificate(pem: string) {
  if (typeof pem !== 'string' || Buffer.byteLength(pem) > 64 * 1024) throw Error()
  const cert = new X509Certificate(pem)
  // The TLS client supplies a single canonical PEM. Parsing alone can ignore
  // additional certificates, private keys or arbitrary data after the first one.
  if (cert.toString() !== pem) throw Error()
  return cert
}

function checkedTrust(trust: OvirtTrust): OvirtTrust {
  try {
    const { fingerprint, leaf, ca } = trust
    if (
      Object.keys(trust).length !== 3 ||
      typeof fingerprint !== 'string' ||
      !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fingerprint) ||
      certificate(leaf).fingerprint256 !== fingerprint
    )
      throw Error()
    certificate(ca)
    return { fingerprint, leaf, ca }
  } catch {
    throw Error('Некорректный сертификат сервера oVirt.')
  }
}

// Keep existing system-trusted credentials readable. Changing either the pin
// or the trust anchor on disk must invalidate a saved password.
function passwordScope({ trust }: Stored) {
  if (!trust) return 'ovirt/1'
  return 'ovirt/2:' + trust.fingerprint + ':' + createHash('sha256').update(trust.ca).digest('hex')
}

function view({ id, name, address, username, autoConnect, secret, trust }: Stored): OvirtProfile {
  const result: OvirtProfile = { id, name, address, username, saved: !!secret, autoConnect: [...autoConnect] }
  if (trust) result.fingerprint = trust.fingerprint
  return result
}

function checkProfiles(rows: Stored[]) {
  if (!Array.isArray(rows)) throw Error()
  const ids = new Set<string>()
  let count = 0
  for (const row of rows) {
    const { id, address, username, name, secret, autoConnect, trust } = row
    if (
      !isVmId(id) ||
      id !== id.toLowerCase() ||
      ids.has(id) ||
      typeof address !== 'string' ||
      normalizeAddress(address) !== address ||
      !validText(username) ||
      !username ||
      username.trim() !== username ||
      !validText(name) ||
      !name ||
      name.trim() !== name ||
      !Array.isArray(autoConnect) ||
      autoConnect.some((vm) => validateVmId(vm) !== vm) ||
      new Set(autoConnect).size !== autoConnect.length ||
      Object.keys(row).length !== 5 + Number(secret !== undefined) + Number(trust !== undefined)
    )
      throw Error()
    if (trust !== undefined) checkedTrust(trust)
    if (secret !== undefined) {
      if (
        typeof secret !== 'string' ||
        !secret.length ||
        secret.length > 65536 ||
        Buffer.from(secret, 'base64').toString('base64') !== secret
      )
        throw Error()
    } else if (autoConnect.length) throw Error()
    ids.add(id)
    count += autoConnect.length
  }
  if (count > maxAuto) throw Error('Можно подключаться при запуске максимум к 16 виртуальным машинам.')
}

function read(file: string): Stored[] {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.size > maxBytes ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw Error()
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (data.version !== 1 || Object.keys(data).length !== 2) throw Error()
    checkProfiles(data.profiles)
    return data.profiles
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw Error('Не удалось прочитать настройки серверов oVirt. Проверьте файл и права доступа.')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Keep plaintext session passwords out of both the on-disk records and IPC responses.
export class OvirtProfiles {
  #file: string
  #vault: Vault
  #rows: Stored[]
  #session = new Map<string, string>()
  #prepared = new WeakMap<OvirtDraft, Stored>()

  constructor(file: string, storage: Vault) {
    this.#file = file
    this.#vault = storage
    this.#rows = read(file)
  }

  #find(id: string) {
    const row = this.#rows.find((p) => p.id === id)
    if (!row) throw Error('Сервер oVirt не найден.')
    return row
  }

  #checkCurrent(row?: Stored) {
    if (row && !this.#rows.includes(row)) throw Error(stale)
  }

  #commit(rows: Stored[]) {
    checkProfiles(rows)
    const data = JSON.stringify({ version: 1, profiles: rows })
    if (Buffer.byteLength(data) > maxBytes) throw Error('Список серверов oVirt слишком большой.')
    const temp = this.#file + '.' + randomUUID()
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temp, this.#file)
    } catch {
      try {
        unlinkSync(temp)
      } catch {}
      throw Error('Не удалось сохранить настройки серверов oVirt.')
    }
    this.#rows = rows
  }

  list() {
    return this.#rows.map(view)
  }

  get(id: string) {
    return view(this.#find(id))
  }

  trust(id: string): OvirtTrust | undefined {
    const { trust } = this.#find(id)
    return trust && { ...trust }
  }

  async #seal(row: Stored, password: string) {
    try {
      if (!(await this.#vault.isAsyncEncryptionAvailable())) throw Error()
      const plain = JSON.stringify([passwordScope(row), row.id, row.address, row.username, password])
      const bytes = await this.#vault.encryptStringAsync(plain)
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.includes(plain)) throw Error()
      return bytes.toString('base64')
    } catch {
      throw Error('Не удалось защитить пароль oVirt. Проверьте доступ к связке ключей macOS.')
    }
  }

  async password(id: string): Promise<string> {
    return this.#open(this.#find(id), true)
  }

  async #open(row: Stored, rotate: boolean) {
    const { id } = row
    if (!row.secret) {
      const value = this.#session.get(id)
      if (!value) throw Error('Введите пароль в настройках подключения к oVirt.')
      return value
    }
    let password: string, rotated: boolean
    try {
      if (!(await this.#vault.isAsyncEncryptionAvailable())) throw Error()
      const decoded = await this.#vault.decryptStringAsync(Buffer.from(row.secret, 'base64'))
      // Bind the password to its destination even if a local profile was edited outside the app.
      const data = JSON.parse(decoded.result)
      if (
        !Array.isArray(data) ||
        data.length !== 5 ||
        data[0] !== passwordScope(row) ||
        data[1] !== id ||
        data[2] !== row.address ||
        data[3] !== row.username ||
        !validPassword(data[4])
      )
        throw Error()
      password = data[4]
      rotated = decoded.shouldReEncrypt
    } catch {
      throw Error(
        'Не удалось прочитать пароль oVirt. Проверьте связку ключей macOS или введите пароль заново.',
      )
    }
    this.#checkCurrent(row)
    if (rotate && rotated) {
      const secret = await this.#seal(row, password)
      this.#checkCurrent(row)
      this.#commit(this.#rows.map((p) => (p === row ? { ...row, secret } : p)))
    }
    return password
  }

  async prepare(input: OvirtDraft): Promise<Prepared> {
    if (
      !input ||
      typeof input.remember !== 'boolean' ||
      !validText(input.name) ||
      typeof input.address !== 'string'
    )
      throw Error('Проверьте параметры сервера oVirt.')
    if (!validText(input.username) || !input.username.trim()) throw Error('Введите логин oVirt.')
    const address = normalizeAddress(input.address)
    const name = input.name.trim() || new URL(address).host
    if (!validText(name)) throw Error('Проверьте название сервера oVirt.')
    const username = input.username.trim()
    const { remember } = input
    const previous = input.id === undefined ? undefined : this.#find(input.id)
    let password = input.password
    if (
      (password === undefined || password === '') &&
      previous?.address === address &&
      previous.username === username
    ) {
      // Saving will already seal the password with the current key.
      password = await this.#open(previous, false)
      this.#checkCurrent(previous)
    }
    if (!validPassword(password)) throw Error('Введите пароль для этого сервера и логина.')
    const draft = Object.freeze({ id: previous?.id, address, name, username, password, remember })
    if (previous) this.#prepared.set(draft, previous)
    return draft
  }

  async save(input: OvirtDraft, signal?: AbortSignal, approved?: OvirtTrust): Promise<OvirtProfile> {
    signal?.throwIfAborted()
    const trust = approved === undefined ? undefined : checkedTrust(approved)
    this.#checkCurrent(this.#prepared.get(input))
    const draft = await this.prepare(input)
    const previous = this.#prepared.get(draft)
    signal?.throwIfAborted()
    this.#checkCurrent(previous)
    const { address, name, username, password, remember } = draft
    const id = previous?.id ?? randomUUID()
    const preserve = remember && previous?.address === address && previous.username === username
    const row: Stored = { id, address, name, username, autoConnect: preserve ? previous.autoConnect : [] }
    if (trust) row.trust = trust
    if (remember) row.secret = await this.#seal(row, password)
    // Login and Keychain can both outlive an edit or deletion in a different request.
    signal?.throwIfAborted()
    this.#checkCurrent(previous)
    this.#commit(previous ? this.#rows.map((p) => (p === previous ? row : p)) : [...this.#rows, row])
    if (remember) this.#session.delete(id)
    else this.#session.set(id, password)
    return view(row)
  }

  remove(id: string) {
    const row = this.#find(id)
    this.#commit(this.#rows.filter((p) => p !== row))
    this.#session.delete(id)
  }

  auto(id: string, vmId: string, enabled: boolean) {
    const row = this.#find(id)
    const vm = validateVmId(vmId)
    if (typeof enabled !== 'boolean') throw Error('Некорректный режим подключения.')
    if (enabled && !row.secret) throw Error('Для подключения при запуске сохраните пароль oVirt.')
    if (row.autoConnect.includes(vm) === enabled) return view(row)
    const autoConnect = enabled ? [...row.autoConnect, vm] : row.autoConnect.filter((v) => v !== vm)
    const next = { ...row, autoConnect }
    this.#commit(this.#rows.map((p) => (p === row ? next : p)))
    return view(next)
  }
}
