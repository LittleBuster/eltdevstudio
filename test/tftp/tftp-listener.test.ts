import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'

type Peer = { address: string; port: number }
type Packet = { data: Buffer; peer: Peer }
const addon = '../../build/tftp-listener.node'
const skip = process.platform !== 'darwin' || !existsSync(new URL(addon, import.meta.url))
const host = '127.0.0.1'

async function sockets(t: TestContext) {
  const client = createSocket('udp4')
  t.after(() => {
    client.close()
  })
  client.bind(0, host)
  await once(client, 'listening')
  // Exercise the same native receive path without reserving the user's TFTP port.
  const probe = createSocket('udp4')
  probe.bind(0, host)
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise<void>((resolve) => probe.close(resolve))
  return { client, port }
}

test('macOS TFTP listener filters by exact address and closes in a callback', { skip, timeout: 2500 }, async (t) => {
  const { listen } = createRequire(import.meta.url)(addon)
  const { client, port } = await sockets(t)

  const noop = () => {}
  assert.throws(() => listen('0.0.0.0', port, noop, noop), { code: 'EINVAL' })
  const received: Packet[] = []
  const query = Buffer.from('\0\x01test.bin\0octet\0')
  const result = Promise.withResolvers<void>()
  const server = listen(
    host,
    port,
    (data: Buffer, peer: Peer) => {
      received.push({ data, peer })
      if (data.equals(query)) {
        server.close()
        result.resolve()
      }
    },
    () => result.reject(Error('UDP receive failed')),
  )
  t.after(() => server.close())
  assert.throws(() => listen(host, port, noop, noop), { code: 'EADDRINUSE' })

  client.send(Buffer.from('different destination'), port, '127.0.0.2')
  client.send(Buffer.alloc(513), port, host)
  client.send(query, port, host)
  await result.promise
  assert.deepEqual(received, [{ data: query, peer: { address: host, port: client.address().port } }])
  server.close()
  const { close } = listen(host, port, noop, noop)
  close()
})

test('macOS TFTP can reply from the listener endpoint and receive ACKs', { skip, timeout: 2500 }, async (t) => {
  const { listen } = createRequire(import.meta.url)(addon)
  const { client, port } = await sockets(t)
  const dest = client.address().port
  const ack = Promise.withResolvers<Packet>()
  const { close, send } = listen(
    host,
    port,
    (data: Buffer, peer: Peer) => ack.resolve({ data, peer }),
    () => ack.reject(Error('UDP receive failed')),
  )
  t.after(close)
  const data = Buffer.alloc(1472, 0x5a)
  data.writeUInt32BE(0x00030001)
  for (const packet of [null, 'text', new Uint32Array(2), Buffer.alloc(3), Buffer.alloc(1473)])
    assert.throws(() => send(packet, dest, host), { code: 'EINVAL' })
  for (const invalid of [NaN, 0, 1.5, 65536]) assert.throws(() => send(data, invalid, host), { code: 'EINVAL' })
  for (const invalid of ['localhost', '127.0.0.1\0x', '0.0.0.0', '224.0.0.1', '255.255.255.255'])
    assert.throws(() => send(data, dest, invalid), { code: 'EINVAL' })
  const response = once(client, 'message')
  send(data, dest, host)
  const [received, peer] = await response
  assert.deepEqual(received, data)
  assert.equal(peer.address, host)
  assert.equal(peer.port, port)
  const packet = Buffer.from([0, 4, 0, 1])
  client.send(packet, peer.port, peer.address)
  assert.deepEqual(await ack.promise, { data: packet, peer: { address: host, port: dest } })
  close()
  assert.throws(() => send(data, dest, host), { code: 'EBADF' })
})
