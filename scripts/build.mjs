import { build } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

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
const shared = { bundle: true, logLevel: 'info', outdir: 'dist', legalComments: 'external' }
await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/main.ts', 'src/preload.ts', 'src/worker.ts', 'src/mcp.ts'],
    platform: 'node',
    format: 'cjs',
    target: 'node22',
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
  buildHTML(),
  ...['style.css', 'buffer.css', 'codex.css', 'projects.css', 'activity.css', 'ovirt.css', 'tftp.css'].map(
    (name) => copyFile('src/renderer/' + name, 'dist/' + name),
  ),
])
