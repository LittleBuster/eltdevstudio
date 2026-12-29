import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { groups, makeConfig } from '../../src/buffer/config.ts'
import * as core from '../../src/buffer/core/index.ts'
import * as wire from '../../src/buffer/core/mcp/mcp-link.ts'
import { DirectBoard } from '../../src/buffer/direct.ts'
import { createHost } from '../../src/buffer/host.ts'
import { activityTimeoutMs, type BufferState, type BufferRequest } from '../../src/buffer/api.ts'
import type { ErrorLogger } from '../../src/diagnostics/api.ts'
import { listen, proxy, type Modes } from '../../src/buffer/transport.ts'

type RpcReply = {
  id: number
  result: { content: { text: string }[]; isError: boolean }
  error: { code: number }
  params?: { progressToken: number }
}
const modes = { snapshotOnly: false, sessionEditsOnly: false }
const guestTiming = { poll: 5, tick: 5, handshake: 2000, wait: 3000, watchdog: 2000, retry: 200, finish: 120 }

async function until<T>(check: () => T | Promise<T>) {
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await delay(8)
  }
  assert.fail('No response from the test bridge')
}

function fixture(t: test.TestContext, automatic?: Parameters<typeof createHost>[0]['automatic']) {
  const root = mkdtempSync(join(tmpdir(), 'spicebridge-link-тест-'))
  const frames: { id: string; text: string }[] = [],
    bindings: (string | null)[] = [],
    copies: string[] = [],
    notifications: BufferState[] = [],
    failures: Parameters<ErrorLogger>[0][] = [],
    cleanup: (() => unknown)[] = []
  const guests = new Map<string, DirectBoard>()
  const host = createHost({
    root,
    automatic,
    logError: (event) => failures.push(event),
    version: '0.1.0',
    path: '/test/Eltex Developer Studio',
    args: ['--mcp'],
    storage: undefined,
    bind(id) {
      bindings.push(id)
      return { id, title: 'Ubuntu ' + id }
    },
    unbind() {
      bindings.push(null)
    },
    send(id, text) {
      frames.push({ id, text })
      guests.get(id)?.accept(text)
    },
    copy: async (text) => {
      copies.push(text)
    },
    releases: async () => assert.fail('Unexpected external link'),
    notify: (value) => notifications.push(value),
  })
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close()
      host.close()
      assert.deepEqual(copies, [], 'Buffer512 traffic reached the system pasteboard')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  function guest(id: string) {
    const board = new DirectBoard((text) => host.receive(id, text))
    guests.set(id, board)
    return board
  }
  function peer() {
    const client = host.createPeer(modes)
    cleanup.push(client.close)
    return (name: string, args: Record<string, unknown> = {}) =>
      client.call(name, args, AbortSignal.timeout(4000), () => {})
  }
  const request = (action: BufferRequest['action'], params: Omit<BufferRequest, 'action'> = {}) =>
    host.request({ action, ...params })
  return { root, host, request, guest, peer, frames, bindings, notifications, failures, cleanup }
}

const fastAuto = {
  initial: 15,
  retry: 60,
  heartbeat: 10000,
  timeout: 3500,
  timing: { ...guestTiming, acceptWait: 400, probeWait: 55, invitePoll: 10 },
}
const firstId = 'abcdefghijklmnop'
const nextId = 'ponmlkjihgfedcba'
async function offer(board: DirectBoard, id: string, access: string | null = 'BOTH') {
  await board.write('B512 EDIT ' + id)
  const context = { id, board, platform: 'linux', timing: guestTiming, signal: AbortSignal.timeout(4500) }
  const packet = JSON.parse(await wire.exchange(context, 'E512'))
  assert.equal(packet.v, 1)
  if (access) await board.write('B512 ACTIVE ' + id + ' ' + access)
  return packet.key
}

