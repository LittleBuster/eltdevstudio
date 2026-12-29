import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { matchesDigest, runtimePackage } from '../../src/codex/runtime-package.ts'
import { downloadRelease, extractRelease, verifyBinary } from '../../src/codex/runtime-files.ts'
import { probe } from '../../src/codex/server.ts'

const { pin, binaries, digests } = runtimePackage
const licenses = {
  LICENSE: 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc',
  NOTICE: '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915',
}

export async function prepareCodex() {
  const root = resolve(import.meta.dirname, '../../build/codex')
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, '.prepare-'))
  try {
    const cached = await Promise.all(binaries.map((name) => matchesDigest(join(root, name), digests[name])))
    if (!cached.every(Boolean)) {
      console.log('Downloading official Codex CLI and Code Mode host ' + pin.version + ' · ' + runtimePackage.assetName)
      const signal = AbortSignal.timeout(600000)
      await downloadRelease(pin, staging, signal, () => {})
      await extractRelease(staging, signal)
      for (const name of binaries) {
        if (!(await matchesDigest(join(staging, name), digests[name])))
          throw Error('Codex ' + name + ' SHA-256 mismatch')
      }
      await verifyBinary(join(staging, binaries[0]), signal)
      for (const name of binaries) await rename(join(staging, name), join(root, name))
    }
    for (const name of ['LICENSE', 'NOTICE'] as const) {
      const dest = join(root, name)
      if (await matchesDigest(dest, licenses[name])) continue
      const url = 'https://raw.githubusercontent.com/openai/codex/rust-v' + pin.version + '/' + name
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
      if (!response.ok) throw Error('Cannot fetch Codex ' + name)
      await writeFile(join(staging, name), Buffer.from(await response.arrayBuffer()), { flag: 'wx' })
      const file = join(staging, name)
      if (!(await matchesDigest(file, licenses[name]))) throw Error('Codex ' + name + ' SHA-256 mismatch')
      await rename(file, dest)
    }
    await verifyVersion(join(root, binaries[0]))
    return root
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function bundleCodex(resources: string, notices: string) {
  const root = await prepareCodex()
  const directory = join(resources, 'codex')
  await mkdir(directory)
  const binary = join(directory, binaries[0])
  for (const name of binaries) await copyFile(join(root, name), join(directory, name))
  for (const name of ['LICENSE', 'NOTICE'] as const)
    await copyFile(join(root, name), join(notices, 'codex-' + name + '.txt'))
  return binary
}

async function verifyVersion(binary: string) {
  if ((await verifyBinary(binary)) !== pin.version) throw Error('Wrong bundled Codex CLI version')
  console.log('Verified Codex CLI ' + pin.version + ' and Code Mode host · ' + runtimePackage.assetName)
}

export async function verifyBundledCodex(binary: string) {
  await verifyVersion(binary)
  // The macOS packaging workflow already runs scripts/checks/check-chat.ts.
  if (process.platform !== 'darwin') {
    const { version } = JSON.parse(await readFile(resolve(import.meta.dirname, '../../package.json'), 'utf8'))
    await probe(binary, version)
  }
}

if (import.meta.main) await prepareCodex()
