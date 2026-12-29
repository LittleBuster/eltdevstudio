import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPdfReader } from './build-pdf.ts'
import { macArch } from './macos-arch.ts'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const windows = process.platform === 'win32'
if (!macArch && !(process.arch === 'x64' && (windows || process.platform === 'linux')))
  throw Error('Supported hosts: macOS (arm64, x64), Windows and Linux (x64)')

const nodeHeaders = [
  process.env.NODE_INCLUDE_DIR,
  resolve(dirname(process.execPath), '../include/node'),
  windows &&
    process.env.LOCALAPPDATA &&
    join(process.env.LOCALAPPDATA, 'node-gyp/Cache', process.versions.node, 'include/node'),
  !windows && '/usr/include/node',
].find((path) => path && existsSync(join(path, 'node_api.h')))
if (!nodeHeaders) throw Error('Cannot find node_api.h. Install matching Node headers or set NODE_INCLUDE_DIR.')
const flags = (...args: string[]) =>
  execFileSync('pkg-config', args, { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean)

// Always use the host runtime's libuv and Node-API symbols. Some distributions
// install the libuv headers separately from the Node development headers.
const uvHeaders = existsSync(join(nodeHeaders, 'uv.h')) ? [] : flags('--cflags', 'libuv')
const run = (tool: string, args: string[]) => execFileSync(tool, args, { stdio: 'inherit' })
const cxx = process.env.CXX || (macArch ? 'clang++' : 'g++')
const common = [
  '-std=c++17',
  '-O3',
  '-DNAPI_VERSION=8',
  '-Wall',
  '-Wextra',
  '-DBUILDING_NODE_EXTENSION',
  '-I' + nodeHeaders,
  ...uvHeaders,
]
mkdirSync('build', { recursive: true })
if (macArch) {
  // Electron's development Dock override needs a PNG, not an ICNS path.
  run('sips', ['-s', 'format', 'png', 'assets/icon.icns', '--out', 'build/dock.png'])
  buildPdfReader()
  run('bash', ['scripts/compilation/build-spice.sh'])
  const bundle = [...common, '-arch', macArch, '-fvisibility=hidden', '-bundle', '-undefined', 'dynamic_lookup']
  run(cxx, [...bundle, 'native/tftp-listener.cc', '-o', 'build/tftp-listener.node'])
  run(cxx, [
    ...bundle,
    '-Ibuild/spice-cache/spice-gtk-0.43/src',
    '-Ibuild/spice-cache/out/src',
    ...flags('--cflags', 'spice-protocol', 'gio-2.0'),
    'native/client.cc',
    '-o',
    'build/spice.node',
    'build/libspice-client-glib-2.0.8.dylib',
    ...flags('--libs', 'gio-2.0'),
    '-framework',
    'AudioToolbox',
  ])
} else {
  const deps = ['spice-client-glib-2.0', 'spice-protocol', 'gio-2.0', 'gstreamer-1.0']
  const includes = ['-DSB512_SYSTEM_SPICE', ...flags('--cflags', ...deps, 'sdl2')]
  // Only link SDL itself. In particular, a Node module has no SDLmain entry point.
  const libs = [...flags('--libs', ...deps), ...flags('--libs-only-L', 'sdl2'), '-lSDL2']
  if (windows) {
    run(cxx, [
      ...common,
      ...includes,
      '-DWIN32_LEAN_AND_MEAN',
      '-DNOMINMAX',
      '-D_WIN32_WINNT=0x0A00',
      '-DNTDDI_VERSION=0x0A000006',
      '-DUSING_UV_SHARED',
      '-c',
      'native/client.cc',
      '-o',
      'build/client.o',
    ])
    // Generate a delay-import library for exactly the functions this object uses.
    // The delay hook binds them to the running node.exe or renamed Electron host.
    const symbols = execFileSync('nm', ['-u', 'build/client.o'], { encoding: 'utf8' })
    const imports = [...symbols.matchAll(/\bU\s+(?:__imp_)?((?:napi|uv)_\w+)\b/g)].map((m) => m[1])
    if (!imports.includes('napi_get_uv_event_loop') || !imports.includes('uv_timer_start'))
      throw Error('Missing Windows Node-API or libuv imports')
    writeFileSync('build/node.def', 'EXPORTS\n' + imports.join('\n') + '\n')
    run('dlltool', ['-d', 'build/node.def', '-D', 'node.exe', '-y', 'build/libnode-delay.a'])
    run(cxx, [
      '-shared',
      'build/client.o',
      'native/win-delay.cc',
      '-o',
      'build/spice.node',
      'build/libnode-delay.a',
      '-ldelayimp',
      ...libs,
      '-lws2_32',
    ])
  } else {
    run(cxx, [
      ...common,
      ...includes,
      '-fvisibility=hidden',
      '-fPIC',
      '-shared',
      'native/client.cc',
      '-o',
      'build/spice.node',
      ...libs,
    ])
  }
}
