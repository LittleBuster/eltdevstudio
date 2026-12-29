import test from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, randomUUID, verify } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as core from '../../src/buffer/core/index.ts'
import * as wire from '../../src/buffer/core/mcp/mcp-link.ts'
import { DirectBoard } from '../../src/buffer/direct.ts'
import { createErrorJournal } from '../../src/diagnostics/journal.ts'

const id = 'abcdefghijklmnop'
const active = 'B512 ACTIVE ' + id + ' '
const index = {
  phase: 'indexing',
  processed: 4,
  total: 16,
  rate: 2,
  elapsed: 2,
  eta: 6,
  files: 4,
  functions: 2,
  structs: 0,
  macros: 0,
  skipped: 0,
  revision: 1,
}

async function pair(t: test.TestContext, receipt?: string, wait = 3000) {
  const root = mkdtempSync(join(tmpdir(), 'eltdevstudio-auto-'))
  const journal = () => createErrorJournal(root, async () => assert.fail('Unexpected folder request'))
  const services = core.createServices(root, undefined, journal().record)
  const frames: string[] = []
  const board = new DirectBoard((text) => frames.push(text))
  const timing = {
    poll: 3,
    retry: 60,
    tick: 4,
    handshake: 2000,
    wait,
    watchdog: 2000,
    finish: 120,
    total: 5000,
    invitePoll: 10,
    acceptWait: receipt ? 500 : 30,
    probeWait: 250,
    probeInterval: 30,
  }
  const call = core.createSessionClient(board, { ...services, timing })
  t.after(() => {
    call.close()
    board.close()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(call.access(), undefined)
  assert.equal(call.accept(active + 'BOTH'), false)
  board.accept('B512 EDIT ' + id)
  const guest = { board, id, platform: 'linux', timing, signal: AbortSignal.timeout(6000) }
  const connecting = call('start_edit_session')
  const packet = await wire.exchange(guest, 'E512')
  if (receipt) board.accept(receipt)
  const response = await connecting
  const publicKey = createPublicKey({
    key: Buffer.from(JSON.parse(packet).key, 'base64url'),
    format: 'der',
    type: 'spki',
  })
  async function answer(sequence: number, phase: string) {
    for (let i = 0; i < 500 && !frames.at(-1)?.startsWith('B512 INDEX? ' + id + ' ' + sequence + ' '); i++)
      await delay(4)
    const question = frames.at(-1)
    assert.ok(question)
    const [, , sid, n, nonce, sig] = question.split(' ')
    assert.equal(sid, id)
    assert.equal(n, String(sequence))
    const signed = Buffer.from(question.slice(0, -sig.length - 1))
    assert.ok(verify(null, signed, publicKey, Buffer.from(sig, 'base64url')))
    board.accept('B512 INDEX ' + nonce + ' ' + JSON.stringify({ ...index, phase }))
  }
  async function command(
    name: string,
    args: Record<string, unknown>,
    sequence: number,
    status: string,
    result?: unknown,
  ) {
    const request = JSON.parse(await wire.exchange(guest, 'W512'))
    assert.equal(request.name, name)
    assert.deepEqual(request.args, args)
    assert.equal(request.n, sequence)
    const payload = JSON.stringify(['B512 edits 1', id, sequence, request.nonce, name, args])
    assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(request.sig, 'base64url')))
    const receipt = JSON.stringify({ v: 1, nonce: request.nonce, status, result })
    await wire.exchange(guest, name.startsWith('__studio_') ? 'R512' : 'I512', receipt)
  }
  return {
    call,
    board,
    guest,
    frames,
    response,
    answer,
    command,
    journal,
    monitor: services.indexMonitor,
    activity: services.activity,
  }
}

