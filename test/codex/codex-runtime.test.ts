import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RuntimeState } from '../../src/codex/api.ts'
import { createRuntime } from '../../src/codex/runtime.ts'
import {
  type Release,
  type Progress,
  assetName,
  binaries,
  downloadRelease,
  extractRelease,
  newer,
  parseRelease,
  stable,
} from '../../src/codex/runtime-files.ts'
import { codexPackage, matchesDigest } from '../../src/codex/runtime-package.ts'

const [cli, host] = binaries
const windows = process.platform === 'win32'
// These simulate the signed macOS updater and its private POSIX version store.
const signedUpdate = windows ? test.skip : test
const companion = (cli: string) => join(dirname(cli), host)

async function scratch(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'spicebridge-runtime-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function fixture(t: test.TestContext) {
  const root = await scratch(t)
  const bundled = join(root, 'bundle'),
    versions = join(root, 'codex', 'versions')
  await mkdir(bundled)
  const original = join(bundled, cli)
  await writeFile(original, '0.9.9')
  await writeFile(companion(original), 'host 0.9.9')
  const history: RuntimeState[] = []
  const io = {
    bundledOnly: false,
    async verifyBinary(file: string) {
      const version = await readFile(file, 'utf8')
      if (!stable(version)) throw Error('invalid binary')
      if ((await readFile(companion(file), 'utf8')) !== 'host ' + version) throw Error('invalid host signature')
      return version
    },
    async latestRelease() {
      return { version: '0.10.0', size: 128, sha256: '0'.repeat(64) }
    },
    async downloadRelease(release: Release, folder: string, _: AbortSignal, progress: Progress) {
      progress(64, release.size)
      await writeFile(join(folder, 'codex.tar.gz'), release.version)
      progress(128, release.size)
    },
    async extractRelease(folder: string) {
      const data = await readFile(join(folder, 'codex.tar.gz'))
      await writeFile(join(folder, cli), data)
      await writeFile(join(folder, host), 'host ' + data)
      await rm(join(folder, 'codex.tar.gz'))
    },
  }
  function launch(overrides = {}, probe = async () => {}) {
    const instance = createRuntime({ root, bundled, probe, notify: (s) => history.push(s) }, { ...io, ...overrides })
    t.after(() => instance.close())
    return instance
  }
  return { launch, history, versions, original, root }
}

test('each supported target pins its own archive, CLI and companion', async (t) => {
  const root = await scratch(t)
  const entries = [
    ['darwin', 'arm64', 'aarch64-apple-darwin'],
    ['darwin', 'x64', 'x86_64-apple-darwin'],
    ['linux', 'x64', 'x86_64-unknown-linux-musl'],
    ['win32', 'x64', 'x86_64-pc-windows-msvc'],
  ] as const
  const digests = new Set<string>()
  for (const [platform, arch, triple] of entries) {
    const pkg = codexPackage(platform, arch)
    assert.equal(pkg.assetName, 'codex-package-' + triple + '.tar.gz')
    const ext = platform === 'win32' ? '.exe' : ''
    assert.deepEqual(pkg.binaries, ['codex' + ext, 'codex-code-mode-host' + ext])
    assert.ok(pkg.pin.size > 0 && pkg.pin.size < 256 * 1024 * 1024)
    for (const hash of [pkg.pin.sha256, ...pkg.binaries.map((name) => pkg.digests[name])]) {
      assert.match(hash, /^[a-f0-9]{64}$/)
      assert.ok(!digests.has(hash))
      digests.add(hash)
    }
  }
  assert.throws(() => codexPackage('linux', 'ia32'))
  const file = join(root, 'test')
  await writeFile(file, 'trusted')
  const digest = createHash('sha256').update('trusted').digest('hex')
  assert.equal(await matchesDigest(file, digest), true)
  await writeFile(file, 'modified')
  assert.equal(await matchesDigest(file, digest), false)
})

test('bundled-only targets never launch cached updates or contact the release API', async (t) => {
  const { launch, original, versions } = await fixture(t)
  const cached = join(versions, '1.0.0-ABC123')
  await mkdir(cached, { recursive: true, mode: 0o700 })
  await writeFile(join(cached, cli), '1.0.0')
  await writeFile(join(cached, host), 'host 1.0.0')
  let requests = 0
  const bundled = () =>
    launch({
      bundledOnly: true,
      latestRelease() {
        requests++
      },
    })
  const runtime = bundled()
  await runtime.check()
  assert.equal(runtime.binary(), original)
  assert.equal(runtime.state().phase, 'ready')
  await rm(companion(original))
  const damaged = bundled()
  await damaged.check()
  assert.equal(damaged.state().phase, 'error')
  assert.throws(() => damaged.binary())
  assert.equal(requests, 0)
})

