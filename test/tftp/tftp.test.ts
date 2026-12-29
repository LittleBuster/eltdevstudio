import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createSocket, type Socket } from 'node:dgram'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { TftpState, TftpCommand } from '../../src/tftp/api.ts'
import { createTftp } from '../../src/tftp/service.ts'

// Use the wire format independently of the server's own packet encoder.
const address = '127.0.0.1'
const RRQ = 1,
  WRQ = 2,
  DATA = 3,
  ACK = 4,
  ERROR = 5,
  OACK = 6
const request = (opcode: number, name: string, ...options: string[]) =>
  Buffer.concat([Buffer.from([0, opcode]), Buffer.from([name, 'octet', ...options, ''].join('\0'))])
const block = (opcode: number, number: number, payload: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from([0, opcode, number >> 8, number & 255]), payload])

function options(packet: Buffer) {
  assert.equal(packet.readUInt16BE(0), OACK)
  const fields = packet.toString('ascii', 2).split('\0')
  assert.equal(fields.pop(), '')
  const result: Record<string, string> = {}
  for (let i = 0; i < fields.length; i += 2) result[fields[i]] = fields[i + 1]
  return result
}

async function until<T>(check: () => T | Promise<T>, description: string) {
  for (let i = 0; i < 100; i++) {
    const result = await check()
    if (result) return result
    await wait(20)
  }
  assert.fail('Timed out waiting for ' + description)
}

async function socket() {
  const udp = createSocket('udp4')
  udp.bind(0, address)
  await once(udp, 'listening')
  return udp
}

async function fixture(t: TestContext, allowWrite = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sb512-tftp-'))
  const folder = join(root, 'shared')
  const clients: Socket[] = []
  const updates: TftpState[] = []
  let revealed: string | undefined
  const create = () =>
    createTftp({
      settings: join(root, 'settings.json'),
      choose: async () => folder,
      reveal: async (path) => {
        revealed = path
      },
      emit: (state) => updates.push(structuredClone(state)),
    })
  await mkdir(folder)
  let service = create()
  t.after(async () => {
    for (const client of clients) client.close()
    service.close()
    await rm(root, { force: true, recursive: true, maxRetries: 3 })
  })
  const command = (request: Exclude<TftpCommand['action'], 'start' | 'cancel'> | TftpCommand) =>
    service.request(typeof request === 'string' ? { action: request } : request)
  async function restart(whileClosed?: () => Promise<void>) {
    service.close()
    await whileClosed?.()
    service = create()
    return command('state')
  }
  assert.equal((await command('choose')).folder, folder)
  const probe = await socket()
  const { port } = probe.address()
  await new Promise<void>((resolve) => probe.close(resolve))
  const started = await command({ action: 'start', address, port, allowWrite })
  assert.equal(started.running, true, started.error)
  assert.equal(started.port, port)
  async function client() {
    const udp = await socket()
    clients.push(udp)
    const send = (packet: Buffer, dest: number) => udp.send(packet, dest, address)
    async function exchange(packet: Buffer, dest = port, singlePort = false) {
      const received = once(udp, 'message', { signal: AbortSignal.timeout(2500) })
      send(packet, dest)
      const [reply, peer] = await received
      assert.equal(peer.address, address)
      if (dest !== port || singlePort) assert.equal(peer.port, dest)
      else if (reply.readUInt16BE() !== ERROR) assert.notEqual(peer.port, port, 'Separate transfer port')
      return { reply, tid: peer.port }
    }
    return { send, exchange, udp }
  }
  return { client, folder, root, port, command, restart, updates, revealed: () => revealed }
}

test('TFTP stays stopped after an explicit stop but remembers the folder, endpoint and write setting', async (t) => {
  const { folder, command, restart, port, revealed } = await fixture(t, true)
  await command('reveal')
  assert.equal(revealed(), folder)
  assert.equal((await command('stop')).running, false)
  const state = await restart()
  assert.equal(state.folder, folder)
  assert.equal(state.address, address)
  assert.equal(state.port, port)
  assert.equal(state.running, false)
  assert.equal(state.allowWrite, true)
  assert.ok(!state.error)
})

