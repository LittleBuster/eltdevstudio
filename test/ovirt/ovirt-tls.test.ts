import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectPeer, trustedFetch, UntrustedPeer } from '../../src/ovirt/tls.ts'
import { OvirtClient } from '../../src/ovirt/client.ts'
import { OvirtManager } from '../../src/ovirt/manager.ts'
import { OvirtProfiles } from '../../src/ovirt/profiles.ts'

type Pair = { cert: string; key: string }
let dir: string, root: Pair, leaf: Pair, other: Pair, wrongHost: Pair, unfit: Pair, self: Pair
const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
const read = (name: string) => readFileSync(join(dir, name), 'utf8')

function cert(name: string, ext: string, issuer?: string) {
  const key = name + '.key'
  const pem = name + '.pem'
  run('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key)
  writeFileSync(join(dir, name + '.ext'), ext)
  run('req', '-new', '-key', key, '-subj', '/CN=' + name, '-out', name + '.csr')
  const args = issuer ? ['-CA', issuer + '.pem', '-CAkey', issuer + '.key', '-CAcreateserial'] : ['-signkey', key]
  run('x509', '-req', '-sha256', '-days', '2', '-in', name + '.csr', '-out', pem, '-extfile', name + '.ext', ...args)
  return { cert: read(pem), key: read(key) }
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb512-tls-'))
  const purpose = 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\n'
  root = cert('root', 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n')
  leaf = cert('server', purpose, 'root')
  other = cert('another', purpose, 'root')
  wrongHost = cert('wrong', 'subjectAltName=DNS:wrong.invalid\n', 'root')
  unfit = cert('client', purpose + 'extendedKeyUsage=clientAuth\n', 'root')
  self = cert('self', purpose)
})
after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function listen(t: import('node:test').TestContext, pair: Pair, chain = root.cert) {
  const calls: Array<{ path: string; headers: import('node:http').IncomingHttpHeaders; body: string }> = []
  let sockets = 0
  const server = createServer({ key: pair.key, cert: pair.cert + chain }, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    assert.ok(req.url)
    calls.push({ path: req.url, headers: req.headers, body })
    if (req.url.endsWith('/redirect')) {
      res.writeHead(307, { Location: '/ovirt-engine/forbidden' })
      return res.end()
    }
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('/stream')) return res.write('[')
    if (req.url.endsWith('/token')) return res.end('{"access_token":"fake-token"}')
    res.write('{"vm":')
    res.end('[]}')
  })
  server.on('connection', () => sockets++)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const bound = server.address()
  assert.ok(bound && typeof bound !== 'string')
  const address = 'https://127.0.0.1:' + bound.port
  return { address, calls, connections: () => sockets, server }
}
const signal = () => AbortSignal.timeout(5000)

test('oVirt inspects without HTTP twice, then verifies a private root, host and leaf on every request', async (t) => {
  const { address, calls, connections } = await listen(t, leaf)
  const trust = await inspectPeer(address, signal())
  assert.equal(connections(), 2)
  assert.deepEqual([...calls], [])
  assert.equal(trust.fingerprint, new X509Certificate(leaf.cert).fingerprint256)
  assert.equal(trust.ca, new X509Certificate(root.cert).toString())
  assert.equal(trust.leaf, new X509Certificate(leaf.cert).toString())
  const client = new OvirtClient(address, 'demo@profile', 'fake pw', trustedFetch(address, trust))
  assert.deepEqual(await client.list(), [])
  assert.equal(connections(), 4)
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/ovirt-engine/sso/oauth/token', '/ovirt-engine/api/vms'],
  )
  assert.equal(new URLSearchParams(calls[0].body).get('password'), 'fake pw')
  assert.equal(calls[1].headers.authorization, 'Bearer fake-token')
  assert.equal(calls[1].headers.filter, 'true')
  await assert.rejects(fetch(address), /fetch failed/) // The global root store is unchanged.
  assert.equal(calls.length, 2)
})

test('direct self-signed leaf with a matching IP SAN works; credentials cannot follow a redirect', async (t) => {
  const { address, calls } = await listen(t, self, '')
  const trust = await inspectPeer(address, signal())
  assert.equal(trust.leaf, trust.ca)
  const request = trustedFetch(address, trust)
  await assert.rejects(request(address + '/ovirt-engine/redirect', { method: 'POST', body: 'fake' }), /Redirect/)
  assert.equal(calls.length, 1)
  for (const bad of [
    address.replace('https:', 'http:'),
    address.replace('127.0.0.1', 'localhost'),
    address.replace('//', '//user:secret@'),
    address + '/other',
    'https://127.0.0.1:1/ovirt-engine/api',
  ]) {
    await assert.rejects(request(bad, { method: 'POST', body: 'private' }), /Недопустимый/)
  }
  await assert.rejects(request(address + '/ovirt-engine/', { headers: { Host: 'wrong.invalid' } }), /заголовки/)
  assert.equal(calls.length, 1)
})

