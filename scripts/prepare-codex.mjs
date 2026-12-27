import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { binaries, downloadRelease, extractRelease, verifyBinary } from '../src/codex/runtime-files.ts'

// Keep the DMG reproducible independently of the automatic stable channel.
// Source: https://github.com/openai/codex/releases/tag/rust-v0.180.0
const pin = {
  version: '0.180.0',
  size: 177929905,
  sha256: '5f97f7d00c22de7823bfd2da5561a0f76c444749b7b0917fd6ffaa33831934b1',
}
const digests = {
  codex: '80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c',
  'codex-code-mode-host': '00038cc642d3e9ffe1d0418f984aa3c2947639db734116958d767293149fecad',
  LICENSE: 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc',
  NOTICE: '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915',
}
async function matches(path, name) {
  try {
    if (!(await lstat(path)).isFile()) return false
    const hash = createHash('sha256')
    for await (const part of createReadStream(path)) hash.update(part)
    return hash.digest('hex') === digests[name]
  } catch {
    return false
  }
}
export async function prepareCodex() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw Error('Use an Apple Silicon Mac to package Codex')
  const root = resolve(import.meta.dirname, '../build/codex')
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, '.prepare-'))
  try {
    const cached = await Promise.all(binaries.map((name) => matches(join(root, name), name)))
    if (!cached.every(Boolean)) {
      console.log('Downloading official Codex CLI and Code Mode host ' + pin.version + ' for macOS arm64')
      const signal = AbortSignal.timeout(600000)
      await downloadRelease(pin, staging, signal, () => {})
      await extractRelease(staging, signal)
      for (const name of binaries) {
        if (!(await matches(join(staging, name), name))) throw Error('Codex ' + name + ' SHA-256 mismatch')
      }
      await verifyBinary(join(staging, 'codex'), signal)
      for (const name of binaries) await rename(join(staging, name), join(root, name))
    }
    for (const name of ['LICENSE', 'NOTICE']) {
      const dest = join(root, name)
      if (await matches(dest, name)) continue
      const url = 'https://raw.githubusercontent.com/openai/codex/rust-v' + pin.version + '/' + name
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
      if (!response.ok) throw Error('Cannot fetch Codex ' + name)
      await writeFile(join(staging, name), Buffer.from(await response.arrayBuffer()), { flag: 'wx' })
      const file = join(staging, name)
      if (!(await matches(file, name))) throw Error('Codex ' + name + ' SHA-256 mismatch')
      await rename(file, dest)
    }
    await verifyBundledCodex(join(root, 'codex'))
    return root
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function bundleCodex(resources, notices) {
  const root = await prepareCodex()
  const directory = join(resources, 'codex')
  await mkdir(directory)
  const binary = join(directory, 'codex')
  for (const name of binaries) await copyFile(join(root, name), join(directory, name))
  for (const name of ['LICENSE', 'NOTICE'])
    await copyFile(join(root, name), join(notices, 'codex-' + name + '.txt'))
  return binary
}

export async function verifyBundledCodex(binary) {
  if ((await verifyBinary(binary)) !== pin.version) throw Error('Wrong bundled Codex CLI version')
  console.log('Verified Codex CLI ' + pin.version + ' and Code Mode host (OpenAI, macOS arm64)')
}

if (import.meta.main) await prepareCodex()
