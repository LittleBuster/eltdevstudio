import type { Vault } from '../../src/mail/config.ts'
import type { MailAccount, MailCommand } from '../../src/mail/api.ts'
import type { smtp } from '../../src/mail/transport.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMail } from '../../src/mail/service.ts'
import { CertificateRequired, MailError } from '../../src/mail/transport.ts'

const account: MailAccount = {
  host: 'smtp.example.org',
  port: 587,
  security: 'starttls',
  from: 'sender@example.org',
  login: 'sender',
  name: 'Инженер',
}
const setup = { action: 'configure' as const, account, password: 'passphrase-for-tests', remember: true }
const draft = { to: 'team@example.org', cc: '', bcc: '', subject: 'Проверка', text: 'Результат\nпроверки' }
const send = { action: 'send' as const, draft }
const state = { action: 'state' as const }
const verify = { action: 'verify' as const }
const certificate = {
  host: account.host,
  port: account.port,
  fingerprint: Array(32).fill('AB').join(':'),
  issuer: 'Lab',
  subject: account.host,
  expires: '2027-02-01',
  changed: false,
}
const trust = { action: 'trust' as const, ...certificate }

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'eds-mail-'))
  const settings = join(dir, 'mail.json')
  type Transport = typeof smtp
  type Reply = Awaited<ReturnType<Transport>>
  type Options = Parameters<typeof createMail>[0] & {
    paths: string[]
    reply?: (...args: Parameters<Transport>) => Reply | Promise<Reply>
  }
  const secrets = new Map<string, string>(),
    services: ReturnType<typeof createMail>[] = []
  const calls: { profile: Parameters<Transport>[0]; envelope: Parameters<Transport>[1]; signal: AbortSignal }[] = []
  const storage: Vault = {
    async isAsyncEncryptionAvailable() {
      return true
    },
    async encryptStringAsync(plain) {
      const handle = randomUUID()
      secrets.set(handle, plain)
      return Buffer.from(handle)
    },
    async decryptStringAsync(bytes) {
      return { result: secrets.get(bytes.toString())!, shouldReEncrypt: false }
    },
  }
  const opts: Options = {
    settings,
    storage,
    paths: [],
    async pick() {
      return opts.paths
    },
    async transport(profile, envelope, signal) {
      calls.push({ profile, envelope, signal })
      if (opts.reply) return opts.reply(profile, envelope, signal)
      return { accepted: envelope ? [...envelope.to, ...envelope.cc, ...envelope.bcc] : [], rejected: [] }
    },
  }
  function start() {
    const service = createMail(opts)
    services.push(service)
    return service
  }
  t.after(async () => {
    for (const service of services) service.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const service = start()
  return { dir, settings, opts, calls, storage, start, service, request: service.request }
}

test('SMTP protects a verified endpoint and never redirects a saved password or returns it to IPC', async (t) => {
  const { request, start, settings, calls, opts } = await fixture(t)
  assert.ok((await request(send)).error)
  assert.ok((await request({ ...setup, password: '' })).error)
  const configured = await request(setup)
  assert.deepEqual(configured.account, account)
  assert.equal(configured.saved, true)
  assert.deepEqual((await start().request(state)).account, account)
  assert.ok(!JSON.stringify(configured).includes(setup.password))
  const data = await readFile(settings, 'utf8')
  assert.ok(!data.includes(account.host) && !data.includes(setup.password))
  await writeFile(settings, JSON.stringify({ ...JSON.parse(data), host: 'other.example.org' }))
  const restored = start()
  await restored.request(verify)
  assert.equal(calls.at(-1)!.profile.host, account.host)
  assert.equal(calls.at(-1)!.profile.password, setup.password)
  const reuse = { ...setup, password: '' }
  assert.equal((await request(reuse)).error, undefined)
  const before = calls.length
  for (const change of [{ host: 'new.example.org' }, { port: 465 }, { security: 'tls' as const }, { login: 'other' }])
    assert.ok((await request({ ...reuse, account: { ...account, ...change } as MailAccount })).error)
  assert.equal(calls.length, before)
  opts.reply = () => {
    throw new MailError('Вход отклонён.')
  }
  const failure = await request({ ...setup, account: { ...account, login: 'other' } })
  assert.ok(failure.error)
  assert.match(failure.error, /отклонён/)
  assert.deepEqual(failure.account, account)
  assert.deepEqual((await start().request(state)).account, account)
  assert.equal((await request({ action: 'forget' })).account, undefined)
  assert.equal((await start().request(state)).saved, false)
})

test('SMTP uses memory only without protected storage or when remember is off', async (t) => {
  const { request, storage, start } = await fixture(t)
  assert.ok((await request(setup)).saved)
  assert.equal((await request({ ...setup, remember: false })).saved, false)
  assert.equal((await start().request(state)).account, undefined)
  assert.ok((await request(setup)).saved)
  if (process.platform === 'linux') storage.getSelectedStorageBackend = () => 'basic_text'
  else storage.isAsyncEncryptionAvailable = async () => false
  const result = await request(setup)
  assert.equal(result.error, undefined)
  assert.equal(result.saved, false)
  assert.deepEqual(result.account, account)
  assert.deepEqual((await request(send)).sent!.accepted, [draft.to])
  assert.equal((await start().request(state)).account, undefined)
})

test('SMTP trust requires the exact pending certificate, scopes pins and resumes only the approved operation', async (t) => {
  const { request, start, calls, opts } = await fixture(t)
  let cert = certificate
  opts.reply = (account, message) => {
    if (account.pin !== cert.fingerprint) throw new CertificateRequired(cert)
    return { accepted: message?.to ?? [], rejected: [] }
  }
  const attempt = await request(setup)
  assert.deepEqual(attempt.certificate, certificate)
  assert.equal(attempt.account, undefined)
  assert.ok(!JSON.stringify(attempt).includes(setup.password))
  for (const change of [{ host: 'other.example.org' }, { port: 465 }, { fingerprint: 'bad' }])
    assert.ok((await request({ ...trust, ...change })).error)
  assert.ok((await request(send)).error)
  assert.equal(calls.length, 1)
  assert.equal((await request({ action: 'reject' })).certificate, undefined)
  assert.ok((await request(trust)).error)
  await request(setup)
  assert.ok((await request(trust)).saved)
  const restored = start()
  assert.equal((await restored.request(verify)).fingerprint, certificate.fingerprint)
  assert.equal(calls.at(-1)!.envelope, undefined)
  assert.equal(calls.at(-1)!.profile.pin, certificate.fingerprint)
  cert = { ...certificate, fingerprint: Array(32).fill('DE').join(':'), changed: true }
  assert.deepEqual((await restored.request(send)).certificate, cert)
  assert.ok((await restored.request(trust)).error)
  const result = await restored.request({ ...trust, fingerprint: cert.fingerprint })
  assert.deepEqual(result.sent!.accepted, [draft.to])
  assert.equal((await start().request(state)).fingerprint, cert.fingerprint)
  assert.ok((await restored.request({ ...trust, fingerprint: cert.fingerprint })).error)
  assert.equal((await restored.request(state)).history.length, 1)
  await request({ ...setup, account: { ...account, port: 465, security: 'tls' as const } })
  assert.equal(calls.at(-1)!.profile.pin, undefined)
})

test('SMTP validates inputs before use and supports plain Cc or Bcc without To', async (t) => {
  const { request, calls } = await fixture(t)
  for (const change of [
    { host: 'smtp://user@example.com' },
    { port: -1 },
    { port: 70000 },
    { security: 'off' },
    { name: 'User\nBcc: other@example.org' },
    { login: 'me\0you' },
    { from: 'sender@example.org;other@example.org' },
  ])
    assert.ok((await request({ ...setup, account: { ...account, ...change } as MailAccount })).error)
  assert.equal(calls.length, 0)
  await request(setup)
  for (const change of [
    { to: ', ;' },
    { to: 'a@a\r\nCc: victim@example.org' },
    { bcc: 'invalid' },
    { cc: 'a@.example.com' },
    { text: '\0' },
    { subject: 'hello\nBCC: a@b' },
    { to: 'double..dots@example.org' },
    { to: Array.from({ length: 101 }, (_, i) => i + '@example.org').join(',') },
  ])
    assert.ok((await request({ ...send, draft: { ...draft, ...change } })).error)
  assert.equal(calls.length, 1)
  const msg = { ...draft, to: 'team@example.org; me@EXAMPLE.org', cc: 'two@lab,me@example.org', bcc: 'bcc@lab' }
  assert.ok((await request({ ...send, draft: msg })).sent)
  const { envelope } = calls.at(-1)!
  assert.ok(envelope)
  assert.deepEqual(envelope.to, ['team@example.org', 'me@example.org'])
  assert.deepEqual(envelope.cc, ['two@lab'])
  assert.deepEqual(envelope.bcc, ['bcc@lab'])
  const onlyBcc = await request({ ...send, draft: { ...draft, to: '', bcc: 'a@lab' } })
  assert.deepEqual(onlyBcc.sent!.accepted, ['a@lab'])
  assert.deepEqual(calls.at(-1)!.envelope!.to, [])
})

test('SMTP attachments are bounded snapshots from native selection and survive failed or partial sends', async (t) => {
  const { request, calls, dir, opts, start } = await fixture(t)
  const file = join(dir, 'лог.txt')
  await writeFile(file, 'original')
  await request(setup)
  assert.deepEqual((await request({ action: 'attach', paths: [file] } as MailCommand)).attachments, [])
  opts.paths = [file]
  const added = await request({ action: 'attach' })
  assert.equal(added.attachments[0].name, 'лог.txt')
  assert.ok(!JSON.stringify(added).includes(dir))
  await writeFile(file, 'replacement')
  opts.paths = Array(20).fill(file)
  assert.ok((await request({ action: 'attach' })).error)
  opts.paths = [file]
  await truncate(file, 20 * 1024 ** 2)
  assert.ok((await request({ action: 'attach' })).error)
  opts.reply = () => {
    throw Error('private data')
  }
  const failed = await request(send)
  assert.ok(failed.error && !failed.error.includes('private data'))
  assert.deepEqual(failed.attachments, added.attachments)
  assert.equal(calls.at(-1)!.envelope!.attachments[0].content.toString(), 'original')
  assert.ok(!JSON.stringify(failed).includes('original'))
  opts.reply = () => ({ accepted: [draft.to], rejected: ['hidden@example.org'] })
  const partial = await request({ ...send, draft: { ...draft, bcc: 'hidden@example.org' } })
  assert.deepEqual(partial.sent!.rejected, ['hidden@example.org'])
  assert.deepEqual(partial.attachments, added.attachments)
  opts.reply = undefined
  assert.deepEqual((await request(send)).attachments, [])
  for (let i = 0; i < 30; i++) await request({ ...send, draft: { ...draft, subject: 'S' + i } })
  const { history, sent } = await request(state)
  assert.equal(sent, undefined)
  assert.equal(history.length, 30)
  assert.equal(history[0].subject, 'S29')
  assert.ok(!JSON.stringify(history).includes('проверки'))
  assert.deepEqual((await start().request(state)).history, [])
  assert.deepEqual((await request({ action: 'forget' })).history, [])
})

test('SMTP serializes sending and aborts the active operation on close', async (t) => {
  const { request, service, calls, opts } = await fixture(t)
  await request(setup)
  const active = Promise.withResolvers<void>()
  opts.reply = (_, __, signal) =>
    new Promise((resolve, reject) => {
      active.resolve()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  const pending = request(send)
  await active.promise
  assert.ok((await request(send)).error)
  assert.equal(calls.length, 2)
  service.close()
  assert.equal(calls.at(-1)!.signal.aborted, true)
  assert.ok((await pending).error)
  assert.ok((await request(send)).error)
})
