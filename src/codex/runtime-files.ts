import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, lstat, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { matchesDigest, runtimePackage } from './runtime-package.ts'

const run = promisify(execFile)
const windows = process.platform === 'win32'
const winDir = process.env.SystemRoot || 'C:\\Windows'
const systemEnv = windows
  ? { SystemRoot: winDir, PATH: join(winDir, 'System32'), TEMP: process.env.TEMP, TMP: process.env.TMP }
  : { PATH: '/usr/bin:/bin', LANG: 'C' }
const api = 'https://api.github.com/repos/openai/codex/releases/latest'
// The standalone CLI archive omits the sibling used for Code Mode calls.
// Always take both executables from the same release package.
export const { binaries, assetName } = runtimePackage
const archiveLimit = 256 * 1024 * 1024
const binaryLimit = 512 * 1024 * 1024
// From the official executable's designated requirement (codesign -d -r-).
// In particular, a valid ad hoc signature or a different Apple team is not enough.
const publisher =
  'anchor apple generic and ' +
  'certificate 1[field.1.2.840.113635.100.6.2.6] exists and ' +
  'certificate leaf[field.1.2.840.113635.100.6.1.13] exists and ' +
  'certificate leaf[subject.OU] = "2DC432GLL2"'
export type Release = { version: string; size: number; sha256: string }
export type Progress = (received: number, total: number) => void

export function stable(version: unknown): version is string {
  return typeof version === 'string' && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(version)
}
export function newer(a: string, b: string) {
  if (!stable(a) || !stable(b)) throw Error('Неизвестный формат версии Codex.')
  const [major, minor, patch] = a.split('.').map(Number)
  const [x, y, z] = b.split('.').map(Number)
  return (major - x || minor - y || patch - z) > 0
}
function downloadUrl(version: string) {
  if (!stable(version)) throw Error('Некорректный номер версии Codex.')
  return 'https://github.com/openai/codex/releases/download/rust-v' + version + '/' + assetName
}

export function parseRelease(info: unknown): Release {
  const fail = () => Error('Не удалось проверить сведения о выпуске Codex.')
  if (!info || typeof info !== 'object') throw fail()
  const { tag_name: tag, prerelease, draft, assets } = info as Record<string, unknown>
  if (
    typeof tag !== 'string' ||
    !tag.startsWith('rust-v') ||
    prerelease !== false ||
    draft !== false ||
    !Array.isArray(assets)
  )
    throw fail()
  const version = tag.slice(6)
  const matches = assets.filter((a) => a?.name === assetName)
  const file = matches[0]
  if (
    !stable(version) ||
    matches.length !== 1 ||
    file.browser_download_url !== downloadUrl(version) ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0 ||
    file.size > archiveLimit ||
    typeof file.digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(file.digest)
  )
    throw fail()
  return { version, size: file.size, sha256: file.digest.slice(7) }
}

