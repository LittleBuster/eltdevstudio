// Tiny main-channel peer for the real spice.node add-on. No QEMU, display,
// clipboard or guest installation is required. Wire layouts and enum values
// follow spice/protocol.h, spice/enums.h and spice/vd_agent.h.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { truncateSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { FileProgress, ServerEvent } from '../../src/shared/ipc.ts'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const spice = createRequire(import.meta.url)(process.argv[3] ?? '../../build/spice.node')
const dir = process.argv[2]
const agent = { caps: 6, start: 10, status: 11, data: 12 }
const result = { ready: 0, cancelled: 1, error: 2, success: 3, locked: 5 }
const disabled = 1 << 13

function words(...values: number[]) {
  const b = Buffer.alloc(values.length * 4)
  values.forEach((v, i) => b.writeUInt32LE(v, 4 * i))
  return b
}

async function guest(socket: Socket) {
  const chunks = socket[Symbol.asyncIterator]()
  let buffered = Buffer.alloc(0)
  async function read(n: number) {
    while (buffered.length < n) {
      const chunk = await chunks.next()
      assert.ok(!chunk.done, 'SPICE client disconnected early')
      buffered = Buffer.concat([buffered, chunk.value])
    }
    const data = buffered.subarray(0, n)
    buffered = buffered.subarray(n)
    return data
  }

  function send(type: number, body: Buffer) {
    const header = Buffer.alloc(6)
    header.writeUInt16LE(type)
    header.writeUInt32LE(body.length, 2)
    socket.write(Buffer.concat([header, body]))
  }

  const header = await read(16)
  assert.equal(header.toString('ascii', 0, 4), 'REDQ')
  const link = await read(header.readUInt32LE(12))
  assert.equal(link[4], 1) // SPICE_CHANNEL_MAIN
  // SPICE 2.2 ticket handshake. This fixture uses no password or stored key.
  const key = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey
  const pub = key.export({ type: 'spki', format: 'der' })
  const reply = Buffer.concat([words(0), pub, words(1, 0, 16 + pub.length, 1 << 3)]) // mini headers
  socket.write(Buffer.concat([Buffer.from('REDQ'), words(2, 2, reply.length), reply]))
  await read(128)
  socket.write(words(0)) // SPICE_LINK_ERR_OK
  send(103, words(1, 0, 2, 2, 1, 65536, 0, 0)) // MAIN_INIT with vdagent and tokens

  // Each VDAgentMessage can span multiple MSGC_MAIN_AGENT_DATA packets.
  async function receive(expected: number) {
    let packet = Buffer.alloc(0)
    while (packet.length < 20 || packet.length < 20 + packet.readUInt32LE(16)) {
      const head = await read(6)
      const part = await read(head.readUInt32LE(2))
      if (head.readUInt16LE() === 107) packet = Buffer.concat([packet, part])
    }
    assert.equal(packet.readUInt32LE(4), expected)
    assert.equal(packet.length, 20 + packet.readUInt32LE(16))
    return packet.subarray(20)
  }

  function announce(type: number, a: number, b: number) {
    send(109, words(1, type, 0, 0, 8, a, b)) // MAIN_AGENT_DATA
  }
  await receive(agent.caps)
  return {
    receive,
    caps: (flags: number) => announce(agent.caps, 0, flags),
    status: (id: number, value: number) => announce(agent.status, id, value),
  }
}

const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
type FileEvent = FileProgress & { type: 'file' }
type SpiceEvent = ServerEvent | FileEvent
const events: SpiceEvent[] = []
async function waitFor<T extends SpiceEvent>(match: (e: SpiceEvent) => e is T): Promise<T>
async function waitFor(match: (e: SpiceEvent) => boolean): Promise<SpiceEvent>
async function waitFor(match: (e: SpiceEvent) => boolean) {
  const end = Date.now() + 4000
  while (Date.now() < end) {
    const event = events.find(match)
    if (event) return event
    await pause(5)
  }
  assert.fail('Timed out waiting for SPICE event, received ' + JSON.stringify(events.slice(-8)))
}
const fileEvent =
  (id: string, phase: FileProgress['phase']) =>
  (e: SpiceEvent): e is FileEvent =>
    e.type === 'file' && e.id === id && e.phase === phase
