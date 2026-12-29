import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, open, opendir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute, join, parse, resolve } from 'node:path'

type Request = { name: string; direction: 'read' | 'write'; size?: number; signal: AbortSignal }
type Entry = { name: string; size: number; modified: number }
export type TftpFile = {
  size?: number
  read?: (length: number, fromStart?: boolean) => Promise<Buffer>
  write?: (chunk: Buffer) => Promise<void>
  finish: () => Promise<void>
  discard: () => Promise<void>
}
export type TftpFolder = {
  path: string
  identity: string
  list: () => Promise<{ files: Entry[]; truncated: boolean }>
  open: (request: Request, allowWrite: boolean) => Promise<TftpFile>
  replace: (name: string, size: number, signal: AbortSignal) => Promise<TftpFile>
}

const maxUpload = 4 * 1024 ** 3
const maxEntries = 2000
const readAhead = 64 * 1024
// Darwin's O_NOFOLLOW_ANY (sys/fcntl.h) also checks the parent components.
// The two flags are mutually exclusive on macOS.
const windows = process.platform === 'win32'
const noFollow = process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)
const fileOrder = new Intl.Collator('ru', { numeric: true })
const info = (path: string) => lstat(path, { bigint: true })
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const regular = (s: BigIntStats) => s.isFile() && s.nlink === 1n && s.size <= Number.MAX_SAFE_INTEGER

// Errors can be returned to an unauthenticated client. Do not expose OS messages or paths.
class FileError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}
const denied = () => new FileError(2, 'Доступ к файлу запрещён.')
const unavailable = () => new FileError(2, 'Папка недоступна. Выберите её заново.')
const exists = () => new FileError(6, 'Такой файл уже существует.')
const tooLarge = () => new FileError(3, 'Максимальный размер файла — 4 ГиБ.')

function failure(error: unknown) {
  if (error instanceof FileError) return error
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'ENOENT':
      return new FileError(1, 'Файл не найден.')
    case 'EEXIST':
      return exists()
    case 'ENOTSUP':
    case 'EOPNOTSUPP':
      return new FileError(2, 'Файловая система не поддерживает эту операцию. Выберите другую папку.')
    case 'EDQUOT':
    case 'ENOSPC':
    case 'EFBIG':
      return new FileError(3, 'Недостаточно места для записи файла.')
    default:
      return denied()
  }
}