test('auto discovery pairs before Codex, then grants the signed session to one client only', async (t) => {
  const { host, request, peer, guest, frames, bindings, notifications } = fixture(t, fastAuto)
  const board = guest('alpha')
  host.available('alpha')
  host.available('alpha')
  host.available('beta')
  assert.deepEqual(bindings, ['alpha'])
  assert.equal(host.auto, 'searching')
  await until(() => frames.length >= 2)
  for (const { id, text } of frames) {
    assert.equal(id, 'alpha')
    assert.match(text, /^B512 FIND [-_A-Za-z0-9]{16}$/)
  }
  assert.notEqual(frames[0].text, frames[1].text)
  await offer(board, firstId, 'BOTH_GIT')
  await until(() => host.auto === 'connected')
  const state = await request('state')
  assert.equal(state.clients, 0)
  assert.ok(state.session && state.autoGit && !state.invitation)
  assert.ok(notifications.some((s) => s.auto === 'pairing'))
  assert.ok(notifications.every((s) => !s.autoCode && !s.invitation))
  const restricted = host.createPeer({ snapshotOnly: true, sessionEditsOnly: true, embedded: true })
  t.after(() => restricted.close())
  const first = (name: string) => restricted.call(name, {}, AbortSignal.timeout(3000), () => {})
  assert.match(await first('project_status'), /автоматически.*Git/)
  assert.doesNotMatch(await first('start_edit_session'), /Код сверки/)
  await assert.rejects(first('list_files'), /Только снимок/, 'a preconnected peer must retain its own access policy')
  await assert.rejects(peer()('project_status'), /другом клиенте/)
  assert.equal(host.busy, false, 'idle auto grant must not block an application update')
  const sent = frames.length
  await delay(2 * fastAuto.retry)
  assert.equal(frames.length, sent, 'FIND must stop while connected')
})

test('only an embedded speed request can wait for discovery, and it stays on the original VM', async (t) => {
  const { host, guest, frames, bindings, cleanup, peer } = fixture(t, fastAuto)
  host.available('alpha')
  await assert.rejects(peer()('vm_speed_test'), /встроенном Codex/)
  const chat = host.createPeer({ ...modes, embedded: true })
  cleanup.push(chat.close)
  const messages: string[] = []
  const pending = chat.call('vm_speed_test', {}, AbortSignal.timeout(3000), (m) => messages.push(m))
  assert.match(messages[0], /подключение Buffer512/)
  await offer(guest('alpha'), firstId)
  await until(() => frames.some(({ text }) => text.startsWith('B512 SPEED? ')))
  host.lost('alpha')
  host.available('beta')
  await assert.rejects(pending, /отменён|завершён/)
  assert.deepEqual(bindings, ['alpha', null, 'beta'])
  assert.ok(frames.every(({ text, id }) => !text.startsWith('B512 SPEED? ') || id === 'alpha'))
})

test('embedded edits without a session never start a one-off guest transfer', async (t) => {
  const { host, request, frames, failures, cleanup } = fixture(t)
  await request('connect', { id: 'alpha' })
  const chat = host.createPeer({ ...modes, embedded: true })
  cleanup.push(chat.close)
  const messages: string[] = []
  await assert.rejects(
    chat.call('create_file', { path: 'main.c', content: 'int value;' }, AbortSignal.timeout(1000), (m) =>
      messages.push(m),
    ),
    /start_edit_session/,
  )
  assert.deepEqual(messages, [])
  assert.deepEqual(frames, [])
  const entry = (await request('state')).entries.at(-1)!
  assert.equal(entry.status, 'error')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].source, 'mcp')
  assert.equal(failures[0].id, entry.id)
  assert.equal(failures[0].durationMs, entry.end! - entry.start)
  assert.equal(failures[0].operation, 'create_file')
  assert.match(failures[0].message, /start_edit_session/)
  assert.doesNotMatch(JSON.stringify(failures), /main\.c|int value/)
  assert.doesNotMatch(JSON.stringify(entry), /start_edit_session/)
})

test('only failed exchanges are reported, including SPICE rejections and transfer failures', async (t) => {
  const { peer, request, failures } = fixture(t)
  const call = peer()
  await assert.rejects(call('project_status'), /Подключите канал MCP/)
  await request('connect', { id: 'alpha' })
  await call('project_status')
  const invalid = await request('send', { text: 'do not log\0' })
  assert.match(invalid.error!, /UTF-8/)
  await request('receive')
  await request('cancel')
  const { entries } = await request('state')
  assert.equal(failures.length, 2)
  assert.deepEqual(failures.map((e) => e.id), entries.filter((row) => row.status === 'error').map((row) => row.id))
  assert.match(failures[0].message, /Подключите канал MCP/)
  assert.equal(failures[1].message, invalid.error)
  assert.doesNotMatch(JSON.stringify(failures), /do not log/)
})

