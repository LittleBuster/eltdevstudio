import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
await mkdir('dist', { recursive: true })
const shared = { bundle: true, logLevel: 'info', outdir: 'dist', legalComments: 'external' }
await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/main.ts', 'src/preload.ts', 'src/worker.ts'],
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    outExtension: { '.js': '.cjs' },
  }),
  build({ ...shared, entryPoints: ['src/renderer/ui.ts'], platform: 'browser', target: 'chrome135' }),
  ...['index.html', 'style.css', 'buffer.css', 'codex.css', 'projects.css', 'activity.css', 'ovirt.css', 'tftp.css'].map(
    (name) => copyFile('src/renderer/' + name, 'dist/' + name),
  ),
])
