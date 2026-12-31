import { build, type BuildOptions, type Plugin } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname } from 'node:path'

// Resolve the host's Node-API binary before bundling. At runtime the app has
// no node_modules tree for node-gyp-build to search.
const bindings = createRequire(import.meta.resolve('@serialport/bindings-cpp'))
const serialAddon = bindings('node-gyp-build').path(dirname(bindings.resolve('@serialport/bindings-cpp/package.json')))
const serialPlugin: Plugin = {
  name: 'serialport',
  setup(build) {
    build.onLoad({ filter: /[\\/]@serialport[\\/]bindings-cpp[\\/]dist[\\/]serialport-bindings\.js$/ }, () => ({
      contents: "exports.binding = require(__dirname + '/serialport.node')",
    }))
  },
}

async function buildHTML() {
  const source = 'src/renderer/index.html'
  const target = 'dist/index.html'
  if (process.platform === 'darwin') return copyFile(source, target)
  // Only the static shell is translated. Never rewrite a chat, a file name or guest data.
  const html = (await readFile(source, 'utf8'))
    .replace('<body>', '<body class="framed">')
    .replace(/\bMac\b/g, 'ПК')
    .replaceAll('Показать в Finder', 'Открыть папку')
    .replaceAll('С учётом Retina', 'С учётом масштаба экрана')
    .replaceAll('Учитывать Retina', 'Учитывать масштаб экрана')
    .replace('Для установки откройте «Настройки → Обновления».', 'Новую версию приложения можно скачать на GitHub.')
    .replaceAll('Meta+Shift+A', 'Control+Shift+A')
    .replace(/⌃ ?⌘ ?F/g, 'F11')
    .replace(/⇧ ?⌘ ?/g, 'Ctrl+Shift+')
    .replaceAll('⌘ и колесо', 'Ctrl и колесо')
    .replaceAll('⌘ + / −', 'Ctrl+= / Ctrl+−')
    .replaceAll('⌘+', 'Ctrl+=')
    .replace(/⌘ ?/g, 'Ctrl+')
    .replaceAll('⌥', 'Alt')
    .replaceAll('⇧', 'Shift')
  await writeFile(target, html)
}

await mkdir('dist', { recursive: true })
const shared: BuildOptions = { bundle: true, logLevel: 'info', outdir: 'dist', legalComments: 'external' }
await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/main.ts', 'src/preload.ts', 'src/splash-preload.ts', 'src/worker.ts', 'src/mcp.ts'],
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    plugins: [serialPlugin],
    external: ['electron'],
    outExtension: { '.js': '.cjs' },
  }),
  build({
    ...shared,
    entryPoints: ['src/renderer/ui.ts'],
    platform: 'browser',
    target: 'chrome135',
    define: { 'process.platform': JSON.stringify(process.platform) },
  }),
  build({
    ...shared,
    entryPoints: { 'nova-preload': 'src/elphgram/preload/nova.ts' },
    platform: 'browser',
    format: 'cjs',
    target: 'es2023',
    external: ['electron'],
    loader: { '.css': 'text' },
    outExtension: { '.js': '.cjs' },
  }),
  buildHTML(),
  copyFile('assets/splash.png', 'dist/splash.png'),
  copyFile('src/renderer/splash.html', 'dist/splash.html'),
  copyFile('src/renderer/splash.css', 'dist/splash.css'),
  copyFile(serialAddon, 'dist/serialport.node'),
  copyFile('node_modules/@xterm/xterm/css/xterm.css', 'dist/xterm.css'),
  ...[
    'style.css',
    'buffer/buffer.css',
    'codex/codex.css',
    'codex/projects.css',
    'activity/activity.css',
    'ovirt/ovirt.css',
    'tftp/tftp.css',
    'terminal/terminal.css',
    'validator/validator.css',
    'mail/mail.css',
    'notes/notes.css',
    'elphgram/elphgram.css',
  ].map((name) => copyFile('src/renderer/' + name, 'dist/' + basename(name))),
])
