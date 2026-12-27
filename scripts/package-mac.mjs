import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { bundleSpice } from './bundle-spice.mjs'
import { bundleCodex, verifyBundledCodex } from './prepare-codex.mjs'

const run = (tool, ...args) => execFileSync(tool, args, { encoding: 'utf8' }).trim()

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Run the DMG build on macOS with Apple Silicon and an arm64 Node.js')
}
process.chdir(resolve(import.meta.dirname, '..'))
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const { productName: name, version } = manifest
const id = 'io.github.littlebuster.spicebridge512'
const executable = createRequire(import.meta.url)('electron')
if (run('lipo', '-archs', executable) !== 'arm64') throw new Error('Expected arm64 Electron')
const electronApp = resolve(executable, '../../..')
const release = resolve('release')
mkdirSync(release, { recursive: true })
const staging = mkdtempSync(join(release, '.pack-'))
const volume = join(staging, 'volume')
const app = join(volume, name + '.app')
const resources = join(app, 'Contents/Resources')
const payload = join(resources, 'app')
const notices = join(resources, 'Licenses')
const dmgName = name + '-' + version + '-arm64.dmg'

function brand(bundle, previousName, newName, bundleId, extra = {}) {
  const plist = join(bundle, 'Contents/Info.plist')
  const info = JSON.parse(run('plutil', '-convert', 'json', '-o', '-', plist))
  delete info.ElectronAsarIntegrity // the sample default_app.asar is removed
  Object.assign(info, {
    CFBundleExecutable: newName,
    CFBundleName: newName,
    CFBundleDisplayName: newName,
    CFBundleIdentifier: bundleId,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    ...extra,
  })
  writeFileSync(plist, JSON.stringify(info))
  run('plutil', '-convert', 'xml1', plist)
  const bin = join(bundle, 'Contents/MacOS')
  renameSync(join(bin, previousName), join(bin, newName))
  run('codesign', '--force', '--deep', '--sign', '-', bundle)
}

try {
  mkdirSync(volume)
  run('ditto', electronApp, app)
  rmSync(join(resources, 'default_app.asar'))
  copyFileSync('assets/icon.icns', join(resources, 'electron.icns'))
  mkdirSync(join(payload, 'assets'), { recursive: true })
  copyFileSync('assets/icon.png', join(payload, 'assets/icon.png'))
  copyFileSync('package.json', join(payload, 'package.json'))
  cpSync('dist', join(payload, 'dist'), { recursive: true })
  mkdirSync(notices)
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    copyFileSync(resolve(electronApp, '..', file), join(notices, file))
  }
  copyFileSync('node_modules/lucide/LICENSE', join(notices, 'lucide.txt'))
  copyFileSync('node_modules/@noble/hashes/LICENSE', join(notices, 'noble-hashes.txt'))
  copyFileSync('node_modules/marked/LICENSE', join(notices, 'marked.txt'))
  const codex = await bundleCodex(resources, notices)
  const minimum = bundleSpice(join(payload, 'build'), notices)
  const tftpListener = join(payload, 'build', 'tftp-listener.node')
  copyFileSync('build/tftp-listener.node', tftpListener)
  run('codesign', '--force', '--sign', '-', tftpListener)
  const pdfReader = join(payload, 'build', 'pdf-reader')
  copyFileSync('build/pdf-reader', pdfReader)
  run('codesign', '--force', '--sign', '-', pdfReader)
  const frameworks = join(app, 'Contents/Frameworks')
  for (const file of readdirSync(frameworks)) {
    if (!file.startsWith('Electron Helper') || !file.endsWith('.app')) continue
    const helper = file.replace('Electron', name)
    const suffix = helper.match(/\((\w+)\)/)?.[1]?.toLowerCase()
    const helperId = id + '.helper' + (suffix ? '.' + suffix : '')
    renameSync(join(frameworks, file), join(frameworks, helper))
    brand(join(frameworks, helper), file.slice(0, -4), helper.slice(0, -4), helperId)
  }
  const installer = join(payload, 'build', 'install-update')
  run(
    'clang',
    '-arch',
    'arm64',
    '-Os',
    '-mmacosx-version-min=13.0',
    'scripts/install-update.c',
    '-o',
    installer,
  )
  run('codesign', '--force', '--sign', '-', installer)
  brand(app, 'Electron', name, id, {
    LSMinimumSystemVersion: minimum,
    NSLocalNetworkUsageDescription: 'Обмен файлами прошивок с устройствами локальной сети через TFTP и подключение к виртуальным машинам.',
    NSPasteboardUsageDescription: 'Обмен текстом с виртуальной машиной при включённой синхронизации.',
    CFBundleDocumentTypes: [
      {
        CFBundleTypeName: 'SPICE connection',
        CFBundleTypeRole: 'Viewer',
        CFBundleTypeExtensions: ['vv'],
        LSHandlerRank: 'Alternate',
      },
    ],
  })
  run('codesign', '--verify', '--deep', '--strict', app)
  run('codesign', '--verify', '--strict', pdfReader)
  // The host's ad hoc signing must leave OpenAI's original signature intact.
  await verifyBundledCodex(codex)
  symlinkSync('/Applications', join(volume, 'Applications'))
  const dmg = join(staging, dmgName)
  run('hdiutil', 'create', '-volname', name, '-fs', 'HFS+', '-format', 'UDZO', '-srcfolder', volume, dmg)
  run('hdiutil', 'verify', dmg)
  // Publish only verified outputs, leaving the last good build intact on failure.
  rmSync(join(release, name + '.app'), { recursive: true, force: true })
  renameSync(app, join(release, name + '.app'))
  renameSync(dmg, join(release, dmgName))
  console.log(join(release, dmgName))
} finally {
  rmSync(staging, { recursive: true, force: true })
}
