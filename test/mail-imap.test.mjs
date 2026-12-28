import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:tls'
import { imap } from '../src/mail/imap.ts'
import { CertificateRequired } from '../src/mail/transport.ts'

const openssl = ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync)
  ?? 'openssl'
const host = '127.0.0.1'
const signal = new AbortController().signal
const list = { action: 'list' }
const validity = '12345'
const html = '<head><style>body{color:red}</style></head><p>Tom &amp; Joe<br>Привет</p><img src="https://invalid.example/tracker">'
const source = [
  'Subject: Test', 'Content-Type: multipart/mixed; boundary=mail', '', '--mail',
  'Content-Type: text/html; charset=utf-8', '', html, '--mail', 'Content-Type: application/octet-stream',
  'Content-Disposition: attachment; filename=test.bin', 'Content-Transfer-Encoding: base64', '', 'dGVzdA==',
  '--mail--', '',
].join('\r\n')

async function serve(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'eds-imap-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  execFileSync(openssl, [
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-x509',
    '-keyout', 'key', '-out', 'cert', '-days', '2', '-subj', '/CN=IMAP', '-addext', 'subjectAltName=IP:' + host,
  ], { cwd, stdio: 'pipe' })
  const cert = readFileSync(join(cwd, 'cert'))
  const key = readFileSync(join(cwd, 'key'))
  const pin = new X509Certificate(cert).fingerprint256
  const commands = []
  const server = createServer({ cert, key }, (socket) => {
    socket.on('error', () => {})
    if (options.onConnect) return options.onConnect(socket)
    socket.write(options.preauth ? '* PREAUTH IMAP\r\n' : '* OK IMAP\r\n')
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString()
      while (buffer.includes('\r\n')) {
        const index = buffer.indexOf('\r\n')
        const command = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const tag = command.split(' ')[0]
        const line = command.slice(tag.length + 1)
        commands.push(line)
        let data = ''
        if (line === 'CAPABILITY') data = '* CAPABILITY IMAP4rev1 NAMESPACE\r\n'
        else if (line.startsWith('LOGIN ')) {
          if (options.deny) {
            socket.write(tag + ' NO test-secret\r\n')
            continue
          }
        } else if (line === 'NAMESPACE') data = '* NAMESPACE (("" "/")) NIL NIL\r\n'
        else if (/^L(SUB|IST) /.test(line)) data = '* LIST () "/" "INBOX"\r\n'
        else if (line.startsWith('EXAMINE ')) {
          data = '* FLAGS (\\Seen)\r\n* 102 EXISTS\r\n* OK [UIDVALIDITY 12345] valid\r\n* OK [UIDNEXT 205] next\r\n'
          socket.write(data + tag + ' OK [READ-ONLY] selected\r\n')
          continue
        } else if (line === 'SEARCH UID 1:5') data = '* SEARCH 1 2\r\n'
        else if (line.startsWith('FETCH ')) {
          const [first, last] = line.split(' ')[1].split(':').map(Number)
          for (let seq = first; seq <= last; seq++) {
            const flags = seq % 2 ? '\\Seen' : ''
            const env = '(NIL "=?UTF-8?B?0KLQtdC80LA=?=" (("Tester" NIL "qa" "example.test")) NIL NIL NIL NIL NIL NIL NIL)'
            data += '* ' + seq + ' FETCH (UID ' + seq * 2 + ' FLAGS (' + flags + ') RFC822.SIZE 256 ENVELOPE ' + env + ')\r\n'
          }
        } else if (line.startsWith('UID FETCH 204 ')) {
          const size = options.big ? 40 * 1024 * 1024 : Buffer.byteLength(source)
          const body = line.includes('BODY.PEEK[]') ? ' BODY[]<0> {' + size + '}\r\n' + source : ''
          data = '* 102 FETCH (UID 204 RFC822.SIZE ' + size + body + ')\r\n'
        } else {
          socket.write(tag + ' BAD unknown command\r\n')
          continue
        }
        socket.write(data + tag + ' OK done\r\n')
      }
    })
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => server.close())
  const profile = { host, port: server.address().port, login: 'qa', password: 'test-secret', pin }
  return { commands, profile }
}

