import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, getHashes, randomBytes, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import core from '../src/buffer/core/index.cjs'
import wire from '../src/buffer/core/mcp-link.cjs'
import { DirectBoard } from '../src/buffer/direct.ts'

const timing = {
  poll: 2,
  retry: 60,
  tick: 4,
  handshake: 2000,
  wait: 3000,
  watchdog: 2000,
  finish: 120,
  total: 5000,
}
const fakeToken = ['github', 'pat', 'x'.repeat(32)].join('_')

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'spicebridge-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return
    await delay(6)
  }
  assert.fail('Timed out waiting for a SPICE response')
}

test('stdio negotiates Eltex Developer Studio and lists the whole Buffer512 toolbox before connecting', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const replies = []
  output.on('data', (frame) => replies.push(JSON.parse(frame)))
  let calls = 0
  const server = core.serveMcp({
    tools: core.allTools,
    version: '0.1.0',
    call: () => {
      calls++
    },
    input,
    output,
  })
  const send = (msg) => input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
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
  send({ id: 2, method: 'tools/list' })
  send({ id: 3, method: 'tools/call', params: { name: 'unknown' } })
  input.end()
  await server
  assert.deepEqual(replies[0].result.serverInfo, { name: 'spicebridge512', version: '0.1.0' })
  const tools = replies[1].result.tools
  assert.equal(tools.length, 93)
  assert.equal(new Set(tools.map((t) => t.name)).size, 93)
  for (const name of [
    'check_connection',
    'start_edit_session',
    'git_status',
    'batch_query',
    'transfer_stats',
  ]) {
    assert.equal(tools.find((t) => t.name === name).inputSchema.type, 'object')
  }
  assert.equal(replies[2].error.code, -32602)
  assert.equal(calls, 0)
})

test('C512 transfers UTF-8 over a SPICE register in bounded frames and preserves the last verified result', async (t) => {
  const frames = []
  const board = new DirectBoard((text) => frames.push(text))
  const send = core.createApp(board, timing)
  const receive = core.createApp(board, timing)
  t.after(() => Promise.all([send({ action: 'cancel' }), receive({ action: 'cancel' })]))
  const text = 'Привет 🌶\n' + randomBytes(1500).toString('base64')
  await receive({ action: 'receive' })
  await send({ action: 'send', text })
  await until(async () => (await receive({ action: 'state' })).phase === 'done')
  assert.equal((await receive({ action: 'result' })).text, text)
  assert.equal((await send({ action: 'state' })).progress, 1)
  assert.ok(frames.filter((line) => line.startsWith('C512 D ')).length > 2)
  assert.ok(frames.every((line) => Buffer.byteLength(line) <= 512))
  assert.ok((await send({ action: 'send', text: 'a'.repeat(core.LIMIT + 1) })).error)
  await receive({ action: 'receive' })
  assert.equal((await receive({ action: 'cancel' })).phase, 'idle')
  assert.equal((await receive({ action: 'result' })).text, text)
})

test('T51 answers the largest guest probe and only persists the confirmed calibration', async (t) => {
  const store = core.makeStore(temporary(t))
  const frames = []
  const board = new DirectBoard((text) => frames.push(text))
  const app = core.createApp(board, { store, testTiming: { poll: 2, idle: 3000 } })
  t.after(() => app({ action: 'cancel' }))
  await app({ action: 'test' })
  board.accept('T51 H 0123456789abcdef')
  await until(() => frames.length === 1)
  const sid = frames[0].split(' ')[3]
  const prefix = 'T51 ' + sid + ' '
  const header = prefix + 'D 1 65536 '
  board.accept(prefix + 'Q 1 65536 8 ?')
  await until(() => frames.length === 2)
  assert.ok(frames[1].startsWith(header))
  assert.equal(Buffer.byteLength(frames[1]), 65536)
  // Node's OpenSSL can independently check the Ubuntu wire format. Electron
  // omits SHAKE256, so the actual host must work without that native digest.
  if (getHashes().includes('shake256')) {
    const fill = createHash('shake256', { outputLength: 49152 }).update(header).digest('base64url')
    assert.equal(frames[1], (header + fill).slice(0, 65536))
  }
  const data = '512 65536 35 45 45 400 3050 12 ' + Date.now()
  const tag = createHash('sha256')
    .update(sid + data)
    .digest('hex')
    .slice(0, 12)
  board.accept(prefix + 'Z ' + data + ' ' + tag)
  await until(() => frames.length === 3)
  assert.equal(frames[2], prefix + 'V ' + tag)
  assert.equal(store.load(), null)
  board.accept(prefix + 'F ' + tag)
  await until(async () => (await app({ action: 'state' })).phase === 'done')
  assert.deepEqual(store.load().up, { bytes: 512, packet: 500, atLeast: false })
  assert.deepEqual(store.load().down, { bytes: 65536, packet: 4096, atLeast: true })
})

