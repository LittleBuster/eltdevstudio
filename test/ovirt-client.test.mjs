import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OvirtClient, normalizeAddress } from '../src/ovirt/client.ts'
import { parseVV } from '../src/vv.ts'

const vm = { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Ubuntu · dev', status: 'up' }
const auth = { access_token: 'fake-token+abc==' }
const consoleList = {
  graphics_console: [
    { id: '0', protocol: 'vnc' },
    { id: '1', protocol: 'spice' },
  ],
}
const href = 'https://other.invalid/private'
const ticket = '[virt-viewer]\ntype=spice\nhost=vm.invalid\nport=5900\npassword=fake-ticket\n'
const login = 'user+example@org@profile'
const password = 'fake-password&π=+ '
const base = 'https://engine.invalid:8443/ovirt-engine'
const sso = base + '/sso/oauth/token'
const vms = base + '/api/vms'
const vmUrl = vms + '/' + vm.id
const consoles = vmUrl + '/graphicsconsoles'
const fixture = (...replies) => {
  const calls = []
  const request = async (url, init) => {
    calls.push({ url, ...init, headers: new Headers(init.headers) })
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    if (reply instanceof Response) return reply
    return Response.json(reply)
  }
  return { calls, client: new OvirtClient(base + '/web-ui/?locale=en_US', login, password, request) }
}

test('oVirt accepts HTTPS origins and Portal links, discarding the portal path and parameters', () => {
  assert.equal(normalizeAddress(' engine.INVALID:8443 '), 'https://engine.invalid:8443')
  assert.equal(normalizeAddress('HTTPS://engine.invalid:443/ovirt-engine/api/'), 'https://engine.invalid')
  assert.equal(
    normalizeAddress('engine.invalid/ovirt-engine/web-ui/?locale=en_US#vm'),
    'https://engine.invalid',
  )
  assert.equal(normalizeAddress('[::1]:8443'), 'https://[::1]:8443')
  for (const bad of [
    '',
    '/invalid',
    'http://vm.invalid',
    'ftp://host',
    'https://user:secret@host',
    'https://@host',
    'host:123@evil.invalid',
    'host:0',
    'host:65536',
    'host:abc',
    'host/file',
    'https://host\\@bad',
    'https://host\n.evil.invalid',
    'https:///host',
    'file:///path',
  ]) {
    assert.throws(() => normalizeAddress(bad), /HTTPS/)
  }
})

test('login, filtered VM list, SPICE selection and fresh connection file on every attempt', async () => {
  const connection = [vm, consoleList, { remote_viewer_connection_file: ticket }]
  const { calls, client } = fixture(
    auth,
    {
      vm: [
        { ...vm, href, private: 'secret' },
        { ...vm, id: vm.id.slice(0, -1) + '1', status: 'down' },
      ],
    },
    ...connection,
    ...connection,
  )
  const list = await client.list()
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], vm)
  assert.equal(list[1].status, 'down')
  assert.equal(parseVV(await client.connectionFile(vm.id)).options.password, 'fake-ticket')
  assert.equal(await client.connectionFile(vm.id), ticket)
  const flow = [
    ['GET', vmUrl],
    ['GET', consoles + '?current=true'],
    ['POST', consoles + '/1/remoteviewerconnectionfile'],
  ]
  assert.deepEqual(
    calls.map((c) => [c.method, c.url]),
    [['POST', sso], ['GET', vms], ...flow, ...flow],
  )
  assert.equal(calls[0].headers.get('Content-Type'), 'application/x-www-form-urlencoded')
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    grant_type: 'password',
    scope: 'ovirt-app-api',
    username: login,
    password,
  })
  for (const c of calls) {
    assert.equal(c.headers.get('Accept'), 'application/json')
    assert.equal(c.redirect, 'manual')
    assert.equal(c.credentials, 'omit')
    assert.equal(c.cache, 'no-store')
    assert.ok(c.signal instanceof AbortSignal)
    if (c.url === sso) continue
    assert.equal(c.headers.get('Authorization'), 'Bearer ' + auth.access_token)
    assert.equal(c.headers.get('Filter'), 'true')
    if (c.method === 'POST') assert.deepEqual(JSON.parse(c.body), {})
  }
  assert.equal(JSON.stringify(client), '{}')
})