test('Codex release selection is numeric and pinned to the active platform asset', () => {
  const name = assetName
  const asset = {
    name,
    size: 101,
    digest: 'sha256:' + '1'.repeat(64),
    browser_download_url: 'https://github.com/openai/codex/releases/download/rust-v0.180.0/' + name,
  }
  const metadata = { tag_name: 'rust-v0.180.0', draft: false, prerelease: false, assets: [asset] }
  assert.equal(parseRelease(metadata).version, '0.180.0')
  assert.equal(newer('0.180.0', '0.99.99'), true)
  assert.equal(newer('0.180.0', '0.180.0'), false)
  for (const tag of ['0.180.1-alpha.1', '01.1.1', '1.2', '2.3.4/../', '0.0.1\n']) assert.equal(stable(tag), false)
  for (const diff of [
    { prerelease: true },
    { draft: true },
    { tag_name: 'rust-v0.180.0-beta.1' },
    { assets: [{ ...asset, name: 'codex-aarch64-apple-darwin.tar.gz' }] },
    { assets: [asset, asset] },
    { assets: [{ ...asset, browser_download_url: 'https://example.org/fake' }] },
    { assets: [{ ...asset, digest: 'missing' }] },
    { assets: [{ ...asset, size: 1e10 }] },
  ])
    assert.throws(() => parseRelease({ ...metadata, ...diff }))
})

test('only the two fixed package members are unpacked and both are required', async (t) => {
  const root = await scratch(t)
  const source = join(root, 'source')
  const bin = join(source, 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, cli), 'CLI')
  await writeFile(join(bin, 'codex-exec-server'), 'unused')
  for (const kind of windows ? ['missing', 'valid'] : ['missing', 'link', 'valid']) {
    if (kind === 'link') await symlink(cli, join(bin, host))
    if (kind === 'valid') {
      await rm(join(bin, host), { force: true })
      await writeFile(join(bin, host), 'host')
    }
    const dir = await mkdtemp(join(root, 'stage-'))
    execFileSync(windows ? 'tar.exe' : '/usr/bin/tar', ['-czf', join(dir, 'codex.tar.gz'), 'bin'], { cwd: source })
    const extract = extractRelease(dir, AbortSignal.timeout(10000))
    if (kind !== 'valid') {
      await assert.rejects(extract)
      continue
    }
    await extract
    assert.deepEqual((await readdir(dir)).sort(), [cli, host].sort())
    assert.equal(await readFile(join(dir, cli), 'utf8'), 'CLI')
    assert.equal(await readFile(join(dir, host), 'utf8'), 'host')
    if (!windows) for (const name of binaries) assert.equal((await stat(join(dir, name))).mode & 0o777, 0o755)
  }
})

test('Codex rejects redirected origins, incorrect digests and oversized downloads before unpacking', async (t) => {
  const root = await scratch(t)
  const payload = 'test'
  const release = { version: '0.180.0', size: 4, sha256: createHash('sha256').update(payload).digest('hex') }
  const fake = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 302, headers: { location: 'https://unknown.example/download' } }),
  )
  const get = async (release: Release) =>
    downloadRelease(release, await mkdtemp(join(root, 'stage-')), AbortSignal.timeout(1000), () => {})
  await assert.rejects(get(release))
  assert.equal(fake.mock.calls.length, 1)
  fake.mock.mockImplementation(async () => new Response(payload))
  await assert.rejects(get({ ...release, sha256: 'a'.repeat(64) }))
  await assert.rejects(get({ ...release, size: 3 }))
  await get(release)
})

signedUpdate(
  'startup works offline, simultaneous checks coalesce and activation follows a successful handshake',
  async (t) => {
    const { launch, history, original, versions } = await fixture(t)
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>()
    let checks = 0
    const runtime = launch(
      {
        async latestRelease() {
          checks++
          return { version: '0.10.0', size: 128, sha256: '0'.repeat(64) }
        },
      },
      async () => {
        entered.resolve()
        await gate.promise
      },
    )
    await runtime.init()
    assert.equal(checks, 0)
    assert.equal(runtime.binary(), original)
    const one = runtime.check(),
      two = runtime.check()
    await entered.promise
    assert.equal(runtime.binary(), original)
    assert.equal(await readFile(companion(runtime.binary()), 'utf8'), 'host 0.9.9')
    assert.equal(runtime.state().phase, 'installing')
    assert.ok((await readdir(versions)).every((name) => name.startsWith('.partial-')))
    gate.resolve()
    await Promise.all([one, two])
    assert.equal(checks, 1)
    assert.equal(runtime.state().version, '0.10.0')
    assert.equal(await readFile(runtime.binary(), 'utf8'), '0.10.0')
    assert.equal(await readFile(companion(runtime.binary()), 'utf8'), 'host 0.10.0')
    assert.equal(runtime.state().phase, 'ready')
    assert.equal(runtime.state().progress, 100)
    assert.equal(history.find((s) => s.received === 64)?.total, 128)
    assert.equal(await readFile(original, 'utf8'), '0.9.9')
    assert.equal(await readFile(companion(original), 'utf8'), 'host 0.9.9')
    assert.deepEqual(
      history.map((s) => s.phase),
      ['idle', 'checking', 'downloading', 'downloading', 'downloading', 'verifying', 'installing', 'ready'],
    )
    const restart = launch({
      async latestRelease() {
        throw Error('offline')
      },
    })
    await restart.init()
    assert.equal(restart.binary(), runtime.binary())
    await restart.check()
    assert.equal(restart.state().phase, 'error')
    assert.equal(restart.binary(), runtime.binary())
    await writeFile(runtime.binary(), 'corrupt')
    const recovery = launch()
    await recovery.init()
    assert.equal(recovery.binary(), original)
  },
)

