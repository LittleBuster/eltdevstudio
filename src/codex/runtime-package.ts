import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'

// Archive digests from https://github.com/openai/codex/releases/tag/rust-v0.180.0
// plus the digests of the two unmodified bin/ members. Both Linux distributions
// use the same statically linked musl build.
const version = '0.180.0'
const targets = {
  'darwin-arm64': {
    triple: 'aarch64-apple-darwin',
    size: 177929905,
    sha256: '5f97f7d00c22de7823bfd2da5561a0f76c444749b7b0917fd6ffaa33831934b1',
    cli: '80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c',
    host: '00038cc642d3e9ffe1d0418f984aa3c2947639db734116958d767293149fecad',
  },
  'darwin-x64': {
    triple: 'x86_64-apple-darwin',
    size: 192443768,
    sha256: 'e3f772f590c2faf3bfee44c96b3c24f6491cc5b142356a32a567110afede27de',
    cli: '7ce6b3eb5897d4606b5640a6ebafd35ff8dc991108843feff05ce29abb081eaa',
    host: 'bb3f80ed65793296411add88f6a63786db9e0f8032cf254c5351b68b69edbeac',
  },
  'linux-x64': {
    triple: 'x86_64-unknown-linux-musl',
    size: 199672769,
    sha256: '2cb8bcc392ab7d5a18e767bbd7350fbd88d499ada25d6ba7baaf33dc10b70cb2',
    cli: '046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b',
    host: '9bfdaf2e6b076332cef23bc463e7546688400a5cb2ea9ccce45d31c0be907012',
  },
  'win32-x64': {
    triple: 'x86_64-pc-windows-msvc',
    size: 209374184,
    sha256: 'd2a45511115ca306fe7827d55e202af3ac25a200962a6ac4cdbb35a621dcfa8b',
    cli: '1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2',
    host: '117cfe4509a3f0510c40962d47e8032203caf97e3406a9d516306e92118e8936',
  },
}

export function codexPackage(platform: NodeJS.Platform, arch: string) {
  const key = `${platform}-${arch}`
  const target = targets[key as keyof typeof targets]
  if (!target) throw Error('Нет комплекта Codex для ' + key)
  const suffix = platform === 'win32' ? '.exe' : ''
  const binaries = ['codex' + suffix, 'codex-code-mode-host' + suffix] as const
  return {
    assetName: 'codex-package-' + target.triple + '.tar.gz',
    pin: { version, size: target.size, sha256: target.sha256 },
    binaries,
    digests: { [binaries[0]]: target.cli, [binaries[1]]: target.host },
  }
}

export const runtimePackage = codexPackage(process.platform, process.arch)

export async function matchesDigest(path: string, expected: string) {
  try {
    if (!(await lstat(path)).isFile()) return false
    const hash = createHash('sha256')
    for await (const part of createReadStream(path)) hash.update(part)
    return hash.digest('hex') === expected
  } catch {
    return false
  }
}