test('TFTP relaunches the running listener on its saved endpoint with the same upload permissions', async (t) => {
  for (const allowWrite of [false, true]) {
    const { folder, restart, port, client } = await fixture(t, allowWrite)
    const state = await restart()
    assert.equal(state.running, true, state.error)
    assert.equal(state.folder, folder)
    assert.equal(state.address, address)
    assert.equal(state.port, port)
    assert.equal(state.allowWrite, allowWrite)
    const { exchange } = await client()
    const { reply, tid } = await exchange(request(WRQ, 'restored.bin'))
    if (!allowWrite) {
      assert.equal(reply.readUInt16BE(), ERROR)
      continue
    }
    assert.deepEqual(reply, block(ACK, 0))
    const data = Buffer.from('after restart')
    assert.deepEqual((await exchange(block(DATA, 1, data), tid)).reply, block(ACK, 1))
    assert.deepEqual(await readFile(join(folder, 'restored.bin')), data)
  }
})

test('TFTP refuses to serve a replacement directory at the same path on relaunch', async (t) => {
  const { folder, root, restart } = await fixture(t, true)
  const state = await restart(async () => {
    await rename(folder, join(root, 'original'))
    await mkdir(folder)
    await writeFile(join(folder, 'private.bin'), 'do not share')
  })
  assert.equal(state.running, false)
  assert.ok(state.error)
})

test('TFTP rejects invalid and occupied ports, then can start normally', async (t) => {
  const { command } = await fixture(t)
  await command('stop')
  const occupied = await socket()
  const { port } = occupied.address()
  const start = (port: number) => command({ action: 'start', address, port, allowWrite: false })
  try {
    for (const invalid of [0, 65536, 1.5, port]) {
      const state = await start(invalid)
      assert.equal(state.running, false)
      assert.ok(state.error)
    }
  } finally {
    await new Promise<void>((resolve) => occupied.close(resolve))
  }
  const state = await start(port)
  assert.equal(state.running, true)
  assert.ok(!state.error)
})

test('TFTP accepts the ./ prefix sent by switches for files in the server root', async (t) => {
  const { folder, command, client } = await fixture(t, true)
  const { exchange, send } = await client()
  const name = 'mes7048-84011-8D3.stk'
  const bytes = Buffer.alloc(513, 0xab)
  await writeFile(join(folder, name), bytes)
  const { reply, tid } = await exchange(request(RRQ, './' + name))
  assert.deepEqual(reply, block(DATA, 1, bytes.subarray(0, 512)))
  assert.deepEqual((await exchange(block(ACK, 1), tid)).reply, block(DATA, 2, bytes.subarray(512)))
  send(block(ACK, 2), tid)
  const done = await until(
    async () => (await command('state')).operations.find((op) => op.status === 'done'),
    'prefixed download',
  )
  assert.equal(done.name, name)
  assert.equal(done.bytes, bytes.length)

  const upload = await exchange(request(WRQ, './backup.cfg'))
  assert.deepEqual(upload.reply, block(ACK, 0))
  const config = Buffer.from('hostname switch')
  assert.deepEqual((await exchange(block(DATA, 1, config), upload.tid)).reply, block(ACK, 1))
  assert.deepEqual(await readFile(join(folder, 'backup.cfg')), config)
  for (const alias of ['backup.cfg', './backup.cfg']) {
    const { reply } = await exchange(request(WRQ, alias))
    assert.equal(reply.readUInt16BE(), ERROR)
    assert.equal(reply.readUInt16BE(2), 6)
  }
})

