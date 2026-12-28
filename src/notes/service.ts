import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { link, lstat, mkdir, open, opendir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix } from 'node:path'
import type { NoteDocument, NoteEntry, NoteLibrary, NotesCommand, NotesResult } from '../notes-api.ts'
import { readPrivate, writePrivate } from '../private-file.ts'

type Options = {
  settings: string
  choose(current?: string): Promise<string | undefined>
  trash(absolute: string): Promise<void>
}

class NotesError extends Error {}
const missing = () => new NotesError('Папка или заметка недоступна. Обновите список или выберите другую папку.')
const conflict = () => new NotesError('Заметка изменилась на диске. Сохраните копию или загрузите версию с диска.')
const exists = () => new NotesError('Такое имя уже занято. Выберите другое.')
const tooLarge = () => new NotesError('Размер заметки не должен превышать 8 МиБ.')
const limit = 8 * 1024 * 1024
const maxEntries = 10000
const tooMany = () => new NotesError('Слишком много заметок и подпапок. Выберите папку поменьше.')
const same = (a: Stats, b: Stats) => a.ino === b.ino && a.dev === b.dev
const regular = (s: Stats) => s.isFile() && s.nlink === 1
const version = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
// Darwin's O_NOFOLLOW_ANY also checks the parent components.
const noFollow = process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)

function valid(name: string, portable = process.platform === 'win32') {
  if (!name || /^\.|[\\/\p{Cc}\p{Cs}\p{Bidi_Control}\uFFFD]|\.asar$/iu.test(name)) return false
  return !portable || !(/[<>:"|?*]|[ .]$/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name))
}

function title(input: string, suffix: string) {
  const name = typeof input === 'string' ? input.trim() : ''
  if (!name || !valid(name + suffix, true) || Buffer.byteLength(name + suffix) > 255)
    throw new NotesError('Проверьте длину названия и уберите недопустимые символы.')
  return name + suffix
}

// Only paths from the last scan are accepted from the renderer. Recheck every
// ancestor because an editor or sync client can replace a directory by a link.
async function check(root: string, path: string, kind: NoteEntry['kind']) {
  if (await realpath(root) !== root) throw missing()
  let dir = root
  const parts = path ? path.split('/') : []
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    if (!(await lstat(dir)).isDirectory()) throw missing()
  }
  const stat = await lstat(join(root, path))
  if (kind === 'note' ? !regular(stat) : !stat.isDirectory()) throw missing()
  return stat
}

async function list(root: string, subtree = ''): Promise<NoteLibrary> {
  const entries: NoteEntry[] = []
  const dirs = [subtree]
  while (dirs.length) {
    const parent = dirs.pop()!
    await check(root, parent, 'folder')
    for await (const item of await opendir(join(root, parent))) {
      const path = posix.join(parent, item.name)
      const stat = valid(item.name) && (item.isDirectory() || (item.isFile() && /\.(?:md|txt)$/i.test(item.name)))
        ? await lstat(join(root, path)) : undefined
      if (!stat || !(stat.isDirectory() || regular(stat))) {
        if (subtree) throw new NotesError('Папка содержит другие файлы или ссылки. Переименуйте её в файловом менеджере.')
        continue
      }
      if (entries.length >= maxEntries) throw tooMany()
      if (stat.isDirectory()) dirs.push(path)
      entries.push({ path, kind: stat.isDirectory() ? 'folder' : 'note', modified: stat.mtimeMs })
    }
  }
  return { root, entries }
}

async function read(root: string, path: string) {
  const stat = await check(root, path, 'note')
  const handle = await open(join(root, path), constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat()
    if (!same(opened, stat) || !regular(opened)) throw missing()
    if (opened.size > limit) throw tooLarge()
    const data = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset)
      if (!bytesRead) throw conflict()
      offset += bytesRead
    }
    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(data)
      if (raw.includes('\0')) throw Error()
      const text = raw.replace(/\r\n?/g, '\n')
      const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? '\ufeff' : ''
      const newline = raw.match(/\r\n?|\n/)?.[0] ?? '\n'
      return { document: { path, text, version: version(data) }, stat: opened, bom, newline }
    } catch {
      throw new NotesError('Откройте текстовый файл в кодировке UTF-8.')
    }
  } finally {
    await handle.close()
  }
}

function content(text: string) {
  if (typeof text !== 'string' || /[\0\p{Cs}]/u.test(text)) throw new NotesError('Проверьте текст заметки.')
  if (Buffer.byteLength(text) > limit) throw tooLarge()
  return text.replace(/\r\n?/g, '\n')
}

