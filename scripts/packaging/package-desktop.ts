import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { bundleCodex, verifyBundledCodex } from '../compilation/prepare-codex.ts'
import { copyNodeNotices } from './package-notices.ts'

process.chdir(resolve(import.meta.dirname, '../..'))
const windows = process.platform === 'win32'
if (process.arch !== 'x64' || !(windows || process.platform === 'linux') || process.argv[2] !== process.platform)
  throw Error('Run on Windows or Linux x64 with the matching Electron and Node.js')

const electron = createRequire(import.meta.url)('electron')
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const { name: slug, version } = manifest
const name = slug + '-' + version + (windows ? '-windows-x64.exe' : '-linux-x86_64.AppImage')
const release = resolve('release')
mkdirSync(release, { recursive: true })
const stage = mkdtempSync(join(release, '.pack-'))
const dir = join(stage, 'app')
const output = join(stage, name)
try {
  cpSync(dirname(electron), dir, { recursive: true, verbatimSymlinks: true })
  const ext = windows ? '.exe' : ''
  renameSync(join(dir, 'electron' + ext), join(dir, slug + ext))
  const resources = join(dir, 'resources')
  rmSync(join(resources, 'default_app.asar'))
  const app = join(resources, 'app')
  const notices = join(resources, 'Licenses')
  mkdirSync(notices, { recursive: true })
  mkdirSync(join(app, 'assets'), { recursive: true })
  mkdirSync(join(app, 'build'))
  for (const file of ['package.json', 'assets/icon.png', 'build/spice.node']) copyFileSync(file, join(app, file))
  cpSync('dist', join(app, 'dist'), { recursive: true })
  copyNodeNotices(notices)
  const binary = await bundleCodex(resources, notices)
  await verifyBundledCodex(binary)
  if (windows) {
    const { packageWindows } = await import('./package-windows.ts')
    await packageWindows(dir, output, manifest)
  } else {
    const { packageLinux } = await import('./package-linux.ts')
    await packageLinux(dir, output, manifest)
  }
  renameSync(output, join(release, name))
  console.log(join(release, name))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
