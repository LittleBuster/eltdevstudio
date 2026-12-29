import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const legacyName = 'SpiceBridge512'

// Keep the GUI and the Windows stdio entry on the same profile. Do not copy
// databases, credentials or chat archives, or merge two existing profiles.
export function profileDirectory(appData: string, productName: string) {
  const current = join(appData, productName)
  const legacy = join(appData, legacyName)
  if (!lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return current
  const info = lstatSync(current, { throwIfNoEntry: false })
  if (!info) return legacy
  // Electron may create an empty default directory before the entry point
  // runs. Only a populated new profile should supersede the existing one.
  const metadata = new Set(['.DS_Store', 'Crashpad', 'Crash Reports'])
  return info.isDirectory() && readdirSync(current).every(name => metadata.has(name)) ? legacy : current
}