test('a guest failure survives reopening the journal without the query, file name or response body', async (t) => {
  const { call, command, activity, journal } = await pair(t, active + 'BOTH')
  const args = { path: 'example.c', query: 'private_input' }
  const result = { error: 'Ошибка индекса.\nprivate_trace', text: 'private_source' }
  await Promise.all([
    assert.rejects(call('search_code', args), /Ошибка индекса/),
    command('search_code', args, 1, 'failed', result),
  ])
  const row = activity.history().at(-1)!
  assert.equal(row.status, 'error')
  assert.match(row.action, /example\.c/)
  assert.doesNotMatch(JSON.stringify(row), /Ошибка индекса|private_/)
  const { entries, warning } = journal().read()
  assert.equal(warning, undefined)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, row.id)
  assert.equal(entries[0].operation, 'search_code')
  assert.equal(entries[0].message, 'Ошибка индекса.')
  assert.doesNotMatch(JSON.stringify(entries), /example\.c|private_/)
})

test('invalid guest results fail without publishing progress or losing the next signed request', async (t) => {
  const { call, command, activity, monitor } = await pair(t, active + 'BOTH')
  let n = 0
  for (const [name, result] of [
    ['transfer_stats', null],
    ['transfer_stats', { frames: -1, bytes: 42 }],
    ['transfer_stats', { frames: 1, bytes: '42' }],
    ['project_summary', null],
    ['project_summary', {}],
    ['project_summary', { indexStatus: { ...index, processed: -1 } }],
  ] as const) {
    await Promise.all([assert.rejects(call(name), /некорректный ответ/), command(name, {}, ++n, 'ok', result)])
    assert.equal(activity.list().at(-1)?.status, 'error')
    assert.equal(monitor.watch(false), null)
  }
  const building = { building: true, processed: 4, indexStatus: index }
  const [summary] = await Promise.all([call('project_summary'), command('project_summary', {}, ++n, 'ok', building)])
  assert.deepEqual(JSON.parse(summary), building)
  assert.equal(monitor.watch(false)?.processed, 4)
  const stats = { frames: 8, bytes: 512 }
  const [reply] = await Promise.all([call('transfer_stats'), command('transfer_stats', {}, ++n, 'ok', stats)])
  assert.deepEqual(JSON.parse(reply).fromUbuntu, stats)
  assert.equal(activity.list().at(-1)?.status, 'done')
  assert.ok(activity.list().every((entry) => !entry.action.includes('undefined')))
})

test('batch results must match requests before counting deliveries or updating the cache', async (t) => {
  const { call, command, activity } = await pair(t, active + 'BOTH')
  const args = { requests: [{ name: 'read_source', arguments: { path: 'driver.c' } }] }
  let n = 0
  for (const results of [
    [null],
    [],
    [{ name: 'get_function', ok: true, result: { text: 'wrong operation' } }],
    [{ name: 'read_source', ok: true, result: null }],
    [{ name: 'read_source', ok: false }],
  ]) {
    await Promise.all([
      assert.rejects(call('batch_query', args), /некорректный ответ/),
      command('batch_query', args, ++n, 'ok', { results }),
    ])
    assert.equal(activity.list().at(-1)?.status, 'error')
  }
  const mixed = { requests: [{ name: 'project_summary' }, { name: 'project_tree' }, ...args.requests] }
  const result = {
    results: [
      { name: 'project_summary', ok: true, result: { files: 2 } },
      { name: 'project_tree', ok: false, error: 'Ошибка индекса' },
      { name: 'read_source', ok: false, retrySeparately: true, error: 'Запроси отдельно.' },
    ],
  }
  const [reply] = await Promise.all([call('batch_query', mixed), command('batch_query', mixed, ++n, 'ok', result)])
  assert.deepEqual(JSON.parse(reply), result)
  const [stats] = await Promise.all([
    call('transfer_stats'),
    command('transfer_stats', {}, ++n, 'ok', { frames: 0, bytes: 0 }),
  ])
  const counts = JSON.parse(stats)
  assert.equal(counts.queries, 1)
  assert.equal(counts.batches, 1)
  assert.equal(counts.roundTripsSaved, 1)
  assert.equal(counts.cacheEntries, 0)
})

test('a caller timeout after delivery preserves the operation ID for a later status check', async (t) => {
  const { call, guest } = await pair(t, active + 'BOTH')
  const controller = new AbortController()
  const command = call('edit_file', { path: 'driver.c', old_text: 'old', new_text: 'new' }, controller.signal)
  const request = JSON.parse(await wire.exchange(guest, 'W512'))
  controller.abort(new DOMException('timeout', 'TimeoutError'))
  await assert.rejects(command, (error: Error) => error.message.includes('operation_id=' + request.nonce))
})

