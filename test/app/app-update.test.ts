import test, { type TestContext } from 'node:test'
import type { AppUpdate } from '../../src/codex/api.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, statSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppUpdater, parseAppRelease } from '../../src/app/app-update.ts'
import { macUpdateArch, matchesMacExecutable } from '../../src/app/app-update-macos.ts'

const body = Buffer.from('QA DMG')
function metadata(arch = 'arm64') {
  const name = 'eltex-developer-studio-0.10.0-' + arch + '.dmg'
  return {
    tag_name: 'v0.10.0',
    draft: false,
    prerelease: false,
    body: 'Обновление',
    assets: [
      {
        name,
        state: 'uploaded',
        size: body.length,
        digest: 'sha256:' + createHash('sha256').update(body).digest('hex'),
        browser_download_url: 'https://github.com/LittleBuster/eltdevstudio/releases/download/v0.10.0/' + name,
      },
    ],
  }
}
function folder(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'spicebridge-install-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function fixture(
  t: TestContext,
  respond: (n: number, signal: AbortSignal) => Response | Promise<Response>,
  override: Partial<Parameters<typeof createAppUpdater>[0]> = {},
  arch: ReturnType<typeof macUpdateArch> = 'arm64',
) {
  const dir = folder(t)
  const calls: string[] = [],
    events: AppUpdate[] = [],
    actions: string[] = []
  const updater = createAppUpdater(
    {
      appPath: join(dir, 'Eltex Developer Studio.app'),
      version: '0.9.9',
      canInstall: () => true,
      notify: (s) => events.push(s),
      quit: () => actions.push('quit'),
      ...override,
    },
    async () => {
      actions.push('prepare')
      const path = join(dir, 'release.dmg')
      return {
        path,
        async verify(version) {
          assert.deepEqual(readFileSync(path), body)
          assert.equal(version, '0.10.0')
          actions.push('verify')
        },
        async start() {
          actions.push('start')
        },
        async dispose() {
          actions.push('dispose')
        },
      }
    },
    arch,
  )
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit & { signal: AbortSignal }) => {
    assert.equal(new Headers(init.headers).has('authorization'), false)
    assert.equal(new URL(url).protocol, 'https:')
    assert.notEqual(init.redirect, 'follow')
    calls.push(String(url))
    return await respond(calls.length, init.signal)
  })
  t.after(() => updater.close())
  return { ...updater, calls, events, actions }
}

test('only macOS on x64 or arm64 can check or install DMGs', async (t) => {
  for (const [platform, cpu] of [
    ['linux', 'x64'],
    ['win32', 'x64'],
    ['darwin', 'ia32'],
  ] as const) {
    assert.equal(macUpdateArch(platform, cpu), null)
  }
  const updater = fixture(t, () => Response.json(metadata()), {}, null)
  assert.equal((await updater.request('check')).phase, 'idle')
  assert.match((await updater.request('install')).message ?? '', /GitHub/)
  assert.deepEqual(updater.calls, [])
  assert.deepEqual(updater.actions, [])
  assert.deepEqual(updater.events, [])
})

