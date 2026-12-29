import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { macArch } from '../compilation/macos-arch.ts'

function run(tool: string, ...args: string[]) {
  return execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// GStreamer and GIO load these at runtime, so following only the addon's
// Mach-O dependencies would leave video, sound and TLS broken on a clean Mac.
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
  'videoparsersbad',
  'jpeg',
  'jpegformat',
  'vpx',
  'applemedia',
]

export function bundleSpice(build: string, notices: string) {
  if (!macArch) throw new Error('Expected native macOS dependencies')
  const prefix = run('brew', '--prefix')
  const cellar = run('brew', '--cellar')
  const gst = run('pkg-config', '--variable=pluginsdir', 'gstreamer-1.0')
  const customSpice = realpathSync('build/libspice-client-glib-2.0.8.dylib')
  const copied = new Map<string, string>()
  const kegs = new Set<string>()
  let minimum = '13.0'

  function rememberKeg(source: string) {
    const [formula, version] = relative(cellar, source).split('/')
    if (!formula || formula === '..' || !version) throw new Error('Not a Homebrew library: ' + source)
    const keg = join(cellar, formula, version)
    if (kegs.has(keg)) return
    kegs.add(keg)
    const target = join(notices, formula + '-' + version)
    mkdirSync(target, { recursive: true })
    for (const file of readdirSync(keg, { withFileTypes: true })) {
      if (file.isFile() && /^(license|copying|notice|copyright|authors|sbom\.spdx\.json)/i.test(file.name)) {
        copyFileSync(join(keg, file.name), join(target, file.name))
      }
    }
  }

  // Keep the installed Homebrew files untouched. Resolve every library only
  // once and rewrite every reference relative to its immediate loader.
  function copyBinary(input: string, output: string) {
    if (!macArch) throw new Error('Unsupported architecture')
    const source = realpathSync(input)
    if (copied.has(output)) {
      if (copied.get(output) !== source) throw new Error('Library name collision: ' + output)
      return
    }
    copied.set(output, source)
    if (source === customSpice) {
      cpSync('build/spice-notices', join(notices, 'spice-gtk-0.43'), { recursive: true })
    } else if (!source.endsWith('.node')) rememberKeg(source)
    mkdirSync(dirname(output), { recursive: true })
    copyFileSync(source, output)
    chmodSync(output, 0o755)
    run('lipo', output, '-verify_arch', macArch)
    const commands = run('otool', '-arch', macArch, '-l', output)
    const minOS = commands.match(/\bminos (\d+(?:\.\d+)*)/)?.[1]
    if (minOS && minimum.localeCompare(minOS, 'en', { numeric: true }) < 0) minimum = minOS
    const changes = []
    const rpaths = Array.from(commands.matchAll(/cmd LC_RPATH\s+cmdsize \d+\s+path (.+) \(offset/g), (m) => m[1])
    for (const path of rpaths) {
      if (path.startsWith('/')) changes.push('-delete_rpath', path)
    }
    if (commands.includes('cmd LC_ID_DYLIB')) changes.push('-id', '@loader_path/' + basename(output))
    for (const [, ref] of commands.matchAll(
      /cmd LC_(?:LOAD|LOAD_WEAK|REEXPORT|LOAD_UPWARD)_DYLIB\s+cmdsize \d+\s+name (.+) \(offset/g,
    )) {
      if (ref.startsWith('/usr/lib/') || ref.startsWith('/System/Library/')) continue
      const dep = ref.startsWith('@rpath/')
        ? rpaths
            .map((path) => ref.replace('@rpath', path))
            .map((path) => path.replace('@loader_path', dirname(source)))
            .find(existsSync)
        : ref.replace('@loader_path', dirname(source))
      if (!dep || !dep.startsWith('/')) throw new Error('Cannot relocate ' + ref + ' from ' + source)
      const target = join(build, 'lib', basename(dep))
      copyBinary(dep, target)
      changes.push('-change', ref, '@loader_path/' + relative(dirname(output), target))
    }
    if (changes.length) run('install_name_tool', ...changes, output)
    run('codesign', '--force', '--sign', '-', output)
  }

  copyBinary('build/spice.node', join(build, 'spice.node'))
  for (const name of plugins) {
    const file = 'libgst' + name + '.dylib'
    copyBinary(join(gst, file), join(build, 'gst', file))
  }
  copyBinary(join(prefix, 'opt/glib-networking/lib/gio/modules/libgiognutls.so'), join(build, 'gio/libgiognutls.so'))
  const roots = realpathSync(join(prefix, 'opt/ca-certificates/share/ca-certificates/cacert.pem'))
  rememberKeg(roots)
  copyFileSync(roots, join(build, 'cacert.pem'))

  const files = Array.from(copied.keys())
  const refs = run('otool', '-arch', macArch, '-L', ...files).split('\n')
  for (const line of refs) {
    const ref = /^\s+(.+) \(compatibility version/.exec(line)?.[1]
    if (ref && !/^(?:@loader_path\/|\/usr\/lib\/|\/System\/Library\/)/.test(ref)) {
      throw new Error('External dependency: ' + ref)
    }
  }
  console.log('Bundled ' + files.length + ' native ' + macArch + ' binaries for macOS ' + minimum + '+')
  return minimum
}
