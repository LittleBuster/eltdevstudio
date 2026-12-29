import type { InboxBatch, InboxCommand, InboxState } from '../../src/mail/api.ts'
import type { Vault } from '../../src/mail/config.ts'
import type { imap } from '../../src/mail/imap.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInbox } from '../../src/mail/inbox.ts'
import { LoginRejected } from '../../src/mail/imap.ts'
import { inboxAlerts } from '../../src/app/notifications.ts'
import { createMail } from '../../src/mail/service.ts'
import { CertificateRequired, MailError } from '../../src/mail/transport.ts'

const account = { host: 'imap.example.org', port: 993, login: 'user@example.org' }
const setup = { action: 'configure' as const, account, password: 'private-test-password', remember: true }
const state = { action: 'state' as const },
  refresh = { action: 'refresh' as const },
  more = { action: 'more' as const }
const rule = { action: 'folder' as const, name: 'Прошивки', contains: 'Сборка' }
const page = (uids: number[], more = true, validity = '123') => ({
  items: uids.map((uid) => ({
    uid,
    date: 1,
    subject: 'Private subject ' + uid,
    from: 'Sender',
    address: 'dev@lab',
    unread: true,
    size: 78,
  })),
  more,
  validity,
})
const attachment = { id: randomUUID(), name: 'private.txt', size: 4, canOpen: true }
const content = Buffer.from([0, 0xff, 20, 128])
const body = { uid: 15, text: 'Private body', files: [attachment] }
const received = { ...body, files: [{ info: attachment, content }] }
const read = { action: 'read' as const, uid: body.uid }

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'eds-inbox-'))
  type Transport = typeof imap
  type Query = Parameters<Transport>[1]
  type Reply = Awaited<ReturnType<Transport>>
  type Options = Parameters<typeof createInbox>[0] & {
    batch: InboxBatch
    reply?: (...args: Parameters<Transport>) => Reply | Promise<Reply>
  }
  const secrets = new Map<string, string>(),
    services: ReturnType<typeof createInbox>[] = []
  const calls: { profile: Parameters<Transport>[0]; query: Query; signal: AbortSignal }[] = []
  const storage: Vault = {
    async isAsyncEncryptionAvailable() {
      return true
    },
    async encryptStringAsync(s) {
      const handle = randomUUID()
      secrets.set(handle, s)
      return Buffer.from(handle)
    },
    async decryptStringAsync(bytes) {
      return { result: secrets.get(bytes.toString())!, shouldReEncrypt: false }
    },
  }
  const opts: Options = {
    async preview() {
      throw Error('Unexpected preview')
    },
    async chooseSave() {
      return undefined
    },
    settings: join(dir, 'mail.json'),
    storage,
    batch: page([15, 11]),
    async transport(profile, query, signal) {
      calls.push({ profile, query, signal })
      if (opts.reply) return opts.reply(profile, query, signal)
      return query.action === 'read' ? received : opts.batch
    },
  }
  function start() {
    const inbox = createInbox(opts)
    services.push(inbox)
    return inbox
  }
  t.after(async () => {
    for (const service of services) service.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const service = start()
  return { request: service.request, service, start, opts, storage, secrets, calls, dir }
}

test('IMAP seals local rules and credentials independently of SMTP, never persists messages', async (t) => {
  const { request, opts, storage, start, calls, secrets } = await fixture(t)
  assert.ok((await request(refresh)).error)
  const first = await request(setup)
  assert.deepEqual(first.account, account)
  assert.ok(first.saved && first.updated)
  assert.ok(!JSON.stringify(first).includes(setup.password))
  assert.deepEqual((await request(read)).body, body)
  const local = await request(rule)
  const [folder] = local.folders
  assert.equal(calls.length, 2)
  assert.ok(folder.id)
  assert.equal(folder.contains, rule.contains)
  const persisted = await readFile(opts.settings, 'utf8')
  for (const text of [account.host, setup.password, rule.contains]) assert.ok(!persisted.includes(text))
  for (const data of secrets.values()) {
    for (const text of [body.text, attachment.name, attachment.id, first.items[0].subject])
      assert.ok(!data.includes(text))
  }
  const reloaded = await start().request(state)
  assert.deepEqual(reloaded.folders, [folder])
  assert.deepEqual(reloaded.items, [])
  assert.equal(reloaded.body, undefined)
  const smtp = createMail({ settings: opts.settings, storage, pick: async () => [] })
  assert.equal((await smtp.request(state)).account, undefined)
  smtp.close()
  storage.isAsyncEncryptionAvailable = async () => false
  assert.ok((await request({ action: 'deleteFolder', id: folder.id })).error)
  assert.deepEqual((await request(state)).folders, [folder])
  storage.isAsyncEncryptionAvailable = async () => true
  const edited = await request({ ...rule, id: folder.id, name: ' Сеть ', contains: ' VLAN ' })
  assert.deepEqual(edited.folders, [{ id: folder.id, name: 'Сеть', contains: 'VLAN' }])
  await request({ action: 'deleteFolder', id: folder.id })
  assert.deepEqual((await start().request(state)).folders, [])
  assert.deepEqual((await request(state)).items, first.items)
  assert.equal(calls.length, 2)
})

test('only the current message can open or save files, and a mailbox reset clears the preview', async (t) => {
  const { request, opts, dir } = await fixture(t)
  const open = { action: 'openAttachment' as const, uid: body.uid, id: attachment.id }
  const save = { ...open, action: 'saveAttachment' as const, path: join(dir, 'untrusted') }
  const previews: string[] = [],
    dialogs: string[] = []
  opts.preview = async (path) => {
    previews.push(path)
  }
  opts.chooseSave = async (name) => {
    dialogs.push(name)
    return undefined
  }
  await request(setup)
  await request(read)
  assert.ok((await request({ ...open, uid: 11 })).error)
  assert.ok((await request({ ...save, id: '../private.txt' })).error)
  assert.deepEqual(dialogs, [])
  assert.deepEqual(previews, [])
  const cancelled = await request(save)
  assert.equal(cancelled.error, undefined)
  assert.equal(cancelled.notice, undefined)
  assert.deepEqual(dialogs, [attachment.name])
  await assert.rejects(stat(save.path), { code: 'ENOENT' })
  await request(open)
  const path = previews[0]
  assert.deepEqual(await readFile(path), content)
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  await request(refresh)
  assert.equal((await request(open)).error, undefined)
  assert.deepEqual(previews, [path, path])
  opts.batch = page([15], false, '456')
  await request(refresh)
  await assert.rejects(stat(path), { code: 'ENOENT' })
  assert.ok((await request(save)).error)
  assert.equal(dialogs.length, 1)
})

test('IMAP save replaces a chosen file, preserves it on cancellation and keeps errors private', async (t) => {
  const { request, opts, dir, service } = await fixture(t)
  const save = { action: 'saveAttachment' as const, uid: body.uid, id: attachment.id }
  const output = join(dir, 'отчёт.txt')
  await request(setup)
  await request(read)
  opts.preview = async (path) => {
    throw Error(path)
  }
  const failed = await request({ ...save, action: 'openAttachment' })
  assert.ok(failed.error)
  assert.match(failed.error, /открыть вложение/)
  assert.ok(!failed.error.includes(tmpdir()))
  opts.chooseSave = async () => dir
  assert.ok((await request(save)).error)
  await writeFile(output, 'prior')
  opts.chooseSave = async () => output
  assert.ok((await request(save)).notice)
  assert.deepEqual(await readFile(output), content)
  await writeFile(output, 'untouched')
  opts.chooseSave = async () => {
    service.close()
    return output
  }
  const aborted = await request(save)
  assert.ok(!aborted.notice && !aborted.body)
  assert.equal(await readFile(output, 'utf8'), 'untouched')
})

test('IMAP local folder names are unique, validated and scoped to the current account', async (t) => {
  const { request, start, calls, opts } = await fixture(t)
  await request(setup)
  await request(rule)
  for (const fields of [
    { name: 'ВХОДЯЩИЕ' },
    { name: ' Все  входящие ' },
    { name: 'Без папки' },
    { name: 'ПРОШИВКИ' },
    { name: '' },
    { name: 'x'.repeat(65) },
    { contains: '' },
    { contains: '\n' },
    { id: 'missing' },
    { notify: 'true' },
    { notify: null },
  ])
    assert.ok((await request({ ...rule, ...fields } as InboxCommand)).error)
  assert.equal((await request(state)).folders.length, 1)
  for (const fields of [{ port: 994 }, { login: 'other' }, { host: 'other.example.org' }])
    assert.ok((await request({ ...setup, account: { ...account, ...fields }, password: '' })).error)
  assert.equal(calls.length, 1)
  const replacement = { ...setup, account: { ...account, login: 'other' }, remember: false }
  opts.reply = () => {
    throw new MailError('Вход отклонён.')
  }
  const failed = await request(replacement)
  assert.deepEqual(failed.account, account)
  assert.equal(failed.folders.length, 1)
  opts.reply = undefined
  await request(read)
  const switched = await request(replacement)
  assert.deepEqual(switched.folders, [])
  assert.equal(switched.body, undefined)
  assert.equal(switched.saved, false)
  assert.equal((await start().request(state)).account, undefined)
  const forgotten = await request({ action: 'forget' })
  assert.equal(forgotten.account, undefined)
  assert.deepEqual(forgotten.items, [])
})

test('IMAP uses UID cursors, retains older pages and resets the message body when UIDVALIDITY changes', async (t) => {
  const { request, opts, calls } = await fixture(t)
  await request(setup)
  assert.ok((await request({ action: 'read', uid: 99 })).error)
  assert.equal(calls.length, 1)
  const selected = await request(read)
  assert.deepEqual(calls.at(-1)!.query, { ...read, validity: '123' })
  assert.deepEqual(selected.body, body)
  assert.ok(selected.items[0].unread)
  opts.batch = page([6, 2], false)
  const loaded = await request(more)
  assert.deepEqual(calls.at(-1)!.query, { action: 'list', before: 11, validity: '123' })
  assert.deepEqual(
    loaded.items.map((item) => item.uid),
    [15, 11, 6, 2],
  )
  opts.batch = page([18, 15])
  const next = await request(refresh)
  assert.deepEqual(
    next.items.map((item) => item.uid),
    [18, 15, 11, 6, 2],
  )
  assert.equal(next.more, false)
  assert.deepEqual(next.body, body)
  opts.reply = () => {
    throw Error('private server error')
  }
  const failed = await request(refresh)
  assert.ok(failed.error && !failed.error.includes('private'))
  assert.deepEqual(failed.items, next.items)
  opts.reply = undefined
  opts.batch = page([15], false, '456')
  const reset = await request(refresh)
  assert.deepEqual(reset.items, opts.batch.items)
  assert.equal(reset.body, undefined)
})

test('IMAP challenge resumes only the approved operation; changed endpoints require fresh trust', async (t) => {
  const { request, opts, start, calls } = await fixture(t)
  let cert = {
    host: account.host,
    port: account.port,
    fingerprint: Array(32).fill('AB').join(':'),
    subject: account.host,
    issuer: 'Lab',
    expires: '2027-01-01',
    changed: false,
  }
  opts.reply = (profile, query) => {
    if (profile.pin !== cert.fingerprint) throw new CertificateRequired(cert)
    return query.action === 'list' ? opts.batch : received
  }
  const attempt = await request(setup)
  assert.deepEqual(attempt.certificate, cert)
  assert.equal(attempt.account, undefined)
  const trust = { action: 'trust' as const, ...cert }
  for (const fields of [{ host: 'elsewhere' }, { port: 22 }, { fingerprint: 'bad' }])
    assert.ok((await request({ ...trust, ...fields })).error)
  await request({ action: 'reject' })
  assert.ok((await request(trust)).error)
  assert.equal(calls.length, 1)
  await request(setup)
  await request(trust)
  assert.equal((await start().request(state)).fingerprint, cert.fingerprint)
  cert = { ...cert, changed: true, fingerprint: Array(32).fill('CD').join(':') }
  assert.deepEqual((await request(read)).certificate, cert)
  const renewed = await request({ action: 'trust', ...cert })
  assert.deepEqual(renewed.body, body)
  assert.equal((await start().request(state)).fingerprint, cert.fingerprint)
  cert = { ...cert, host: 'other.example.org' }
  await request({ ...setup, account: { ...account, host: cert.host } })
  assert.equal(calls.at(-1)!.profile.pin, undefined)
})

test('Closing IMAP aborts in-flight mail and prevents concurrent requests', async (t) => {
  const { request, opts, service } = await fixture(t)
  await request(setup)
  const active = Promise.withResolvers<void>()
  opts.reply = (profile, query, signal) =>
    new Promise((resolve, reject) => {
      active.resolve()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  const opening = request(read)
  await active.promise
  assert.ok((await request(refresh)).error)
  service.close()
  const closed = await opening
  assert.equal(closed.account, undefined)
  assert.equal(closed.body, undefined)
  assert.deepEqual(closed.items, [])
})

const watched = { ...rule, contains: 'subject', notify: true }
test('Only new IMAP arrivals notify, deduplicated across matching folders and grouped per refresh', async (t) => {
  const { request, opts } = await fixture(t)
  const shown: [string, number, number][] = []
  opts.notify = (folder, item, count) => shown.push([folder.name, item.uid, count])
  await request(setup)
  await request({ ...rule, name: 'Тихая', contains: 'private' })
  opts.batch = page([18, 15])
  await request(refresh)
  const folder = (await request(watched)).folders[1]
  await request({ ...watched, name: 'Совпадение', contains: 'SUBJECT 2' })
  await request(refresh)
  opts.batch = page([11, 6], false)
  await request(more)
  assert.deepEqual(shown, [])
  opts.batch = page([23, 22, 21, 18])
  opts.batch.items[0].subject = 'Private'
  await request(refresh)
  await request(refresh)
  assert.deepEqual(shown, [[rule.name, 22, 2]])
  opts.batch = page([18, 15], false)
  await request(refresh)
  opts.batch = page([22, 21, 18])
  await request(refresh)
  opts.batch = page([61, 58], false, '456')
  await request(refresh)
  assert.equal(shown.length, 1)
  await request({ ...watched, id: folder.id, notify: false })
  opts.batch = page([63, 61], false, '456')
  await request(refresh)
  assert.equal(shown.length, 1)
  await request({ ...watched, id: folder.id, contains: 'Ёлка' })
  opts.batch = page([68, 61], false, '456')
  opts.batch.items[0].subject = 'Новая Е\u0308ЛКА'
  await request(refresh)
  assert.deepEqual(shown.at(-1), [rule.name, 68, 1])
})

test('Saved notifications silently prime an empty inbox at startup and stop on disable, forget or exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { request, service, start, opts, calls } = await fixture(t)
  const shown: number[] = []
  opts.notify = (folder, item) => shown.push(item.uid)
  await request(setup)
  await request(rule)
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 1)
  const id = (await request(state)).folders[0].id
  await request({ ...watched, id })
  service.close()
  opts.batch = page([], false)
  let sync = Promise.withResolvers<InboxState>()
  opts.updated = (result) => sync.resolve(result)
  const restored = start()
  const first = await sync.promise
  assert.equal(first.folders[0].notify, true)
  assert.equal(calls.length, 2)
  opts.batch = page([1], false)
  sync = Promise.withResolvers<InboxState>()
  t.mock.timers.tick(59_999)
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  assert.deepEqual((await sync.promise).items, opts.batch.items)
  assert.deepEqual(shown, [1])
  await restored.request({ ...watched, id, notify: false })
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 3)
  await restored.request({ ...watched, id })
  await restored.request({ action: 'forget' })
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 3)
  assert.equal((await start().request(state)).account, undefined)
})

