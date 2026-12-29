import fs from 'node:fs'
import { isAbsolute, join } from 'node:path'

function privateAccess(st: fs.Stats, mask: number) {
  return typeof process.getuid !== 'function' || (st.uid === process.getuid() && !(st.mode & mask))
}

type Folder = 'Buffer512' | 'Logs'
export function privateDirectory(parent: string, name: Folder, create: true): string
export function privateDirectory(parent: string, name: Folder, create?: boolean): string | null
export function privateDirectory(parent: string, name: Folder, create = false) {
  if (typeof parent !== 'string' || !isAbsolute(parent)) throw Error('Укажи папку данных приложения.')
  const dir = join(parent, name)
  for (const path of [parent, dir]) {
    if (create)
      try {
        fs.mkdirSync(path, { mode: 0o700 })
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
      }
    const st = fs.lstatSync(path, { throwIfNoEntry: false })
    if (!st && !create) return null
    if (!st?.isDirectory() || st.isSymbolicLink() || !privateAccess(st, path === dir ? 0o077 : 0o022))
      throw Error('Небезопасный каталог приложения.')
  }
  return dir
}

export function checkFile(st: fs.Stats, max: number) {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !privateAccess(st, 0o077) || st.size > max)
    throw Error('Недоступный файл приложения.')
}

export function privateFile(file: string, max: number) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (st) checkFile(st, max)
  return st
}

export function readPrivate(file: string, max: number) {
  const before = privateFile(file, max)
  if (!before) return null
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const st = fs.fstatSync(fd)
    checkFile(st, max)
    if (before.dev !== st.dev || before.ino !== st.ino) throw Error('Файл приложения был заменён.')
    const bytes = Buffer.alloc(st.size)
    for (let i = 0; i < bytes.length; ) {
      const n = fs.readSync(fd, bytes, i, bytes.length - i, i)
      if (!n) throw Error('Файл приложения был изменён.')
      i += n
    }
    if (fs.fstatSync(fd).size !== st.size) throw Error('Файл приложения был изменён.')
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}