test('TFTP RRQ negotiates options, sends a terminating empty block and waits for the final ACK', async (t) => {
  const { folder, command, client } = await fixture(t)
  const name = 'Образ 512.bin'
  const bytes = Buffer.alloc(1024, 0xfd)
  await writeFile(join(folder, name), bytes)
  const { send, exchange } = await client()
  const query = request(RRQ, name, 'blksize', '1024', 'tsize', '0', 'timeout', '2', 'other', '3')
  const { reply, tid } = await exchange(query)
  assert.deepEqual(options(reply), { blksize: '1024', tsize: '1024', timeout: '2' })
  assert.deepEqual((await exchange(block(ACK, 0), tid)).reply, block(DATA, 1, bytes))
  assert.deepEqual((await exchange(block(ACK, 1), tid)).reply, block(DATA, 2))
  const [active] = (await command('state')).operations
  assert.equal(active.direction, 'read')
  assert.equal(active.status, 'active')
  assert.equal(active.total, bytes.length)
  send(block(ACK, 2), tid)
  const done = await until(async () => (await command('state')).operations.find((op) => op.status === 'done'), 'RRQ')
  assert.equal(done.id, active.id)
  assert.equal(done.bytes, bytes.length)
  assert.deepEqual((await command('clear')).operations, [])
  assert.equal((await exchange(request(WRQ, 'new.bin'))).reply.readUInt16BE(), ERROR)
  assert.deepEqual(await readdir(folder), [name])
})

test('TFTP RRQ sends bounded windows and resumes after the last cumulatively acknowledged block', async (t) => {
  const { folder, command, client } = await fixture(t)
  const { send, exchange, udp } = await client()
  const parts = Array.from({ length: 12 }, (_, i) => Buffer.alloc(1024, i + 1))
  await writeFile(join(folder, 'image.stk'), Buffer.concat(parts))
  const { reply, tid } = await exchange(request(RRQ, 'image.stk', 'windowsize', '65535', 'blksize', '1024'))
  assert.deepEqual(options(reply), { windowsize: '8', blksize: '1024' })

  // Subscribe before ACK 0 so no datagram in a burst can be missed.
  const packets = on(udp, 'message', { signal: AbortSignal.timeout(2500) })
  t.after(async () => {
    await packets.return?.()
  })
  async function checkWindow(ack: number, end: number) {
    send(block(ACK, ack), tid)
    for (let n = ack + 1; n <= end; n++) {
      const [data, peer] = (await packets.next()).value!
      assert.equal(peer.address, address)
      assert.equal(peer.port, tid)
      assert.equal(data.readUInt16BE(2), n)
      assert.deepEqual(data, block(DATA, n, parts[n - 1]))
    }
    const [active] = (await command('state')).operations
    assert.equal(active.status, 'active')
    assert.equal(active.bytes, ack * 1024)
  }
  await checkWindow(0, 8)
  send(block(ACK, 9), tid) // An ACK beyond the window cannot confirm unsent data.
  // Simulate loss of DATA 4. Replay 4–8 and fill the same window with 9–11.
  await checkWindow(3, 11)
  send(block(ACK, 2), tid) // A stale ACK cannot move the window backwards.
  await checkWindow(11, 13) // DATA 13 is empty because the file ends on a block boundary.
  await checkWindow(12, 13) // The final empty block still needs an ACK.
  send(block(ACK, 13), tid)
  const done = await until(
    async () => (await command('state')).operations.find((op) => op.status === 'done'),
    'final window ACK',
  )
  assert.equal(done.bytes, parts.length * 1024)
})

test('TFTP rejects invalid RRQ windows and declines windowsize on WRQ', async (t) => {
  const { client, folder } = await fixture(t, true)
  const { exchange } = await client()
  await writeFile(join(folder, 'source.cfg'), 'config')
  for (const size of ['0', '65536']) {
    const { reply } = await exchange(request(RRQ, 'source.cfg', 'windowsize', size))
    assert.equal(reply.readUInt16BE(), ERROR)
    assert.equal(reply.readUInt16BE(2), 8)
  }
  const { reply, tid } = await exchange(request(WRQ, 'saved.cfg', 'windowsize', '4', 'blksize', '1024'))
  assert.deepEqual(options(reply), { blksize: '1024' })
  const payload = Buffer.from('config')
  assert.deepEqual((await exchange(block(DATA, 1, payload), tid)).reply, block(ACK, 1))
  assert.deepEqual(await readFile(join(folder, 'saved.cfg')), payload)
})

