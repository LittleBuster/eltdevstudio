import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { macArch } from './macos-arch.ts'

// Also built independently by the PDF tests before the SPICE build in CI.
export function buildPdfReader() {
  if (!macArch) throw new Error('PDFKit requires an arm64 or x64 Mac')
  const build = join(import.meta.dirname, '../../build')
  mkdirSync(build, { recursive: true })
  execFileSync(
    'clang',
    [
      '-arch',
      macArch,
      '-Os',
      '-fobjc-arc',
      '-Wall',
      '-Wextra',
      '-mmacosx-version-min=13.0',
      join(import.meta.dirname, '../../native/pdf-reader.m'),
      '-framework',
      'Foundation',
      '-framework',
      'PDFKit',
      '-framework',
      'CoreGraphics',
      '-framework',
      'ImageIO',
      '-o',
      join(build, 'pdf-reader'),
    ],
    { stdio: 'inherit' },
  )
}
