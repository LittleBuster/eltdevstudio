import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { privateFile, readPrivate } from '../shared/profile-files.ts'
import { parseSettings, type Settings } from './shared/settings.ts'
import type { Viewport } from './api.ts'

const limit = 16 * 1024
export function readSettings(path: string) {
  const value = readPrivate(path, limit)
  return parseSettings(value ? JSON.parse(value.toString('utf8')) : null)
}

// Chromium keeps the login in its own per-server profile. Never persist incoming objects as-is.
export function saveSettings(path: string, settings: Settings) {
  privateFile(path, limit)
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(parseSettings(settings)), { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* No partial file. */ }
    throw error
  }
}

// The guest must never cover the Studio tabs, even during a resize.
export function viewBounds(rect: Viewport | null, width: number, height: number): Viewport | null {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)) return null
  if (rect.y < 49 || rect.x < 0 || rect.width <= 0 || rect.height <= 0 || rect.x >= width || rect.y >= height)
    return null
  return {
    x: rect.x, y: rect.y,
    width: Math.min(rect.width, width - rect.x),
    height: Math.min(rect.height, height - rect.y),
  }
}
