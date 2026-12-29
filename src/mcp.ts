// Windows Electron GUI startup writes a newline and presents EOF on stdin.
// This entry point runs under ELECTRON_RUN_AS_NODE, with no GUI imports.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { serveStdio } from './buffer/stdio.ts'
import { profileDirectory } from './app/app-profile.ts'

async function main() {
  const args = process.argv.slice(2)
  const { version, productName } = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'))
  const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const root = args[0]?.startsWith('--user-data-dir=')
    ? args.shift()!.slice('--user-data-dir='.length)
    : profileDirectory(roaming, productName)
  if (!isAbsolute(root) || args[0] !== '--mcp') return 64
  return serveStdio(root, version, args)
}

main().then((code) => { process.exitCode = code }, () => { process.exitCode = 1 })