test('IMAP verifies the peer before login, even with a PREAUTH greeting', async t => {
  for (const preauth of [false, true]) {
    const { commands, profile } = await serve(t, { preauth })
    for (const pin of [undefined, '00:01']) {
      await assert.rejects(imap({ ...profile, pin }, list, signal), error => {
        assert.ok(error instanceof CertificateRequired)
        assert.equal(error.certificate.fingerprint, profile.pin)
        assert.equal(error.certificate.changed, !!pin)
        return true
      })
    }
    assert.deepEqual(commands, [])
  }
})

test('IMAP pages INBOX by descending UID, with no writes or seen flag changes', async t => {
  const { commands, profile } = await serve(t)
  const page = await imap(profile, list, signal)
  assert.equal(page.validity, validity)
  assert.equal(page.items.length, 100)
  assert.equal(page.more, true)
  assert.deepEqual(page.items[0], {
    uid: 204, from: 'Tester', address: 'qa@example.test', subject: 'Тема', unread: true, size: 256, date: 0,
  })
  assert.equal(page.items[1].unread, false)
  const older = await imap(profile, { ...list, before: page.items.at(-1).uid, validity }, signal)
  assert.deepEqual(older.items.map(row => row.uid), [4, 2])
  assert.equal(older.more, false)
  assert.ok(commands.some(line => line.startsWith('LOGIN ')))
  assert.ok(commands.some(line => line.startsWith('EXAMINE ')))
  assert.ok(!commands.some(line => /SELECT|STORE|BODY\[|EXPUNGE/.test(line)))
})

test('A monitored INBOX catches up after more than 100 arrivals only in the same mailbox', async t => {
  const { profile } = await serve(t)
  const recent = await imap(profile, { ...list, previous: { validity, uid: 2 } }, signal)
  assert.equal(recent.items.length, 102)
  assert.deepEqual(recent.items.slice(-2).map(row => row.uid), [4, 2])
  assert.equal(recent.more, false)
  const replaced = await imap(profile, { ...list, previous: { validity: 'new', uid: 2 } }, signal)
  assert.equal(replaced.items.length, 100)
  assert.equal(replaced.more, true)
})

test('IMAP preview uses BODY.PEEK, returns text and attachment names only', async t => {
  const { commands, profile } = await serve(t)
  const body = await imap(profile, { action: 'read', uid: 204, validity }, signal)
  assert.deepEqual(body, { uid: 204, text: 'Tom & Joe\nПривет', files: ['test.bin'] })
  assert.ok(commands.some(line => line.includes('BODY.PEEK[]')))
  assert.ok(!commands.some(line => /SELECT|STORE|BODY\[|EXPUNGE/.test(line)))
})

test('UIDVALIDITY, authentication and message size must pass before downloading a body', async t => {
  const { commands, profile } = await serve(t, { big: true })
  const query = { action: 'read', uid: 204, validity }
  await assert.rejects(imap(profile, { ...query, validity: '44' }, signal), /Обновите/)
  await assert.rejects(imap(profile, { ...list, validity: '44', before: 6 }, signal), /Обновите/)
  assert.ok(!commands.some(line => /FETCH|SEARCH/.test(line)))
  await assert.rejects(imap(profile, query, signal), /32 МиБ/)
  assert.ok(!commands.some(line => /BODY/.test(line)))
  const denied = await serve(t, { deny: true })
  await assert.rejects(imap(denied.profile, list, signal), error =>
    error.message.includes('пароль') && !error.message.includes(denied.profile.password))
  assert.ok(!denied.commands.some(line => /EXAMINE/.test(line)))
})

test('aborting IMAP during the greeting closes the TLS socket', async t => {
  const controller = new AbortController()
  const connected = Promise.withResolvers()
  const { profile } = await serve(t, { onConnect: connected.resolve })
  const reply = imap(profile, list, controller.signal)
  const socket = await connected.promise
  // Cancelling before the IMAP greeting can make the peer report a reset before close.
  const closed = new Promise((resolve, reject) => {
    socket.once('error', error => {
      if (error.code !== 'ECONNRESET') reject(error)
    })
    socket.once('close', resolve)
  })
  controller.abort()
  await assert.rejects(reply, /отменено/)
  await closed
})