test('a late RRQ retries DATA 1 on the listener port without skipping or duplicating bytes', async (t) => {
  const { folder, port, client, command } = await fixture(t)
  const { exchange, send } = await client()
  const file = Buffer.concat([Buffer.alloc(512, 11), Buffer.alloc(512, 22), Buffer.of(33)])
  await writeFile(join(folder, 'image.stk'), file)
  const rrq = request(RRQ, './image.stk')
  const first = await exchange(rrq)
  assert.deepEqual(first.reply, block(DATA, 1, file.subarray(0, 512)))
  assert.deepEqual(await exchange(rrq), first, 'a duplicate packet keeps the original transfer port')
  await wait(1050)
  assert.deepEqual((await exchange(rrq, port, true)).reply, first.reply)
  const other = await client()
  other.send(block(ACK, 1), port)
  send(block(ACK, 1), first.tid)
  await wait(40)
  assert.equal((await command('state')).operations[0].bytes, 0)
  const second = await exchange(block(ACK, 1), port, true)
  assert.deepEqual(second.reply, block(DATA, 2, file.subarray(512, 1024)))
  assert.deepEqual((await exchange(block(ACK, 2), port, true)).reply, block(DATA, 3, file.subarray(1024)))
  send(block(ACK, 3), port)
  await until(async () => (await command('state')).operations[0].status === 'done', 'single-port ACK')
  const { operations } = await command('state')
  assert.equal(operations.length, 1)
  assert.equal(operations[0].bytes, file.length)
  assert.match(operations[0].message ?? '', new RegExp('UDP ' + port))
})

test('a switch can retry an ignored OACK without options, with no change to negotiated downloads', async (t) => {
  const { folder, client, command, port } = await fixture(t)
  const { send, exchange } = await client()
  const name = 'switch.stk'
  const file = Buffer.alloc(990, 0xdc)
  await writeFile(join(folder, name), file)
  const rrq = request(RRQ, './' + name, 'tsize', '0', 'blksize', '1468')
  const initial = await exchange(rrq)
  assert.deepEqual(options(initial.reply), { tsize: '990', blksize: '1468' })
  const first = await exchange(request(RRQ, './' + name), port, true)
  assert.deepEqual(first.reply, block(DATA, 1, file.subarray(0, 512)))
  send(block(ACK, 0), initial.tid)
  assert.deepEqual((await exchange(block(ACK, 1), port, true)).reply, block(DATA, 2, file.subarray(512)))
  send(block(ACK, 2), port)
  await until(async () => (await command('state')).operations[0].status === 'done', 'plain transfer')
  const normal = await exchange(rrq)
  assert.deepEqual(normal.reply, initial.reply)
  const data = await exchange(block(ACK, 0), normal.tid)
  assert.deepEqual(data.reply, block(DATA, 1, file))
  send(request(RRQ, name), port)
  send(block(ACK, 1), normal.tid)
  await until(async () => (await command('state')).operations[0].status === 'done', 'normal transfer')
  assert.equal((await command('state')).operations[0].message, undefined)
})