test('oVirt obtains a new token once on expired API session, rejects repeated failures', async () => {
  const unauthorized = () => new Response('private', { status: 401 })
  const { calls, client } = fixture(auth, {}, unauthorized(), { access_token: 'replacement' }, { vm: [vm] })
  assert.deepEqual(await client.list(), [])
  assert.deepEqual(await client.list(), [vm])
  assert.equal(calls.at(-1).headers.get('Authorization'), 'Bearer replacement')
  const bad = fixture(auth, unauthorized(), auth, unauthorized())
  await assert.rejects(bad.client.list(), /войти/)
  assert.equal(bad.calls.length, 4)
  const noToken = fixture(unauthorized())
  await assert.rejects(noToken.client.list(), /войти/)
  assert.equal(noToken.calls.length, 1)
})

test('no startup, ticket request or VNC fallback for unavailable machines', async () => {
  for (const status of ['down', 'paused', 'powering_up', 'unknown']) {
    const { client, calls } = fixture(auth, { ...vm, status })
    await assert.rejects(client.connectionFile(vm.id), /выключена|не готова/)
    assert.deepEqual(
      calls.map((c) => c.url),
      [sso, vmUrl],
    )
  }
  const { client, calls } = fixture(auth, vm, { graphics_console: [{ id: '0', protocol: 'vnc' }] })
  await assert.rejects(client.connectionFile(vm.id), /SPICE/)
  assert.equal(calls.length, 3)
})

test('untrusted IDs, raw errors, login redirects and malformed replies cannot leak credentials', async () => {
  const invalidConsole = fixture(auth, vm, { graphics_console: [{ id: '../start', protocol: 'spice' }] })
  await assert.rejects(invalidConsole.client.connectionFile('../etc'))
  assert.equal(invalidConsole.calls.length, 0)
  await assert.rejects(invalidConsole.client.connectionFile(vm.id))
  assert.equal(invalidConsole.calls.length, 3)
  for (const error of [
    new Response('private', { status: 403 }),
    new Response('private', { status: 307, headers: { Location: href } }),
    new Response('<html>private</html>'),
    new Response('{"private":'),
    Error('private: ' + password),
    Error('Redirect was cancelled'),
    { vm: [{ id: '../private', name: password, status: 'up' }] },
  ]) {
    const { client, calls } = fixture(auth, error)
    await assert.rejects(client.list(), (e) => !/private|fake-|other\.invalid/.test(e.message))
    assert.equal(calls.length, 2)
  }
  const { client, calls } = fixture(auth, vm, consoleList, Error('fake-ticket'))
  await assert.rejects(client.connectionFile(vm.id), /связаться/)
  assert.equal(calls.length, 4)
})

test('bounds response sizes, even without content-length', async () => {
  for (const response of [
    new Response('{}', { headers: { 'Content-Length': '1048576' } }),
    new Response('a'.repeat(65537)),
  ]) {
    await assert.rejects(fixture(response).client.list(), /слишком большой/)
  }
})

test('a timed-out API request cannot fall back to a second password login', async (t) => {
  const timer = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timer.signal)
  let calls = 0
  const client = new OvirtClient(base, login, password, async (_url, init) => {
    calls++
    if (calls === 1) return Response.json(auth)
    timer.abort(Error('private'))
    init.signal.throwIfAborted()
  })
  await assert.rejects(client.list(), /Время ожидания/)
  assert.equal(calls, 2)
})

test('cancellation before request and while reading stops VM lookup', async () => {
  const ac = new AbortController()
  const early = fixture()
  await assert.rejects(early.client.list(AbortSignal.abort()), /отменён/)
  assert.equal(early.calls.length, 0)
  let cancelled = false
  const stream = new ReadableStream({
    pull() {
      setImmediate(() => ac.abort())
    },
    cancel() {
      cancelled = true
    },
  })
  const { client, calls } = fixture(auth, new Response(stream))
  await assert.rejects(client.connectionFile(vm.id, ac.signal), /отменён/)
  assert.equal(cancelled, true)
  assert.equal(calls.length, 2)
})
