import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ValidatorState } from '../../src/validator/api.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { setTimeout as wait } from 'node:timers/promises'
import { createTftp } from '../../src/tftp/service.ts'
import { createValidator } from '../../src/validator/service.ts'
import { CertificateRequired, normalizeOrigin, ValidatorClient, ValidatorError } from '../../src/validator/client.ts'

const key = 'sample-private-key'
const filter = { search: '', validator: '', all: false, latest: false }
const row = {
  id: 17,
  filename: 'lab/releases/board.bin',
  user: 'lab',
  size: 4,
  validator: 'TEST',
  created_at: '2026-01-15T12:15:00',
  version: 'v1',
  comment: 'Test',
  etag: 'etag',
}
const good = { ...row, status: 'approved', etag: '"etag"', extra: key }
const signal = new AbortController().signal

test('validator restricts origins and header values', () => {
  for (const address of ['lab.test', 'https://lab.test/', 'LAB.TEST/apidocs/#/Files', 'https://lab.test/api/v2'])
    assert.equal(normalizeOrigin(address), 'https://lab.test')
  assert.equal(normalizeOrigin('https://[::1]:9443/apidocs/'), 'https://[::1]:9443')
  for (const address of [
    '',
    null,
    'http://lab.test',
    'https://u:s@lab.test',
    'https://lab.test:0',
    'https://lab.test/other',
    'https://@lab.test',
    'https://lab.test\n@attacker.test',
    '//lab.test',
  ])
    assert.throws(() => normalizeOrigin(address as string), ValidatorError)
  for (const secret of ['', null, 'key\r\nX-Another: abc']) {
    assert.throws(() => new ValidatorClient('lab.test', secret as string, {}), ValidatorError)
  }
})

const openssl =
  ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl'

// Model an enterprise server which omits its private CA. Only the leaf is sent.
function certificates(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'sb512-validator-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  function issue(name: string, subject: string, ...options: string[]) {
    execFileSync(
      openssl,
      [
        'req',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-x509',
        '-keyout',
        name + '.key',
        '-out',
        name + '.pem',
        '-days',
        '2',
        '-subj',
        '/CN=' + subject,
        ...options,
      ],
      { cwd, stdio: 'pipe' },
    )
  }
  issue('root', 'Test CA', '-addext', 'basicConstraints=critical,CA:TRUE')
  return (name: string, host = '127.0.0.1') => {
    issue(name, host, '-CA', 'root.pem', '-CAkey', 'root.key', '-addext', 'subjectAltName=IP:' + host)
    const cert = readFileSync(join(cwd, name + '.pem'))
    const key = readFileSync(join(cwd, name + '.key'))
    return { tls: { key, cert }, fingerprint: new X509Certificate(cert).fingerprint256 }
  }
}

type Leaf = ReturnType<ReturnType<typeof certificates>>
async function serve(t: TestContext, leaf: Leaf, handler: (req: IncomingMessage, res: ServerResponse) => unknown) {
  const requests: { url: string; method: string; key?: string | string[] }[] = []
  const server = createServer(leaf.tls, (req, res) => {
    assert.ok(req.url && req.method)
    requests.push({ url: req.url, method: req.method, key: req.headers['x-api-key'] })
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { origin: 'https://127.0.0.1:' + address.port, requests, server }
}

async function expectPin(promise: Promise<unknown>, origin: string, leaf: Leaf) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof CertificateRequired)
    assert.equal(e.origin, origin)
    assert.equal(e.fingerprint, leaf.fingerprint)
    assert.ok(!e.message.includes(key))
    return true
  })
}

