// BUFFER512_ROOT=../buffer512 node --test test/buffer/buffer-interop.test.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { summaryFor } from '../../src/buffer/core/tools/dev-tools.ts'
import { querySnapshot, validateSnapshot } from '../../src/buffer/core/tools/project.ts'
import { DirectBoard } from '../../src/buffer/direct.ts'
import { createHost } from '../../src/buffer/host.ts'
import { listen, vmSpeedTestTool } from '../../src/buffer/transport.ts'

const guestRoot = process.env.BUFFER512_ROOT
const skip = !guestRoot ? 'Set BUFFER512_ROOT to a Buffer512 checkout' : process.platform === 'win32' && 'POSIX guest'
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')

async function connect(
  { t, cleanup, home, project }: ReturnType<typeof fixture>,
  mode: 'edit' | 'embedded' | 'git' | 'snapshot' = 'edit',
  interrupt?: (text: string) => void,
) {
  assert.ok(guestRoot)
  const embedded = mode === 'embedded'
  const snapshot = mode === 'snapshot'
  const guestRequire = createRequire(resolve(guestRoot, 'package.json'))
  // TypeScript guests publish their executable modules in dist after npm run build.
  const manifest: { main: string; version: string } = guestRequire('./package.json')
  const versionFile = resolve(guestRoot, 'VERSION')
  const version =
    manifest.version === '0.0.0' && existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : manifest.version
  const compiled = manifest.main.startsWith('dist/')
  const { createGuestApp } = guestRequire(compiled ? './dist/desktop/guest.cjs' : './desktop/guest.cjs')
  const { folderStore } = guestRequire(compiled ? './dist/desktop/folder.cjs' : './desktop/folder.cjs')
  const { makeStore } = guestRequire(compiled ? './dist/transport/profile.cjs' : './work/profile.cjs')
  const { allTools } = guestRequire(compiled ? './dist/mcp/dev-tools.cjs' : './work/dev-tools.cjs')
  const timing = {
    poll: 3,
    tick: 4,
    retry: 100,
    invitePoll: 10,
    invite: 3000,
    acceptWait: 1000,
    finish: 120,
    wait: interrupt ? 750 : 5000,
    reconnect: 50,
    handshake: 3000,
    watchdog: 3000,
    total: 15000,
  }
  // Only the SPICE connection is simulated. Both peers run their own wire protocol.
  const host = createHost({
    root: home,
    storage: undefined,
    version: '0.1.0',
    path: process.execPath,
    args: ['--mcp'],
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
    interrupt?.(text)
    if (text.startsWith('B512 INDEX ')) heartbeats++
    host.receive('vm', text)
  })
  host.available('vm')
  const guest = createGuestApp(guestBoard, {
    folders: folderStore(home, home),
    store: makeStore('linux', home),
    version,
    timing,
  })
  cleanup.defer(async () => {
    await guest.close()
    guestBoard.close()
  })
  await guest.handle({ seq: 1, action: 'mcpChooseFolder', chosen: project })
  if (!snapshot) {
    const enabled = await guest.handle({ seq: 2, action: 'mcpAutoOn', git: mode === 'git' })
    assert.equal(enabled.autoEnabled, true, enabled.notice)
    await t.waitFor(() => assert.equal(host.auto, 'connected'), { interval: 10, timeout: 5000 })
  }
  const token = randomUUID()
  const stop = listen(home, host.createPeer, assert.fail, (value) => value === token)
  cleanup.defer(() => {
    stop()
    rmdirSync(join('/tmp', 'spicebridge512-' + sha256(home).slice(0, 32)))
  })

  // Use the real stdio entry so embedded tools are registered by Studio itself.
  const entry = `import { serveStdio } from './src/buffer/stdio.ts'
    process.exitCode = await serveStdio(process.argv[1], '0.1.0', process.argv.slice(2))`
  const flag = embedded ? '--embedded' : snapshot ? '--snapshot-only' : '--session-edits'
  const child = spawn(process.execPath, ['--input-type=module', '--eval', entry, home, '--mcp', flag], {
    cwd: join(import.meta.dirname, '../..'),
    env: { ...process.env, SPICEBRIDGE_SESSION: token },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 50000,
  })
  const exited = once(child, 'close')
  cleanup.defer(async () => {
    child.stdin.end()
    assert.deepEqual(await exited, [0, null])
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  async function request(method: string, params?: Record<string, unknown>, expectError = false) {
    send({ id: ++id, method, params })
    const line = await lines.next()
    assert.ok(!line.done, 'MCP exited before replying to ' + method)
    const reply = JSON.parse(line.value)
    assert.ok(!reply.error, reply.error?.message)
    assert.equal(reply.id, id)
    assert.equal(!!reply.result.isError, expectError, reply.result.content?.[0].text)
    return reply.result
  }
  await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'interop', version: '1' },
  })
  send({ method: 'notifications/initialized' })
  // Studio customizes connection instructions while preserving shared tool contracts.
  const contracts = (tools: { name: string; inputSchema: unknown; annotations?: unknown }[]) =>
    Object.fromEntries(tools.map(({ name, inputSchema, annotations }) => [name, { inputSchema, annotations }]))
  const tools = contracts((await request('tools/list')).tools)
  if (embedded) assert.deepEqual(tools[vmSpeedTestTool.name].inputSchema, vmSpeedTestTool.inputSchema)
  else assert.deepEqual(tools, contracts(allTools))
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await request('tools/call', { name, arguments: args })).content[0].text
  if (!embedded && !snapshot) assert.match(await call('start_edit_session'), /автоматически/)
  const failedCall = async (name: string, args: Record<string, unknown>): Promise<string> =>
    (await request('tools/call', { name, arguments: args }, true)).content[0].text
  return { call, failedCall, guest, heartbeats: () => heartbeats }
}

