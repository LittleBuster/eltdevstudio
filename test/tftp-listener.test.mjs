import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const addon = '../build/tftp-listener.node'
const skip = process.platform !== 'darwin' || !existsSync(new URL(addon, import.meta.url))
const host = '127.0.0.1'

test(
  'macOS TFTP listener filters by exact address and closes in a callback',
  { skip, timeout: 2500 },
  async (t) => {
    const { listen } = createRequire(import.meta.url)(addon)
    const client = createSocket('udp4')
    t.after(() => client.close())
    client.bind(0, host)
    await once(client, 'listening')
    // Exercise the same native receive path without reserving the user's TFTP port.
    const probe = createSocket('udp4')
    probe.bind(0, host)
    await once(probe, 'listening')
    const { port } = probe.address()
    await new Promise((resolve) => probe.close(resolve))

    const noop = () => {}
    assert.throws(() => listen('0.0.0.0', port, noop, noop), { code: 'EINVAL' })
    const received = []
    const query = Buffer.from('\0\x01test.bin\0octet\0')
    const result = Promise.withResolvers()
    const server = listen(
      host,
      port,
      (data, peer) => {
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
  },
)
