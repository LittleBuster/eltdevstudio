import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { lstat, open, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type { Attachment } from 'postal-mime'
import type { InboxAttachment } from '../mail-api.ts'
import { MailError } from './transport.ts'

export type ReceivedFile = { info: InboxAttachment; content: Buffer }
export type FileActions = {
  chooseSave(name: string): Promise<string | undefined>
  preview(path: string, name: string): Promise<void>
}

// Never hand an arbitrary mail attachment (e.g. a script or OS shortcut) to
// the system shell. Other file types can still be saved using the native picker.
const viewable = new Set([
  '.pdf', '.txt', '.log', '.md', '.csv', '.tsv', '.rtf', '.json', '.xml',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
  '.mp3', '.wav', '.m4a', '.mp4', '.mov', '.webm',
])
const extensions = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/gif', '.gif'], ['image/webp', '.webp'],
  ['application/pdf', '.pdf'], ['text/plain', '.txt'], ['text/csv', '.csv'],
])

// Sender-supplied names are suggestions, never paths. Keep the final suffix
// visible even when the name contains many multi-byte characters.
function suggestedName(file: Attachment, index: number) {
  let name = (file.filename ?? '').slice(-2048).normalize('NFC').split(/[\\/]/).at(-1)!
    .replace(/[<>:"|?*\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, '_').replace(/^[. ]+|[. ]+$/g, '')
  if (!name) name = 'Вложение ' + (index + 1) + (extensions.get(file.mimeType) ?? '.bin')
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name
  if (Buffer.byteLength(name) <= 180) return name
  const suffix = /\.[a-z0-9]{1,16}$/i.exec(name)?.[0] ?? '.bin'
  let short = ''
  for (const char of name) {
    if (Buffer.byteLength(short + char + suffix) > 180) break
    short += char
  }
  return short + suffix
}

export function receiveFile(file: Attachment, index: number): ReceivedFile {
  const name = suggestedName(file, index)
  const data = file.content
  const content = typeof data === 'string' ? Buffer.from(data, file.encoding) :
    ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data)
  const canOpen = viewable.has(extname(name).toLowerCase())
  return { info: { id: randomUUID(), name, size: content.length, canOpen }, content }
}

async function version(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(e => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!stat) return
  if (!stat.isFile()) throw new MailError('Выберите обычный файл для сохранения.')
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':')
}

// Publish a complete file only. Never write through an existing link or
// truncate the original if the save is interrupted.
export async function saveAttachment(path: string, content: Buffer, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!isAbsolute(path) || (process.platform === 'win32' && basename(path).includes(':')))
    throw new MailError('Выберите файл для сохранения.')
  const previous = await version(path)
  const temp = join(dirname(path), '.mail-' + randomUUID() + '.part')
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(content, { signal })
    await handle.close()
    if (await version(path) !== previous)
      throw new MailError('Файл изменился. Выберите место сохранения заново.')
    signal.throwIfAborted()
    await rename(temp, path)
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
}

// A preview lives only for the current message. Each attachment gets its own
// directory, even if two parts have the same decoded filename.
export function attachmentPreviews() {
  const paths = new Map<string, string>()
  function clear() {
    for (const path of paths.values()) {
      try { rmSync(dirname(path), { recursive: true, force: true }) } catch {}
    }
    paths.clear()
  }
  async function show({ info, content }: ReceivedFile, preview: FileActions['preview'], signal: AbortSignal) {
    if (!info.canOpen) throw new MailError('Для этого типа файла выберите «Сохранить».')
    signal.throwIfAborted()
    let path = paths.get(info.id)
    if (!path) {
      const dir = mkdtempSync(join(tmpdir(), 'eds-mail-'))
      path = join(dir, info.name)
      try {
        await writeFile(path, content, { signal, mode: 0o600, flag: 'wx' })
        signal.throwIfAborted()
        paths.set(info.id, path)
      } catch (error) {
        try { rmSync(dir, { recursive: true, force: true }) } catch {}
        throw error
      }
    }
    await preview(path, info.name)
  }
  return { show, clear }
}
