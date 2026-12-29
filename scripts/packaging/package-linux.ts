import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'

const runtimeURL = 'https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64'
const sha256 = '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d'
const run = (tool: string, ...args: string[]) => execFileSync(tool, args, { encoding: 'utf8' }).trim()
const system =
  /^lib(?:c|m|pthread|resolv|dl|rt|util|gcc_s|stdc\+\+|GL\w*|EGL|drm|gbm|udev|vulkan|X\w*|xcb[^.]*|wayland-[^.]*|glib-2\.0|gobject-2\.0|gio-2\.0|gmodule-2\.0|dbus-1)\.so\./

// Bundle SPICE, its dynamically loaded plugins and the PDF tools. Keep their
// library search paths local so they never override Electron or GPU libraries.
function bundleNative(dir: string) {
  const build = join(dir, 'resources/app/build')
  const lib = join(build, 'lib')
  for (const folder of [lib, join(build, 'gst'), join(build, 'gio')]) mkdirSync(folder)
  const sources = ['build/spice.node']
  const root = '/usr/lib/x86_64-linux-gnu'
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
  ]
  const targets = [join(build, 'spice.node')]
  function binary(path: string, tail: string) {
    sources.push(path)
    const dest = join(build, tail)
    copyFileSync(path, dest)
    targets.push(dest)
  }
  for (const plugin of plugins) {
    const file = 'libgst' + plugin + '.so'
    binary(join(root, 'gstreamer-1.0', file), 'gst/' + file)
  }
  binary(join(root, 'gio/modules/libgiognutls.so'), 'gio/libgiognutls.so')
  for (const tool of ['pdfinfo', 'pdftotext', 'pdftoppm']) binary('/usr/bin/' + tool, tool)
  copyFileSync('/etc/ssl/certs/ca-certificates.crt', join(build, 'cacert.pem'))
  const deps = run('ldd', ...sources)
  if (deps.includes('not found')) throw Error(deps)
  const copied = new Set()
  for (const [, name, path] of deps.matchAll(/^\s*(\S+) => (\/\S+) /gm)) {
    if (system.test(name) || copied.has(name)) continue
    copied.add(name)
    binary(path, 'lib/' + name)
  }
  for (const file of targets) {
    const path = relative(dirname(file), lib)
    run('patchelf', '--set-rpath', path ? '$ORIGIN/' + path : '$ORIGIN', file)
  }
  const packages = run('dpkg-query', '-S', ...sources.slice(1).map((p) => realpathSync(p)))
  for (const line of packages.split('\n')) {
    const name = line.split(':')[0]
    const notice = '/usr/share/doc/' + name + '/copyright'
    if (existsSync(notice)) copyFileSync(notice, join(dir, 'resources/Licenses', name + '.txt'))
  }
}

export async function packageLinux(
  dir: string,
  output: string,
  { name, productName }: { name: string; productName: string },
) {
  bundleNative(dir)
  symlinkSync(name, join(dir, 'AppRun'))
  copyFileSync('assets/icon.png', join(dir, name + '.png'))
  symlinkSync(name + '.png', join(dir, '.DirIcon'))
  writeFileSync(
    join(dir, name + '.desktop'),
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=' + productName,
      'Exec=' + name + ' %F',
      'Icon=' + name,
      'Terminal=false',
      'Categories=Network;RemoteAccess;',
      'MimeType=application/x-virt-viewer;',
      '',
    ].join('\n'),
  )

  // Type 2 AppImage = static runtime followed by the SquashFS filesystem.
  const response = await fetch(runtimeURL, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw Error('AppImage runtime download failed: ' + response.status)
  const runtime = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(runtime).digest('hex') !== sha256) throw Error('Wrong AppImage runtime digest')
  writeFileSync(output, runtime, { flag: 'wx' })
  const fs = output + '.squashfs'
  execFileSync(
    'mksquashfs',
    [
      dir,
      fs,
      '-root-owned',
      '-noappend',
      '-no-xattrs',
      '-no-progress',
      '-comp',
      'zstd',
      '-Xcompression-level',
      '8',
      '-b',
      '1M',
      '-processors',
      '2',
    ],
    { stdio: 'inherit' },
  )
  await pipeline(createReadStream(fs), createWriteStream(output, { flags: 'a' }))
  chmodSync(output, 0o755)
}
