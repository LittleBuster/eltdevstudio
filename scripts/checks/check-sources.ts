import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const javascriptFiles: string[] = []
for (const directory of ['src', 'test', 'scripts', 'native']) {
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory() && /\.(js|jsx|cjs|mjs)$/i.test(entry.name)) {
      javascriptFiles.push(join(entry.parentPath, entry.name))
    }
  }
}

if (javascriptFiles.length) {
  console.error('Convert these JavaScript files to TypeScript or move generated output outside the source directories.')
  for (const file of javascriptFiles.sort()) console.error(file)
  process.exitCode = 1
}