test('Background polls share refreshes, recover from network errors and pause on authentication and TLS challenges', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { request, opts, calls, service } = await fixture(t)
  await request(setup)
  const { id } = (await request(watched)).folders[0]
  const sync = Promise.withResolvers<InboxBatch>()
  opts.reply = () => sync.promise
  t.mock.timers.tick(60_000)
  const checking = request(refresh)
  const editing = request({ ...watched, id, name: 'Другая' })
  await Promise.resolve()
  assert.equal(calls.length, 2)
  sync.reject(new MailError('Offline'))
  assert.equal((await checking).error, 'Offline')
  assert.equal((await editing).folders[0].name, 'Другая')
  opts.reply = () => {
    throw new LoginRejected('Ошибка входа')
  }
  t.mock.timers.tick(60_000)
  assert.equal((await request(refresh)).error, 'Ошибка входа')
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 3)
  opts.reply = undefined
  await request(refresh)
  opts.reply = () => {
    throw new CertificateRequired({
      host: account.host,
      port: account.port,
      subject: '',
      issuer: '',
      expires: '',
      changed: false,
      fingerprint: '',
    })
  }
  t.mock.timers.tick(60_000)
  assert.equal((await request(refresh)).certificate!.host, account.host)
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 5)
  await request({ action: 'reject' })
  service.close()
  t.mock.timers.tick(120_000)
  assert.equal(calls.length, 5)
})