const agentReady = (e: SpiceEvent) => e.type === 'agent' && e.connected && e.fileTransfer === true
const connected = once(server, 'connection')
const address = server.address()
assert.ok(address && typeof address !== 'string')
spice.connect({ host: '127.0.0.1', port: address.port }, (e: SpiceEvent) => events.push(e))
const [socket] = await connected
socket.setTimeout(5000, () => socket.destroy(Error('Inactive test SPICE channel')))
server.close()
try {
  const vm = await guest(socket)
  const bytes = randomBytes(2 * 65536 + 37)
  const name = 'данные 512.bin'
  writeFileSync(join(dir, name), bytes, { flag: 'wx' })
  writeFileSync(join(dir, 'empty.txt'), '', { flag: 'wx' })

  vm.caps(0)
  await waitFor(agentReady)
  events.length = 0
  vm.caps(disabled)
  await waitFor((e) => e.type === 'agent' && e.connected && e.fileTransfer === false)
  spice.sendFile('disabled', join(dir, name))
  await waitFor(fileEvent('disabled', 'error'))
  vm.caps(0)
  await waitFor(agentReady)

  async function start(id: string, file = name, size = bytes.length) {
    spice.sendFile(id, join(dir, file))
    const meta = await vm.receive(agent.start)
    assert.equal(meta.toString('utf8', 4), `[vdagent-file-xfer]\nname=${file}\nsize=${size}\n\0`)
    return meta.readUInt32LE()
  }

  async function copy(id: string, file: string, content: Buffer) {
    const task = await start(id, file, content.length)
    vm.status(task, result.ready)
    let offset = 0
    do {
      const body = await vm.receive(agent.data)
      assert.equal(body.readUInt32LE(), task)
      const block = body.subarray(12)
      assert.equal(body.readBigUInt64LE(4), BigInt(block.length))
      assert.ok(block.length > 0 || !content.length)
      assert.deepEqual(block, content.subarray(offset, offset + block.length))
      offset += block.length
    } while (offset < content.length)
    if (offset > 0) {
      const progress = await waitFor((e): e is FileEvent => fileEvent(id, 'sending')(e) && e.sent > 0)
      assert.equal(progress.total, content.length)
      assert.ok(progress.sent <= progress.total)
    }
    // Only the guest acknowledgement can finish a transfer, even at 100%.
    assert.ok(!events.some(fileEvent(id, 'sent')))
    vm.status(task, result.success)
    const done = await waitFor(fileEvent(id, 'sent'))
    assert.equal(done.sent, content.length)
    assert.equal(done.total, content.length)
  }

  await copy('binary', name, bytes)
  await copy('empty', 'empty.txt', Buffer.alloc(0))

  // No read or write is pending while waiting for the guest's first reply.
  const cancelled = await start('cancel')
  spice.cancelFile('cancel')
  await waitFor(fileEvent('cancel', 'cancelled'))
  if (process.platform === 'darwin') {
    // The bundled spice-gtk patch wakes the agent immediately, ignores late
    // replies and detects truncation before sending an incomplete file.
    assert.deepEqual(await vm.receive(agent.status), words(cancelled, result.cancelled))
    vm.status(cancelled, result.ready)
    const shortened = await start('short')
    truncateSync(join(dir, name), 0)
    vm.status(shortened, result.ready)
    await waitFor(fileEvent('short', 'error'))
    assert.deepEqual(await vm.receive(agent.status), words(shortened, result.error))
  } else {
    // Stock spice-gtk waits for I/O before it can process the cancellation
    // and may defer the status until another agent exchange wakes the queue.
    vm.status(cancelled, result.ready)
    await pause(50)
    vm.caps(0)
    assert.deepEqual(await vm.receive(agent.status), words(cancelled, result.cancelled))
  }

  const blocked = await start('locked', 'empty.txt', 0)
  vm.status(blocked, result.locked)
  const error = await waitFor(fileEvent('locked', 'error'))
  assert.ok(error.message)
  if (process.platform === 'darwin') assert.match(error.message, /разблокир/i)
  else assert.match(error.message, /не смогла сохранить файл/i)
  assert.ok(!error.message.includes(dir))
  assert.deepEqual(
    events.filter((e): e is FileEvent => e.type === 'file' && e.phase === 'sent').map((e) => e.id),
    ['binary', 'empty'],
  )
} finally {
  spice.disconnect()
  socket.destroy()
}