// Win32 strips trailing dots/spaces and interprets even e.g. NUL.bin as a device.
function unsafeComponent(name: string) {
  return (
    /[<>:"|?*]|[ .]$|\.asar$/i.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)
  )
}

// No UNC shares, device namespace, drive-relative paths or virtual archive parents.
function unsafeFolder(path: string) {
  if (!isAbsolute(path) || path === parse(path).root) return true
  if (windows) return !/^[a-z]:[\\/]/i.test(path) || path.slice(3).split(/[\\/]/).some(unsafeComponent)
  return /\.asar(\/|$)/i.test(path) || path.split('/').includes('..')
}

// Only direct children, with the same names permitted for listing, GET and PUT.
function validName(name: string) {
  return (
    typeof name === 'string' &&
    !!name.trim() &&
    Buffer.byteLength(name) <= 255 &&
    !name.startsWith('.') &&
    !/[\\/:\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\ufffd]/u.test(name) &&
    !unsafeComponent(name)
  )
}

export async function openFolder(path: string): Promise<TftpFolder> {
  let root: string, directory: BigIntStats
  try {
    if (unsafeFolder(path)) throw unavailable()
    path = resolve(path)
    directory = await info(path)
    if (!directory.isDirectory()) throw unavailable()
    root = await realpath(path)
    if (unsafeFolder(root) || !same(directory, await info(root))) throw unavailable()
  } catch {
    throw unavailable()
  }
  const pending = new Set<string>()
  async function checkRoot() {
    try {
      if (!same(directory, await info(root)) || (await realpath(path)) !== root) throw unavailable()
    } catch {
      throw unavailable()
    }
  }

  async function list() {
    await checkRoot()
    const files: Entry[] = []
    let truncated = false
    try {
      for await (const entry of await opendir(root)) {
        const name = entry.name
        if (!entry.isFile() || !validName(name)) continue
        const stat = await info(join(root, name)).catch(() => undefined)
        if (!stat || !regular(stat)) continue
        if (files.length === maxEntries) {
          truncated = true
          break
        }
        files.push({ name, size: Number(stat.size), modified: Number(stat.mtimeMs) })
      }
    } catch {
      throw unavailable()
    }
    await checkRoot()
    files.sort((a, b) => fileOrder.compare(a.name, b.name))
    return { files, truncated }
  }

  async function transfer(
    { name, direction, size, signal }: Request,
    writes: 'disabled' | 'create' | 'replace',
  ): Promise<TftpFile> {
    const writing = direction === 'write'
    if (!validName(name) || (writing ? writes === 'disabled' : direction !== 'read')) throw denied()
    if (writing && size != null && (!Number.isSafeInteger(size) || size < 0 || size > maxUpload))
      throw tooLarge()
    const target = join(root, name)
    const key = name.normalize('NFC').toLowerCase()
    const temp = writing ? join(root, '.tftp-' + randomUUID() + '.part') : undefined
    if (writing && pending.has(key)) throw exists()
    if (writing) pending.add(key)
    let file: FileHandle | undefined, identity: BigIntStats | undefined, closing: Promise<void> | undefined
    let previous: BigIntStats | undefined
    let offset = 0

    async function checkTarget(stat: BigIntStats) {
      if (!regular(stat)) throw denied()
      // An 8.3 alias must not expose a dotfile, temporary upload or *.asar.
      if (windows && basename(await realpath(target)).toLowerCase() !== name.toLowerCase()) throw denied()
    }
    function checkActive() {
      if (signal.aborted || closing) throw new FileError(0, 'Передача отменена.')
    }
    const cancel = () => void discard()
    async function cleanup() {
      signal.removeEventListener('abort', cancel)
      try {
        await file?.close()
        if (temp && identity) {
          await checkRoot()
          if (same(identity, await info(temp))) await unlink(temp)
        }
      } catch {
        // Never follow a replaced root or delete someone else's file during cleanup.
      } finally {
        if (writing) pending.delete(key)
      }
    }
    function discard() {
      return (closing ??= cleanup())
    }
    try {
      checkActive()
      await checkRoot()
      if (temp) {
        previous = await info(target).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (previous) {
          if (writes !== 'replace') throw exists()
          await checkTarget(previous)
        }
        file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600)
        identity = await file.stat({ bigint: true })
      } else {
        const before = await info(target)
        await checkTarget(before)
        file = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow)
        identity = await file.stat({ bigint: true })
        if (!regular(identity) || !same(before, identity)) throw denied()
        size = Number(identity.size)
      }
      await checkRoot()
      checkActive()
      signal.addEventListener('abort', cancel, { once: true })
    } catch (error) {
      await discard()
      throw failure(error)
    }

    const handle = file
    const original = identity
    let page: Buffer | undefined
    let pageStart = 0
    async function read(length: number, fromStart = false) {
      checkActive()
      if (!Number.isInteger(length) || length < 1 || length > 65464) throw denied()
      // Reuse the open file and cached page if the first RRQ is renegotiated.
      if (fromStart) offset = 0
      const remaining = size! - offset
      if (!remaining) return Buffer.alloc(0)
      const count = Math.min(length, remaining)
      try {
        if (!page || offset < pageStart || offset + count > pageStart + page.length) {
          // Read whole blocks together without reusing memory held by earlier packets.
          const capacity = Math.floor(readAhead / length) * length
          const data = Buffer.allocUnsafe(Math.min(capacity, remaining))
          // A short TFTP block signals EOF. Do not mistake a partial OS read for EOF.
          for (let n = 0; n < data.length; ) {
            const { bytesRead } = await handle.read(data, n, data.length - n, offset + n)
            checkActive()
            if (!bytesRead) throw new FileError(0, 'Файл изменился во время передачи.')
            n += bytesRead
          }
          page = data
          pageStart = offset
        }
        // A local edit or truncation may have invalidated cached data.
        if (offset > 0 && count === remaining) {
          const current = await handle.stat({ bigint: true })
          checkActive()
          if (current.size !== original.size || current.mtimeNs !== original.mtimeNs)
            throw new FileError(0, 'Файл изменился во время передачи.')
        }
        const start = offset - pageStart
        offset += count
        return page.subarray(start, start + count)
      } catch (error) {
        throw failure(error)
      }
    }
    async function write(chunk: Buffer) {
      checkActive()
      if (offset + chunk.length > maxUpload) throw tooLarge()
      if (size != null && offset + chunk.length > size) throw new FileError(3, 'Превышен заявленный размер.')
      try {
        for (let n = 0; n < chunk.length; ) {
          const { bytesWritten } = await handle.write(chunk, n, chunk.length - n, offset + n)
          checkActive()
          if (!bytesWritten) throw new FileError(3, 'Не удалось записать файл.')
          n += bytesWritten
        }
        offset += chunk.length
      } catch (error) {
        throw failure(error)
      }
    }
    async function finish() {
      try {
        checkActive()
        if (size != null && size !== offset) throw new FileError(0, 'Размер файла не совпадает с заявленным.')
        if (temp) {
          await handle.sync()
          await checkRoot()
          const current = await info(temp)
          if (!regular(current) || !same(original, current) || current.size !== BigInt(offset)) throw denied()
          if (previous) {
            // Only a monitored import can replace a file. Leave concurrent local edits intact.
            const latest = await info(target)
            if (!regular(latest) || !same(previous, latest) || previous.ctimeNs !== latest.ctimeNs ||
                previous.mtimeNs !== latest.mtimeNs || previous.size !== latest.size)
              throw new FileError(6, 'Файл в папке TFTP изменился во время загрузки.')
            checkActive()
            await rename(temp, target)
          } else {
            // Unlike rename, link atomically fails if the destination appeared during the transfer.
            checkActive()
            await link(temp, target)
          }
        }
      } catch (error) {
        throw failure(error)
      } finally {
        await discard()
      }
    }
    return { size, ...(writing ? { write } : { read }), finish, discard }
  }
  return {
    path,
    identity: directory.dev + ':' + directory.ino + ':' + directory.birthtimeNs,
    list,
    open: (request, allowWrite) => transfer(request, allowWrite === true ? 'create' : 'disabled'),
    replace: (name, size, signal) => transfer({ name, direction: 'write', size, signal }, 'replace'),
  }
}
