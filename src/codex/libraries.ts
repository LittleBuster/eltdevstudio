import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { ChatLibrary } from '../codex-api.ts'
import { preferences } from './preferences.ts'

const container = 'Eltex Developer Studio Chats'
const legacyContainer = 'SpiceBridge512 Chats'
export type LibrarySelection = ChatLibrary & { legacy?: boolean }
const libraryFolder = (location: LibrarySelection) =>
  join(location.path, location.legacy ? legacyContainer : container)
const isContainer = (name: string) => name === container || name === legacyContainer
const windows = process.platform === 'win32'
const info = (file: string) => lstatSync(file, { throwIfNoEntry: false })
const invalid = () =>
  Error('Папка чатов недоступна. Проверьте подключение диска и права или выберите другую папку.')

function checkDirectory(dir: string) {
  if (!info(dir)?.isDirectory()) throw invalid()
  accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK)
}

// Only transcripts and project labels belong on the selected volume. Keep the
// CLI executable, account, configuration, working directory and SQLite local.
export function chatLibraries(root: string, choose: () => Promise<string | undefined>) {
  const local = join(root, 'Chat')
  const config = join(local, '.codex')
  const sessions = join(config, 'sessions')
  const original = join(config, 'sessions.spicebridge-local')
  const standard: ChatLibrary = { path: local, custom: false }
  let current: LibrarySelection = standard
  let index: string | undefined

  function readLocation(): LibrarySelection {
    if (!info(sessions)?.isSymbolicLink()) return standard
    const target = readlinkSync(sessions)
    const name = basename(dirname(target))
    if (!isAbsolute(target) || basename(target) !== 'sessions' || !isContainer(name))
      throw Error('В профиле Codex уже есть сторонняя ссылка на папку чатов.')
    return { path: dirname(dirname(target)), custom: true, legacy: name === legacyContainer }
  }

  function verify(location: LibrarySelection, create = false) {
    if (!location.custom) return
    const path = location.path
    if (!isAbsolute(path) || /\.asar([/\\]|$)/i.test(path) || realpathSync(path) !== path) throw invalid()
    checkDirectory(path)
    const profile = realpathSync(root)
    if (path === profile || path.startsWith(profile + sep))
      throw Error('Для возврата к локальным чатам выберите стандартную папку.')
    const data = libraryFolder(location)
    const records = join(data, 'sessions')
    const marker = join(data, 'library.id')
    if (create && !info(data)) {
      mkdirSync(data, { mode: 0o700 })
      mkdirSync(records, { mode: 0o700 })
      writeFileSync(marker, randomUUID(), { flag: 'wx', mode: 0o600 })
    }
    checkDirectory(data)
    checkDirectory(records)
    const file = info(marker)
    if (!file?.isFile() || file.size !== 36) throw invalid()
    const id = readFileSync(marker, 'utf8')
    if (!/^[\da-f-]{36}$/.test(id)) throw invalid()
    // Keep old cache keys. A copy beside the original can have the same
    // library.id and thread ids, but needs a separate index and last chat.
    const key = createHash('sha256')
      .update(JSON.stringify(location.legacy ? [path, id] : [path, container, id]))
      .digest('hex')
    const parent = join(local, 'indexes')
    if (!info(parent)) mkdirSync(parent, { mode: 0o700 })
    checkDirectory(parent)
    const cache = join(parent, key)
    if (!info(cache)) mkdirSync(cache, { mode: 0o700 })
    checkDirectory(cache)
    return cache
  }

  // The sessions link itself records the selection. Only change it after the
  // old CLI has exited. The default directory stays on the same volume, with
  // rename recovery if the app quit between parking it and installing a link.
  function activate(next: LibrarySelection) {
    const active = info(sessions)
    const parked = info(original)
    if (parked && !parked.isDirectory()) throw invalid()
    if (active && !active.isSymbolicLink() && (!active.isDirectory() || parked)) throw invalid()
    if (!next.custom) {
      if (active?.isSymbolicLink()) unlinkSync(sessions)
      if (parked) renameSync(original, sessions)
      return
    }
    const target = join(libraryFolder(next), 'sessions')
    if (active?.isSymbolicLink() && readlinkSync(sessions) === target) return
    const temp = join(config, '.select-' + randomUUID())
    // Directory junctions work without Developer Mode on Windows. Windows
    // cannot atomically rename a directory junction over an existing one.
    const previousLink = windows && active?.isSymbolicLink() ? readlinkSync(sessions) : undefined
    symlinkSync(target, temp, windows ? 'junction' : 'dir')
    try {
      if (active?.isDirectory()) renameSync(sessions, original)
      if (previousLink) unlinkSync(sessions)
      renameSync(temp, sessions)
    } catch (error) {
      if (!info(sessions)) {
        if (previousLink) symlinkSync(previousLink, sessions, 'junction')
        else if (info(original)) renameSync(original, sessions)
      }
      throw error
    } finally {
      if (info(temp)) unlinkSync(temp)
    }
  }

  return {
    get state() {
      const { legacy, ...view } = current
      return view
    },
    get projectRoot() {
      return current.custom ? libraryFolder(current) : root
    },
    get preferences() {
      return preferences(index ?? root)
    },
    get sqliteHome() {
      return index
    },
    async pick(reset: boolean): Promise<LibrarySelection | undefined> {
      if (reset) return current.custom ? standard : undefined
      const dir = await choose()
      if (!dir) return
      try {
        const path = realpathSync(resolve(dir))
        if (path === realpathSync(local)) return current.custom ? standard : undefined
        // A direct folder selection wins if both names exist. Reuse an
        // old library in place rather than moving its sessions or labels.
        const explicit = isContainer(basename(path)) && !!info(join(path, 'library.id'))
        const legacy = explicit
          ? basename(path) === legacyContainer
          : !info(join(path, container)) && !!info(join(path, legacyContainer))
        const next = { path: explicit ? dirname(path) : path, custom: true, legacy }
        if (!current.unavailable && current.custom && libraryFolder(current) === libraryFolder(next)) return
        verify(next, true)
        return next
      } catch {
        throw invalid()
      }
    },
    // profile() has already created and checked the private configuration tree.
    open(selection?: LibrarySelection) {
      try {
        const previous = readLocation()
        current = previous
        const next = selection ?? previous
        const cache = verify(next)
        activate(next)
        current = next
        index = cache
      } catch {
        current = { ...current, unavailable: true }
        throw invalid()
      }
    },
  }
}
