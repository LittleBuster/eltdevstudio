// BUFFER512_ROOT=../buffer512 node --test test/buffer-interop.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import core from '../src/buffer/core/index.cjs'
import { DirectBoard } from '../src/buffer/direct.ts'
import { listen, proxy } from '../src/buffer/transport.ts'

const guestRoot = process.env.BUFFER512_ROOT
const skip = !guestRoot ? 'Set BUFFER512_ROOT to a Buffer512 checkout' : process.platform === 'win32' && 'POSIX guest'
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

async function connect(cleanup, home, project) {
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
  const hostBoard = new DirectBoard((text) => guestBoard.accept(text))
  const guestBoard = new DirectBoard((text) => hostBoard.accept(text))
  const guest = createGuestApp(guestBoard, {
    folders: folderStore(home, home),
    store: makeStore('linux', home),
    version: guestRequire('./package.json').version,
    timing,
  })
  cleanup.defer(async () => {
    await guest.close()
    guestBoard.close()
    hostBoard.close()
  })
  await guest.handle({ seq: 1, action: 'mcpChooseFolder', chosen: project })
  const enabled = await guest.handle({ seq: 2, action: 'mcpAutoOn' })
  assert.equal(enabled.autoEnabled, true, enabled.notice)

  const stop = listen(home, (modes) => {
    const call = core.createSessionClient(hostBoard, { ...modes, timing })
    return { call, close: call.close }
  }, () => assert.fail('Could not open private MCP socket'))
  const client = proxy(home, { snapshotOnly: false, sessionEditsOnly: true })
  const input = new PassThrough()
  const output = new PassThrough()
  const server = core.serveMcp({ input, output, version: '0.1.0', tools: core.allTools, call: client.call })
  cleanup.defer(async () => {
    input.end()
    await server
    client.close()
    stop()
    rmdirSync(join('/tmp', 'spicebridge512-' + sha256(home).slice(0, 32)))
  })

  let id = 0
  const send = (msg) => input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  async function request(method, params) {
    const next = once(output, 'data')
    send({ id: ++id, method, params })
    const [frame] = await next
    const reply = JSON.parse(frame)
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
  assert.deepEqual(schemas((await request('tools/list')).tools), schemas(allTools))
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).content[0].text
  assert.match(await call('start_edit_session'), /автоматически/)
  return call
}

test('Studio MCP reads and edits large C files with a real Buffer512 guest', { skip, timeout: 60000 }, async (t) => {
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
  const padding = '/*' + 'я'.repeat(509) + ' */\n'
  assert.equal(Buffer.byteLength(padding), 1024)
  const before = 'int flags = 0;'
  const source = (lines) => padding.repeat(lines) + before + '\n'
  writeFileSync(join(project, 'driver.c'), source(109))
  const call = await connect(cleanup, home, project)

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
