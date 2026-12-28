import { copyFileSync, readdirSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join } from 'node:path'

// The JavaScript bundle and native serial addon ship on every platform.
export function copyNodeNotices(notices) {
  const packages = [
    'lucide', '@noble/hashes', 'marked',
    '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search',
    '@serialport/bindings-cpp', '@serialport/bindings-interface', '@serialport/stream',
    '@serialport/parser-readline', '@serialport/parser-delimiter', 'debug', 'ms', 'node-addon-api',
  ]
  // Resolve the copy of debug used by the serial bindings, not Electron's.
  const bindings = import.meta.resolve('@serialport/bindings-cpp')
  for (const name of packages) {
    const dir = dirname(findPackageJSON(name, name === 'debug' ? bindings : import.meta.url))
    const file = readdirSync(dir).find((file) => /^license(?:\.md)?$/i.test(file))
    if (!file) throw Error('Missing license for ' + name)
    copyFileSync(join(dir, file), join(notices, name.replace('/', '-') + '.txt'))
  }
}
