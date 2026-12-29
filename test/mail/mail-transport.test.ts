import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls, { createSecureContext, TLSSocket } from 'node:tls'
import { CertificateRequired, MailError, smtp } from '../../src/mail/transport.ts'

const openssl =
  ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl'
const host = '127.0.0.1'
const login = 'developer'
const password = 'test-secret-логин'
const from = 'dev@example.test'
const signal = new AbortController().signal
const message = {
  to: ['reader@example.test'],
  cc: ['reject@example.test'],
  bcc: ['private@example.test'],
  subject: 'Проверка',
  text: 'Body of the message',
  attachments: [{ filename: 'firmware.bin', content: Buffer.from([0, 0xff, 1, 0x7f]) }],
}

function certificate(t: TestContext, ip = host) {
  const cwd = mkdtempSync(join(tmpdir(), 'eds-mail-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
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
      'key',
      '-out',
      'cert',
      '-days',
      '2',
      '-subj',
      '/CN=SMTP',
      '-addext',
      'subjectAltName=IP:' + ip,
    ],
    { cwd, stdio: 'pipe' },
  )
  const cert = readFileSync(join(cwd, 'cert'))
  const key = readFileSync(join(cwd, 'key'))
  return { cert, secureContext: createSecureContext({ cert, key }), pin: new X509Certificate(cert).fingerprint256 }
}

