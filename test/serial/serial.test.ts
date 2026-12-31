import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { autoDetect } from '@serialport/bindings-cpp'
import type { SerialEvent, SerialCommand } from '../../src/serial/api.ts'
import { createSerial } from '../../src/serial/service.ts'

const path = process.platform === 'win32' ? 'COM42' : '/dev/tty.fake-serial'
type Serial = ReturnType<typeof createSerial>
const settings: import('../../src/serial/api.ts').SerialOptions = {
  path,
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
  flow: 'none',
}
const list = async () => [{ path }]
const disconnect = (service: Serial, id: number) => service.request({ type: 'close', id })
const connect = (service: Serial, options: object = {}) =>
  service.request({ type: 'open', options: { ...settings, ...options } })

test('serial discovery only returns system serial devices, never arbitrary renderer paths', async (t) => {
  const service = createSerial(() => {})
  t.after(() => service.close())
  const { ports, error } = await service.request({ type: 'list' })
  assert.equal(error, undefined)
  assert.ok(ports)
  assert.equal(new Set(ports.map((p) => p.path)).size, ports.length)
  for (const { path } of ports) {
    if (process.platform === 'darwin') assert.match(path, /^\/dev\/(cu|tty)\.[^/]+$/)
    else if (process.platform === 'win32') assert.match(path, /^COM\d+$/i)
    else assert.match(path, /^\/dev\/(tty[A-Za-z]+|rfcomm)\d+$/)
  }
  const open = t.mock.method(autoDetect(), 'open', async () => {
    throw Error('unexpected open')
  })
  assert.match((await connect(service, { path: import.meta.filename })).error ?? '', /не найден/i)
  assert.equal(open.mock.callCount(), 0)
})

test('serial rejects malformed settings and a port removed after scanning', async (t) => {
  let available = true
  const service = createSerial(
    () => {},
    async () => (available ? list() : []),
  )
  t.after(() => service.close())
  const open = t.mock.method(autoDetect(), 'open', async () => {
    throw Error('unexpected open')
  })
  for (const options of [
    { path: '' },
    { baudRate: 0 },
    { baudRate: NaN },
    { baudRate: '9600' },
    { baudRate: 4000001 },
    { dataBits: 9 },
    { stopBits: 1.5 },
    { parity: 'skip' },
    { flow: 'unknown' },
  ])
    assert.match((await connect(service, options)).error ?? '', /параметры/i)
  for (const cmd of [null, {}, { type: 'open' }, { type: 'eval' }])
    assert.ok((await service.request(cmd as SerialCommand)).error)
  assert.deepEqual((await service.request({ type: 'list' })).ports, await list())
  available = false
  assert.match((await connect(service)).error ?? '', /не найден/i)
  assert.equal(open.mock.callCount(), 0)
})

test('serial startup only reopens the original device and leaves a replaced adapter available for manual use', async (t) => {
  const device = { path, vendorId: '0403', productId: '6001', serialNumber: 'A502' }
  const service = createSerial(() => {}, async () => [device])
  t.after(() => service.close())
  const open = t.mock.method(autoDetect(), 'open', async () => ({
    isOpen: true,
    read: () => new Promise(() => {}),
    close: async () => {},
  }))
  const first = await connect(service)
  assert.ok(first.id && first.identity)
  await disconnect(service, first.id)
  const restore = () => service.request({ type: 'open', options: settings, resume: first.identity })
  const restored = await restore()
  assert.ok(restored.id)
  assert.equal(restored.identity, first.identity)
  await disconnect(service, restored.id)
  device.serialNumber = 'B613'
  assert.match((await restore()).error ?? '', /вручную/)
  assert.equal(open.mock.callCount(), 2)
  const manual = await connect(service)
  assert.ok(manual.id)
  assert.notEqual(manual.identity, first.identity)
})

test('serial closes late native handles and preserves a newer session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = Promise.withResolvers()
  const started = Promise.withResolvers<void>()
  const events: SerialEvent[] = []
  const service = createSerial((e) => events.push(e), list)
  t.after(() => service.close())
  const close = t.mock.fn(async () => {})
  const open = t.mock.method(autoDetect(), 'open', async (options: { path: string; baudRate: number }) => {
    if (options.baudRate === 9600) {
      started.resolve()
      return first.promise
    }
    return { close, isOpen: true, read: () => new Promise(() => {}) }
  })
  const pending = connect(service, { baudRate: 9600, flow: 'hardware' })
  await started.promise
  assert.ok((await connect(service)).error)
  t.mock.timers.tick(8100)
  assert.match((await pending).error ?? '', /не отвечает/)
  const result = await connect(service, { flow: 'software', stopBits: 2, dataBits: 7, parity: 'even', lock: false })
  assert.ok(result.id)
  first.resolve({ isOpen: true, close })
  await wait(0)
  assert.equal(close.mock.callCount(), 1)
  assert.equal(open.mock.calls[0].arguments[0].rtscts, true)
  const options = open.mock.calls[1].arguments[0]
  assert.deepEqual([options.rtscts, options.xon, options.xoff, options.lock], [false, true, true, true])
  assert.deepEqual([options.stopBits, options.dataBits, options.parity], [2, 7, 'even'])
  await disconnect(service, result.id)
  assert.equal(close.mock.callCount(), 2)
  assert.deepEqual(
    events.map((e) => e.id),
    [result.id],
  )
})