test('Native notification clicks open the matching folder and UID, never after revocation', () => {
  const shown: Desktop[] = [],
    visits: [string, number][] = [],
    failures: boolean[] = []
  class Desktop extends EventEmitter {
    static isSupported() {
      return true
    }
    data: Electron.NotificationConstructorOptions
    constructor(data: Electron.NotificationConstructorOptions) {
      super()
      this.data = data
    }
    show() {
      shown.push(this)
    }
    close() {
      this.emit('close')
    }
  }
  const alerts = inboxAlerts(
    Desktop as unknown as typeof Electron.Notification,
    (...args) => visits.push(args),
    () => failures.push(true),
  )
  const incoming = page([9]).items[0]
  const folder = { ...watched, id: 'abc' }
  alerts.notify(folder, incoming, 2)
  assert.equal(shown[0].data.title, 'Почта · Прошивки (+2)')
  assert.equal(shown[0].data.body, 'Sender · Private subject 9')
  shown[0].emit('close', { reason: 'timedOut' })
  shown[0].emit('click')
  alerts.notify(folder, incoming, 1)
  alerts.dismiss('abc')
  shown[1].emit('click')
  alerts.notify(folder, incoming, 1)
  shown[2].emit('failed')
  shown[2].emit('click')
  assert.equal(failures.length, 1)
  assert.deepEqual(visits, [['abc', 9]])
})