function fixture(t: test.TestContext) {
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

test(
  'embedded speed test uses the active Buffer512 session without a UI or VM Use',
  { skip, timeout: 60000 },
  async (t) => {
    const { call, heartbeats } = await connect(fixture(t), 'embedded')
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
  },
)

test('Studio MCP reads and edits large C files with a real Buffer512 guest', { skip, timeout: 60000 }, async (t) => {
  const context = fixture(t)
  const { project } = context
  const padding = '/*' + 'я'.repeat(509) + ' */\n'
  assert.equal(Buffer.byteLength(padding), 1024)
  const before = 'int flags = 0;'
  const source = (lines: number) => padding.repeat(lines) + before + '\n'
  writeFileSync(join(project, 'driver.c'), source(109))
  const { call } = await connect(context)

  for (const [path, lines] of [
    ['driver.c', 109],
    ['large.c', 2048],
  ] as const) {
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

const buildScript = 'scripts/compilation/build.ts'
const paths = [buildScript, 'src/main.cts', 'src/module.mts']
const excluded = ['scripts/build/build.ts', 'dist/main.cts', 'src/secrets.mts', 'src/.hidden.cts']
const edit = (path: string) => ({ path, old_text: 'value = 1', new_text: 'value = 2' })

test('Studio accepts TypeScript source paths and still excludes output, hidden files and secrets', () => {
  assert.ok(existsSync(join(import.meta.dirname, '../..', buildScript)), buildScript)
  const files = paths.map((path) => [path, ''])
  assert.equal(querySnapshot(files, 'list_files'), paths.join('\n'))
  assert.doesNotThrow(() => summaryFor('multi_edit', { edits: paths.map(edit) }))
  assert.doesNotThrow(() => summaryFor('git_stage', { paths }))
  for (const path of paths) assert.doesNotThrow(() => summaryFor('git_diff', { path }))
  for (const path of [...excluded, '../outside.mts', 'main.cts.bak']) {
    assert.throws(() => validateSnapshot([[path, '']]), path)
    assert.throws(() => summaryFor('multi_edit', { edits: [edit(path)] }), path)
    assert.throws(() => summaryFor('git_stage', { paths: [path] }), path)
    assert.throws(() => summaryFor('git_diff', { path }), path)
  }
})

function typescriptFixture(t: test.TestContext) {
  const context = fixture(t)
  for (const path of [...paths, ...excluded]) {
    const file = join(context.project, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'export const value = 1\n')
  }
  return context
}

test('real guest recovers lost R512 and I512 replies once, then answers Studio heartbeats', { skip, timeout: 30000 }, async (t) => {
  const context = fixture(t)
  const path = 'driver.c'
  const file = join(context.project, path)
  writeFileSync(file, 'int flags;\n')
  let lost = ''
  const { call, heartbeats } = await connect(context, 'embedded', text => {
    if (lost && text.startsWith(lost + ' S ')) {
      lost = ''
      throw Object.assign(Error('lost receipt'), { code: 'ETIMEDOUT' })
    }
  })
  lost = 'R512'
  await call('edit_file', { path, old_text: 'flags', new_text: 'flags_' })
  assert.equal(lost, '')
  assert.equal(readFileSync(file, 'utf8'), 'int flags_;\n')
  const count = heartbeats()
  await t.waitFor(() => assert.ok(heartbeats() > count), { interval: 20, timeout: 3000 })
  lost = 'I512'
  const read = JSON.parse(await call('read_source', { path }))
  assert.equal(lost, '')
  assert.equal(read.text, 'int flags_;')
  const operation = JSON.parse(await call('operation_status'))
  assert.equal(operation.operation, 'read_source')
  assert.equal(operation.status, 'ok')
})

test('Studio preserves manual edits and reports Buffer512 query failures through stdio', { skip, timeout: 30000 }, async (t) => {
  const context = fixture(t)
  const path = 'driver.c'
  const file = join(context.project, path)
  const source = 'int original;\n'
  writeFileSync(file, source)
  const { call, failedCall } = await connect(context)
  const run = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await call(name, args))
  const error = await failedCall('read_ranges', { path, ranges: [{ start_line: 1, end_line: 2 }] })
  const failed = await run('operation_status')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'query_failed')
  assert.match(error, /Диапазон/)
  assert.ok(error.includes('operation_id=' + failed.operation_id))
  const change = { path, old_text: 'original', new_text: 'updated' }
  const preview = await run('replace_all', change)
  const { checkpoint_id } = await run('replace_all', { ...change, dry_run: false, expected_plan: preview.plan })
  const undo = await run('rollback', { checkpoint_id })
  const manual = 'int manual;\n'
  writeFileSync(file, manual)
  assert.match(await failedCall('rollback', { checkpoint_id, dry_run: false }), /expected_plan/)
  assert.equal(readFileSync(file, 'utf8'), manual)
  assert.match(await failedCall('rollback', { checkpoint_id, dry_run: false, expected_plan: undo.plan }), /изменились/)
  assert.equal(readFileSync(file, 'utf8'), manual)
  const fresh = await run('rollback', { checkpoint_id })
  await run('rollback', { checkpoint_id, dry_run: false, expected_plan: fresh.plan })
  assert.equal(readFileSync(file, 'utf8'), source)
  await call('end_edit_session')
})

test('Studio and clangd agree on configuration, binding conflicts and stale plans', {
  skip: skip || !readdirSync('/usr/bin').some(name => /^clangd(?:-\d+)?$/.test(name)),
  timeout: 60000,
}, async (t) => {
  const context = fixture(t)
  const path = 'driver.c'
  const config = 'kernel/.config'
  const file = join(context.project, path)
  const settings = join(context.project, config)
  const source = 'int older;\n#if defined(CONFIG_HW) && DRIVER\nint f(){int changed=5;return older;}\n#endif\n'
  mkdirSync(dirname(settings))
  writeFileSync(settings, 'CONFIG_HW=y\n')
  writeFileSync(file, source)
  const { call, failedCall } = await connect(context)
  const profile = { standard: 'gnu11', defines: ['DRIVER=1'] }
  const args = { path, line: 1, column: 5, config, profile, new_name: 'counter' }
  const run = async (name: string, input: Record<string, unknown> = {}) => JSON.parse(await call(name, input))
  const { baseline } = await run('diagnostics_diff', { path, profile, config })
  assert.match(await failedCall('semantic_rename', { ...args, new_name: 'changed' }), /name_conflict|incomplete_rename/)
  assert.equal(readFileSync(file, 'utf8'), source)
  const preview = await run('semantic_rename', args)
  assert.equal(preview.replacements, 2)
  const apply = { ...args, expected_plan: preview.plan, dry_run: false }
  writeFileSync(settings, 'CONFIG_HW=n\n')
  assert.match(await failedCall('semantic_rename', apply), /version_changed/)
  assert.equal(readFileSync(file, 'utf8'), source)
  await failedCall('diagnostics_diff', { path, config, profile, baseline })
  assert.equal((await run('operation_status')).status, 'failed')
  writeFileSync(settings, 'CONFIG_HW=y\n')
  await run('semantic_rename', apply)
  assert.equal(readFileSync(file, 'utf8'), source.replaceAll('older', 'counter'))
})

test('Studio compares clangd diagnostics and renames a symbol across a Buffer512 project', {
  skip: skip || !readdirSync('/usr/bin').some(name => /^clangd(?:-\d+)?$/.test(name)),
  timeout: 60000,
}, async (t) => {
  const context = fixture(t)
  const path = 'shared.h'
  const get = (name: string) => join(context.project, name)
  writeFileSync(get(path), 'int add(int);\nstruct Packet { char tag; long data; };\n')
  writeFileSync(get('a.c'), '#include "shared.h"\nint add(int v){return v;}\n')
  writeFileSync(get('b.c'), '#include "shared.h"\nint test(void){return add(3);}\n')
  const { call } = await connect(context)
  const run = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await call(name, args))
  const { profile } = await run('analysis_profile', { arch: 'arm64', standard: 'gnu11' })
  const layout = await run('get_struct_layout', { path, profile, symbol: 'Packet' })
  assert.equal(layout.size, 16, JSON.stringify(layout))
  for (const name of ['get_reverse_includes', 'get_affected_files']) {
    const graph = await run(name, { path, profile })
    assert.deepEqual(graph.items.map((row: { path: string }) => row.path).sort(), ['a.c', 'b.c'])
  }
  assert.ok((await run('find_implementations', { symbol: 'add' })).items.length)
  assert.ok(Array.isArray((await run('find_unused')).items))
  const before = await run('diagnostics_diff', { path: 'b.c', profile })
  assert.ok(before.baseline)
  const args = { path, paths: ['a.c', 'b.c'], line: 1, column: 6, new_name: 'sum', profile }
  const preview = await run('semantic_rename', args)
  assert.equal(preview.dry_run, true)
  assert.equal(preview.replacements, 3)
  await run('semantic_rename', { ...args, dry_run: false, expected_plan: preview.plan })
  assert.match(readFileSync(get('b.c'), 'utf8'), /return sum\(3\);/)
  const after = await run('diagnostics_diff', { path: 'b.c', profile, baseline: before.baseline })
  assert.equal(after.added, 0, JSON.stringify(after))
  await call('end_edit_session')
})

test('Studio and Buffer512 share plans, receipts, incremental reads and Git hunk versions', { skip, timeout: 60000 }, async (t) => {
  const context = fixture(t)
  const path = 'driver.c'
  const file = join(context.project, path)
  const source = Array.from({ length: 60 }, (_, i) => 'int sensor_' + i + ' = ' + (i * 3719) + ';').join('\n') + '\n'
  writeFileSync(file, source)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: context.project,
    env: { HOME: context.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  })
  git('init', '-q')
  git('add', path)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')
  const { call } = await connect(context, 'git')
  const run = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await call(name, args))
  const { profile } = await run('analysis_profile', { arch: 'arm64' })
  assert.equal(profile.arch, 'arm64')
  const matches = await run('search_regex', { pattern: '^int sensor_[1-2] ', extensions: ['c'] })
  assert.equal(matches.items.length, 2)
  const ranges = [{ start_line: 1, end_line: 10 }, { start_line: 21, end_line: 60 }]
  const before = await run('read_ranges', { path, ranges })
  assert.equal(before.sha256, sha256(source))
  assert.deepEqual(await run('read_ranges', { path, ranges }), before)
  assert.ok((await run('transfer_stats')).cacheHits >= 1)
  const change = { path, old_text: 'sensor_2 ', new_text: 'probe_2 ' }
  const preview = await run('replace_all', change)
  assert.equal(preview.dry_run, true)
  assert.equal(readFileSync(file, 'utf8'), source)
  const applied = await run('replace_all', { ...change, dry_run: false, expected_plan: preview.plan })
  assert.ok(applied.checkpoint_id)
  const receipt = await run('operation_status')
  assert.equal(receipt.operation, 'replace_all')
  assert.equal(receipt.status, 'ok')
  const after = await run('read_ranges', { path, ranges })
  assert.match(after.ranges[0].text, /probe_2 /)
  assert.equal(after.sha256, sha256(readFileSync(file)))
  assert.ok((await run('transfer_stats')).deltas >= 1)
  const diff = await run('git_diff_page', { path })
  await run('git_stage_hunks', { path, expected_version: diff.version, hunk_ids: [diff.hunks[0].id] })
  assert.equal(git('show', ':' + path), source.replace(change.old_text, change.new_text))
  assert.deepEqual(await run('operation_status', { operation_id: receipt.operation_id }), receipt)
  const original = await run('git_file_at_revision', { path, start_line: 3, end_line: 3 })
  assert.equal(original.text, 'int sensor_2 = 7438;')
  const history = await run('git_search_history', { path, query: 'sensor_2 ' })
  assert.ok(history.text.includes(original.commit))

  // Create a conflicting change on a second branch of this temporary project.
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  git('commit', '-qm', 'probe')
  git('checkout', '-qb', 'alternative', original.commit)
  writeFileSync(file, source.replace(change.old_text, 'pin_2 '))
  git('commit', '-qam', 'pin')
  git('checkout', '-q', '-')
  assert.throws(() => git('merge', 'alternative'))
  const sides = await run('git_conflict_details', { path, start_line: 3, end_line: 3 })
  assert.equal(sides.base.text, original.text)
  assert.equal(sides.ours.text, 'int probe_2 = 7438;')
  assert.equal(sides.theirs.text, 'int pin_2 = 7438;')
  await call('end_edit_session')
})