test('a replaced leaf under the same issuer, and a different issuer, both block credentials', async (t) => {
  const original = await listen(t, leaf)
  const trust = await inspectPeer(original.address, signal())
  for (const server of [await listen(t, other), await listen(t, self, '')]) {
    const request = trustedFetch(server.address, trust)
    await assert.rejects(
      request(server.address + '/ovirt-engine/api/vms', { method: 'POST', body: 'private' }),
      UntrustedPeer,
    )
    assert.deepEqual(server.calls, [])
  }
})

test('rejects wrong names, incomplete chains and invalid server purposes before HTTP', async (t) => {
  const mismatch = await listen(t, wrongHost)
  await assert.rejects(inspectPeer(mismatch.address, signal()), /другого адреса/)
  assert.equal(mismatch.connections(), 1)
  // Even a manually supplied matching leaf pin cannot waive hostname checks.
  const wrong = new X509Certificate(wrongHost.cert)
  const pinned = trustedFetch(mismatch.address, {
    ca: root.cert,
    fingerprint: wrong.fingerprint256,
    leaf: wrong.toString(),
  })
  await assert.rejects(pinned(mismatch.address + '/ovirt-engine/api/vms'), /другого адреса/)
  const partial = await listen(t, leaf, '')
  await assert.rejects(inspectPeer(partial.address, signal()), /цепочку/)
  const invalid = await listen(t, unfit)
  await assert.rejects(inspectPeer(invalid.address, signal()))
  assert.equal(invalid.connections(), 2)
  assert.deepEqual([...invalid.calls, ...partial.calls, ...mismatch.calls], [])
})

test('startup blocks a rotated certificate and only a fresh approval can replace the saved pin', async (t) => {
  const { address, calls, server } = await listen(t, leaf)
  const profiles = new OvirtProfiles(join(dir, 'profile.json'), {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(value).reverse(),
    decryptStringAsync: async (buf) => ({ result: buf.reverse().toString(), shouldReEncrypt: false }),
  })
  const original = await inspectPeer(address, signal())
  const { id } = await profiles.save(
    { address, name: 'Lab', username: 'test@lab', password: 'synthetic', remember: true },
    undefined,
    original,
  )
  const vmId = '550e8400-e29b-41d4-a716-446655440000'
  profiles.auto(id, vmId, true)
  const manager = new OvirtManager(
    profiles,
    () => assert.fail('Unexpected fallback'),
    () => assert.fail('Opened VM'),
  )
  t.after(() => manager.close())
  server.setSecureContext({ key: other.key, cert: other.cert + root.cert })
  assert.match((await manager.startup()) ?? '', /сертификат/)
  const prompt = async () => {
    const { certificate } = await manager.request({ type: 'list', id })
    assert.ok(certificate)
    return certificate
  }
  const cancelled = await prompt()
  assert.equal(cancelled.previous, original.fingerprint)
  assert.equal(cancelled.fingerprint, new X509Certificate(other.cert).fingerprint256)
  assert.doesNotMatch(JSON.stringify(cancelled), /synthetic|BEGIN CERTIFICATE/)
  await manager.request({ type: 'cancel' })
  const accept = (cert: { id: string }) => manager.request({ type: 'accept', id: cert.id })
  assert.match((await accept(cancelled)).error ?? '', /истёк/)
  assert.deepEqual([...calls], [])
  assert.equal(profiles.get(id).fingerprint, original.fingerprint)
  const fresh = await prompt()
  assert.notEqual(fresh.id, cancelled.id)
  const result = await accept(fresh)
  assert.deepEqual(result.signedIn, [id])
  assert.equal(profiles.get(id).fingerprint, fresh.fingerprint)
  assert.deepEqual(profiles.get(id).autoConnect, [vmId])
  assert.equal(await profiles.password(id), 'synthetic')
  assert.match((await accept(fresh)).error ?? '', /истёк/)
  assert.equal(calls.length, 2)
})

test('validity is required for both TLS handshakes', async (t) => {
  const { address, calls } = await listen(t, leaf)
  const now = Date.now()
  for (const days of [-3, 3]) {
    const spy = t.mock.method(Date, 'now', () => now + days * 86400000)
    await assert.rejects(inspectPeer(address, signal()), /Срок действия/)
    spy.mock.restore()
  }
  assert.deepEqual([...calls], [])
})

test('diagnostic and pinned requests are cancellable, including a streaming response', async (t) => {
  const { address, calls, connections } = await listen(t, leaf)
  await assert.rejects(inspectPeer(address, AbortSignal.abort()), /прервана/)
  await assert.rejects(inspectPeer(address + '/ovirt-engine', signal()), /адрес/)
  assert.equal(connections(), 0)
  const request = trustedFetch(address, await inspectPeer(address, signal()))
  const controller = new AbortController()
  const response = await request(address + '/ovirt-engine/stream', { signal: controller.signal })
  const text = response.text()
  controller.abort()
  await assert.rejects(text)
  await assert.rejects(request(address + '/ovirt-engine/', { signal: AbortSignal.abort() }), /прервана/)
  assert.equal(calls.length, 1)
})