signedUpdate(
  'invalid signatures, unexpected binary versions and incompatible App Servers keep the last good CLI',
  async (t) => {
    const { launch, versions } = await fixture(t)
    const first = launch()
    await first.check()
    const previous = first.binary()
    const next = {
      async latestRelease() {
        return { version: '0.11.0', size: 128, sha256: '0'.repeat(64) }
      },
    }
    for (const attempt of ['invalid', 'missing', 'invalid-host', 'missing-host', 'older', 'incompatible']) {
      let probes = 0
      const runtime = launch(
        {
          ...next,
          ...(attempt === 'incompatible'
            ? {}
            : {
                async extractRelease(dir: string) {
                  const version = attempt === 'older' ? '0.10.0' : '0.11.0'
                  if (attempt !== 'missing')
                    await writeFile(join(dir, 'codex'), attempt === 'invalid' ? 'bad' : version)
                  if (attempt !== 'missing-host')
                    await writeFile(join(dir, host), attempt === 'invalid-host' ? 'bad' : 'host ' + version)
                },
              }),
        },
        async () => {
          probes++
          throw Error('broken handshake')
        },
      )
      await runtime.check()
      assert.equal(probes, attempt === 'incompatible' ? 1 : 0)
      assert.equal(runtime.state().phase, 'error')
      assert.equal(runtime.binary(), previous)
      assert.equal(await readFile(previous, 'utf8'), '0.10.0')
      assert.equal(await readFile(companion(previous), 'utf8'), 'host 0.10.0')
      assert.equal((await readdir(versions)).length, 1)
    }
    const restart = launch()
    await restart.init()
    assert.equal(restart.binary(), previous)
  },
)

signedUpdate('legacy CLI-only updates never shadow a complete offline bundle', async (t) => {
  const { launch, versions, original } = await fixture(t)
  const legacy = join(versions, '1.2.0-ABC123')
  await mkdir(legacy, { recursive: true, mode: 0o700 })
  await writeFile(join(legacy, 'codex'), '1.2.0')
  const runtime = launch({
    async latestRelease() {
      throw Error('offline')
    },
  })
  await runtime.check()
  assert.equal(runtime.binary(), original)
  assert.equal(await readFile(companion(runtime.binary()), 'utf8'), 'host 0.9.9')
})

signedUpdate('startup ignores local update symlinks, cleans partial downloads and never downgrades', async (t) => {
  const { launch, versions, root, original } = await fixture(t)
  await mkdir(versions, { recursive: true, mode: 0o700 })
  const partial = join(versions, '.partial-AB03cd')
  await mkdir(partial, { mode: 0o700 })
  await writeFile(join(partial, 'codex'), '1.1.0')
  await writeFile(join(partial, host), 'host 1.1.0')
  const foreign = join(root, 'some-other-dir')
  await mkdir(foreign, { mode: 0o700 })
  await writeFile(join(foreign, 'codex'), '1.2.0')
  await writeFile(join(foreign, host), 'host 1.2.0')
  await symlink(foreign, join(versions, '1.2.0-ABC123'))
  const runtime = launch({
    async latestRelease() {
      return { version: '0.9.8', size: 128, sha256: '0'.repeat(64) }
    },
  })
  await runtime.check()
  assert.equal(runtime.state().phase, 'ready')
  assert.equal(runtime.binary(), original)
  assert.deepEqual(await readdir(versions), ['1.2.0-ABC123'])
  assert.equal(await readFile(join(foreign, 'codex'), 'utf8'), '1.2.0')
})

signedUpdate('shutting down mid-download aborts and cannot promote a partial CLI', async (t) => {
  const { launch, versions } = await fixture(t)
  const entered = Promise.withResolvers<void>()
  const runtime = launch({
    downloadRelease(_: Release, dir: string, signal: AbortSignal) {
      entered.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('closed')), { once: true }))
    },
  })
  const check = runtime.check()
  await entered.promise
  runtime.close()
  await check
  assert.deepEqual(await readdir(versions), [])
  assert.throws(() => runtime.binary())
})
