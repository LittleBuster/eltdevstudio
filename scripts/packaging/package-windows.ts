import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

// Neither the GStreamer nor GIO plug-ins appear in the addon's PE imports.
const plugins = [
  'coreelements',
  'app',
  'playback',
  'typefindfunctions',
  'autodetect',
  'audioconvert',
  'audioresample',
  'audioparsers',
  'volume',
  'opus',
  'videoconvertscale',
  'vpx',
  'jpeg',
  'jpegformat',
  'videoparsersbad',
  'openh264',
  'wasapi',
  'wasapi2',
]

// Only include notices for packages whose files are actually redistributed.
function copyNotices(root: string, dest: string, files: Set<string>) {
  const db = join(root, '..', 'var/lib/pacman/local')
  const used = new Set([...files].map((path) => 'ucrt64/' + path))
  for (const pkg of readdirSync(db)) {
    if (!pkg.startsWith('mingw-w64-ucrt-x86_64-')) continue
    const list = readFileSync(join(db, pkg, 'files'), 'utf8').split(/\r?\n/)
    if (!list.some((f) => used.has(f))) continue
    for (const path of list) {
      const name = /^ucrt64\/share\/licenses\/([^/]+)\/$/.exec(path)?.[1]
      if (name) cpSync(join(root, 'share/licenses', name), join(dest, name), { recursive: true })
    }
  }
}

function bundleNative(dir: string, root: string) {
  const build = join(dir, 'resources/app/build')
  if (!process.env.SystemRoot) throw Error('Missing Windows SystemRoot')
  const system = join(process.env.SystemRoot, 'System32')
  const addons = [join(build, 'spice.node')]
  const files = new Set<string>()
  function copy(source: string, target = basename(source)) {
    if (files.has(source)) return
    const dest = join(build, target)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(root, source), dest)
    files.add(source)
    if (/\.(dll|exe)$/i.test(source)) addons.push(dest)
  }
  // SDL2-compat loads SDL3 by name at runtime.
  copy('bin/SDL3.dll')
  for (const name of ['pdfinfo', 'pdftotext', 'pdftoppm']) copy('bin/' + name + '.exe')
  for (const name of ['gnutls', 'openssl']) {
    const file = 'libgio' + name + '.dll'
    copy('lib/gio/modules/' + file, 'gio/' + file)
  }
  for (const name of plugins) {
    const file = 'libgst' + name + '.dll'
    copy('lib/gstreamer-1.0/' + file, 'gst/' + file)
  }
  copy('etc/ssl/cert.pem', 'cacert.pem')
  if (!readFileSync(join(build, 'cacert.pem'), 'ascii').includes('-----BEGIN CERTIFICATE-----'))
    throw Error('Empty MSYS2 CA store. Run /ucrt64/bin/update-ca-trust before packaging.')

  // Walk the complete import graph, including the PDF tools. Never search the
  // working directory or PATH for libraries, and never redistribute system DLLs.
  const bin = new Map(readdirSync(join(root, 'bin')).map((file) => [file.toLowerCase(), file]))
  for (const file of addons) {
    const imports = execFileSync(join(root, 'bin/objdump.exe'), ['-p', file], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    })
    if (!/file format (?:pei|coff)-x86-64/.test(imports)) throw Error('Expected Windows x64: ' + file)
    // Keep this case-sensitive: LLVM prints the module's own "DLL name"
    // in the export table too (including spice.node).
    for (const [, dll] of imports.matchAll(/DLL Name:\s+(\S+)/g)) {
      const name = dll.toLowerCase()
      if (name === 'node.exe' && file === addons[0]) continue // Electron delay-load hook
      if (!/^[\w.+-]+\.dll$/.test(name)) throw Error('Unexpected PE import: ' + dll)
      if (/^(?:api|ext)-ms-/.test(name)) continue
      const source = bin.get(name)
      if (source) copy('bin/' + source)
      else if (!existsSync(join(system, dll))) throw Error('Missing ' + dll + ' required by ' + file)
    }
  }
  copyNotices(root, join(dir, 'resources/Licenses/msys2'), files)
  console.log('Bundled ' + files.size + ' MSYS2 runtime files for Windows x64')
}

export function packageWindows(
  dir: string,
  output: string,
  { name, productName, version }: { name: string; productName: string; version: string },
) {
  const root = process.env.UCRT_ROOT
  if (process.platform !== 'win32' || process.arch !== 'x64' || !root || !isAbsolute(root))
    throw Error('Package on Windows x64 with UCRT_ROOT set to the absolute MSYS2 ucrt64 directory')
  bundleNative(dir, root)
  const app = join(dir, 'resources/app')
  const icon = join(dirname(output), name + '.ico')
  const run = (tool: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    execFileSync(join(root, 'bin', tool + '.exe'), args, {
      stdio: 'inherit',
      env: { ...process.env, ...extra },
    })
  run('magick', [join(app, 'assets/icon.png'), '-define', 'icon:auto-resize=256,128,64,48,32,24,16', icon])
  run('rcedit', [
    join(dir, name + '.exe'),
    '--set-icon',
    icon,
    '--set-version-string',
    'ProductName',
    productName,
    '--set-version-string',
    'FileDescription',
    productName,
    '--set-version-string',
    'OriginalFilename',
    name + '.exe',
    '--set-version-string',
    'InternalName',
    name,
    '--set-file-version',
    version,
    '--set-product-version',
    version,
  ])
  run(
    'makensis',
    [
      '/NOCONFIG',
      '/NOCD',
      '/V3',
      '/DVERSION=' + version,
      '/DICON=' + icon,
      '/DPRODUCT_NAME=' + productName,
      '/DAPP_EXE=' + name + '.exe',
      '/DBUNDLE=' + dir,
      '/DOUTPUT=' + output,
      join(import.meta.dirname, 'portable-windows.nsi'),
    ],
    { NSISDIR: join(root, 'share/nsis') },
  )
}
