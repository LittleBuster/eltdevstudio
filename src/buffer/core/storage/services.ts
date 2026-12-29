import fs from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ErrorLogger } from '../../../diagnostics/api.ts'
import { createActivity, sessionDirectory, privateFile, readPrivate } from '../mcp/mcp-activity.ts'
import { createIndexMonitor } from '../mcp/index-monitor.ts'
import { maxMessageBytes } from '../transfer/text-capacity.ts'
import { validateSnapshot, type SnapshotFiles } from '../tools/project.ts'

type Snapshot = { v: 1; created: number; files: SnapshotFiles }
type Spec<T> = { file: string; prefix: string; limit: number; check(value: unknown): T }
type Storage = Partial<
  Pick<
    Electron.SafeStorage,
    | 'isAsyncEncryptionAvailable'
    | 'encryptStringAsync'
    | 'decryptStringAsync'
    | 'isEncryptionAvailable'
    | 'encryptString'
    | 'decryptString'
  >
>
type Decoded = Electron.DecryptStringAsyncReturnValue & { isTemporarilyUnavailable?: boolean }

const project: Spec<Snapshot> = {
  file: 'project.b512',
  prefix: 'B512/project/1\n',
  limit: maxMessageBytes,
  check(value) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('v' in value) ||
      value.v !== 1 ||
      !('created' in value) ||
      typeof value.created !== 'number' ||
      !Number.isSafeInteger(value.created) ||
      value.created < 1 ||
      !('files' in value) ||
      Object.keys(value).length !== 3 ||
      !validateSnapshot(value.files)
    )
      throw Error()
    return { v: value.v, created: value.created, files: value.files }
  },
}
const token: Spec<string> = {
  file: 'github.b512',
  prefix: 'B512/github/1\n',
  limit: 512,
  check(value) {
    if (typeof value !== 'string' || !/^github_pat_[A-Za-z0-9_]{20,244}$/.test(value)) throw Error()
    return value
  },
}

function createServices(folder: string, safeStorage: Storage = {}, logError?: ErrorLogger) {
  if (!isAbsolute(folder)) throw Error('Укажи папку данных приложения.')
  function directory(create = false) {
    return sessionDirectory(folder, create)
  }
  // Electron 45 returns {result,shouldReEncrypt} from decryptStringAsync.
  // Never downgrade to the legacy API on a keychain failure.
  const asyncAPI = (['isAsyncEncryptionAvailable', 'encryptStringAsync', 'decryptStringAsync'] as const).some(
    (k) => typeof safeStorage?.[k] === 'function',
  )
  async function available() {
    const ok = asyncAPI ? await safeStorage.isAsyncEncryptionAvailable?.() : safeStorage.isEncryptionAvailable?.()
    if (ok !== true) throw Error()
  }

  function store<T>(spec: Spec<T>) {
    const diskLimit = spec.limit + 4096
    let pending: Promise<unknown> = Promise.resolve()
    function run<R>(action: () => Promise<R>, signal?: AbortSignal) {
      // Preserve invocation order when logout or cancellation races encryption.
      const result = pending.then(action).catch(() => {
        if (signal?.aborted) throw Error('Сохранение отменено.')
        throw Error('Не удалось открыть защищённое хранилище. Проверь доступ к связке ключей и папке приложения.')
      })
      pending = result.catch(() => {})
      return result
    }

    async function encrypt(plain: string) {
      const sealed = asyncAPI ? await safeStorage.encryptStringAsync?.(plain) : safeStorage.encryptString?.(plain)
      if (!Buffer.isBuffer(sealed) || !sealed.length || sealed.length > diskLimit || sealed.includes(plain))
        throw Error()
      return sealed
    }

    function commit(sealed: Buffer, previous?: Buffer) {
      // Recheck the directory after awaiting safeStorage. Never restore a file
      // deleted or replaced by another process during key rotation.
      const dir = directory(!previous)
      if (!dir) return
      const file = join(dir, spec.file)
      if (previous && !readPrivate(file, diskLimit)?.equals(previous)) return
      privateFile(file, diskLimit)
      const tmp = join(dir, '.save-' + randomUUID())
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try {
        try {
          fs.writeFileSync(fd, sealed)
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        fs.renameSync(tmp, file)
      } finally {
        try {
          fs.unlinkSync(tmp)
        } catch {}
      }
    }

    return {
      exists: () => {
        const dir = directory()
        return !!(dir && privateFile(join(dir, spec.file), diskLimit))
      },
      save: (value: T, signal?: AbortSignal) =>
        run(async () => {
          signal?.throwIfAborted()
          spec.check(value)
          const data = JSON.stringify(value)
          if (Buffer.byteLength(data) > spec.limit) throw Error()
          await available()
          const sealed = await encrypt(spec.prefix + data)
          signal?.throwIfAborted()
          commit(sealed)
        }, signal),
      load: () =>
        run(async () => {
          const dir = directory()
          const bytes = dir && readPrivate(join(dir, spec.file), diskLimit)
          if (!bytes) return null
          if (!bytes.length) throw Error()
          await available()
          const decoded: Decoded | undefined = asyncAPI
            ? await safeStorage.decryptStringAsync?.(bytes)
            : safeStorage.decryptString && { result: safeStorage.decryptString(bytes), shouldReEncrypt: false }
          const plain = decoded?.result
          if (
            !decoded ||
            decoded.isTemporarilyUnavailable ||
            typeof plain !== 'string' ||
            !plain.startsWith(spec.prefix)
          )
            throw Error()
          const data = plain.slice(spec.prefix.length)
          if (Buffer.byteLength(data) > spec.limit) throw Error()
          const value = spec.check(JSON.parse(data))
          if (decoded.shouldReEncrypt) commit(await encrypt(plain), bytes)
          return value
        }),
      forget: () =>
        run(async () => {
          const dir = directory()
          const file = dir && join(dir, spec.file)
          if (!file) return
          if (privateFile(file, Number.MAX_SAFE_INTEGER)) fs.unlinkSync(file)
        }),
    }
  }
  const credentials = store(token)
  const common = {
    hasToken: credentials.exists,
    loadToken: credentials.load,
    saveToken: credentials.save,
    forgetToken: credentials.forget,
    viewer: async () => 'unknown',
  }
  const activity = createActivity(folder, logError)
  const indexMonitor = createIndexMonitor(folder)
  function entries() {
    try {
      return activity.history().sort((a, b) => a.start - b.start)
    } catch {
      return activity.list()
    }
  }
  return { ...common, activity, indexMonitor, entries, clearLog: activity.clear, vault: store(project) }
}

export { createServices }