test('a repeated RRQ can negotiate larger blocks and windows on the listener port', async (t) => {
  const { folder, port, client, command } = await fixture(t)
  const { exchange, send, udp } = await client()
  const data = Buffer.concat([Buffer.alloc(1468, 21), Buffer.alloc(1468, 22), Buffer.of(23)])
  await writeFile(join(folder, 'fast.stk'), data)
  const rrq = request(RRQ, './fast.stk', 'blksize', '8192', 'windowsize', '2')
  const original = await exchange(rrq)
  await wait(1050)
  const retry = await exchange(rrq, port, true)
  assert.deepEqual(options(retry.reply), { blksize: '1468', windowsize: '2' })
  const packets = on(udp, 'message', { signal: AbortSignal.timeout(2500) })
  t.after(async () => {
    await packets.return?.()
  })
  send(block(ACK, 0), original.tid)
  send(block(ACK, 0), port)
  for (let n = 1; n <= 3; n++) {
    if (n === 3) send(block(ACK, 2), port)
    const [packet, peer] = (await packets.next()).value!
    assert.equal(peer.port, port)
    assert.deepEqual(packet, block(DATA, n, data.subarray((n - 1) * 1468, n * 1468)))
  }
  send(block(ACK, 3), port)
  const done = await until(
    async () => (await command('state')).operations.find((op) => op.status === 'done'),
    'windowed retry',
  )
  assert.match(done.message ?? '', /1468 Б · окно 2/)
  assert.equal(done.bytes, data.length)
})

test('a revised RRQ after DATA 1 renegotiates the block and window from byte zero', async (t) => {
  const { folder, port, client, command } = await fixture(t)
  const { exchange, send, udp } = await client()
  const name = 'revised.stk'
  const file = Buffer.concat([Buffer.alloc(512, 1), Buffer.alloc(956, 2), Buffer.alloc(1468, 3), Buffer.of(4)])
  await writeFile(join(folder, name), file)
  const initial = await exchange(request(RRQ, name))
  assert.deepEqual(initial.reply, block(DATA, 1, file.subarray(0, 512)))
  assert.equal((await command('state')).operations[0].download!.blockReason, 'default')

  const second = await exchange(request(RRQ, name, 'blksize', '1024'), port, true)
  assert.deepEqual(options(second.reply), { blksize: '1024' })
  const fast = request(RRQ, name, 'blksize', '1468', 'windowsize', '2')
  const revised = await exchange(fast, port, true)
  assert.deepEqual(options(revised.reply), { blksize: '1468', windowsize: '2' })
  assert.deepEqual(await exchange(fast, port, true), revised)

  const packets = on(udp, 'message', { signal: AbortSignal.timeout(2500) })
  t.after(async () => {
    await packets.return?.()
  })
  send(block(ACK, 1), initial.tid) // Delayed ACK for the abandoned 512-byte block.
  send(block(ACK, 0), port)
  for (let n = 1; n <= 3; n++) {
    if (n === 3) send(block(ACK, 2), port)
    const [packet, peer] = (await packets.next()).value!
    assert.equal(peer.port, port)
    assert.deepEqual(packet, block(DATA, n, file.subarray((n - 1) * 1468, n * 1468)))
  }
  send(block(ACK, 3), port)
  await until(async () => (await command('state')).operations[0].status === 'done', 'revised transfer')
  const { operations } = await command('state')
  assert.equal(operations.length, 1)
  assert.equal(operations[0].bytes, file.length)
  assert.equal(operations[0].download!.blockReason, undefined)
  assert.match(operations[0].message ?? '', /1468 Б · окно 2/)
})

test('an unanswered single-port OACK falls back only on another RRQ, with the original first bytes', async (t) => {
  const { folder, port, client, command } = await fixture(t)
  const { exchange, send } = await client()
  const file = Buffer.alloc(600, 0xad)
  await writeFile(join(folder, 'legacy.stk'), file)
  await exchange(request(RRQ, 'legacy.stk', 'tsize', '0'))
  const retry = request(RRQ, 'legacy.stk', 'blksize', '1024')
  const response = await exchange(retry, port, true)
  assert.deepEqual(options(response.reply), { blksize: '1024' })
  assert.deepEqual(await exchange(retry, port, true), response, 'duplicate of a changed RRQ retains the options')
  await wait(1050)
  assert.deepEqual((await exchange(retry, port, true)).reply, block(DATA, 1, file.subarray(0, 512)))
  send(block(ACK, 0), port)
  assert.deepEqual((await exchange(block(ACK, 1), port, true)).reply, block(DATA, 2, file.subarray(512)))
  send(block(ACK, 2), port)
  await until(async () => (await command('state')).operations[0].status === 'done', 'plain fallback')
  assert.equal((await command('state')).operations[0].download!.blockSize, 512)
  assert.equal((await command('state')).operations[0].download!.blockReason, 'fallback')
})