async function save(root: string, doc: NoteDocument) {
  const { path } = doc
  const normalized = content(doc.text)
  const { document, stat, bom, newline } = await read(root, path)
  if (document.version !== doc.version) throw conflict()
  if (document.text === normalized) return document
  const data = Buffer.from(bom + normalized.replace(/\n/g, newline))
  if (data.length > limit) throw tooLarge()
  const file = join(root, path)
  const parent = posix.dirname(path) === '.' ? '' : posix.dirname(path)
  const temp = join(dirname(file), '.notes-' + randomUUID())
  const handle = await open(temp, 'wx', stat.mode & 0o777)
  let created: Stats | undefined
  try {
    try {
      created = await handle.stat()
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const latest = await check(root, path, 'note')
    if (!same(stat, latest) || latest.ctimeMs !== stat.ctimeMs || latest.mtimeMs !== stat.mtimeMs) throw conflict()
    if (!same(created, await lstat(temp))) throw missing()
    await rename(temp, file)
    return { path, text: normalized, version: version(data) }
  } catch (error) {
    try {
      await check(root, parent, 'folder')
      if (created && same(created, await lstat(temp))) await unlink(temp)
    } catch { /* Never follow a replaced parent or remove another writer's file. */ }
    throw error
  }
}

export function createNotes({ settings, choose, trash }: Options) {
  let library: NoteLibrary | undefined
  let saved: string | undefined
  try {
    const data = JSON.parse(readPrivate(settings, 65536))
    if (typeof data.root === 'string' && isAbsolute(data.root)) saved = data.root
  } catch { /* Missing or invalid settings leave the library unselected. */ }

  async function run(cmd: NotesCommand): Promise<NotesResult> {
    if (cmd.action === 'state' || cmd.action === 'choose') {
      const chosen = cmd.action === 'choose' ? await choose(saved) : saved
      if (!chosen) return {}
      if (!isAbsolute(chosen) || !(await lstat(chosen)).isDirectory()) throw missing()
      const root = await realpath(chosen)
      if (/\.asar([/\\]|$)/i.test(root) || (cmd.action === 'state' && root !== saved)) throw missing()
      const next = await list(root)
      if (cmd.action === 'choose') writePrivate(settings, JSON.stringify({ root }))
      saved = root
      library = next
      return { library }
    }
    if (!('root' in cmd) || !library || cmd.root !== library.root) throw missing()
    const { root, entries } = library
    async function folder(path: string) {
      if (path !== '' && !entries.some(e => e.path === path && e.kind === 'folder')) throw missing()
      await check(root, path, 'folder')
      return path
    }
    let path: string | undefined
    if (cmd.action === 'create') {
      if (cmd.kind !== 'note' && cmd.kind !== 'folder') throw missing()
      if (entries.length >= maxEntries) throw tooMany()
      path = posix.join(await folder(cmd.parent), title(cmd.name, cmd.kind === 'note' ? '.md' : ''))
      if (cmd.kind === 'folder') await mkdir(join(root, path), { mode: 0o700 })
      else await writeFile(join(root, path), content(cmd.text === undefined ? '' : cmd.text), { flag: 'wx', mode: 0o600 })
    } else {
      const entry = entries.find(e => e.path === cmd.path)
      if (!entry) throw missing()
      const note = entry.kind === 'note'
      if (cmd.action === 'read' && note) return { document: (await read(root, entry.path)).document }
      if (cmd.action === 'save' && note) return { document: await save(root, cmd) }
      const source = join(root, entry.path)
      const stat = await check(root, entry.path, entry.kind)
      if (cmd.action === 'remove') {
        if (!note && (await readdir(source)).length) throw new NotesError('Удалить можно только пустую папку.')
        await trash(source)
      } else if (cmd.action === 'rename' || (cmd.action === 'move' && note)) {
        path = cmd.action === 'move'
          ? posix.join(await folder(cmd.parent), posix.basename(entry.path))
          : posix.join(posix.dirname(entry.path), title(cmd.name, note ? posix.extname(entry.path) : ''))
        if (path !== entry.path) {
          const target = join(root, path)
          const dest = await lstat(target).catch(error => {
            if (error.code !== 'ENOENT') throw error
            return undefined
          })
          if (dest && !same(dest, stat)) throw exists()
          if (!note) await list(root, entry.path)
          if (!note || dest) await rename(source, target)
          else {
            // link() fails if another writer creates the destination concurrently.
            await link(source, target)
            try { await unlink(source) } catch (error) {
              const copied = await lstat(target)
              if (same(stat, copied) && copied.nlink > 1) await unlink(target)
              throw error
            }
          }
        }
      } else throw missing()
    }
    library = await list(root)
    // macOS may return a decomposed spelling for a newly created name.
    if (path && !library.entries.some(e => e.path === path)) {
      const normalized = path.normalize()
      path = library.entries.find(e => e.path.normalize() === normalized)?.path
    }
    return { library, path }
  }

  // Serialize saves with folder changes. Each queued edit must still match
  // its original root and on-disk revision when it reaches the filesystem.
  let pending = Promise.resolve()
  return {
    request(cmd: NotesCommand): Promise<NotesResult> {
      const result = pending.then(() => run(cmd)).catch(error => {
        if (error instanceof NotesError) throw error
        if (error?.code === 'EEXIST') throw exists()
        if (error?.code === 'ENOSPC') throw new NotesError('Недостаточно места для записи заметки.')
        throw missing()
      })
      pending = result.then(() => {}, () => {})
      return result
    },
  }
}