test('serial reserves one slot per physical device even during concurrent discovery and closing', async (t) => {
  const tty = '/dev/tty.usbserial-A42'
  const cu = '/dev/cu.usbserial-A42'
  const close = Promise.withResolvers<void>()
  const service = createSerial(
    () => {},
    async () => [{ path: tty }, { path: cu }],
  )
  t.after(() => service.close())
  const open = t.mock.method(autoDetect(), 'open', async () => ({
    isOpen: true,
    read: () => new Promise(() => {}),
    close: () => close.promise,
  }))
  const first = connect(service, { path: cu })
  for (const path of [tty, cu]) assert.match((await connect(service, { path })).error ?? '', /уже используется/)
  const { id } = await first
  assert.ok(id)
  assert.ok((await service.request({ type: 'close' } as SerialCommand)).error)
  const closing = disconnect(service, id)
  assert.match((await connect(service, { path: tty })).error ?? '', /уже используется/)
  close.resolve()
  await closing
  assert.equal(open.mock.callCount(), 1)
  const reopened = await connect(service, { path: tty })
  assert.ok(reopened.id)
  assert.notEqual(id, reopened.id)
  assert.ok((await disconnect(service, id)).error)
  assert.deepEqual(await disconnect(service, reopened.id), {})
})

test('serial reserves up to 12 concurrent opens and closes all handles on shutdown', async (t) => {
  const paths = Array.from({ length: 13 }, (_, i) => 'COM' + (i + 1))
  const events: SerialEvent[] = []
  const enumerate = t.mock.fn(async () => paths.map((path) => ({ path })))
  const service = createSerial((e) => events.push(e), enumerate)
  t.after(() => service.close())
  const late = Promise.withResolvers<void>()
  const closed: string[] = []
  t.mock.method(autoDetect(), 'open', async ({ path }: { path: string }) => {
    if (path === paths[0]) await late.promise
    return { isOpen: true, read: () => new Promise(() => {}), close: async () => closed.push(path) }
  })
  const opening = paths.map((path) => connect(service, { path }))
  assert.match((await opening[12]).error ?? '', /12/)
  const sessions = await Promise.all(opening.slice(1, 12))
  assert.ok(sessions.every(({ id }) => id))
  assert.equal(new Set(sessions.map(({ id }) => id)).size, 11)
  assert.equal(enumerate.mock.callCount(), 1)
  await disconnect(service, sessions[0].id!)
  assert.ok((await connect(service, { path: paths[12] })).id)
  service.close()
  late.resolve()
  assert.ok((await opening[0]).error)
  assert.ok((await connect(service, { path: paths[0] })).error)
  assert.equal(closed.length, 13)
  assert.deepEqual(new Set(closed), new Set(paths))
  assert.deepEqual(
    events.map((e) => e.id),
    [sessions[0].id],
  )
})

test('serial limits the write queue and reports unplug exactly once', { timeout: 5000 }, async (t) => {
  const events: SerialEvent[] = []
  const closed = Promise.withResolvers<void>()
  const read = Promise.withResolvers()
  const other = 'COM76'
  const service = createSerial(
    (e) => {
      events.push(e)
      if (e.type === 'closed') closed.resolve()
    },
    async () => [{ path }, { path: other }],
  )
  t.after(() => service.close())
  const device = {
    isOpen: true,
    read: () => read.promise,
    write: () => new Promise(() => {}),
    close: async () => {
      device.isOpen = false
    },
  }
  const otherWrites: string[] = []
  t.mock.method(autoDetect(), 'open', async (options: { path: string; baudRate: number }) =>
    options.path === other
      ? {
          isOpen: true,
          read: () => new Promise(() => {}),
          close: async () => {},
          write: async (bytes: Buffer) => otherWrites.push(bytes.toString()),
        }
      : device,
  )
  const { id } = await connect(service)
  const second = await connect(service, { path: other })
  const sendOther = (data: string) => service.request({ type: 'write', id: second.id!, data: Buffer.from(data) })
  const write = (data: unknown) => service.request({ type: 'write', id: id!, data: data as Uint8Array })
  for (const data of ['text', [], new Uint8Array(), new Uint8Array(65537)]) assert.ok((await write(data)).error)
  const pending = Array.from({ length: 4 }, () => write(new Uint8Array(65536)))
  assert.match((await write(new Uint8Array(1))).error ?? '', /очередь/i)
  assert.deepEqual(await sendOther('before'), {})
  read.reject(Error('ENXIO'))
  await closed.promise
  assert.equal(events.length, 1)
  assert.equal(events[0].id, id)
  assert.ok(events[0].type === 'closed' && events[0].error)
  assert.ok((await write(new Uint8Array(1))).error)
  for (const result of await Promise.all(pending)) assert.ok(result.error)
  assert.deepEqual(await sendOther('after'), {})
  assert.deepEqual(otherWrites, ['before', 'after'])
})