test('a timeout remembers only the unanswered proposal, never a lost first DATA after ACK 0', async (t) => {
  const { folder, port, client, command } = await fixture(t)
  const { exchange, udp } = await client()
  await writeFile(join(folder, 'timeout.stk'), Buffer.alloc(1600))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  async function expire() {
    for (let n = 0; n < 5; n++) {
      const replay = once(udp, 'message', { signal: AbortSignal.timeout(2500) })
      t.mock.timers.tick(1000)
      await replay
    }
    t.mock.timers.tick(1000)
    assert.equal((await command('state')).operations[0].status, 'error')
  }
  await exchange(request(RRQ, 'timeout.stk', 'tsize', '0'))
  const old = request(RRQ, 'timeout.stk', 'blksize', '1024', 'timeout', '1')
  assert.equal(options((await exchange(old, port, true)).reply).blksize, '1024')
  await expire()
  const fast = request(RRQ, 'timeout.stk', 'blksize', '1468', 'timeout', '1')
  const negotiated = await exchange(fast, port, true)
  assert.equal(options(negotiated.reply).blksize, '1468')
  assert.deepEqual((await exchange(block(ACK, 0), port, true)).reply, block(DATA, 1, Buffer.alloc(1468)))
  await expire()
  assert.deepEqual(await exchange(fast, port, true), negotiated)
})

test('a lost DATA on a responsive link retries promptly without double-counting bytes', async (t) => {
  const { folder, client, command } = await fixture(t)
  const { exchange, send, udp } = await client()
  await writeFile(join(folder, 'retry.stk'), Buffer.alloc(520))
  const { tid } = await exchange(request(RRQ, 'retry.stk'))
  const second = await exchange(block(ACK, 1), tid)
  const [replay, peer] = await once(udp, 'message', { signal: AbortSignal.timeout(1500) })
  assert.equal(peer.port, tid)
  assert.deepEqual(replay, second.reply)
  assert.equal((await command('state')).operations[0].bytes, 512)
  send(block(ACK, 2), tid)
  await until(async () => (await command('state')).operations[0].bytes === 520, 'retried last block')
})

test('TFTP WRQ publishes progress and commits once across duplicate data and final ACK loss', async (t) => {
  const { folder, command, client, updates } = await fixture(t, true)
  const { exchange } = await client()
  const name = 'upload.bin'
  const first = Buffer.alloc(1024, 0xff)
  const last = Buffer.from([0, 10, 13, 0x80])
  const { reply, tid } = await exchange(request(WRQ, name, 'tsize', '1028', 'blksize', '1024', 'timeout', '3'))
  assert.deepEqual(options(reply), { tsize: '1028', blksize: '1024', timeout: '3' })
  for (let i = 0; i < 2; i++) assert.deepEqual((await exchange(block(DATA, 1, first), tid)).reply, block(ACK, 1))
  const progress = await until(
    () => updates.flatMap((s) => s.operations).find((op) => op.status === 'active' && op.bytes === 1024),
    'live WRQ progress',
  )
  assert.equal(progress.name, name)
  assert.equal(progress.direction, 'write')
  assert.equal(progress.total, 1028)
  assert.ok(!(await readdir(folder)).includes(name))
  for (let i = 0; i < 2; i++) assert.deepEqual((await exchange(block(DATA, 2, last), tid)).reply, block(ACK, 2))
  assert.deepEqual(await readFile(join(folder, name)), Buffer.concat([first, last]))
  const state = await command('refresh')
  assert.equal(state.operations.length, 1)
  assert.equal(state.operations[0].status, 'done')
  assert.equal(state.operations[0].bytes, 1028)
  assert.equal(state.files.find((f) => f.name === name)?.size, 1028)
  assert.equal((await exchange(request(WRQ, name))).reply.readUInt16BE(), ERROR)
  assert.deepEqual(await readFile(join(folder, name)), Buffer.concat([first, last]))
})