test('validator sends no HTTP bytes until approval and scopes trust to the correct peer', async (t) => {
  const issue = certificates(t)
  const first = issue('first'),
    next = issue('next')
  const api = await serve(t, first, (_req, res) => res.end(JSON.stringify([good])))
  const pins: Record<string, string> = {}
  const client = new ValidatorClient(api.origin + '/apidocs/', key, pins)
  const list = () => client.list(filter, 1, 50, signal)
  await expectPin(list(), api.origin, first)
  assert.equal(api.requests.length, 0)
  pins[api.origin] = first.fingerprint
  assert.deepEqual(await list(), [row])
  assert.equal(api.requests[0].method, 'GET')
  assert.equal(api.requests[0].key, key)
  const firstUrl = new URL(api.requests[0].url, api.origin)
  assert.equal(firstUrl.pathname, '/api/v2/files')
  assert.deepEqual(Object.fromEntries(firstUrl.searchParams), {
    sort: 'id',
    order: 'desc',
    page: '1',
    limit: '50',
    show_all: 'false',
    latest: 'false',
  })
  const options = { search: 'плата/+&foo=abc', validator: 'TEST', all: true, latest: true }
  await client.list(options, 2, 20, signal)
  assert.deepEqual(Object.fromEntries(new URL(api.requests[1].url, api.origin).searchParams), {
    sort: 'id',
    order: 'desc',
    page: '2',
    limit: '20',
    show_all: 'true',
    latest: 'true',
    search: options.search,
    validator: 'TEST',
  })
  api.server.setSecureContext(next.tls)
  await expectPin(list(), api.origin, next)
  assert.equal(api.requests.length, 2)
  const wrong = issue('wrong', '127.0.0.2')
  api.server.setSecureContext(wrong.tls)
  pins[api.origin] = wrong.fingerprint
  await assert.rejects(list(), /другого адреса/)
  assert.equal(api.requests.length, 2)
})

test('validator queues a single version deletion after TLS approval and polls only its action', async (t) => {
  const issue = certificates(t)
  const leaf = issue('api')
  let status = 'created'
  const api = await serve(t, leaf, (req, res) => {
    res.end(JSON.stringify(req.method === 'DELETE' ? { action_id: 3417 } : { status }))
  })
  const pins: Record<string, string> = {}
  const client = new ValidatorClient(api.origin, key, pins)
  let bytes = 0
  api.server.on('secureConnection', (socket) =>
    socket.on('data', (chunk) => {
      bytes += chunk.length
    }),
  )
  await expectPin(client.remove(row.id, signal), api.origin, leaf)
  await expectPin(client.actionStatus(3417, signal), api.origin, leaf)
  assert.equal(bytes, 0)
  assert.deepEqual(api.requests, [])

  pins[api.origin] = leaf.fingerprint
  const actionId = await client.remove(row.id, signal)
  assert.equal(actionId, 3417)
  assert.deepEqual(api.requests, [{ url: '/api/v2/files/17', method: 'DELETE', key }])
  for (status of ['created', 'processing', 'success', 'error']) {
    assert.equal(await client.actionStatus(actionId, signal), status)
    assert.deepEqual(api.requests.at(-1), { url: '/api/v2/actions/status/3417', method: 'GET', key })
  }
  const rotated = issue('rotated')
  api.server.setSecureContext(rotated.tls)
  await expectPin(client.remove(row.id, signal), api.origin, rotated)
  assert.equal(api.requests.length, 5)
})

test('validator rejects unsafe IDs and action replies and never replays a DELETE on failure', async (t) => {
  const leaf = certificates(t)('api')
  let code = 200
  let reply: unknown
  const api = await serve(t, leaf, (req, res) => {
    if (code === 0) return req.socket.destroy()
    res.writeHead(code, { Location: '/api/v2/files/18' })
    res.end(JSON.stringify(reply))
  })
  const client = new ValidatorClient(api.origin, key, { [api.origin]: leaf.fingerprint })
  const invalid = [0, -1, 0.1, null, true, '17', '../18', Number.MAX_SAFE_INTEGER + 1]
  for (const id of invalid) {
    await assert.rejects(client.remove(id as number, signal), ValidatorError)
    await assert.rejects(client.actionStatus(id as number, signal), ValidatorError)
  }
  await assert.rejects(client.remove(row.id, AbortSignal.abort()), ValidatorError)
  assert.equal(api.requests.length, 0)
  for (const id of invalid) {
    reply = { action_id: id }
    await assert.rejects(client.remove(row.id, signal), ValidatorError)
  }
  for (reply of [null, [], {}, { status: 1 }, { status: 'done' }, { status: key }]) {
    await assert.rejects(
      client.actionStatus(3417, signal),
      (e) => e instanceof ValidatorError && !e.message.includes(key),
    )
  }
  reply = { message: key }
  for (code of [307, 401, 403, 404, 500, 0]) {
    const before: number = api.requests.length
    await assert.rejects(client.remove(row.id, signal), (e) => {
      assert.ok(e instanceof ValidatorError)
      assert.ok(!e.message.includes(key))
      if (code) assert.equal(e.status, code)
      if (code === 403) assert.match(e.message, /удален/i)
      return true
    })
    assert.equal(api.requests.length, before + 1)
    assert.deepEqual(api.requests.at(-1), { url: '/api/v2/files/17', method: 'DELETE', key })
  }
})

