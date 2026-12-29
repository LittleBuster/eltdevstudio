import { readPrivate, writePrivate } from '../shared/private-file.ts'
import { normalizeOrigin, ValidatorError } from './client.ts'
import type { MonitorSettings } from './monitor.ts'

export type Vault = Pick<Electron.SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>
export type Profile = { origin: string; key: string; pins: Record<string, string>; notifications?: boolean }

const maxBytes = 16 * 1024 * 1024
type Settings = { secret?: string; monitor?: MonitorSettings }

// The endpoint and any user-approved TLS pins must travel with the key. Editing
// a URL in the preferences must never redirect an existing secret to a new host.
export function profiles(file: string, storage: Vault) {
  // Keep the non-secret catalog in the same private, atomically replaced file.
  // A checkpoint never needs to decrypt the key or rewrite an older credential.
  let settings: Settings = {}
  function write(next: Settings) {
    const data = JSON.stringify(next)
    if (Buffer.byteLength(data) > maxBytes)
      throw new ValidatorError('Слишком много файлов для сохранения мониторинга. Уточните фильтр.')
    try {
      writePrivate(file, data)
      settings = next
    } catch {
      throw new ValidatorError('Не удалось записать настройки валидатора.')
    }
  }

  return {
    forget() { write({}) },
    get monitor() { return settings.monitor },
    saveMonitor(monitor?: MonitorSettings) {
      if (settings.secret && (monitor || settings.monitor)) write({ secret: settings.secret, monitor })
    },
    async save(profile: Profile, resetMonitor = false) {
      const plain = JSON.stringify({ ...profile, scope: 'validator/1' })
      let encrypted: Buffer
      try {
        if (!(await storage.isAsyncEncryptionAvailable())) return false
        encrypted = await storage.encryptStringAsync(plain)
        if (!Buffer.isBuffer(encrypted) || encrypted.length === 0 || encrypted.includes(plain)) throw Error()
      } catch {
        throw new ValidatorError('Системное хранилище не смогло защитить API-ключ.')
      }
      write({ secret: encrypted.toString('base64'), monitor: resetMonitor ? undefined : settings.monitor })
      return true
    },
    async load(): Promise<Profile | undefined> {
      try {
        const { secret, monitor } = JSON.parse(readPrivate(file, maxBytes))
        if (secret === undefined) return
        if (typeof secret !== 'string' || !(await storage.isAsyncEncryptionAvailable())) throw Error()
        const decrypted = await storage.decryptStringAsync(Buffer.from(secret, 'base64'))
        const { scope, origin, key, pins, notifications } = JSON.parse(decrypted.result)
        if (scope !== 'validator/1' || normalizeOrigin(origin) !== origin ||
          typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key) ||
          !pins || typeof pins !== 'object' || Array.isArray(pins)) throw Error()
        for (const [url, pin] of Object.entries(pins)) {
          if (normalizeOrigin(url) !== url || typeof pin !== 'string' || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(pin))
            throw Error()
        }
        settings = { secret, monitor }
        return { origin, key, pins, notifications: notifications === true }
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw new ValidatorError('Не удалось прочитать сохранённый ключ. Проверьте системное хранилище или введите ключ заново.')
      }
    },
  }
}
