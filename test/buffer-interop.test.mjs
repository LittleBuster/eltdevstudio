// BUFFER512_ROOT=../buffer512 node --test test/buffer-interop.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { DirectBoard } from '../src/buffer/direct.ts'
import { createHost } from '../src/buffer/host.ts'
import { listen, vmSpeedTestTool } from '../src/buffer/transport.ts'

const guestRoot = process.env.BUFFER512_ROOT
const skip = !guestRoot ? 'Set BUFFER512_ROOT to a Buffer512 checkout' : process.platform === 'win32' && 'POSIX guest'
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

async function connect({ t, cleanup, home, project }, embedded = false) {
  const guestRequire = createRequire(resolve(guestRoot, 'package.json'))
  const { createGuestApp } = guestRequire('./desktop/guest.cjs')
  const { folderStore } = guestRequire('./desktop/folder.cjs')
  const { makeStore } = guestRequire('./work/profile.cjs')
  const { allTools } = guestRequire('./work/dev-tools.cjs')
  const timing = {
    poll: 3, tick: 4, retry: 100, invitePoll: 10, invite: 3000, acceptWait: 1000,
    finish: 120, wait: 5000, handshake: 3000, watchdog: 3000, total: 15000,
  }
  // Only the SPICE connection is simulated. Both peers run their own wire protocol.
  const host = createHost({
    root: home, storage: null, version: '0.1.0', path: process.execPath, args: ['--mcp'],
    automatic: { timing, initial: 100, retry: 100, heartbeat: embedded ? 50 : 10000 },
    bind: (id) => ({ id, title: 'Ubuntu' }),
    unbind() {},
    send(id, text) {
      assert.equal(id, 'vm')
      guestBoard.accept(text)
    },
    copy: () => assert.fail('Unexpected local clipboard access'),
    releases: () => assert.fail('Unexpected external link'),
    notify() {},
  })
  cleanup.defer(host.close)
  let heartbeats = 0
  const guestBoard = new DirectBoard((text) => {
    if (text.startsWith('B512 INDEX ')) heartbeats++
    host.receive('vm', text)
  })
  host.available('vm')
  const guest = createGuestApp(guestBoard, {
    folders: folderStore(home, home),
    store: makeStore('linux', home),
    version: guestRequire('./package.json').version,
    timing,
  })
  cleanup.defer(async () => {
    await guest.close()
    guestBoard.close()
  })
  await guest.handle({ seq: 1, action: 'mcpChooseFolder', chosen: project })
  const enabled = await guest.handle({ seq: 2, action: 'mcpAutoOn' })
  assert.equal(enabled.autoEnabled, true, enabled.notice)

  await t.waitFor(() => assert.equal(host.auto, 'connected'), { interval: 10, timeout: 5000 })
  const token = randomUUID()
  const stop = listen(home, host.createPeer, assert.fail, (value) => value === token)
  cleanup.defer(() => {
    stop()
    rmdirSync(join('/tmp', 'spicebridge512-' + sha256(home).slice(0, 32)))
  })

  // Use the real stdio entry so embedded tools are registered by Studio itself.
  const entry = `import { serveStdio } from './src/buffer/stdio.ts'
    process.exitCode = await serveStdio(process.argv[1], '0.1.0', process.argv.slice(2))`
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', entry, home, '--mcp', embedded ? '--embedded' : '--session-edits',
  ], {
    cwd: join(import.meta.dirname, '..'), env: { ...process.env, SPICEBRIDGE_SESSION: token },
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 50000,
  })
  const exited = once(child, 'close')
  cleanup.defer(async () => {
    child.stdin.end()
    assert.deepEqual(await exited, [0, null])
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  async function request(method, params) {
    send({ id: ++id, method, params })
    const line = await lines.next()
    assert.ok(!line.done, 'MCP exited before replying to ' + method)
    const reply = JSON.parse(line.value)
    assert.ok(!reply.error, reply.error?.message)
    assert.equal(reply.id, id)
    assert.ok(!reply.result.isError, reply.result.content?.[0].text)
    return reply.result
  }
  await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'interop', version: '1' },
  })
  send({ method: 'notifications/initialized' })
  // Studio customizes connection instructions while preserving shared tool contracts.
  const schemas = (tools) => Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema]))
  const tools = schemas((await request('tools/list')).tools)
  if (embedded) assert.deepEqual(tools[vmSpeedTestTool.name], vmSpeedTestTool.inputSchema)
  else assert.deepEqual(tools, schemas(allTools))
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).content[0].text
  if (!embedded) assert.match(await call('start_edit_session'), /автоматически/)
  return { call, heartbeats: () => heartbeats }
}