test('validator sends the key only to the API, preserves the signed query and verifies streamed length', async (t) => {
  const issue = certificates(t)
  const apiLeaf = issue('api'),
    fileLeaf = issue('store')
  const path = '/bucket/test.bin?signature=do-not-log%3D%2B%2F&b=2&a=1'
  let bytes = 4
  let chunked = true
  const store = await serve(t, fileLeaf, (_req, res) => {
    if (chunked) res.flushHeaders()
    res.end(Buffer.alloc(bytes, 15))
  })
  let url: string | null = store.origin + path
  const api = await serve(t, apiLeaf, (_req, res) => res.end(JSON.stringify({ url })))
  const pins = { [api.origin]: apiLeaf.fingerprint }
  const client = new ValidatorClient(api.origin, key, pins)
  const download = () => client.download(row, signal)
  await expectPin(download(), store.origin, fileLeaf)
  assert.equal(store.requests.length, 0)
  pins[store.origin] = fileLeaf.fingerprint
  assert.deepEqual(await buffer(await download()), Buffer.alloc(4, 15))
  assert.deepEqual(api.requests.at(-1), { url: '/api/v2/files/url/download/17', method: 'GET', key })
  assert.deepEqual(store.requests[0], { url: path, method: 'GET', key: undefined })
  for (bytes of [2, 7]) await assert.rejects(buffer(await download()), /Размер/)
  chunked = false
  await assert.rejects(download(), /Размер/)
  for (url of ['http://lab.test/file', 'https://login:key@lab.test/file', null, 'not a URL']) {
    await assert.rejects(download(), ValidatorError)
  }
  assert.equal(store.requests.length, 4)
})

test('validator rejects unsafe records, redirects, malformed bodies and cancellation without leaking secrets', async (t) => {
  const leaf = certificates(t)('api')
  let code = 200
  let reply: string
  const api = await serve(t, leaf, (_req, res) => {
    res.writeHead(code, { Location: 'https://lab.test/' + key })
    res.end(reply)
  })
  const client = new ValidatorClient(api.origin, key, { [api.origin]: leaf.fingerprint })
  const list = (s = signal) => client.list(filter, 1, 50, s)
  for (const record of [
    { ...good, status: 'not_approved' },
    { ...good, id: -1 },
    { ...good, size: 2.5 },
    ...['', '/file.bin', 'u/../file.bin', 'u/a\\file.bin', 'u/file\n.bin'].map((filename) => ({ ...good, filename })),
  ]) {
    reply = JSON.stringify([record])
    await assert.rejects(list(), ValidatorError)
  }
  reply = '<html>' + key
  await assert.rejects(list(), (e) => e instanceof ValidatorError && !e.message.includes(key))
  const count = api.requests.length
  for (code of [302, 401, 403, 404, 500]) {
    await assert.rejects(list(), (e) => e instanceof ValidatorError && e.status === code && !e.message.includes(key))
  }
  await assert.rejects(list(AbortSignal.abort(key)), (e) => e instanceof ValidatorError && !e.message.includes(key))
  assert.equal(api.requests.length, count + 5)
})

test('validator streams immediately and cancels an in-flight download without including the URL or abort reason', async (t) => {
  const leaf = certificates(t)('stream')
  const api = await serve(t, leaf, (req, res) => {
    if (req.url?.startsWith('/api/')) return res.end(JSON.stringify({ url: api.origin + '/download?signature=' + key }))
    res.write(Buffer.of(42))
  })
  const client = new ValidatorClient(api.origin, key, { [api.origin]: leaf.fingerprint })
  const controller = new AbortController()
  const source = (await client.download(row, controller.signal))[Symbol.asyncIterator]()
  assert.deepEqual((await source.next()).value, Buffer.of(42))
  controller.abort(Error(key))
  await assert.rejects(source.next(), (e) => e instanceof ValidatorError && !e.message.includes(key))
  assert.equal(api.requests.at(-1)!.key, undefined, 'Even same-origin signed links must not receive the API key')
})

