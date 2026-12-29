import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OvirtClient, normalizeAddress } from '../../src/ovirt/client.ts'
import { parseVV } from '../../src/vm/vv.ts'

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
const fixture = (...replies: unknown[]) => {
  const calls: Array<RequestInit & { url: string; headers: Headers }> = []
  const request: typeof fetch = async (url, init) => {
    assert.ok(typeof url === 'string' && init)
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
  assert.equal(normalizeAddress('engine.invalid/ovirt-engine/web-ui/?locale=en_US#vm'), 'https://engine.invalid')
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
  assert.ok(typeof calls[0].body === 'string')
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
    if (c.method === 'POST') {
      assert.ok(typeof c.body === 'string')
      assert.deepEqual(JSON.parse(c.body), {})
    }
  }
  assert.equal(JSON.stringify(client), '{}')
})

test('oVirt obtains a new token once on expired API session, rejects repeated failures', async () => {
  const unauthorized = () => new Response('private', { status: 401 })
  const { calls, client } = fixture(auth, {}, unauthorized(), { access_token: 'replacement' }, { vm: [vm] })
  assert.deepEqual(await client.list(), [])
  assert.deepEqual(await client.list(), [vm])
  assert.equal(calls.at(-1)?.headers.get('Authorization'), 'Bearer replacement')
  const bad = fixture(auth, unauthorized(), auth, unauthorized())
  await assert.rejects(bad.client.list(), /API oVirt повторно отклонил токен SSO.*списка виртуальных машин.*401/)
  assert.equal(bad.calls.length, 4)
  const noToken = fixture(unauthorized())
  await assert.rejects(noToken.client.list(), /войти.*SSO.*401/)
  assert.equal(noToken.calls.length, 1)
})

test('oVirt SSO and OAuth denials use local messages only and never retry credentials', async () => {
  const secret = [login, password, auth.access_token, href, 'untrusted-marker'].join(' ')
  const cases: Array<[number, Record<string, string>, RegExp]> = [
    [200, { error_code: 'access_denied', error: 'No valid profile found in credentials.' }, /не нашёл профиль/],
    [200, { error_code: 'access_denied', error: 'Cannot authenticate user Authentication failed.' }, /учётные данные/],
    [200, { error_code: 'access_denied', error: 'The password has expired.' }, /Срок действия пароля/],
    [200, { error_code: 'access_denied', error: 'User account is disabled or locked.' }, /заблокирована/],
    [200, { error_code: 'access_denied', error: 'Servers cannot be reached.' }, /сервером авторизации/],
    [200, { error_description: secret }, /не выдал токен/],
    [200, { error_code: secret, error: secret }, /не выдал токен/],
    [400, { error: 'invalid_grant', error_description: 'Invalid user credentials' }, /учётные данные/],
    [400, { error: 'invalid_grant', error_description: 'Account is not fully set up' }, /дополнительная проверка/],
    [400, { error: 'invalid_request' }, /запрос токена/],
    [400, { error: 'invalid_scope' }, /запрошенный доступ/],
    [400, { error: 'unsupported_grant_type' }, /прямой вход/],
    [401, { error: 'invalid_client', error_description: 'Client authentication failed' }, /прямой вход/],
    [401, { error: 'invalid_grant' }, /вход по паролю/],
    [403, { error: 'unauthorized_client' }, /прямой вход/],
    [403, { error: 'access_denied' }, /отказал в доступе/],
    [403, { error: secret }, /службе SSO запрещён/],
  ]
  for (const [status, details, hint] of cases) {
    // Even an ambiguous reply with both a token and an error is a refusal.
    const body = { ...auth, ...details, error_description: (details.error_description || '') + ' ' + secret }
    const { client, calls } = fixture(Response.json(body, { status }))
    await assert.rejects(client.list(), (error) => {
      assert.ok(error instanceof Error && error.stack)
      assert.match(error.message, /войти.*SSO/)
      assert.match(error.message, hint)
      if (status >= 400) assert.match(error.message, new RegExp('HTTP ' + status))
      assert.doesNotMatch(
        error.stack,
        /untrusted-marker|user\+example|fake-|other\.invalid|access_denied|invalid_grant/,
      )
      return true
    })
    assert.deepEqual(
      calls.map((c) => c.url),
      [sso],
    )
  }
})

test('plain and malformed SSO denials remain distinguishable from authenticated API errors', async () => {
  for (const status of [400, 401, 403]) {
    const { client, calls } = fixture(new Response('{"fake-password":', { status }))
    await assert.rejects(
      client.list(),
      (error) =>
        error instanceof Error &&
        error.message.includes('SSO (HTTP ' + status + ')') &&
        !error.message.includes('fake-password'),
    )
    assert.equal(calls.length, 1)
  }
  const { client, calls } = fixture(
    auth,
    vm,
    consoleList,
    new Response('private', { status: 401 }),
    auth,
    new Response('private', { status: 401 }),
  )
  await assert.rejects(client.connectionFile(vm.id), /API oVirt повторно отклонил токен SSO.*консоли SPICE.*401/)
  assert.equal(calls.length, 6)
  const noAccess = fixture(auth, new Response('private', { status: 403 }))
  await assert.rejects(noAccess.client.list(), /Недостаточно прав.*списка виртуальных машин.*403/)
  assert.equal(noAccess.calls.length, 2)
})

test('an expired API session followed by a denied password grant stops at the SSO endpoint', async () => {
  const { client, calls } = fixture(
    auth,
    {},
    new Response('private', { status: 401 }),
    Response.json({ error: 'invalid_grant' }, { status: 400 }),
  )
  await client.list()
  await assert.rejects(client.list(), /войти.*SSO.*400.*вход по паролю/)
  assert.deepEqual(
    calls.map((c) => c.url),
    [sso, vms, vms, sso],
  )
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
    await assert.rejects(client.list(), (e) => e instanceof Error && !/private|fake-|other\.invalid/.test(e.message))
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
    assert.ok(init?.signal)
    calls++
    if (calls === 1) return Response.json(auth)
    timer.abort(Error('private'))
    init.signal.throwIfAborted()
    assert.fail('API request was not aborted')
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