test('a caller timeout during receipt recovery identifies the original command, never the resume request', async (t) => {
  const { call, guest, activity } = await pair(t, active + 'BOTH', 450)
  const controller = new AbortController()
  const command = call('edit_file', { path: 'driver.c', old_text: 'old', new_text: 'new' }, controller.signal)
  const request = JSON.parse(await wire.exchange(guest, 'W512'))
  const recovery = JSON.parse(await wire.exchange({ ...guest, timing: { ...guest.timing, wait: 3000 } }, 'W512'))
  assert.equal(recovery.name, '_resume_session')
  assert.deepEqual(recovery.args, { nonce: request.nonce, receipt: true })
  controller.abort(new DOMException('timeout', 'TimeoutError'))
  await assert.rejects(command, (error: Error) => error.message.includes('operation_id=' + request.nonce))
  assert.equal(activity.list().at(-1)?.status, 'error')
})

test('automatic grants share one signed index sequence across heartbeat and the index panel', async (t) => {
  const { call, frames, response, answer, monitor, guest } = await pair(t, active + 'BOTH')
  assert.equal(call.owns(id), true)
  assert.equal(call.owns('abcdefghijklmnox'), false)
  assert.equal(call.access(), 'both')
  assert.match(response, /автоматически.*без Git/)
  assert.doesNotMatch(response, /\d{8}/)
  assert.equal(await call('start_edit_session'), response)
  const first = call.heartbeat(guest.signal)
  const concurrent = call.heartbeat(guest.signal)
  await answer(1, 'indexing')
  assert.equal(await first, 'alive')
  assert.equal(await concurrent, 'alive')
  assert.equal(monitor.watch(true)?.phase, 'indexing')
  await answer(2, 'ready')
  await call('project_status')
  assert.equal(monitor.watch(false)?.phase, 'ready')
  const third = call.heartbeat(guest.signal)
  await answer(3, 'ready')
  assert.equal(await third, 'alive')
  assert.equal(frames.filter((line) => line.startsWith('B512 INDEX? ')).length, 3)

  const command = call('project_summary')
  assert.equal(await call.heartbeat(guest.signal), 'skipped')
  const request = JSON.parse(await wire.exchange(guest, 'W512'))
  assert.equal(request.n, 1)
  await wire.exchange(
    guest,
    'I512',
    JSON.stringify({ v: 1, nonce: request.nonce, status: 'ok', result: { indexStatus: index } }),
  )
  assert.deepEqual(JSON.parse(await command), { indexStatus: index })
  assert.equal(await call.heartbeat(guest.signal), 'missed')
  assert.equal(call.active(), true)
})

test('old guests retain the verification code, only a matching late ACTIVE upgrades the session', async (t) => {
  const { call, board, guest, frames, response } = await pair(t)
  assert.match(response, /Код сверки \d{8}/)
  assert.equal(call.access(), 'manual')
  const count = frames.length
  assert.equal(await call.heartbeat(guest.signal), 'skipped')
  assert.equal(call.accept('B512 ACTIVE abcdefghijklmnox BOTH_GIT'), false)
  assert.equal(call.accept(active + 'BOTH_GIT extra'), false)
  assert.equal(call.accept(active + 'GIT'), false)
  assert.equal(call.access(), 'manual')
  board.accept(active + 'BOTH_GIT')
  assert.equal(call.accept(active + 'BOTH_GIT'), true)
  assert.equal(call.access(), 'both_git')
  assert.equal(call.accept(active + 'BOTH'), false)
  const status = await call('project_status')
  assert.match(status, /автоматически.*и Git/)
  assert.doesNotMatch(status, /check_connection|пока нет/)
  for (const text of ['clipboard text', 'B512 EDIT abcdefghijklmnox', 'B512 INDEX unrelated {}']) {
    board.accept(text)
    assert.equal(await call.heartbeat(guest.signal), 'skipped')
  }
  assert.equal(frames.length, count)
  assert.ok(call.revoke('B512 STOP ' + id))
  assert.equal(call.owns(id), false)
  assert.equal(call.access(), undefined)
  assert.equal(call.accept(active + 'BOTH_GIT'), false)
})

