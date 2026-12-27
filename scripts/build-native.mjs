import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPdfReader } from '../native/build-pdf.mjs'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Для нативного модуля требуется macOS и Node.js для arm64.')
}

const include = resolve(dirname(process.execPath), '../include')
const nodeHeaders = join(include, 'node')
if (!existsSync(join(nodeHeaders, 'node_api.h'))) {
  throw new Error('Не найдены заголовки Node.js в ' + nodeHeaders)
}
const flags = (...args) =>
  execFileSync('pkg-config', args, { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean)

// Homebrew splits libuv headers out of Node. Use the host runtime's own libuv
// and Node-API symbols, so we don't link a second Node instance into Electron.
const uvHeaders = existsSync(join(nodeHeaders, 'uv.h')) ? [] : flags('--cflags', 'libuv')
buildPdfReader()
execFileSync('bash', ['scripts/build-spice.sh'], { stdio: 'inherit' })
const spice = 'build/libspice-client-glib-2.0.8.dylib'
mkdirSync('build', { recursive: true })
execFileSync(process.env.CXX || 'clang++', [
  '-std=c++17', '-arch', 'arm64', '-O3', '-DNAPI_VERSION=8', '-Wall', '-Wextra',
  '-fvisibility=hidden', '-bundle', '-undefined', 'dynamic_lookup', '-I' + nodeHeaders,
  ...uvHeaders, 'native/tftp-listener.cc', '-o', 'build/tftp-listener.node',
], { stdio: 'inherit' })
execFileSync(
  process.env.CXX || 'clang++',
  [
    '-std=c++17',
    '-arch',
    'arm64',
    '-O3',
    '-DNAPI_VERSION=8',
    '-Wall',
    '-Wextra',
    '-fvisibility=hidden',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-I' + nodeHeaders,
    ...uvHeaders,
    '-Ibuild/spice-cache/spice-gtk-0.43/src',
    '-Ibuild/spice-cache/out/src',
    ...flags('--cflags', 'spice-protocol', 'gio-2.0'),
    'native/client.cc',
    '-o',
    'build/spice.node',
    spice,
    ...flags('--libs', 'gio-2.0'),
    '-framework',
    'AudioToolbox',
  ],
  { stdio: 'inherit' },
)
