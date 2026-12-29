import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type { Firmware } from '../validator-api.ts'
import type { TftpFolder } from '../tftp/files.ts'
import { ValidatorError, type ValidatorClient } from './client.ts'

type Source = Pick<ValidatorClient, 'download'>

// Keep a flat TFTP namespace. A new approved version can have exactly the
// same name as a firmware already served or being uploaded by a device.
export function filename(file: Firmware) {
  return file.filename.split('/').at(-1)!
}

// The native dialog confirms replacement. If the selection changes while
// queued, awaiting TLS approval or downloading, ask for a new selection.
async function version(path: string) {
  const stat = await lstat(path, { bigint: true }).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!stat) return
  if (!stat.isFile()) throw new ValidatorError('Выберите обычный файл для сохранения.')
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':')
}

export async function localDestination(path: string) {
  if (!isAbsolute(path)) throw new ValidatorError('Выберите файл для сохранения.')
  return { path, name: basename(path), previous: await version(path) }
}
export type LocalDestination = Awaited<ReturnType<typeof localDestination>>

async function localWriter({ path, name, previous }: LocalDestination, signal: AbortSignal) {
  const temp = join(dirname(path), '.spicebridge-' + randomUUID() + '.part')
  const handle = await open(temp, 'wx', 0o600)
  let published = false
  const target = {
    write: (chunk: Buffer) => handle.writeFile(chunk),
    async finish() {
      await handle.sync()
      await handle.close()
      if (await version(path) !== previous)
        throw new ValidatorError('Файл в выбранной папке изменился. Выберите место сохранения заново.')
      signal.throwIfAborted()
      await rename(temp, path)
      published = true
    },
    async discard() {
      if (published) return
      await handle.close().catch(() => {})
      await unlink(temp).catch(() => {})
    },
  }
  return { target, name }
}

async function reserve(folder: TftpFolder, file: Firmware, signal: AbortSignal, replace: boolean) {
  const base = filename(file)
  if (replace) return { target: await folder.replace(base, file.size, signal), name: base }
  const extension = extname(base)
  const stem = base.slice(0, base.length - extension.length)
  for (let n = 0; n < 100; n++) {
    signal.throwIfAborted()
    const suffix = n === 0 ? '' : '-' + file.id + (n === 1 ? '' : '-' + n)
    const name = stem + suffix + extension
    try {
      const target = await folder.open({ name, direction: 'write', size: file.size, signal }, true)
      return { target, name }
    } catch (error) {
      if ((error as { code?: number }).code !== 6) throw error
    }
  }
  throw new ValidatorError('Не удалось подобрать свободное имя в папке TFTP.')
}

export async function download(client: Source, destination: TftpFolder | LocalDestination, file: Firmware, signal: AbortSignal,
  progress: (name: string, bytes: number) => void, replace = false) {
  const { target, name } = 'open' in destination
    ? await reserve(destination, file, signal, replace)
    : await localWriter(destination, signal)
  try {
    signal.throwIfAborted()
    progress(name, 0)
    // Only a plain 32-digit ETag is documented as an MD5 checksum. Multipart
    // object tags use a different format. Exact length is always required.
    const hash = /^[\da-f]{32}$/i.test(file.etag) ? createHash('md5') : undefined
    const chunks = await client.download(file, signal)
    let bytes = 0
    for await (const chunk of chunks) {
      signal.throwIfAborted()
      await target.write!(chunk)
      hash?.update(chunk)
      bytes += chunk.length
      progress(name, bytes)
    }
    signal.throwIfAborted()
    if (bytes !== file.size) throw new ValidatorError('Размер файла не совпадает с указанным в каталоге.')
    if (hash && hash.digest('hex') !== file.etag.toLowerCase())
      throw new ValidatorError('Контрольная сумма файла не совпала. Повторите скачивание.')
    await target.finish()
  } finally {
    await target.discard()
  }
}
