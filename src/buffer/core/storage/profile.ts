import fs from 'node:fs'
import { join } from 'node:path'
import { sessionDirectory, privateFile, readPrivate } from '../mcp/mcp-activity.ts'
import { randomUUID } from 'node:crypto'
import type { Profile } from '../../api.ts'
import type { Store } from '../types.ts'

const ranges = {
  rtt: [1, 10000],
  p95: [1, 10000],
  interval: [1, 3000],
  retry: [100, 10000],
  rate: [1, 10000000],
  samples: [1, 100],
  measuredAt: [1, Number.MAX_SAFE_INTEGER],
} as const
const integer = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
function exact(obj: unknown, keys: string[]): obj is Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(obj))) return false
  return (
    Reflect.ownKeys(obj).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(obj, k)
      return d?.enumerable && Object.hasOwn(d, 'value')
    })
  )
}
const direction = (d: unknown) =>
  exact(d, ['atLeast', 'bytes', 'packet']) &&
  typeof d.atLeast === 'boolean' &&
  integer(d.bytes, 128, 65536) &&
  integer(d.packet, 112, Math.min(4096, d.bytes))
function validate(p: unknown): p is Profile {
  try {
    return (
      exact(p, ['up', 'down', ...Object.keys(ranges)]) &&
      direction(p.up) &&
      direction(p.down) &&
      Object.entries(ranges).every(([key, [min, max]]) => integer(p[key], min, max))
    )
  } catch {
    return false
  }
}

function makeStore(root: string): Store {
  function load() {
    const dir = sessionDirectory(root)
    const bytes = dir && readPrivate(join(dir, 'profile.json'), 4096)
    if (!bytes) return null
    let data: unknown
    try {
      data = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw Error('Файл профиля повреждён.')
    }
    if (!exact(data, ['version', 'profile']) || data.version !== 1 || !validate(data.profile))
      throw Error('Недопустимый формат профиля.')
    return data.profile
  }
  function save(profile: Profile) {
    if (!validate(profile)) throw Error('Некорректные параметры профиля.')
    const data = JSON.stringify({ version: 1, profile: structuredClone(profile) }) + '\n'
    const dir = sessionDirectory(root, true)
    const file = join(dir, 'profile.json')
    privateFile(file, 4096)
    const tmp = join(dir, '.profile-' + randomUUID())
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      try {
        fs.writeFileSync(fd, data)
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
  function clear() {
    const dir = sessionDirectory(root)
    const file = dir && join(dir, 'profile.json')
    if (file && privateFile(file, Number.MAX_SAFE_INTEGER)) fs.unlinkSync(file)
  }
  return { load, save, clear }
}
export { makeStore, validate }