for (const [arch, cpu] of [
  ['arm64', 0x0100000c],
  ['x64', 0x01000007],
] as const) {
  test('select only the ' + arch + ' DMG from a multi-platform release', async (t) => {
    assert.equal(macUpdateArch('darwin', arch), arch)
    const current = metadata(arch)
    const wrong = metadata(arch === 'x64' ? 'arm64' : 'x64')
    assert.throws(() => parseAppRelease(wrong, '0.9.9', arch))
    const data = {
      ...current,
      assets: [...wrong.assets, { name: 'eltex-developer-studio-0.10.0-windows-x64.exe' }, ...current.assets],
    }
    const u = fixture(t, (n) => (n === 1 ? Response.json(data) : new Response(body)), {}, arch)
    assert.equal((await u.request('check')).phase, 'available')
    assert.equal(u.calls[0], 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases/latest')
    await u.request('install')
    assert.equal(u.calls[1], metadata(arch).assets[0].browser_download_url)
    assert.deepEqual(u.actions, ['prepare', 'verify', 'start', 'quit'])
  })

  test('reject mismatched or invalid ' + arch + ' Mach-O executable headers', () => {
    const header = Buffer.alloc(16)
    header.writeUInt32LE(0xfeedfacf)
    header.writeUInt32LE(cpu, 4)
    header.writeUInt32LE(2, 12)
    assert.ok(matchesMacExecutable(header, arch))
    assert.ok(!matchesMacExecutable(header, arch === 'x64' ? 'arm64' : 'x64'))
    assert.ok(!matchesMacExecutable(header.subarray(0, 15), arch))
    header.writeUInt32LE(6, 12)
    assert.ok(!matchesMacExecutable(header, arch))
    header.writeUInt32LE(2, 12)
    header.writeUInt32LE(0xcafebabe)
    assert.ok(!matchesMacExecutable(header, arch))
  })
}

test('release metadata requires one exact, stable arm64 artifact with a GitHub digest', () => {
  const data = metadata()
  const parse = (input: unknown, version = '0.9.9') => parseAppRelease(input, version, 'arm64')
  assert.equal(parse(data)?.version, '0.10.0')
  for (const version of ['0.10.0', '0.10.1', '1.0.0']) assert.equal(parse(data, version), null)
  for (const diff of [
    { prerelease: true },
    { draft: true },
    { tag_name: 'v0.10.0-rc' },
    { tag_name: 'v0.010.0' },
    { assets: [] },
    { assets: [...data.assets, ...data.assets] },
  ])
    assert.throws(() => parse({ ...data, ...diff }))
  for (const diff of [
    { state: 'open' },
    { size: -1 },
    { size: 2 ** 40 },
    { digest: null },
    { name: 'test.dmg' },
    { browser_download_url: 'https://github.com/other/file' },
  ])
    assert.throws(() => parse({ ...data, assets: [{ ...data.assets[0], ...diff }] }))
})

test('pre-rename DMGs are never offered or installed, even when their tag is newer', async (t) => {
  const data = metadata()
  const old = data.assets[0]
  old.name = 'SpiceBridge512-0.10.0-arm64.dmg'
  old.browser_download_url = 'https://github.com/LittleBuster/eltdevstudio/releases/download/v0.10.0/' + old.name
  const updater = fixture(t, () => Response.json(data))
  assert.equal((await updater.request('check')).phase, 'current')
  await updater.request('install')
  assert.equal(updater.calls.length, 1)
  assert.deepEqual(updater.actions, [])

  const current = metadata().assets[0]
  data.assets.push(current)
  assert.equal(parseAppRelease(data, '0.9.9', 'arm64')?.url, current.browser_download_url)
  const url = current.browser_download_url
  for (const former of ['eltex-developer-studio', 'spicebridge512']) {
    current.browser_download_url = url.replace('/eltdevstudio/', '/' + former + '/')
    assert.throws(() => parseAppRelease(data, '0.9.9', 'arm64'))
  }
})

test('no published releases is a normal result and dismiss invalidates the previous offer', async (t) => {
  const u = fixture(t, (n) => (n === 1 ? new Response(null, { status: 404 }) : Response.json(metadata())))
  assert.equal((await u.request('check')).phase, 'current')
  assert.equal((await u.request('check')).phase, 'available')
  assert.equal((await u.request('dismiss')).phase, 'idle')
  await u.request('install')
  assert.deepEqual(u.actions, [])
  assert.equal(u.calls.length, 2)
})

test('only explicit install downloads, verifies, hands off and quits once', async (t) => {
  const u = fixture(t, (n) =>
    n === 1
      ? Response.json(metadata())
      : n === 2
        ? Response.redirect('https://release-assets.githubusercontent.com/asset?example=1', 302)
        : new Response(body),
  )
  assert.equal((await u.request('check')).notes, 'Обновление')
  assert.equal(u.calls.length, 1)
  assert.deepEqual(u.actions, [])
  await Promise.all([u.request('install'), u.request('install'), u.request('check')])
  assert.deepEqual(u.actions, ['prepare', 'verify', 'start', 'quit'])
  assert.equal(u.calls.length, 3)
  assert.equal((await u.request('state')).progress, 100)
  assert.deepEqual(
    [...new Set(u.events.map((e) => e.phase))],
    ['checking', 'available', 'downloading', 'verifying', 'installing'],
  )
})

test('an active operation prevents both initial installation and final restart', async (t) => {
  let busy = true
  const u = fixture(
    t,
    (n) => {
      if (n === 1) return Response.json(metadata())
      busy = true
      return new Response(body)
    },
    { canInstall: () => !busy },
  )
  await u.request('check')
  assert.match((await u.request('install')).message ?? '', /Codex/)
  assert.equal(u.calls.length, 1)
  busy = false
  assert.equal((await u.request('install')).phase, 'available')
  assert.deepEqual(u.actions, ['prepare', 'verify', 'dispose'])
})

test('rejects hostile redirects, truncated, extra or tampered bytes before mounting', async (t) => {
  for (const response of [
    Response.redirect('https://example.com/file', 302),
    Response.redirect('http://release-assets.githubusercontent.com/file', 302),
    new Response('123'),
    new Response('1234567'),
    new Response('123456'),
  ])
    await t.test(response.headers.get('location') || 'bad image', async (t) => {
      const u = fixture(t, (n) => (n === 1 ? Response.json(metadata()) : response))
      await u.request('check')
      assert.equal((await u.request('install')).phase, 'error')
      assert.equal(u.calls.length, 2)
      assert.deepEqual(u.actions, ['prepare', 'dispose'])
    })
})

test(
  'installer atomically replaces a mock .app and rolls it back on launch failure',
  { skip: process.platform !== 'darwin' },
  (t) => {
    const root = folder(t)
    const helper = join(root, 'installer')
    execFileSync('/usr/bin/clang', ['-Os', '-Wall', '-Werror', 'native/install-update.c', '-o', helper])
    function app(label: string, exit: number) {
      const bundle = join(root, label, 'Eltex Developer Studio.app'),
        bin = join(bundle, 'Contents', 'MacOS')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'Eltex Developer Studio'), '#!/bin/sh\nexit ' + exit + '\n', { mode: 0o700 })
      return bundle
    }
    function identity(path: string) {
      const st = statSync(path, { bigint: true })
      return st.dev + ':' + st.ino
    }
    const old = app('old', 0),
      next = app('new', 0),
      broken = app('bad', 1)
    const previous = identity(old),
      updated = identity(next)
    // Reap a harmless child. The installer only waits for this PID to be gone.
    const pid = execFileSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }).trim()
    execFileSync(helper, [old, next, previous, updated, pid], { timeout: 5000 })
    assert.equal(identity(old), updated)
    assert.equal(identity(next), previous)
    assert.throws(() => execFileSync(helper, [old, broken, updated, identity(broken), pid], { timeout: 5000 }), {
      status: 70,
    })
    assert.equal(identity(old), updated)
    assert.throws(() => execFileSync(helper, [old, broken, previous, identity(broken), pid], { timeout: 5000 }), {
      status: 74,
    })
    assert.equal(identity(old), updated)
  },
)