function fixture(t) {
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-interop-')))
  const previous = process.env.HOME
  // The guest stores its SQLite index relative to os.homedir().
  process.env.HOME = home
  cleanup.defer(() => {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  assert.equal(homedir(), home)
  const project = join(home, 'project')
  mkdirSync(project)
  return { t, cleanup, home, project }
}

test('embedded speed test uses the active Buffer512 session without a UI or VM Use', { skip, timeout: 60000 }, async (t) => {
  const { call, heartbeats } = await connect(fixture(t), true)
  const result = JSON.parse(await call('vm_speed_test'))
  for (const direction of [result.toVm, result.fromVm]) {
    assert.equal(direction.maxVerifiedBytes, 65536)
    assert.equal(direction.atLeast, true)
    assert.ok(direction.bytesPerSecond > 0)
    assert.equal(direction.mcpSized.frameBytes, 512)
    assert.ok(direction.mcpSized.bytesPerSecond > 0)
  }
  assert.ok(result.rttMs.p95 > 0)
  assert.equal(result.mcpFrameLimitBytes, 512)
  // The idle monitor must resume even if the last response exceeded 512 B.
  const before = heartbeats()
  await t.waitFor(() => assert.ok(heartbeats() > before, 'No heartbeat after the test'), { timeout: 3000 })
  // A normal signed query must still work with the same grant and counters.
  const stats = JSON.parse(await call('transfer_stats'))
  assert.ok(stats.toUbuntu.bytes >= result.toVm.maxVerifiedBytes)
})

test('Studio MCP reads and edits large C files with a real Buffer512 guest', { skip, timeout: 60000 }, async (t) => {
  const context = fixture(t)
  const { project } = context
  const padding = '/*' + 'я'.repeat(509) + ' */\n'
  assert.equal(Buffer.byteLength(padding), 1024)
  const before = 'int flags = 0;'
  const source = (lines) => padding.repeat(lines) + before + '\n'
  writeFileSync(join(project, 'driver.c'), source(109))
  const { call } = await connect(context)

  for (const [path, lines] of [['driver.c', 109], ['large.c', 2048]]) {
    const content = source(lines)
    if (path === 'large.c') await call('create_file', { path, content })
    const info = JSON.parse(await call('file_info', { path }))
    assert.equal(info.bytes, Buffer.byteLength(content))
    assert.equal(info.sha256, sha256(content))
    const range = { path, start_line: lines + 1, end_line: lines + 1 }
    await call('edit_file', { path, old_text: before, new_text: 'int flags = 1;' })
    const page = JSON.parse(await call('read_source', range))
    assert.equal(page.text, 'int flags = 1;')
    await call('edit_lines', { ...range, expected_sha256: page.sha256, new_text: 'int flags = 2;' })
    await call('multi_edit', { edits: [{ path, old_text: 'flags = 2', new_text: 'flags = 3' }] })
    const patch = `--- a/${path}\n+++ b/${path}\n@@ -${lines + 1} +${lines + 1} @@\n-int flags = 3;\n+int flags = 4;\n`
    await call('apply_patch', { patch })
    const expected = content.replace(before, 'int flags = 4;')
    assert.equal(sha256(readFileSync(join(project, path))), sha256(expected))
    assert.equal(JSON.parse(await call('read_source', range)).text, 'int flags = 4;')
    assert.equal(JSON.parse(await call('file_info', { path })).sha256, sha256(expected))
  }
  await call('end_edit_session')
})
