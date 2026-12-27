import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

// Also built independently by the PDF tests before the SPICE build in CI.
export function buildPdfReader() {
  const build = join(import.meta.dirname, '../build')
  mkdirSync(build, { recursive: true })
  execFileSync(
    'clang',
    [
      '-arch',
      'arm64',
      '-Os',
      '-fobjc-arc',
      '-Wall',
      '-Wextra',
      '-mmacosx-version-min=13.0',
      join(import.meta.dirname, 'pdf-reader.m'),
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