test('auto pairing timeout is an MCP error even if the transfer reports cancellation', async (t) => {
  const { host, request, guest, failures } = fixture(t, { ...fastAuto, timeout: 100 })
  host.available('alpha')
  await guest('alpha').write('B512 EDIT ' + firstId)
  await until(() => failures.length)
  const { entries } = await request('state')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].operation, 'start_edit_session')
  assert.match(failures[0].message, /Истекло время ожидания ответа Buffer512/)
  assert.equal(entries.find((row) => row.id === failures[0].id)?.status, 'error')
})

test('restart records interrupted activities once and leaves other live owners running', (t) => {
  const { root, failures } = fixture(t)
  const open = () => core.createServices(root, undefined, (event) => failures.push(event))
  const first = open()
  const live = first.activity.begin('Живой запрос', 'read_source')
  const moduleUrl = new URL('../../src/buffer/core/index.ts', import.meta.url)
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { createServices } from ${JSON.stringify(moduleUrl.href)}
     const { activity } = createServices(process.argv[1], undefined, () => process.exit(1))
     activity.begin('Правка', 'edit_file').rename('Сессия · private.c')`,
    root,
  ])
  const [active, interrupted] = first.entries()
  assert.equal(active.status, 'running')
  assert.equal(interrupted.status, 'running')
  assert.equal(open().entries().find((row) => row.id === interrupted.id)?.status, 'error')
  assert.equal(open().entries().find((row) => row.id === active.id)?.status, 'running')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].id, interrupted.id)
  assert.equal(failures[0].operation, 'edit_file')
  assert.match(failures[0].message, /Итог операции неизвестен/)
  assert.doesNotMatch(JSON.stringify(failures), /private\.c/)
  live.finish()
  assert.equal(first.entries().find((row) => row.id === active.id)?.status, 'done')
})

test('a stale write lock delays recovery of a legacy activity without exposing its label', (t) => {
  const { root, failures } = fixture(t)
  const dir = join(root, 'Buffer512')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'activity.json')
  const row = { id: 'legacy', start: Date.now(), action: 'Сессия · private.c', status: 'running', end: null }
  writeFileSync(file, JSON.stringify([row]), { mode: 0o600 })
  mkdirSync(file + '.lock', { mode: 0o700 })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() + 1000 })
  const services = core.createServices(root, undefined, (event) => failures.push(event))
  assert.equal(services.entries()[0].status, 'running')
  t.mock.timers.tick(31_000)
  assert.equal(services.entries()[0].status, 'error')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].id, row.id)
  assert.doesNotMatch(JSON.stringify(failures), /private\.c/)
})

test('stalled activity reports once without deciding its outcome or duplicating a later failure', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000_000_000 })
  const { root, failures } = fixture(t)
  const { activity } = core.createServices(root, undefined, (event) => failures.push(event))
  const slow = activity.begin('Проверка связи с Ubuntu')
  const id = activity.list()[0].id
  const cancelled = activity.begin('Отмена')
  cancelled.finish('cancelled')
  cancelled.finish('error')
  t.mock.timers.tick(activityTimeoutMs - 1)
  assert.equal(failures.length, 0)
  t.mock.timers.tick(1)
  assert.equal(failures[0].id, id)
  assert.equal(failures[0].durationMs, activityTimeoutMs)
  assert.match(failures[0].message, /Нет ответа/)
  t.mock.timers.tick(activityTimeoutMs)
  assert.equal(failures.length, 1)
  assert.equal(activity.list()[0].status, 'running')
  slow.finish('error', 'Нет связи.')
  slow.finish('error', 'Повтор.')
  assert.equal(activity.list()[0].status, 'error')
  assert.equal(failures.length, 2)
  assert.equal(failures[1].id, id)
  assert.equal(failures[1].message, 'Нет связи.')
})

test('auto reconnect handles STOP, fresh EDIT after a crash, and ignores stale receipts and other VMs', async (t) => {
  const { host, request, peer, guest, frames } = fixture(t, fastAuto)
  const first = peer()
  const board = guest('alpha')
  host.available('alpha')
  const key = await offer(board, firstId)
  await until(() => host.auto === 'connected')
  assert.match(await first('project_status'), /без Git/)
  host.receive('beta', 'B512 STOP ' + firstId)
  host.receive('beta', 'B512 EDIT ' + nextId)
  assert.equal(host.auto, 'connected')
  const next = await offer(board, nextId)
  assert.notEqual(next, key)
  await until(() => host.auto === 'connected')
  host.receive('alpha', 'B512 STOP ' + firstId)
  assert.match(await first('project_status'), /автоматически/)
  const sent = frames.length
  await board.write('B512 STOP ' + nextId)
  assert.equal(host.auto, 'searching')
  assert.equal((await request('state')).session, false)
  await until(() => frames.slice(sent).some((f) => f.text.startsWith('B512 FIND ')))
  await offer(board, firstId)
  await until(() => host.auto === 'connected')
  assert.match(await first('project_status'), /автоматически/)
})

test('a lost operation and its recovery request cannot block automatic discovery', async (t) => {
  const { host, peer, guest, frames } = fixture(t, {
    ...fastAuto, heartbeat: 45, timing: { ...fastAuto.timing, handshake: 330, retry: 60 },
  })
  const board = guest('alpha')
  host.available('alpha')
  await offer(board, firstId)
  await until(() => host.auto === 'connected')
  const invoke = peer()
  await invoke('project_status')
  const begin = frames.length
  await assert.rejects(invoke('edit_file', { path: 'a.c', old_text: 'old', new_text: 'new' }),
    /operation_status.*operation_id=[-_A-Za-z0-9]{16}/)
  await until(() => frames.slice(begin).some(f => f.text.startsWith('B512 FIND ')))
  assert.equal(host.auto, 'searching')
  assert.ok(!frames.slice(begin).some(f => f.text.startsWith('W512 D ')))
  await offer(board, nextId)
  await until(() => host.auto === 'connected')
})

test('two missed signed idle probes restart discovery without replaying project commands', async (t) => {
  const { host, guest, frames, failures } = fixture(t, { ...fastAuto, heartbeat: 40 })
  const board = guest('alpha')
  host.available('alpha')
  await offer(board, firstId)
  await until(() => host.auto === 'connected')
  const sent = frames.length
  await until(() => frames.slice(sent).some((f) => f.text.startsWith('B512 FIND ')))
  const traffic = frames.slice(sent)
  assert.equal(traffic.filter((f) => f.text.startsWith('B512 INDEX? ')).length, 2)
  assert.ok(traffic.every((f) => !f.text.startsWith('W512 ')))
  assert.equal(host.auto, 'searching')
  assert.equal(failures.length, 1)
  assert.match(failures[0].message, /две проверки связи/)
  await offer(board, nextId)
  await until(() => host.auto === 'connected')
})

test('auto search respects guest copies and pauses on disconnect, but survives an agent restart', async (t) => {
  const { host, request, guest, frames, bindings } = fixture(t, fastAuto)
  const board = guest('alpha')
  host.available('alpha')
  await until(() => frames.length)
  await board.write('ordinary guest text')
  const sent = frames.length
  await delay(2 * fastAuto.retry)
  assert.equal(frames.length, sent)
  await offer(board, firstId)
  await until(() => host.auto === 'connected')
  host.lost('alpha')
  host.available('alpha')
  await until(() => frames.at(-1)?.text.startsWith('B512 FIND '))
  await request('disconnect')
  host.available('alpha')
  assert.equal(host.target, null)
  assert.equal(host.auto, undefined)
  assert.deepEqual(bindings, ['alpha', null, 'alpha', null])
  await request('connect', { id: 'alpha' })
  await board.write('B512 EDIT ' + nextId)
  await until(() => host.auto === 'pairing')
  host.lost('alpha')
  host.available('beta')
  host.receive('alpha', 'B512 ACTIVE ' + nextId + ' BOTH')
  await until(() => frames.at(-1)?.id === 'beta')
  assert.equal(host.auto, 'searching')
  host.close()
  const closed = frames.length
  await delay(2 * fastAuto.retry)
  assert.equal(frames.length, closed)
})

test('an older manual guest gets a code, and only the matching late receipt upgrades its session', async (t) => {
  const { host, request, peer, guest } = fixture(t, {
    ...fastAuto,
    timing: { ...fastAuto.timing, acceptWait: 25 },
  })
  const board = guest('alpha')
  host.available('alpha')
  await offer(board, firstId, null)
  await until(() => host.auto === 'manual')
  const state = await request('state')
  assert.ok(state.autoCode)
  assert.match(state.autoCode, /^\d{8}$/)
  const call = peer()
  assert.ok((await call('start_edit_session')).includes(state.autoCode))
  await board.write('B512 ACTIVE ' + nextId + ' BOTH')
  assert.equal(host.auto, 'manual')
  await board.write('B512 ACTIVE ' + firstId + ' BOTH')
  assert.equal(host.auto, 'connected')
  assert.equal((await request('state')).autoCode, undefined)
  assert.match(await call('project_status'), /без Git/)
})

test('the SPICE register drops ordinary guest text, enforces byte limits and cannot be reopened', async () => {
  const sent: string[] = []
  const board = new DirectBoard((text) => sent.push(text))
  for (const tag of ['T51', 'B512', 'C512', 'E512', 'H512', 'I512', 'J512', 'K512', 'P512', 'Q512', 'R512', 'W512']) {
    const line = tag + ' F abcdefghijkl'
    board.accept(line)
    assert.equal(await board.read(), line)
  }
  board.accept('ordinary text from Ubuntu')
  assert.equal(await board.read(), '')
  const max = 'T51 ' + 'я'.repeat(32766)
  board.accept(max)
  assert.equal(await board.read(65535), '')
  assert.equal(await board.read(65536), max)
  board.accept(max + '!')
  assert.equal(await board.read(65536), '')
  await assert.rejects(board.write(max + '!'))
  await assert.rejects(board.write(max, AbortSignal.abort()), { name: 'AbortError' })
  const frame = 'B512 CHECK abcdefghijklmnop'
  await board.write(frame)
  assert.equal(await board.read(), frame)
  assert.equal(await board.read(), frame)
  board.close()
  board.accept(frame)
  await assert.rejects(board.read())
  await assert.rejects(board.write(frame))
  assert.deepEqual(sent, [frame])
})

test('only the pinned tab participates in C512 and a new binding starts without the old result', async (t) => {
  const { host, request, bindings, frames, guest, notifications, cleanup } = fixture(t)
  assert.ok((await request('receive')).error)
  await request('connect', { id: 'alpha' })
  await request('connect', { id: 'alpha' })
  assert.ok((await request('connect', { id: 'beta' })).error)
  host.lost('beta')
  assert.equal(host.target?.id, 'alpha')
  const sender = core.createApp(guest('alpha'), { platform: 'linux', ...guestTiming })
  cleanup.push(() => sender({ action: 'cancel' }))
  const text = 'тестовый фрагмент 🌶'
  await request('receive')
  await sender({ action: 'send', text })
  await until(async () => (await request('state')).transfer.phase === 'done')
  const result = await request('result')
  assert.equal(result.text, text)
  assert.equal(result.entries.at(-1)?.status, 'done')
  assert.ok(frames.length > 0 && frames.every((frame) => frame.id === 'alpha'))
  assert.ok(!JSON.stringify(result.entries).includes(text))
  await until(() => notifications.some((state) => state.transfer.phase === 'done'))
  assert.ok(notifications.every((state) => !Object.hasOwn(state, 'text')))

  // Switch tabs while reads of the old result are at different await points.
  const reads = [request('result')]
  await Promise.resolve()
  reads.push(request('result'))
  await Promise.resolve()
  reads.push(request('result'))
  await Promise.all([request('disconnect'), request('connect', { id: 'beta' })])
  for (const reply of await Promise.all(reads)) {
    if (reply.target?.id !== 'alpha') assert.ok(!reply.text)
  }
  assert.deepEqual(bindings, ['alpha', null, 'beta'])
  assert.equal((await request('result')).text, '')
  assert.deepEqual((await request('clearMcpLog')).entries, [])
})

test('a concurrent state poll cannot release an active transfer or mark it cancelled', async (t) => {
  const { request, peer } = fixture(t)
  await request('connect', { id: 'alpha' })
  const call = peer()
  await Promise.all([request('state'), request('receive')])
  const active = await request('state')
  assert.equal(active.transfer.phase, 'receiving')
  assert.equal(active.entries.at(-1)?.status, 'running')
  const id = active.entries.at(-1)?.id
  assert.ok(id)
  await assert.rejects(call('project_status'), /занят/)
  const cancelled = await request('cancel')
  assert.equal(cancelled.entries.find((row) => row.id === id)?.status, 'cancelled')
  assert.equal(cancelled.transfer.phase, 'idle')
  assert.match(await call('project_status'), /SPICE/)
})

test('disconnect aborts a pending probe and no STOP or retry can reach a replacement VM', async (t) => {
  const { host, request, frames, failures } = fixture(t)
  await request('connect', { id: 'alpha' })
  host.receive('beta', 'B512 CHECK abcdefghijklmnop')
  const pending = request('probe')
  const state = await request('state')
  assert.equal(state.probing, true)
  assert.equal(state.clients, 0)
  assert.ok((await request('send', { text: 'blocked' })).error)
  host.receive('alpha', 'B512 CHECK ponmlkjihgfedcba')
  await until(() => frames.length)
  assert.match(frames[0].text, /^H512 S .* ponmlkjihgfedcba$/)
  host.lost('alpha')
  await request('connect', { id: 'beta' })
  assert.ok((await pending).error)
  const after = await request('state')
  assert.equal(after.target?.id, 'beta')
  assert.equal(after.probing, false)
  assert.equal(after.busy, false)
  assert.ok(after.entries.some((row) => row.status === 'cancelled'))
  assert.deepEqual(failures, [])
  assert.ok(frames.every((frame) => frame.id === 'alpha'))
})

test('only a fresh EDIT frame from the pinned guest publishes an opaque invitation', async (t) => {
  const { host, request, notifications, frames } = fixture(t)
  const id = 'a-_0123456789ABC'
  const offer = 'B512 EDIT ' + id
  await request('connect', { id: 'alpha' })
  host.receive('beta', offer)
  for (const invalid of [
    ' ' + offer,
    offer.slice(0, -1),
    offer + 'x',
    offer + ' '.repeat(512),
    offer.replace('_', '/'),
    offer.replace('EDIT', 'SHARE'),
  ]) {
    host.receive('alpha', invalid)
    assert.equal(host.invitation, undefined)
  }
  host.receive('alpha', offer + '\r\n')
  const token = host.invitation
  assert.ok(token && token !== id)
  await until(() => notifications.at(-1)?.invitation === token)
  host.receive('beta', 'B512 STOP ' + id)
  host.receive('alpha', offer)
  const state = await request('state')
  assert.equal(state.invitation, token)
  assert.equal(state.session, false)
  assert.deepEqual(frames, [])
  host.receive('alpha', 'unrelated guest text')
  await until(() => !notifications.at(-1)?.invitation)
  host.receive('alpha', offer)
  assert.equal(host.invitation, undefined)
  host.receive('alpha', 'B512 EDIT abcdefghijklmnop')
  assert.ok(host.invitation && host.invitation !== token)
  host.receive('alpha', 'B512 STOP abcdefghijklmnop')
  assert.equal(host.invitation, undefined)
  host.receive('alpha', offer)
  assert.ok(host.invitation && host.invitation !== token)
  host.lost('alpha')
  assert.equal(host.invitation, undefined)
  await request('connect', { id: 'beta' })
  host.receive('beta', offer)
  assert.equal(host.invitation, undefined)
  assert.doesNotMatch(JSON.stringify([state, notifications]), /a-_0123456789ABC|B512 EDIT|unrelated guest text/)
})

test('replays cannot extend or renew an expired invitation, and expiry notifies the UI', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000_000_000 })
  const { host, request, notifications } = fixture(t)
  await request('connect', { id: 'alpha' })
  const offer = 'B512 EDIT abcdefghijklmnop'
  host.receive('alpha', offer)
  const token = host.invitation
  assert.ok(token)
  t.mock.timers.tick(114_999)
  host.receive('alpha', offer)
  await new Promise(setImmediate)
  assert.equal(notifications.at(-1)?.invitation, token)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.equal(notifications[notifications.length - 1].invitation, undefined)
  host.receive('alpha', offer)
  assert.equal(host.invitation, undefined)
  assert.equal((await request('state')).invitation, undefined)
})

test('busy channels hide the invitation and sending or starting an MCP session consumes it', async (t) => {
  const { host, request, peer, frames } = fixture(t)
  await request('connect', { id: 'alpha' })
  const call = peer()
  const firstStatus = call('project_status')
  host.receive('alpha', 'B512 EDIT abcdefghijklmnop')
  assert.equal(host.invitation, undefined)
  await firstStatus
  const token = host.invitation
  assert.ok(token)
  const status = call('project_status')
  assert.equal(host.invitation, undefined)
  await status
  assert.equal(host.invitation, token)
  await request('send', { text: 'synthetic data' })
  await until(() => frames.length)
  await request('cancel')
  assert.equal(host.invitation, undefined)
  host.receive('alpha', 'B512 EDIT ponmlkjihgfedcba')
  assert.ok(host.invitation)
  await assert.rejects(call('start_edit_session', { invalid: true }), /не принимает параметры/)
  assert.equal(host.invitation, undefined)
  host.receive('alpha', 'B512 EDIT ponmlkjihgfedcba')
  assert.equal(host.invitation, undefined)
})

test('a paired MCP grant is exclusive and is revoked before switching tabs', async (t) => {
  const { host, request, peer, guest } = fixture(t)
  await request('connect', { id: 'alpha' })
  const first = peer(),
    second = peer()
  const board = guest('alpha')
  const id = 'abcdefghijklmnop'
  await board.write('B512 EDIT ' + id)
  assert.ok(host.invitation)
  const context = { id, board, platform: 'linux', timing: guestTiming, signal: AbortSignal.timeout(5000) }
  const [code] = await Promise.all([first('start_edit_session'), wire.exchange(context, 'E512')])
  assert.match(code, /\d{8}/)
  assert.equal((await request('state')).session, true)
  host.receive('alpha', 'B512 EDIT ponmlkjihgfedcba')
  assert.equal(host.invitation, undefined)
  assert.equal((await request('state')).invitation, undefined)
  await assert.rejects(second('project_status'), /другом клиенте/)
  assert.ok((await request('test')).error)
  host.receive('beta', 'B512 STOP ' + id)
  host.receive('alpha', 'B512 STOP differentSession')
  assert.equal((await request('state')).session, true)
  host.receive('alpha', 'B512 STOP ' + id)
  assert.equal((await request('state')).session, false)
  assert.match(await second('project_status'), /SPICE/)
  await board.write('B512 EDIT ' + id)
  await Promise.all([first('start_edit_session'), wire.exchange(context, 'E512')])
  assert.equal((await request('state')).session, true)
  host.lost('alpha')
  await request('connect', { id: 'beta' })
  assert.equal((await request('state')).session, false)
  await assert.rejects(first('project_summary'), /start_edit_session/)
  assert.match(await second('project_status'), /SPICE/)
})

test('stdio calls and cancellation traverse private local IPC with the requested modes', async (t) => {
  const { host, root, request, frames, cleanup } = fixture(t)
  await request('connect', { id: 'alpha' })
  const id = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)
  const dir = join('/tmp', 'spicebridge512-' + id)
  const socket = join(dir, 'host.sock')
  const connections: Modes[] = []
  const stop = listen(
    root,
    (modes) => {
      connections.push(modes)
      return host.createPeer(modes)
    },
    () => assert.fail('Could not open socket'),
  )
  cleanup.push(() => {
    stop()
    if (process.platform !== 'win32' && existsSync(dir)) rmdirSync(dir)
  })
  if (process.platform === 'win32') {
    assert.ok(existsSync(join(root, 'mcp.pipe')))
  } else {
    await until(() => existsSync(socket) && (lstatSync(socket).mode & 0o777) === 0o600)
    assert.equal(lstatSync(dir).mode & 0o777, 0o700)
    assert.ok(lstatSync(socket).isSocket())
  }

  const flags = { snapshotOnly: true, sessionEditsOnly: true }
  const client = proxy(root, flags)
  const input = new PassThrough(),
    output = new PassThrough(),
    replies: RpcReply[] = []
  output.on('data', (frame) => replies.push(JSON.parse(frame)))
  const server = core.serveMcp({ input, output, version: '0.1.0', tools: core.allTools, call: client.call })
  cleanup.push(async () => {
    input.end()
    await server
    client.close()
  })
  const send = (msg: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  async function ask(id: number, name: string, args: Record<string, unknown> = {}) {
    send({ id, method: 'tools/call', params: { name, arguments: args } })
    return until(() => replies.find((reply) => reply.id === id)?.result)
  }
  send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    },
  })
  send({ method: 'notifications/initialized' })
  assert.match((await ask(2, 'project_status')).content[0].text, /SPICE/)
  assert.deepEqual(connections, [flags])
  assert.equal((await request('state')).clients, 1)
  assert.match((await ask(3, 'read_file', { path: 'example.c' })).content[0].text, /Только снимок/)
  assert.match(
    (await ask(4, 'create_file', { path: 'example.c', content: 'int hidden;' })).content[0].text,
    /start_edit_session/,
  )
  send({ id: 5, method: 'tools/call', params: { name: 'check_connection', _meta: { progressToken: 17 } } })
  await until(async () => (await request('state')).busy)
  assert.ok(replies.some((reply) => reply.params?.progressToken === 17))
  send({ method: 'notifications/cancelled', params: { requestId: 5 } })
  // The next request can arrive before IPC has returned the cancelled call.
  const status = await ask(6, 'project_status')
  assert.equal(status.isError, false, status.content[0].text)
  assert.match(status.content[0].text, /SPICE/)
  assert.equal((await request('state')).busy, false)
  assert.ok(!replies.some((reply) => reply.id === 5))
  assert.deepEqual(frames, [])
  const { entries } = await request('state')
  assert.ok(entries.some((row) => row.status === 'cancelled'))
  assert.ok(!JSON.stringify(entries).includes('int hidden;'))
  client.close()
  await until(async () => (await request('state')).clients === 0)
})

test('stdio holds only one successor and drops it on cancellation or shutdown', async () => {
  for (const shutdown of [false, true]) {
    const input = new PassThrough(),
      output = new PassThrough()
    const replies: RpcReply[] = [],
      calls: string[] = []
    const gate = Promise.withResolvers<string>()
    output.on('data', (frame) => replies.push(JSON.parse(frame)))
    const server = core.serveMcp({
      input,
      output,
      version: 'test',
      tools: core.allTools,
      call(name) {
        calls.push(name)
        return gate.promise
      },
    })
    const send = (msg: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    const call = (id: number, name: string) => send({ id, method: 'tools/call', params: { name } })
    const cancel = (requestId: number) => send({ method: 'notifications/cancelled', params: { requestId } })
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    })
    send({ method: 'notifications/initialized' })
    call(2, 'check_connection')
    call(3, 'project_status')
    cancel(2)
    call(4, 'project_status')
    send({ id: 4, method: 'ping' })
    call(5, 'project_status')
    send({ id: 6, method: 'ping' })
    if (shutdown) {
      input.end()
      await server
    } else cancel(4)
    gate.resolve('cancelled')
    await gate.promise
    if (!shutdown) input.end()
    await server
    assert.deepEqual(calls, ['check_connection'])
    assert.deepEqual(
      replies.map((r) => r.id),
      [1, 3, 4, 5, 6],
    )
    assert.equal(replies[1].result.isError, true)
    assert.equal(replies[2].error.code, -32600)
    assert.equal(replies[3].result.isError, true)
    assert.deepEqual(replies[4].result, {})
  }
})

test('approval groups cover all 110 tools with batch_query restricted to both read groups', () => {
  const names = groups.flatMap((group) => group.tools).concat('batch_query')
  assert.equal(names.length, 110)
  assert.deepEqual(names.sort(), core.allTools.map((tool) => tool.name).sort())
  const path = '/Applications/Мой "Eltex Developer Studio".app/Contents/MacOS/Eltex Developer Studio'
  const args = ['--mcp']
  for (let mask = 0; mask < 2 ** groups.length; mask++) {
    const selected = groups.filter((_, n) => mask & (1 << n))
    const ids = selected.map((group) => group.id)
    const all = selected.length === groups.length
    const config = makeConfig(path, args, ids)
    assert.ok(config.startsWith('[mcp_servers.spicebridge512]\ncommand = ' + JSON.stringify(path) + '\n'))
    const expectedArgs = ['--mcp']
    if (ids.includes('mcpSnapshotOnly')) expectedArgs.push('--snapshot-only')
    if (ids.includes('mcpAutoEdit')) expectedArgs.push('--session-edits')
    assert.deepEqual(JSON.parse(config.match(/^args = (.*)$/m)?.[1] ?? ''), expectedArgs)
    assert.equal(config.match(/^default_tools_approval_mode = "(\w+)"$/m)?.[1], all ? 'approve' : 'prompt')
    const explicit = [
      ...config.matchAll(/^\[mcp_servers\.spicebridge512\.tools\.(\w+)\]\napproval_mode = "approve"$/gm),
    ]
    const expected = selected.flatMap((group) => group.tools)
    if (ids.includes('mcpAutoIndex') && ids.includes('mcpAutoGit')) expected.push('batch_query')
    assert.deepEqual(explicit.map((m) => m[1]).sort(), all ? [] : expected.sort())
  }
  assert.deepEqual(args, ['--mcp'])
})
