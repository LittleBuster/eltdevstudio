import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { macArch } from '../native/macos-arch.mjs'
import { bundleSpice } from './bundle-spice.mjs'
import { bundleCodex, verifyBundledCodex } from './prepare-codex.mjs'
import { copyNodeNotices } from './package-notices.mjs'

const run = (tool, ...args) => execFileSync(tool, args, { encoding: 'utf8' }).trim()

if (!macArch || run('uname', '-m') !== macArch) {
  throw new Error('Build the DMG on macOS with a matching arm64 or x64 Node.js')
}
function verifyArch(file) {
  if (run('lipo', '-archs', file) !== macArch) throw new Error('Expected ' + macArch + ' binary: ' + file)
}
process.chdir(resolve(import.meta.dirname, '..'))
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const { productName: name, version } = manifest
const id = 'io.github.littlebuster.spicebridge512'
const executable = createRequire(import.meta.url)('electron')
verifyArch(executable)
const electronApp = resolve(executable, '../../..')
const release = resolve('release')
mkdirSync(release, { recursive: true })
const staging = mkdtempSync(join(release, '.pack-'))
const volume = join(staging, 'volume')
const app = join(volume, name + '.app')
const resources = join(app, 'Contents/Resources')
const payload = join(resources, 'app')
const notices = join(resources, 'Licenses')
const dmgName = name + '-' + version + '-' + process.arch + '.dmg'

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
  const serialAddon = join(payload, 'dist/serialport.node')
  // SerialPort ships a universal macOS addon. Sign only the slice in this DMG.
  if (run('lipo', '-archs', serialAddon) !== macArch)
    run('lipo', serialAddon, '-thin', macArch, '-output', serialAddon)
  verifyArch(serialAddon)
  run('codesign', '--force', '--sign', '-', serialAddon)
  mkdirSync(notices)
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    copyFileSync(resolve(electronApp, '..', file), join(notices, file))
  }
  copyNodeNotices(notices)
  const codex = await bundleCodex(resources, notices)
  const minimum = bundleSpice(join(payload, 'build'), notices)
  verifyArch(join(payload, 'build/spice.node'))
  const tftpListener = join(payload, 'build', 'tftp-listener.node')
  copyFileSync('build/tftp-listener.node', tftpListener)
  verifyArch(tftpListener)
  run('codesign', '--force', '--sign', '-', tftpListener)
  const pdfReader = join(payload, 'build', 'pdf-reader')
  copyFileSync('build/pdf-reader', pdfReader)
  verifyArch(pdfReader)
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
    macArch,
    '-Os',
    '-mmacosx-version-min=13.0',
    'scripts/install-update.c',
    '-o',
    installer,
  )
  verifyArch(installer)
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
  run('codesign', '--verify', '--strict', serialAddon)
  run('codesign', '--verify', '--strict', pdfReader)
  // The host's ad hoc signing must leave OpenAI's original signature intact.
  await verifyBundledCodex(codex)
  // Write Finder settings directly. CI has no interactive Finder session.
  const tools = resolve('build/dmg-tools')
  run('python3', '-m', 'venv', tools)
  run(join(tools, 'bin/python'), '-m', 'pip', 'install', '--disable-pip-version-check',
    'dmgbuild==1.6.5', 'mac-alias==2.2.2', 'ds-store==1.3.1')
  run('xcrun', 'swift', 'native/dmg-background.swift', staging)
  const dmg = join(staging, dmgName)
  run(join(tools, 'bin/dmgbuild'), '-s', 'scripts/dmg-settings.py',
    '-D', 'app=' + app, '-D', 'background=' + join(staging, 'install.png'), name, dmg)
  run('hdiutil', 'verify', dmg)
  // Verify the actual Finder image too. Metadata added during layout can
  // invalidate an otherwise valid bundle's strict signature.
  const mount = join(staging, 'mounted')
  mkdirSync(mount)
  run('hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg)
  try {
    run('codesign', '--verify', '--deep', '--strict', join(mount, name + '.app'))
    if (readlinkSync(join(mount, 'Applications')) !== '/Applications')
      throw Error('Missing Applications shortcut')
    for (const file of ['.background.tiff', '.VolumeIcon.icns', '.DS_Store'])
      if (!readFileSync(join(mount, file)).length) throw Error('Empty DMG file: ' + file)
  } finally {
    run('hdiutil', 'detach', mount)
  }
  // Publish only verified outputs, leaving the last good build intact on failure.
  rmSync(join(release, name + '.app'), { recursive: true, force: true })
  renameSync(app, join(release, name + '.app'))
  renameSync(dmg, join(release, dmgName))
  console.log(join(release, dmgName))
} finally {
  rmSync(staging, { recursive: true, force: true })
}