test('automatic Git access is reported and closing the grant cancels a pending check', async (t) => {
  const { call, guest, response } = await pair(t, active + 'BOTH_GIT')
  assert.equal(call.access(), 'both_git')
  assert.match(response, /автоматически.*и Git/)
  const check = call.heartbeat(guest.signal)
  await delay(10)
  call.close()
  assert.equal(await check, 'skipped')
  assert.equal(call.active(), false)
})

test('a guest stopping during E512 cannot leave a manual grant behind', async (t) => {
  await assert.rejects(pair(t, 'B512 STOP ' + id), /закрыта на Ubuntu/)
})

test('only the private Studio interface can list and switch folders, sharing the signed command queue', async (t) => {
  const { call, guest, command, frames } = await pair(t, active + 'BOTH_GIT')
  const folders = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(),
    path: '/home/ubuntu/проект-' + i,
    git: i === 0,
  }))
  const catalog = { active: folders[0].id, folders }
  const next = folders[1].id
  const count = frames.length
  for (const [name, args] of [
    ['__studio_folders', {}],
    ['__studio_select', { id: next }],
  ] as const) {
    assert.ok(!core.allTools.some((tool) => tool.name === name))
    await assert.rejects(call(name, args), /Неизвестный инструмент/)
    await assert.rejects(call('batch_query', { requests: [{ name, arguments: args }] }), /В пакете/)
  }
  await assert.rejects(call.selectFolder('/home/ubuntu', guest.signal), /идентификатор/)
  assert.equal(frames.length, count)
  const list = call.folders(guest.signal)
  const normal = call('project_summary')
  const switching = call.selectFolder(next, guest.signal)
  assert.equal(await call.heartbeat(guest.signal), 'skipped')
  await command('__studio_folders', {}, 1, 'ok', catalog)
  assert.deepEqual(await list, catalog)
  await command('project_summary', {}, 2, 'ok', { files: 13 })
  assert.deepEqual(JSON.parse(await normal), { files: 13 })
  await command('__studio_select', { id: next }, 3, 'applied')
  assert.equal(await switching, undefined)
  assert.equal(call.active(), true)
  assert.equal(await call.heartbeat(guest.signal), 'skipped')
  await assert.rejects(call('project_summary'), /Дождитесь подключения/)
})

test('Studio rejects untrusted catalogs and legacy denials without losing command synchronization', async (t) => {
  const { call, command, guest } = await pair(t, active + 'BOTH')
  const entry = { id: randomUUID(), path: '/home/project', git: false }
  let n = 0
  for (const folders of [
    [],
    [entry, entry],
    [entry, { ...entry, id: randomUUID() }],
    [{ ...entry, path: '../project' }],
    [{ ...entry, path: '/home/../etc' }],
    [{ ...entry, path: '/home/\u202eproject' }],
    [{ ...entry, git: 'yes' }],
    [entry, { ...entry, id: 'not-a-uuid', path: '/home/other' }],
    [entry, ...Array.from({ length: 100 }, (_, i) => ({ ...entry, id: randomUUID(), path: '/dir/' + i }))],
  ]) {
    const response = assert.rejects(call.folders(guest.signal), /некорректный список/)
    await command('__studio_folders', {}, ++n, 'ok', { active: entry.id, folders })
    await response
  }
  const denied = assert.rejects(call.folders(guest.signal), /Обновите Buffer512/)
  await command('__studio_folders', {}, ++n, 'denied')
  await denied
  const failed = assert.rejects(call.selectFolder(entry.id, guest.signal), /Проверьте доступность/)
  await command('__studio_select', { id: entry.id }, ++n, 'failed')
  await failed
  assert.equal(call.access(), 'both')
})

test('the manual pairing flow never enables Studio folder controls', async (t) => {
  const { call, guest, frames } = await pair(t)
  const count = frames.length
  await assert.rejects(call.folders(guest.signal), /автоприём/)
  await assert.rejects(call.selectFolder(randomUUID(), guest.signal), /автоприём/)
  assert.equal(frames.length, count)
})