test('Validator downloads over HTTPS and keeps both local copies after removing the remote version', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sb512-import-'))
  const root = join(dir, 'files')
  mkdirSync(root)
  const issue = certificates(t)
  const apiLeaf = issue('api'),
    storageLeaf = issue('storage')
  const store = await serve(t, storageLeaf, (_req, res) => res.end('test'))
  let catalog: (typeof good)[] = []
  let polls = 0
  const api = await serve(t, apiLeaf, (req, res) => {
    if (req.method === 'DELETE' && req.url === '/api/v2/files/17') return res.end(JSON.stringify({ action_id: 501 }))
    if (req.url === '/api/v2/actions/status/501') {
      if (++polls === 1) return res.end(JSON.stringify({ status: 'processing' }))
      catalog = catalog.filter((file) => file.id !== 17)
      return res.end(JSON.stringify({ status: 'success' }))
    }
    const body = req.url?.startsWith('/api/v2/files?') ? catalog : { url: store.origin + '/file?token=sample' }
    res.end(JSON.stringify(body))
  })
  const tftp = createTftp({
    settings: join(dir, 'tftp.json'),
    choose: async () => root,
    async reveal() {},
    emit() {},
  })
  await tftp.request({ action: 'choose' })
  const validator = createValidator({
    settings: join(dir, 'validator.json'),
    storage: {
      async isAsyncEncryptionAvailable() {
        return false
      },
      async encryptStringAsync() {
        throw Error()
      },
      async decryptStringAsync() {
        throw Error()
      },
    },
    async chooseSave(name) {
      return join(dir, 'local-' + name)
    },
    folder: tftp.folder,
    refresh: tftp.refreshFiles,
    emit() {},
    interval: 30,
    pollInterval: 5,
  })
  t.after(() => {
    validator.close()
    tftp.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const send = validator.request
  async function until(ready: (state: ValidatorState) => unknown) {
    for (let i = 0; i < 300; i++) {
      const state = await send({ action: 'state' })
      if (ready(state)) return state
      await wait(10)
    }
    assert.fail('Timed out waiting for HTTPS import')
  }
  const setup = await send({ action: 'configure', origin: api.origin, key })
  assert.deepEqual(setup.certificate, { origin: api.origin, fingerprint: apiLeaf.fingerprint })
  assert.equal(api.requests.length, 0)
  assert.ok((await send({ action: 'trust', ...setup.certificate })).configured)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  catalog = [{ ...good, etag: '098f6bcd4621d373cade4e832627b4f6' }]
  const challenge = await until((s) => s.certificate)
  assert.deepEqual(challenge.certificate, { origin: store.origin, fingerprint: storageLeaf.fingerprint })
  assert.equal(store.requests.length, 0)
  assert.deepEqual((await tftp.request({ action: 'refresh' })).files, [])
  await send({ action: 'trust', ...challenge.certificate })
  await until((s) => s.transfers[0]?.status === 'done' && s.files[0]?.id === row.id)
  await send({ action: 'stop' })
  assert.deepEqual(store.requests, [{ url: '/file?token=sample', method: 'GET', key: undefined }])
  assert.equal(api.requests.filter((req) => req.url === '/api/v2/files/url/download/17').length, 1)
  assert.ok(api.requests.every((req) => req.key === key))
  const result = await tftp.request({ action: 'refresh' })
  assert.equal(result.running, false)
  assert.equal(result.allowWrite, false)
  assert.deepEqual(
    result.files.map((file) => file.name),
    ['board.bin'],
  )
  assert.equal(readFileSync(join(root, 'board.bin'), 'utf8'), 'test')
  await send({ action: 'save', id: row.id })
  await until((s) => s.transfers.some((job) => job.local && job.status === 'done'))
  assert.equal(readFileSync(join(dir, 'local-board.bin'), 'utf8'), 'test')
  assert.equal(store.requests.length, 2)
  assert.equal(store.requests[1].key, undefined)
  const { removal } = await send({ action: 'deleteAll' })
  assert.ok(removal)
  assert.equal(removal.phase, 'confirm')
  assert.equal(removal.total, 1)
  assert.equal(api.requests.filter((req) => req.method === 'DELETE').length, 0)
  catalog.unshift({ ...good, id: 18 })
  await send({ action: 'confirmDelete', token: removal.token })
  const done = await until((s) => s.removal?.phase === 'done')
  assert.equal(done.removal!.removed, 1)
  assert.deepEqual(
    done.files.map((f) => f.id),
    [18],
  )
  assert.deepEqual(
    api.requests.filter((req) => req.method === 'DELETE'),
    [{ method: 'DELETE', url: '/api/v2/files/17', key }],
  )
  assert.equal(polls, 2)
  assert.equal(readFileSync(join(dir, 'local-board.bin'), 'utf8'), 'test')
  assert.equal(readFileSync(join(root, 'board.bin'), 'utf8'), 'test')
})