test('a paired session signs guest requests, reports index progress and irreversibly closes its monitor', async (t) => {
  const services = core.createServices(temporary(t))
  const frames = []
  const board = new DirectBoard((text) => frames.push(text))
  const call = core.createSessionClient(board, { ...services, timing: { ...timing, probeInterval: 12 } })
  t.after(call.close)
  const id = 'abcdefghijklmnop'
  board.accept('B512 EDIT ' + id)
  const guest = { board, id, platform: 'linux', timing, signal: AbortSignal.timeout(6000) }
  const [response, packet] = await Promise.all([call('start_edit_session'), wire.exchange(guest, 'E512')])
  const publicKey = createPublicKey({
    key: Buffer.from(JSON.parse(packet).key, 'base64url'),
    format: 'der',
    type: 'spki',
  })
  assert.match(response, /\d{8}/)
  assert.equal(call.active(), true)
  const indexStatus = {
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
  const result = call('project_summary')
  const q = JSON.parse(await wire.exchange(guest, 'W512'))
  assert.equal(q.name, 'project_summary')
  const payload = JSON.stringify(['B512 edits 1', id, q.n, q.nonce, q.name, q.args])
  assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(q.sig, 'base64url')))
  await wire.exchange(
    guest,
    'I512',
    JSON.stringify({ v: 1, nonce: q.nonce, status: 'ok', result: { indexStatus } }),
  )
  assert.deepEqual(JSON.parse(await result), { indexStatus })
  assert.equal(services.indexMonitor.watch(true).processed, 4)
  await until(() => frames.at(-1).startsWith('B512 INDEX? '))
  const before = frames.length
  const interrupted = call('project_summary')
  call.close()
  await assert.rejects(interrupted)
  assert.equal(call.active(), false)
  assert.equal(services.indexMonitor.watch(true), null)
  await assert.rejects(call('project_status'), { name: 'AbortError' })
  await delay(40)
  assert.equal(frames.length, before)
})

test('private storage keeps snapshots and credentials separate and logs no text from queries', async (t) => {
  const root = temporary(t)
  const sealed = new Map()
  let decrypts = 0
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(plain) {
      const key = randomBytes(32)
      sealed.set(key.toString('hex'), plain)
      return key
    },
    async decryptStringAsync(bytes) {
      decrypts++
      return { result: sealed.get(bytes.toString('hex')), shouldReEncrypt: false }
    },
  }
  const services = core.createServices(root, safeStorage)
  assert.equal(services.hasToken(), false)
  await services.saveToken(fakeToken)
  assert.equal(services.hasToken(), true)
  assert.equal(decrypts, 0)
  assert.equal(await services.loadToken(), fakeToken)
  await services.vault.save({ v: 1, created: Date.now(), files: [['test.c', 'int project_example;']] })
  const call = core.createSessionClient({}, { ...services, snapshotOnly: true })
  t.after(call.close)
  assert.equal(await call('read_file', { path: 'test.c' }), '1: int project_example;')
  assert.match(await call('grep', { query: 'project_example' }), /test\.c/)
  await assert.rejects(call('read_file', { path: 'README.md' }), /отсутствует/)
  await assert.rejects(call('read_file', { path: '../test.c' }))
  assert.deepEqual(
    services.entries().map((row) => row.status),
    ['done', 'done', 'error', 'error'],
  )
  const store = core.makeStore(root)
  const direction = { bytes: 512, packet: 480, atLeast: false }
  const profile = {
    up: direction,
    down: direction,
    measuredAt: Date.now(),
    samples: 5,
    rtt: 50,
    p95: 70,
    interval: 70,
    retry: 300,
    rate: 3000,
  }
  store.save(profile)
  assert.deepEqual(core.makeStore(root).load(), profile)
  const dir = join(root, 'Buffer512')
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  for (const file of readdirSync(dir)) {
    const path = join(dir, file)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const bytes = readFileSync(path)
    assert.ok(!bytes.includes('project_example') && !bytes.includes(fakeToken))
  }
  await call('close_project')
  await assert.rejects(call('read_file', { path: 'test.c' }), /Только снимок/)
  assert.equal(services.vault.exists(), false)
  await services.forgetToken()
  services.clearLog()
  store.clear()
  assert.equal(services.hasToken(), false)
  assert.equal(store.load(), null)
  assert.deepEqual(services.entries(), [])
})

test('unavailable safe storage and redirected data directories fail closed', async (t) => {
  const root = temporary(t)
  const foreign = temporary(t)
  const services = core.createServices(root, { isEncryptionAvailable: () => false })
  await assert.rejects(services.saveToken(fakeToken))
  assert.deepEqual(readdirSync(root), [])
  symlinkSync(foreign, join(root, 'Buffer512'))
  assert.throws(() => core.makeStore(root).load())
  await assert.rejects(services.loadToken())
  services.activity.begin('test').finish()
  assert.deepEqual(readdirSync(foreign), [])
})

test('release checks are explicit, anonymous by default and scoped to Eltex Developer Studio', async () => {
  const requests = []
  const updates = core.createUpdates('0.1.0', {
    request: async (url, options) => {
      requests.push({ url, options })
      return Response.json({ tag_name: 'v0.2.0', draft: false, prerelease: false })
    },
  })
  assert.equal((await updates({ action: 'updateState' })).update.authorized, false)
  assert.equal(requests.length, 0)
  assert.equal((await updates({ action: 'updates' })).update.status, 'available')
  assert.equal(requests[0].url, 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases/latest')
  assert.equal(requests[0].options.headers['User-Agent'], 'eltex-developer-studio/0.1.0')
  assert.equal(requests[0].options.headers.Authorization, undefined)
  const state = await updates({ action: 'updateLogin', text: fakeToken })
  assert.equal(requests[1].options.headers.Authorization, 'Bearer ' + fakeToken)
  assert.ok(!JSON.stringify(state).includes(fakeToken))
  assert.equal((await updates({ action: 'updateLogout' })).update.authorized, false)
  assert.equal(requests.length, 2)
})