async function* bytes(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw Error('Ответ GitHub недоступен или слишком велик.')
  }
  const reader = response.body.getReader()
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      if ((total += value.length) > limit) throw Error('Слишком большой ответ GitHub.')
      yield value
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
export async function latestRelease(signal: AbortSignal): Promise<Release> {
  const response = await fetch(api, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'eltex-developer-studio' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  const chunks: Uint8Array[] = []
  for await (const chunk of bytes(response, 2 * 1024 * 1024)) chunks.push(chunk)
  return parseRelease(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

async function archiveResponse(version: string, signal: AbortSignal) {
  const init = { redirect: 'manual', signal, headers: { 'User-Agent': 'eltex-developer-studio' } } as const
  const response = await fetch(downloadUrl(version), init)
  if (response.status !== 302) return response
  await response.body?.cancel()
  const url = new URL(response.headers.get('location') ?? '')
  if (
    !['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'].includes(
      url.origin,
    ) ||
    url.username ||
    url.password
  )
    throw Error('Недопустимый адрес загрузки Codex.')
  return fetch(url, { ...init, redirect: 'error' })
}

export async function downloadRelease(
  release: Release,
  dir: string,
  signal: AbortSignal,
  progress: Progress,
) {
  const response = await archiveResponse(
    release.version,
    AbortSignal.any([signal, AbortSignal.timeout(600000)]),
  )
  const hash = createHash('sha256')
  let received = 0,
    last = 0
  async function* payload() {
    for await (const chunk of bytes(response, release.size)) {
      hash.update(chunk)
      received += chunk.length
      if (Date.now() - last >= 120) {
        last = Date.now()
        progress(received, release.size)
      }
      yield chunk
    }
  }
  const archive = join(dir, 'codex.tar.gz')
  await pipeline(payload(), createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal })
  if (received !== release.size || hash.digest('hex') !== release.sha256)
    throw Error('Контрольная сумма Codex не совпадает.')
  progress(received, release.size)
}

// tar writes each fixed member to stdout. Archive paths, links, owners and
// permissions are never materialized in the file system, even for malformed tar.
export async function extractRelease(dir: string, signal: AbortSignal) {
  const archive = join(dir, 'codex.tar.gz')
  for (const name of binaries) {
    signal.throwIfAborted()
    await extractMember(archive, name, join(dir, name), signal)
  }
  await unlink(archive)
}

async function extractMember(archive: string, name: string, binary: string, signal: AbortSignal) {
  const tar = windows ? join(winDir, 'System32', 'tar.exe') : '/usr/bin/tar'
  const child = spawn(tar, ['-xOf', archive, '--', 'bin/' + name], {
    env: systemEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    signal,
    timeout: 60000,
  })
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => (code === 0 ? resolve() : reject(Error('Не удалось распаковать Codex.'))))
  })
  async function* content() {
    let size = 0
    for await (const chunk of child.stdout) {
      if ((size += chunk.length) > binaryLimit) throw Error('Слишком большой исполняемый файл Codex.')
      yield chunk
    }
    if (!size) throw Error('В архиве отсутствует исполняемый файл Codex.')
  }
  try {
    await Promise.all([
      done,
      pipeline(content(), createWriteStream(binary, { flags: 'wx', mode: 0o600 }), { signal }),
    ])
  } catch (error) {
    child.kill()
    throw error
  }
  if (!windows) await chmod(binary, 0o755)
}

async function verifyExecutable(binary: string, name: (typeof binaries)[number], signal?: AbortSignal) {
  const stat = await lstat(binary)
  if (!stat.isFile() || stat.size > binaryLimit || (!windows && (stat.mode & 0o6022 || !(stat.mode & 0o100))))
    throw Error('Недопустимый файл Codex.')
  if (process.platform !== 'darwin') {
    // Without Apple's signing requirement, only trust the exact pinned
    // executables bundled by this build, even if a newer archive is available.
    if (!(await matchesDigest(binary, runtimePackage.digests[name])))
      throw Error('Контрольная сумма исполняемого файла Codex не совпадает.')
    return
  }
  // Read the Mach-O header directly. lipo on a clean Mac requires developer tools.
  const file = await open(binary, 'r')
  try {
    const header = Buffer.alloc(8)
    await file.read(header, 0, 8, 0)
    const cpu = process.arch === 'arm64' ? 0x0100000c : 0x01000007
    if (header.readUInt32LE(0) !== 0xfeedfacf || header.readUInt32LE(4) !== cpu)
      throw Error('Архитектура Codex не совпадает с архитектурой приложения.')
  } finally {
    await file.close()
  }
  const requirement = 'identifier "' + name + '" and ' + publisher
  await run('/usr/bin/codesign', ['--verify', '--strict', '--test-requirement==' + requirement, binary], {
    env: systemEnv,
    signal,
    timeout: 15000,
    maxBuffer: 16384,
  })
}

// Check the pair on every startup, including old cached updates. A newer
// single-file installation must never displace a complete bundled runtime.
export async function verifyBinary(binary: string, signal?: AbortSignal): Promise<string> {
  for (const name of binaries) {
    await verifyExecutable(name === binaries[0] ? binary : join(dirname(binary), name), name, signal)
  }
  const result = await run(binary, ['--version'], {
    env: systemEnv,
    windowsHide: true,
    signal,
    timeout: 15000,
    maxBuffer: 16384,
  })
  const text = result.stdout.trim()
  const version = text.slice('codex-cli '.length)
  if (!text.startsWith('codex-cli ') || !stable(version)) throw Error('Не удалось проверить версию Codex.')
  return version
}
