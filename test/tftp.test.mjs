import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createTftp } from '../src/tftp/service.ts'

// Use the wire format independently of the server's own packet encoder.
const address = '127.0.0.1'
const RRQ = 1,
  WRQ = 2,
  DATA = 3,
  ACK = 4,
  ERROR = 5,
  OACK = 6
const request = (opcode, name, ...options) =>
  Buffer.concat([Buffer.from([0, opcode]), Buffer.from([name, 'octet', ...options, ''].join('\0'))])
const block = (opcode, number, payload = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from([0, opcode, number >> 8, number & 255]), payload])

function options(packet) {
  assert.equal(packet.readUInt16BE(0), OACK)
  const fields = packet.toString('ascii', 2).split('\0')
  assert.equal(fields.pop(), '')
  const result = {}
  for (let i = 0; i < fields.length; i += 2) result[fields[i]] = fields[i + 1]
  return result
}

async function until(check, description) {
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

async function fixture(t, allowWrite = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sb512-tftp-'))
  const folder = join(root, 'shared')
  const clients = []
  const updates = []
  let revealed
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
  const command = (action, values) => service.request({ action, ...values })
  async function restart(whileClosed) {
    service.close()
    await whileClosed?.()
    service = create()
    return command('state')
  }
  assert.equal((await command('choose')).folder, folder)
  const probe = await socket()
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  const started = await command('start', { address, port, allowWrite })
  assert.equal(started.running, true, started.error)
  assert.equal(started.port, port)
  async function client() {
    const udp = await socket()
    clients.push(udp)
    const send = (packet, dest) => udp.send(packet, dest, address)
    async function exchange(packet, dest = port) {
      const received = once(udp, 'message', { signal: AbortSignal.timeout(2500) })
      send(packet, dest)
      const [reply, peer] = await received
      assert.equal(peer.address, address)
      if (dest !== port) assert.equal(peer.port, dest)
      else if (reply.readUInt16BE() !== ERROR) assert.notEqual(peer.port, port, 'Separate transfer port')
      return { reply, tid: peer.port }
    }
    return { send, exchange }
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
  const start = (port) => command('start', { address, port, allowWrite: false })
  try {
    for (const invalid of [0, 65536, 1.5, port]) {
      const state = await start(invalid)
      assert.equal(state.running, false)
      assert.ok(state.error)
    }
  } finally {
    await new Promise((resolve) => occupied.close(resolve))
  }
  const state = await start(port)
  assert.equal(state.running, true)
  assert.ok(!state.error)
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
  const done = await until(
    async () => (await command('state')).operations.find((op) => op.status === 'done'),
    'RRQ',
  )
  assert.equal(done.id, active.id)
  assert.equal(done.bytes, bytes.length)
  assert.deepEqual((await command('clear')).operations, [])
  assert.equal((await exchange(request(WRQ, 'new.bin'))).reply.readUInt16BE(), ERROR)
  assert.deepEqual(await readdir(folder), [name])
})

test('TFTP WRQ publishes progress and commits once across duplicate data and final ACK loss', async (t) => {
  const { folder, command, client, updates } = await fixture(t, true)
  const { exchange } = await client()
  const name = 'upload.bin'
  const first = Buffer.alloc(1024, 0xff)
  const last = Buffer.from([0, 10, 13, 0x80])
  const { reply, tid } = await exchange(
    request(WRQ, name, 'tsize', '1028', 'blksize', '1024', 'timeout', '3'),
  )
  assert.deepEqual(options(reply), { tsize: '1028', blksize: '1024', timeout: '3' })
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await exchange(block(DATA, 1, first), tid)).reply, block(ACK, 1))
  const progress = await until(
    () => updates.flatMap((s) => s.operations).find((op) => op.status === 'active' && op.bytes === 1024),
    'live WRQ progress',
  )
  assert.equal(progress.name, name)
  assert.equal(progress.direction, 'write')
  assert.equal(progress.total, 1028)
  assert.ok(!(await readdir(folder)).includes(name))
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await exchange(block(DATA, 2, last), tid)).reply, block(ACK, 2))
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
  await command('cancel', { id: active[0].id })
  const status = async (id) => (await command('state')).operations.find((op) => op.id === id)?.status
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
  for (const name of ['../private.bin', outside, 'link', '.hidden', 'nested/file', 'nested']) {
    const { reply } = await exchange(request(RRQ, name))
    assert.equal(reply.readUInt16BE(), ERROR, name)
  }
  for (const name of ['../outside.bin', 'nested/new', '.new', 'link']) {
    const { reply } = await exchange(request(WRQ, name))
    assert.equal(reply.readUInt16BE(), ERROR, name)
  }
  const { reply, tid } = await exchange(request(RRQ, 'public'))
  assert.deepEqual(reply, block(DATA, 1, Buffer.from('ok')))
  send(block(ACK, 1), tid)
  assert.equal(await readFile(outside, 'utf8'), 'private')
})