// Local submission server. Track command and message data separately to test the
// two different recipient lists used by SMTP (envelope) and MIME (headers).
async function serve(
  t: TestContext,
  security: 'tls' | 'starttls',
  options: { ip?: string; denyTLS?: boolean; noAuth?: boolean } = {},
) {
  const { cert, secureContext, pin } = certificate(t, options.ip)
  const commands: string[] = [],
    messages: string[] = []
  const server = createServer((socket) => {
    function secure() {
      return new TLSSocket(socket, { isServer: true, secureContext })
    }
    function session(stream: Socket | TLSSocket) {
      let buffer = '',
        data = false
      stream.on('error', () => {})
      const reply = (line: string) => stream.write(line + '\r\n')
      stream.on('data', function receive(chunk) {
        buffer += chunk.toString()
        while (buffer.includes('\r\n')) {
          const i = buffer.indexOf('\r\n')
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 2)
          if (data) {
            if (line === '.') {
              data = false
              reply('250 queued')
            } else messages[messages.length - 1] += line + '\r\n'
            continue
          }
          commands.push(line)
          if (line.startsWith('EHLO ')) {
            if (!(stream instanceof TLSSocket && stream.encrypted)) reply('250-SMTP\r\n250-AUTH PLAIN\r\n250 STARTTLS')
            else if (options.noAuth) reply('250 SMTP')
            else reply('250-SMTP\r\n250 AUTH ' + (security === 'tls' ? 'PLAIN' : 'LOGIN'))
          } else if (line === 'STARTTLS' && !options.denyTLS) {
            stream.off('data', receive)
            reply('220 ready')
            session(secure())
            return
          } else if (line === 'AUTH LOGIN') reply('334 VXNlcm5hbWU6')
          else if (line === Buffer.from(login).toString('base64')) reply('334 UGFzc3dvcmQ6')
          else if (
            line === 'AUTH PLAIN ' + Buffer.from('\0' + login + '\0' + password).toString('base64') ||
            line === Buffer.from(password).toString('base64')
          )
            reply('235 authenticated')
          else if (line.startsWith('MAIL FROM:')) reply('250 ok')
          else if (line.startsWith('RCPT TO:')) reply(line.includes('reject@') ? '550 unknown user' : '250 ok')
          else if (line === 'DATA') {
            data = true
            messages.push('')
            reply('354 go ahead')
          } else if (line === 'QUIT') stream.end('221 bye\r\n')
          else reply('535 ' + password)
        }
      })
      return reply
    }
    session(security === 'tls' ? secure() : socket)('220 SMTP')
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const profile = { security, host, port: address.port, login, password, from, name: 'Инженер' }
  return { profile, pin, cert, commands, messages }
}

for (const security of ['tls', 'starttls'] as const) {
  test('SMTP ' + security + ' authenticates only after approval and sends MIME with hidden Bcc', async (t) => {
    const { profile, pin, commands, messages } = await serve(t, security)
    for (const changed of [false, true]) {
      const stale = changed ? certificate(t).pin : undefined
      await assert.rejects(smtp({ ...profile, pin: stale }, message, signal), (err) => {
        assert.ok(err instanceof CertificateRequired)
        assert.equal(err.certificate.port, profile.port)
        assert.equal(err.certificate.host, host)
        assert.equal(err.certificate.fingerprint, pin)
        assert.equal(err.certificate.changed, changed)
        return true
      })
      assert.ok(commands.every((line) => /^(EHLO |STARTTLS$)/.test(line)))
    }
    await smtp({ ...profile, pin }, undefined, signal)
    assert.ok(commands.some((line) => line.startsWith('AUTH ')))
    assert.equal(messages.length, 0)
    const result = await smtp({ ...profile, pin }, message, signal)
    assert.deepEqual(result, { accepted: [...message.to, ...message.bcc], rejected: message.cc })
    assert.equal(messages.length, 1)
    assert.match(messages[0], /Subject: =\?utf-8\?/i)
    assert.match(messages[0], /To: reader@example.test/)
    assert.match(messages[0], /Cc: reject@example.test/)
    assert.doesNotMatch(messages[0], /Bcc:|private@example\.test/i)
    assert.ok(messages[0].includes(message.text))
    assert.ok(messages[0].includes('firmware.bin'))
    assert.ok(messages[0].includes(message.attachments[0].content.toString('base64')))
  })
}

test('a trusted issuer skips first-use approval but cannot silently replace a pin', async (t) => {
  if (!tls.setDefaultCACertificates) return t.skip('Requires Node.js 24.5 or later')
  const { profile, cert, commands } = await serve(t, 'starttls')
  const noAuth = await serve(t, 'tls', { noAuth: true })
  const original = tls.getCACertificates()
  t.after(() => tls.setDefaultCACertificates(original))
  tls.setDefaultCACertificates([cert, noAuth.cert])
  await assert.rejects(smtp({ ...profile, pin: noAuth.pin }, undefined, signal), CertificateRequired)
  assert.ok(commands.every((line) => /^(EHLO |STARTTLS$)/.test(line)))
  await smtp(profile, undefined, signal)
  assert.ok(commands.includes('AUTH LOGIN'))
  await assert.rejects(smtp(noAuth.profile, message, signal), /не предлагает вход/)
  assert.ok(noAuth.commands.every((line) => line.startsWith('EHLO ')))
})

test('a pinned leaf cannot override hostname or validity checks', async (t) => {
  const wrong = await serve(t, 'tls', { ip: '127.0.0.2' })
  await assert.rejects(smtp({ ...wrong.profile, pin: wrong.pin }, message, signal), /другого адреса/)
  const expired = await serve(t, 'tls')
  const future = Date.now() + 3 * 86400_000
  t.mock.method(Date, 'now', () => future)
  await assert.rejects(smtp({ ...expired.profile, pin: expired.pin }, message, signal), /Срок действия/)
  for (const server of [wrong, expired]) assert.ok(server.commands.every((line) => line.startsWith('EHLO ')))
})

test('STARTTLS refusal never falls back to plaintext and authentication errors omit server text', async (t) => {
  const plain = await serve(t, 'starttls', { denyTLS: true })
  await assert.rejects(smtp(plain.profile, message, signal), /TLS/)
  assert.ok(plain.commands.every((line) => /^(EHLO |STARTTLS$)/.test(line)))
  const { profile, pin, messages } = await serve(t, 'tls')
  await assert.rejects(
    smtp({ ...profile, pin, password: 'bad' }, message, signal),
    (err) => err instanceof MailError && err.message.includes('пароль') && !err.message.includes(password),
  )
  assert.equal(messages.length, 0)
})

test('aborting a connection during the greeting closes the socket', async (t) => {
  const server = createServer()
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const controller = new AbortController()
  const reply = smtp(
    { host, port: address.port, login, password, from, name: 'Test', security: 'starttls' },
    undefined,
    controller.signal,
  )
  const [socket] = await once(server, 'connection')
  const closed = once(socket, 'close')
  controller.abort()
  await assert.rejects(reply, /отменено/)
  await closed
})