test('Studio edits and stages TypeScript modules with Buffer512', { skip, timeout: 60000 }, async (t) => {
  const context = typescriptFixture(t)
  execFileSync('/usr/bin/git', ['init', '-q'], {
    cwd: context.project,
    env: { HOME: context.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  const { call } = await connect(context, 'git')
  const requests = [{ name: 'project_summary' }, { name: 'file_info', arguments: { path: buildScript } }]
  const { results } = JSON.parse(await call('batch_query', { requests }))
  for (const result of results) assert.equal(result.ok, true, result.error)
  assert.equal(results[0].result.files, paths.length)
  assert.equal(results[1].result.path, buildScript)
  await call('multi_edit', { edits: paths.map(edit) })
  await call('git_stage', { paths })
  for (const path of paths) {
    assert.equal(readFileSync(join(context.project, path), 'utf8'), 'export const value = 2\n')
    const { text } = JSON.parse(await call('git_diff', { path, staged: true }))
    assert.ok(text.includes('+++ b/' + path), text)
    assert.match(text, /^\+export const value = 2$/m)
  }
  await call('end_edit_session')
})

test('Studio opens a filtered TypeScript snapshot sent by Buffer512', { skip, timeout: 60000 }, async (t) => {
  const { call, guest } = await connect(typescriptFixture(t), 'snapshot')
  await guest.handle({ seq: 2, action: 'mcpPrepare' })
  await t.waitFor(async () => {
    const { mcp } = await guest.handle({ seq: 3, action: 'mcpState' })
    assert.equal(mcp.phase, 'review', mcp.message)
  })
  await guest.handle({ seq: 4, action: 'mcpShare' })
  await call('open_project')
  assert.equal(await call('list_files'), paths.join('\n'))
  for (const path of paths) assert.equal(await call('read_file', { path }), '1: export const value = 1')
  await call('close_project')
})
