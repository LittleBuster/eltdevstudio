import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type TLSSocket } from 'node:tls'
import { imap } from '../../src/mail/imap.ts'
import { createInbox } from '../../src/mail/inbox.ts'
import { receiveFile } from '../../src/mail/attachments.ts'
import { CertificateRequired } from '../../src/mail/transport.ts'

const openssl =
  ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl'
const host = '127.0.0.1'
const signal = new AbortController().signal
const list = { action: 'list' as const }
const validity = '12345'
const html =
  '<head><style>body{color:red}</style></head><p>Tom &amp; Joe<br>Привет</p><img src="https://invalid.example/tracker">'
const source = [
  'Subject: Test',
  'Content-Type: multipart/mixed; boundary=mail',
  '',
  '--mail',
  'Content-Type: text/html; charset=utf-8',
  '',
  html,
  '--mail',
  'Content-Type: application/octet-stream',
  'Content-Disposition: attachment; filename=test.bin',
  'Content-Transfer-Encoding: base64',
  '',
  'dGVzdA==',
  '--mail--',
  '',
].join('\r\n')

type Options = {
  onConnect?: (socket: TLSSocket) => void
  deny?: boolean
  preauth?: boolean
  message?: string
  big?: boolean
}
async function serve(t: TestContext, options: Options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'eds-imap-'))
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
      '/CN=IMAP',
      '-addext',
      'subjectAltName=IP:' + host,
    ],
    { cwd, stdio: 'pipe' },
  )
  const cert = readFileSync(join(cwd, 'cert'))
  const key = readFileSync(join(cwd, 'key'))
  const pin = new X509Certificate(cert).fingerprint256
  const commands: string[] = []
  const server = createServer({ cert, key }, (socket) => {
    socket.on('error', () => {})
    if (options.onConnect) return options.onConnect(socket)
    socket.write(options.preauth ? '* PREAUTH IMAP\r\n' : '* OK IMAP\r\n')
    let buffer = ''
    socket.on('data', (chunk) => {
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
            const env =
              '(NIL "=?UTF-8?B?0KLQtdC80LA=?=" (("Tester" NIL "qa" "example.test")) NIL NIL NIL NIL NIL NIL NIL)'
            data +=
              '* ' + seq + ' FETCH (UID ' + seq * 2 + ' FLAGS (' + flags + ') RFC822.SIZE 256 ENVELOPE ' + env + ')\r\n'
          }
        } else if (line.startsWith('UID FETCH 204 ')) {
          const message = options.message ?? source
          const size = options.big ? 40 * 1024 * 1024 : Buffer.byteLength(message)
          const body = line.includes('BODY.PEEK[]') ? ' BODY[]<0> {' + size + '}\r\n' + message : ''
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
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const profile = { host, port: address.port, login: 'qa', password: 'test-secret', pin }
  return { commands, profile }
}

test('IMAP verifies the peer before login, even with a PREAUTH greeting', async (t) => {
  for (const preauth of [false, true]) {
    const { commands, profile } = await serve(t, { preauth })
    for (const pin of [undefined, '00:01']) {
      await assert.rejects(imap({ ...profile, pin }, list, signal), (error) => {
        assert.ok(error instanceof CertificateRequired)
        assert.equal(error.certificate.fingerprint, profile.pin)
        assert.equal(error.certificate.changed, !!pin)
        return true
      })
    }
    assert.deepEqual(commands, [])
  }
})

test('IMAP pages INBOX by descending UID, with no writes or seen flag changes', async (t) => {
  const { commands, profile } = await serve(t)
  const page = await imap(profile, list, signal)
  assert.ok('items' in page)
  assert.equal(page.validity, validity)
  assert.equal(page.items.length, 100)
  assert.equal(page.more, true)
  assert.deepEqual(page.items[0], {
    uid: 204,
    from: 'Tester',
    address: 'qa@example.test',
    subject: 'Тема',
    unread: true,
    size: 256,
    date: 0,
  })
  assert.equal(page.items[1].unread, false)
  const older = await imap(profile, { ...list, before: page.items.at(-1)!.uid, validity }, signal)
  assert.ok('items' in older)
  assert.deepEqual(
    older.items.map((row) => row.uid),
    [4, 2],
  )
  assert.equal(older.more, false)
  assert.ok(commands.some((line) => line.startsWith('LOGIN ')))
  assert.ok(commands.some((line) => line.startsWith('EXAMINE ')))
  assert.ok(!commands.some((line) => /SELECT|STORE|BODY\[|EXPUNGE/.test(line)))
})

test('A monitored INBOX catches up after more than 100 arrivals only in the same mailbox', async (t) => {
  const { profile } = await serve(t)
  const recent = await imap(profile, { ...list, previous: { validity, uid: 2 } }, signal)
  assert.ok('items' in recent)
  assert.equal(recent.items.length, 102)
  assert.deepEqual(
    recent.items.slice(-2).map((row) => row.uid),
    [4, 2],
  )
  assert.equal(recent.more, false)
  const replaced = await imap(profile, { ...list, previous: { validity: 'new', uid: 2 } }, signal)
  assert.ok('items' in replaced)
  assert.equal(replaced.items.length, 100)
  assert.equal(replaced.more, true)
})

test('IMAP reads decoded attachments and text together via BODY.PEEK without marking mail read', async (t) => {
  const { commands, profile } = await serve(t)
  const body = await imap(profile, { action: 'read', uid: 204, validity }, signal)
  assert.ok('files' in body)
  assert.equal(body.uid, 204)
  assert.equal(body.text, 'Tom & Joe\nПривет')
  assert.equal(body.files.length, 1)
  const [{ info, content }] = body.files
  assert.ok(info.id)
  assert.deepEqual(info, { id: info.id, name: 'test.bin', size: 4, canOpen: false })
  assert.deepEqual(content, Buffer.from('test'))
  assert.ok(commands.some((line) => line.includes('BODY.PEEK[]')))
  assert.ok(!commands.some((line) => /SELECT|STORE|BODY\[|EXPUNGE/.test(line)))
})

test('attachment suggestions keep visible extensions and never supply a path or launch unknown files', () => {
  const file = (filename: string | null, mimeType = 'application/octet-stream') =>
    receiveFile({ filename, mimeType, disposition: 'attachment', content: new Uint8Array(0) }, 2).info
  assert.equal(file('C:\\data\\report.PDF').name, 'report.PDF')
  assert.equal(file('a/b/../CON.txt').name, '_CON.txt')
  assert.equal(file(null, 'image/png').name, 'Вложение 3.png')
  assert.equal(file('..').name, 'Вложение 3.bin')
  const long = file('Тест'.repeat(150) + '.PDF')
  assert.ok(Buffer.byteLength(long.name) <= 180 && long.canOpen && long.name.endsWith('.PDF'))
  for (const name of [
    'test.pdf.exe',
    'device.bin',
    'setup.cmd',
    'open.url',
    'photo.jpg.lnk',
    'run.desktop',
    'test\u202epdf.scr',
    'read.html',
    'empty',
    'A'.repeat(400) + '.exe',
  ]) {
    const info = file(name, 'application/pdf')
    assert.ok(!info.canOpen)
    assert.doesNotMatch(info.name, /[\p{Bidi_Control}]/u)
  }
})

test('duplicate filenames, encoded names and binary contents survive IMAP to preview and save without refetching', async (t) => {
  const message = source.replace(
    '--mail--',
    [
      '--mail',
      'Content-Type: text/plain',
      "Content-Disposition: attachment; filename*=UTF-8''..%2F%D0%BB%D0%BE%D0%B3.txt",
      'Content-Transfer-Encoding: base64',
      '',
      'cHJpdmF0ZQ==',
      '--mail',
      'Content-Type: text/plain',
      "Content-Disposition: attachment; filename*=UTF-8''%D0%BB%D0%BE%D0%B3.txt",
      'Content-Transfer-Encoding: base64',
      '',
      'AP+A',
      '--mail--',
    ].join('\r\n'),
  )
  const { commands, profile } = await serve(t, { message })
  const dir = mkdtempSync(join(tmpdir(), 'eds-mail-test-'))
  const target = join(dir, 'saved.txt')
  const opened: { path: string; name: string; content: Buffer }[] = [],
    picked: string[] = []
  const inbox = createInbox({
    settings: join(dir, 'settings.json'),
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
    async preview(path, name) {
      opened.push({ path, name, content: readFileSync(path) })
    },
    async chooseSave(name) {
      picked.push(name)
      return target
    },
  })
  t.after(() => {
    inbox.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { certificate } = await inbox.request({
    action: 'configure',
    account: profile,
    password: profile.password,
    remember: false,
  })
  assert.ok(certificate)
  await inbox.request({ action: 'trust', ...certificate })
  const { body } = await inbox.request({ action: 'read', uid: 204 })
  assert.ok(body)
  const [bin, a, b] = body.files
  assert.deepEqual(
    body.files.map((f) => f.name),
    ['test.bin', 'лог.txt', 'лог.txt'],
  )
  assert.notEqual(a.id, b.id)
  assert.equal(a.size, 7)
  assert.equal(b.size, 3)
  assert.ok(!JSON.stringify(body).includes('content'))
  const open = (id: string) => inbox.request({ action: 'openAttachment', uid: 204, id })
  assert.ok((await open(bin.id)).error)
  assert.equal((await open(a.id)).error, undefined)
  assert.equal((await open(b.id)).error, undefined)
  assert.equal(opened.length, 2)
  assert.notEqual(opened[0].path, opened[1].path)
  assert.equal(opened[0].content.toString(), 'private')
  assert.deepEqual(opened[1].content, Buffer.from([0, 255, 128]))
  const saved = await inbox.request({ action: 'saveAttachment', uid: 204, id: b.id })
  assert.ok(saved.notice && !saved.error)
  assert.deepEqual(picked, ['лог.txt'])
  assert.deepEqual(readFileSync(target), opened[1].content)
  assert.ok(!JSON.stringify(saved).includes(dir))
  assert.equal(commands.filter((cmd) => cmd.includes('BODY.PEEK[]')).length, 1)
  inbox.close()
  assert.ok(opened.every((file) => !existsSync(file.path)))
  assert.ok(existsSync(target))
})

test('UIDVALIDITY, authentication and message size must pass before downloading a body', async (t) => {
  const { commands, profile } = await serve(t, { big: true })
  const query = { action: 'read' as const, uid: 204, validity }
  await assert.rejects(imap(profile, { ...query, validity: '44' }, signal), /Обновите/)
  await assert.rejects(imap(profile, { ...list, validity: '44', before: 6 }, signal), /Обновите/)
  assert.ok(!commands.some((line) => /FETCH|SEARCH/.test(line)))
  await assert.rejects(imap(profile, query, signal), /32 МиБ/)
  assert.ok(!commands.some((line) => /BODY/.test(line)))
  const denied = await serve(t, { deny: true })
  await assert.rejects(
    imap(denied.profile, list, signal),
    (error) =>
      error instanceof Error && error.message.includes('пароль') && !error.message.includes(denied.profile.password),
  )
  assert.ok(!denied.commands.some((line) => /EXAMINE/.test(line)))
})

test('aborting IMAP during the greeting closes the TLS socket', async (t) => {
  const controller = new AbortController()
  const connected = Promise.withResolvers<TLSSocket>()
  const { profile } = await serve(t, { onConnect: connected.resolve })
  const reply = imap(profile, list, controller.signal)
  const socket = await connected.promise
  // Cancelling before the IMAP greeting can make the peer report a reset before close.
  const closed = new Promise((resolve, reject) => {
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') reject(error)
    })
    socket.once('close', resolve)
  })
  controller.abort()
  await assert.rejects(reply, /отменено/)
  await closed
})