test('TFTP refuses to overwrite a file created locally during a transfer', async (t) => {
  const { folder, client } = await fixture(t, true)
  const { exchange } = await client()
  const { reply, tid } = await exchange(request(WRQ, 'race.bin'))
  assert.deepEqual(reply, block(ACK, 0))
  await writeFile(join(folder, 'race.bin'), 'local')
  const result = await exchange(block(DATA, 1, Buffer.from('remote')), tid)
  assert.equal(result.reply.readUInt16BE(), ERROR)
  assert.equal(await readFile(join(folder, 'race.bin'), 'utf8'), 'local')
})

test('TFTP cancellation isolates concurrent uploads and stop discards unfinished data', async (t) => {
  const { command, folder, client } = await fixture(t, true)
  for (const name of ['a.bin', 'b.bin']) {
    const { exchange } = await client()
    const { reply, tid } = await exchange(request(WRQ, name))
    assert.deepEqual(reply, block(ACK, 0))
    assert.deepEqual((await exchange(block(DATA, 1, Buffer.alloc(512)), tid)).reply, block(ACK, 1))
  }
  const active = (await command('state')).operations.filter((op) => op.status === 'active')
  assert.equal(active.length, 2)
  await command({ action: 'cancel', id: active[0].id })
  const status = async (id: string) => (await command('state')).operations.find((op) => op.id === id)?.status
  await until(async () => (await status(active[0].id)) === 'cancelled', 'individual cancellation')
  assert.equal(await status(active[1].id), 'active')
  assert.equal((await command('stop')).running, false)
  await until(async () => !(await readdir(folder)).length, 'cleanup of incomplete uploads')
})

test('TFTP only lists and serves regular visible files directly inside the selected folder', async (t) => {
  const { folder, root, command, client } = await fixture(t, true)
  const outside = join(root, 'private.bin')
  await writeFile(outside, 'private')
  await symlink(outside, join(folder, 'link'))
  await mkdir(join(folder, 'nested'))
  await writeFile(join(folder, 'nested', 'file'), 'nested')
  await writeFile(join(folder, '.hidden'), 'hidden')
  await writeFile(join(folder, 'public'), 'ok')
  assert.deepEqual(
    (await command('refresh')).files.map((f) => f.name),
    ['public'],
  )
  const { exchange, send } = await client()
  for (const name of [
    './',
    '././public',
    './/public',
    './.hidden',
    './nested/file',
    './nested/../public',
    './../private.bin',
    './..\\private.bin',
    './C:\\file',
    './NUL.bin',
    './hidden.asar',
  ]) {
    for (const opcode of [RRQ, WRQ]) {
      const { reply } = await exchange(request(opcode, name))
      assert.equal(reply.readUInt16BE(), ERROR, name)
      assert.equal(reply.readUInt16BE(2), 2, name)
    }
  }
  for (const name of ['../private.bin', outside, 'link', './link', '.hidden', 'nested/file', 'nested']) {
    const { reply } = await exchange(request(RRQ, name))
    assert.equal(reply.readUInt16BE(), ERROR, name)
  }
  for (const name of ['../outside.bin', 'nested/new', '.new', 'link', './link']) {
    const { reply } = await exchange(request(WRQ, name))
    assert.equal(reply.readUInt16BE(), ERROR, name)
  }
  const { reply, tid } = await exchange(request(RRQ, 'public'))
  assert.deepEqual(reply, block(DATA, 1, Buffer.from('ok')))
  send(block(ACK, 1), tid)
  assert.equal(await readFile(outside, 'utf8'), 'private')
})