test('serial sends BREAK as a pulse and rejects concurrent commands', async (t) => {
  const states: boolean[] = []
  const service = createSerial(() => {}, list)
  t.after(() => service.close())
  t.mock.method(autoDetect(), 'open', async () => ({
    isOpen: true,
    read: () => new Promise(() => {}),
    set: async ({ brk }: { brk: boolean }) => states.push(brk),
    close: async () => {},
  }))
  const { id } = await connect(service)
  assert.ok(id)
  const command = { type: 'break', id } as const
  const pulse = service.request(command)
  assert.match((await service.request(command)).error ?? '', /BREAK/)
  assert.deepEqual(await pulse, {})
  assert.deepEqual(states, [true, false])
  await disconnect(service, id)
  assert.ok((await service.request(command)).error)
})

// Four PTY pairs, with a different wire-level identity for each. An accidental
// swap of both the read and write paths would go undetected by a plain echo.
test(
  'four independent serial PTYs preserve binary traffic while a session reconnects',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const child = spawn(
      'python3',
      [
        '-u',
        '-c',
        `
import os, pty, select
pairs = [pty.openpty() for i in range(4)]
print(' '.join(os.ttyname(s) for m,s in pairs))
ports = {m: index for index, (m,s) in enumerate(pairs)}
while True:
    for m in select.select(list(ports), [], [])[0]:
        data = os.read(m, 4096)
        if not data:
            raise SystemExit
        if ports[m] is not None:
            data = bytes([ports[m]]) + data
            ports[m] = None
        os.write(m, data)
`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    t.after(() => child.kill())
    const [line] = await once(child.stdout, 'data')
    const paths = String(line).trim().split(' ')
    assert.equal(new Set(paths).size, 4)
    const received: Extract<SerialEvent, { type: 'data' }>[] = []
    const service = createSerial(
      (event) => {
        if (event.type === 'data') received.push(event)
      },
      async () => paths.map((path) => ({ path })),
    )
    t.after(() => service.close())
    const opened = await Promise.all(paths.map((path, i) => connect(service, { path, baudRate: i ? 115200 : 9600 })))
    for (const { id, error } of opened) assert.ok(id, error)
    const ids = opened.map(({ id }) => id!)
    assert.equal(new Set(ids).size, 4)
    const write = (id: number, data: Uint8Array) => service.request({ type: 'write', id, data })
    const payload = (i: number) =>
      Buffer.concat([Buffer.from('\x1b[32mМост ' + i + '\x1b[0m\r\n'), Buffer.from([0, 3, 127, 255])])
    const read = (id: number) => Buffer.concat(received.filter((e) => e.id === id).map((e) => e.data))
    const exchange = async (id: number, i: number, prefix: Buffer) => {
      const expected = Buffer.concat([read(id), prefix, payload(i)])
      assert.deepEqual(await write(id, payload(i)), {})
      for (let n = 0; n < 100 && read(id).length < expected.length; n++) await wait(20)
      assert.deepEqual(read(id), expected)
    }
    await Promise.all(ids.map((id, i) => exchange(id, i, Buffer.from([i]))))
    const stale = ids[0]
    await disconnect(service, stale)
    ids[0] = (await connect(service, { path: paths[0] })).id!
    assert.ok(ids[0])
    assert.notEqual(ids[0], stale)
    assert.ok((await write(stale, payload(0))).error)
    await Promise.all(ids.map((id, i) => exchange(id, i, Buffer.alloc(0))))
    assert.ok(received.every((e) => e.data.buffer.byteLength === e.data.byteLength))
    await Promise.all(ids.map((id) => disconnect(service, id)))
  },
)
