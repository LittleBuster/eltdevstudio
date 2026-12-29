import type {
  Firmware,
  ValidatorState,
  ValidatorCommand,
  ValidatorFilter,
  ValidatorRemoval,
} from '../../src/validator/api.ts'
import type { ValidatorClient } from '../../src/validator/client.ts'
import type { Vault, Profile } from '../../src/validator/config.ts'
import type { TftpFolder } from '../../src/tftp/files.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { openFolder } from '../../src/tftp/files.ts'
import { CertificateRequired, ValidatorError } from '../../src/validator/client.ts'
import { createValidator } from '../../src/validator/service.ts'
import { watchFiles, type MonitorSettings } from '../../src/validator/monitor.ts'

const key = 'private-test-token'
const origin = 'https://validator.example.org'
const storageOrigin = 'https://storage.example.org'
const fingerprint = Array(32).fill('AB').join(':')
const login = { action: 'configure' as const, origin: origin + '/apidocs/', key }
const filter = { search: 'board', all: false, latest: true, validator: 'MES' }
const payload = Buffer.from([0, 0xff, 0x7f, 0x29, 0x10])
const item = (id: number, name = 'board.bin') => ({
  id,
  filename: 'lab/releases/' + name,
  size: payload.length,
  user: 'lab',
  created_at: '2026-03-20T00:00:00Z',
  comment: '',
  validator: 'MES',
  version: 'v' + id,
  etag: createHash('md5').update(payload).digest('hex'),
})
const state = { action: 'state' as const }

type Status = Awaited<ReturnType<ValidatorClient['actionStatus']>>
type Options = {
  folder?: TftpFolder
  files: Firmware[]
  links: number[]
  lists: { query: ValidatorFilter; page: number; limit: number }[]
  emitted: ValidatorState[]
  refreshes: number
  choices: string[]
  output?: string
  deletes: number[]
  polls: number[]
  notifications: { name: string; folder: string; published: boolean }[]
  failNotification?: boolean
  check: (profile: Profile, host: string) => void
  status: (id: number, signal: AbortSignal) => Status | Promise<Status>
  stream: (file: Firmware, signal: AbortSignal) => AsyncIterable<Buffer>
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sb512-validator-test-'))
  const settings = join(dir, 'config.json')
  const root = join(dir, 'TFTP')
  await mkdir(root)
  const values = new Map<string, string>()
  const storage: Vault = {
    async isAsyncEncryptionAvailable() {
      return true
    },
    async encryptStringAsync(s) {
      const handle = randomUUID()
      values.set(handle, s)
      return Buffer.from(handle)
    },
    async decryptStringAsync(bytes) {
      return { result: values.get(bytes.toString())!, shouldReEncrypt: false }
    },
  }
  const opts: Options = {
    folder: await openFolder(root),
    files: [item(10)],
    links: [],
    lists: [],
    emitted: [],
    refreshes: 0,
    choices: [],
    output: undefined,
    deletes: [],
    polls: [],
    notifications: [],
    check() {},
    status() {
      return 'success'
    },
    async *stream() {
      yield payload.subarray(0, 2)
      yield payload.subarray(2)
    },
  }
  const services: ReturnType<typeof createValidator>[] = []
  function start() {
    const service = createValidator({
      settings,
      storage,
      interval: 20,
      pollInterval: 1,
      async chooseSave(name) {
        opts.choices.push(name)
        return opts.output
      },
      folder: () => opts.folder,
      refresh() {
        opts.refreshes++
      },
      notify(name, folder) {
        opts.notifications.push({ name, folder, published: existsSync(join(folder, name)) })
        if (opts.failNotification) throw Error('Notifications unavailable')
      },
      emit(s) {
        opts.emitted.push(structuredClone(s))
      },
      client(profile) {
        return {
          async list(query, page, limit) {
            opts.check(profile, profile.origin)
            opts.lists.push({ query, page, limit })
            const files = query.all ? opts.files : opts.files.filter((f) => f.user === 'lab')
            return files.slice(limit * (page - 1), limit * page)
          },
          async remove(id, signal) {
            signal.throwIfAborted()
            opts.check(profile, profile.origin)
            opts.deletes.push(id)
            return id + 10000
          },
          async actionStatus(actionId, signal) {
            signal.throwIfAborted()
            opts.check(profile, profile.origin)
            opts.polls.push(actionId)
            const id = actionId - 10000
            const status = await opts.status(id, signal)
            if (status === 'success') opts.files = opts.files.filter((f) => f.id !== id)
            return status
          },
          async download(file, signal) {
            opts.check(profile, storageOrigin)
            opts.links.push(file.id)
            return opts.stream(file, signal)
          },
        }
      },
    })
    services.push(service)
    return service
  }
  t.after(async () => {
    for (const service of services) service.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const service = start()
  const send = service.request
  async function until(fn: (state: ValidatorState) => unknown, request = send) {
    for (let n = 0; n < 300; n++) {
      const s = await request(state)
      if (fn(s)) return s
      await wait(10)
    }
    assert.fail('Timed out waiting for validator state')
  }
  const removal = async (phase: ValidatorRemoval['phase']) => (await until((s) => s.removal?.phase === phase)).removal!
  return { service, send, storage, start, dir, root, settings, opts, until, removal }
}

test('Validator requires an origin and key; trust is host-specific and a failed replacement keeps the old account', async (t) => {
  const { send, opts, settings, start, until } = await fixture(t)
  assert.ok((await send({ ...login, origin: '' })).error)
  assert.ok((await send({ ...login, key: ' ' })).error)
  assert.ok((await send({ action: 'download', id: 10 })).error)
  opts.check = (profile, host) => {
    assert.equal(profile.origin, origin)
    if (profile.pins[host] !== fingerprint) throw new CertificateRequired(host, fingerprint)
    if (profile.key !== key) throw new ValidatorError('Проверьте ключ.', 401)
  }
  const attempt = await send(login)
  assert.deepEqual(attempt.certificate, { origin, fingerprint })
  assert.equal(attempt.configured, false)
  assert.ok((await send({ action: 'trust', fingerprint, origin: storageOrigin })).error)
  assert.equal((await send({ action: 'reject' })).configured, false)
  assert.equal((await send(login)).saved, false)
  const success = await send({ action: 'trust', origin, fingerprint })
  assert.ok(success.saved && success.configured && !success.error)
  assert.ok((await send({ ...login, key: 'wrong-token' })).error)
  assert.ok(!(await readFile(settings, 'utf8')).includes(key))
  assert.ok((await send({ action: 'download', id: 99 })).error)
  await send({ action: 'download', id: 10 })
  const transfer = await until((s) => s.certificate)
  assert.equal(transfer.certificate!.origin, storageOrigin)
  await send({ action: 'trust', origin: storageOrigin, fingerprint })
  await until((s) => s.transfers[0].status === 'done')
  assert.ok(!JSON.stringify(opts.emitted).includes(key))
  const restored = start()
  assert.equal((await restored.request(state)).saved, true)
  const found = await restored.request({ action: 'search', filter, page: 1 })
  assert.deepEqual(found.files, [item(10)])
  assert.equal(found.certificate, undefined)
  assert.equal((await restored.request({ action: 'forget' })).configured, false)
  assert.equal((await start().request(state)).configured, false)
})

test('Validator never saves plaintext or sends the saved key when changing servers', async (t) => {
  const { storage, send, start, opts } = await fixture(t)
  assert.equal((await send(login)).saved, true)
  storage.isAsyncEncryptionAvailable = async () => false
  let checked
  opts.check = (profile) => {
    checked = profile
  }
  const updated = await send({ ...login, origin: 'other.example.org', key: 'replacement' })
  assert.deepEqual(checked, { origin: 'https://other.example.org', key: 'replacement', pins: {} })
  assert.ok(updated.configured && !updated.saved)
  assert.equal((await start().request(state)).configured, false)
})

test('Validator imports verified files atomically, rejects bad checksums and protects names in the TFTP root', async (t) => {
  const { send, root, opts, until } = await fixture(t)
  await writeFile(join(root, 'board.bin'), 'keep')
  opts.files.push({ ...item(11, 'bad.bin'), etag: 'a'.repeat(32) }, item(12, '.hidden'), item(13, 'NUL.bin'))
  await send(login)
  for (const id of [10, 11, 12, 13]) await send({ action: 'download', id })
  const result = await until((s) => s.transfers.every((x) => ['done', 'error'].includes(x.status)))
  assert.deepEqual(
    result.transfers.map((x) => x.status),
    ['error', 'error', 'error', 'done'],
  )
  assert.deepEqual(opts.links, [10, 11])
  assert.equal(opts.refreshes, 1)
  assert.deepEqual((await readdir(root)).sort(), ['board-10.bin', 'board.bin'])
  assert.equal(await readFile(join(root, 'board.bin'), 'utf8'), 'keep')
  assert.deepEqual(await readFile(join(root, 'board-10.bin')), payload)
  assert.deepEqual((await opts.folder!.list()).files.map((x) => x.name).sort(), ['board-10.bin', 'board.bin'])
})

test('Save uses the native selection without TFTP, ignores IPC paths and does not request a URL on cancel', async (t) => {
  const { send, service, dir, root, opts, until } = await fixture(t)
  opts.folder = undefined
  service.folderChanged()
  await send(login)
  const save = { action: 'save' as const, id: 10, path: join(root, 'forged.bin') }
  assert.ok((await send({ ...save, id: 999 })).error)
  assert.deepEqual(opts.choices, [])
  const cancelled = await send(save)
  assert.equal(cancelled.error, undefined)
  assert.deepEqual(cancelled.transfers, [])
  assert.deepEqual(opts.choices, ['board.bin'])
  assert.deepEqual(opts.links, [])
  opts.output = join(dir, 'Моя прошивка.img')
  await send(save)
  const done = await until((s) => s.transfers[0]?.status === 'done')
  assert.equal(done.transfers[0].name, 'Моя прошивка.img')
  assert.equal(done.transfers[0].local, true)
  assert.equal(done.transfers[0].bytes, payload.length)
  assert.deepEqual(await readFile(opts.output), payload)
  assert.deepEqual(await readdir(root), [])
  assert.equal(opts.refreshes, 0)
  assert.ok(!JSON.stringify(opts.emitted).includes(opts.output))
})

test('Save keeps the previous file on failure and reopens the picker on retry', async (t) => {
  const { send, dir, opts, until } = await fixture(t)
  const original = opts.stream
  opts.output = join(dir, 'previous.bin')
  await writeFile(opts.output, 'previous version')
  await send(login)
  opts.stream = async function* () {
    yield Buffer.alloc(payload.length)
  }
  await send({ action: 'save', id: 10 })
  await until((s) => s.transfers[0]?.status === 'error')
  assert.equal(await readFile(opts.output, 'utf8'), 'previous version')
  opts.stream = async function* () {
    yield payload
    await writeFile(opts.output!, 'file changed during download')
  }
  const retry = { action: 'retry' as const, id: 10, local: true }
  await send(retry)
  await until((s) => s.transfers[0]?.error?.includes('изменился'))
  assert.equal(await readFile(opts.output, 'utf8'), 'file changed during download')
  opts.stream = original
  await send(retry)
  await until((s) => s.transfers[0]?.status === 'done')
  assert.deepEqual(await readFile(opts.output), payload)
  assert.equal(opts.choices.length, 3)
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.part')))
})

test('Local and TFTP jobs for the same firmware cancel independently and only TFTP depends on its folder', async (t) => {
  const { send, service, dir, root, opts, until } = await fixture(t)
  const original = opts.stream
  opts.output = join(dir, 'local.bin')
  await writeFile(opts.output, 'keep')
  await send(login)
  opts.stream = async function* (_, signal) {
    yield payload.subarray(0, 1)
    await wait(5000, undefined, { signal })
  }
  await send({ action: 'save', id: 10 })
  await until((s) => s.transfers[0]?.bytes === 1)
  await send({ action: 'download', id: 10 })
  opts.stream = original
  await send({ action: 'cancel', local: true, id: 10 })
  const result = await until((s) => s.transfers[0]?.status === 'done')
  assert.equal(result.transfers[1].status, 'cancelled')
  assert.deepEqual(await readFile(join(root, 'board.bin')), payload)
  assert.equal(await readFile(opts.output, 'utf8'), 'keep')
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.part')))
  opts.check = (profile, host) => {
    if (host === storageOrigin && !profile.pins[host]) throw new CertificateRequired(host, fingerprint)
  }
  await send({ action: 'retry', id: 10, local: true })
  const { certificate } = await until((s) => s.certificate)
  assert.ok(certificate)
  opts.folder = undefined
  service.folderChanged()
  await send({ action: 'trust', ...certificate })
  await until((s) => s.transfers[0]?.local && s.transfers[0].status === 'done')
  assert.deepEqual(await readFile(opts.output), payload)
  assert.equal(opts.refreshes, 1)
})

test('Validator deletes only the selected catalog ID with a one-time confirmation and keeps local copies', async (t) => {
  const { send, opts, dir, root, until, removal } = await fixture(t)
  opts.files.push(item(9))
  opts.output = join(dir, 'local.bin')
  await send(login)
  await send({ action: 'download', id: 10 })
  await send({ action: 'save', id: 10 })
  await until((s) => s.transfers.length === 2 && s.transfers.every((x) => x.status === 'done'))
  assert.ok((await send({ action: 'delete', id: 999 })).error)
  assert.equal((await send(state)).removal, undefined)

  const request = { action: 'delete' as const, id: 10 }
  await send(request)
  const first = await removal('confirm')
  assert.equal(first.all, false)
  assert.deepEqual(first.preview, [item(10)])
  assert.equal(first.total, 1)
  assert.equal(first.size, payload.length)
  await send({ action: 'dismissDelete', token: first.token })
  await send({ action: 'confirmDelete', token: first.token })
  assert.equal((await send(state)).removal, undefined)
  await send(request)
  const { token } = await removal('confirm')
  assert.ok(token && token !== first.token)
  await send({ action: 'confirmDelete', token: first.token })
  await send({ action: 'confirmDelete', token: randomUUID() })
  assert.deepEqual(opts.deletes, [])

  const confirm = { action: 'confirmDelete' as const, token, id: 9 }
  await Promise.all([send(confirm), send(confirm)])
  assert.equal((await removal('done')).removed, 1)
  await send(confirm)
  assert.deepEqual(opts.deletes, [10])
  assert.deepEqual(opts.polls, [10010])
  assert.deepEqual(opts.files, [item(9)])
  assert.deepEqual(await readFile(opts.output), payload)
  assert.deepEqual(await readFile(join(root, 'board.bin')), payload)
  await send({ action: 'dismissDelete', token })
  assert.equal((await send(state)).removal, undefined)
})

test('Validator snapshots every version of owned files across pages before confirming delete all', async (t) => {
  const { send, opts, removal } = await fixture(t)
  const other = { ...item(105), user: 'other' }
  const mine = Array.from({ length: 104 }, (_, i) => item(104 - i))
  opts.files = [other, ...mine]
  await send(login)
  await send({ action: 'search', filter: { ...filter, all: true }, page: 1 })
  opts.lists.length = 0
  await send({ action: 'deleteAll' })
  const preview = await removal('confirm')
  const query = { search: '', validator: '', all: false, latest: false }
  assert.deepEqual(
    opts.lists,
    [1, 2].map((page) => ({ query, page, limit: 100 })),
  )
  assert.equal(preview.all, true)
  assert.equal(preview.total, mine.length)
  assert.equal(preview.size, mine.length * payload.length)
  assert.deepEqual(preview.preview, mine.slice(0, 5))
  assert.deepEqual(opts.deletes, [])
  opts.files.unshift(item(106))
  await send({ action: 'confirmDelete', token: preview.token })
  const done = await removal('done')
  assert.equal(done.removed, mine.length)
  assert.deepEqual(
    opts.deletes.sort((a, b) => b - a),
    mine.map((f) => f.id),
  )
  assert.deepEqual(opts.files, [item(106), other])
})

test('An empty personal catalog cannot be cleared even when other users have files', async (t) => {
  const { send, opts } = await fixture(t)
  opts.files = [{ ...item(10), user: 'other' }]
  await send(login)
  const catalog = await send({ action: 'search', filter: { ...filter, all: true }, page: 1 })
  assert.equal(catalog.files.length, 1)
  const { removal } = await send({ action: 'deleteAll' })
  assert.ok(removal)
  assert.equal(removal.phase, 'done')
  assert.equal(removal.total, 0)
  assert.ok((await send({ action: 'confirmDelete', token: removal.token })).error)
  assert.deepEqual(opts.deletes, [])
})

test('Deletion waits for a conflicting download to finish or be cancelled', async (t) => {
  const { send, opts, until } = await fixture(t)
  opts.stream = async function* (_, signal) {
    yield payload.subarray(0, 1)
    await wait(5000, undefined, { signal })
  }
  await send(login)
  await send({ action: 'download', id: 10 })
  await until((s) => s.transfers[0]?.bytes === 1)
  for (const cmd of [{ action: 'delete', id: 10 }, { action: 'deleteAll' }] as const) {
    const result = await send(cmd)
    assert.ok(result.error)
    assert.match(result.error, /скачивается/)
    assert.equal(result.removal, undefined)
  }
  await send({ action: 'cancel', id: 10 })
  assert.equal((await send({ action: 'deleteAll' })).removal!.phase, 'confirm')
  assert.deepEqual(opts.deletes, [])
})

test('Bulk deletion refuses a snapshot with an ID repeated across page boundaries', async (t) => {
  const { send, opts } = await fixture(t)
  opts.files = Array.from({ length: 100 }, (_, i) => item(100 - i))
  opts.files.push(item(1))
  await send(login)
  const result = await send({ action: 'deleteAll' })
  assert.ok(result.error)
  assert.equal(result.removal, undefined)
  assert.deepEqual(opts.deletes, [])
})

test('Validator distinguishes failed and unknown outcomes without retrying DELETE', async (t) => {
  const { send, opts, removal } = await fixture(t)
  opts.files.push(item(9), item(8))
  const steps: Status[] = ['created', 'processing', 'success']
  opts.status = (id) => {
    if (id === 10) return steps.shift()!
    if (id === 9) return 'error'
    throw new Error('offline ' + key)
  }
  await send(login)
  await send({ action: 'deleteAll' })
  await send({ action: 'confirmDelete', token: (await removal('confirm')).token })
  const done = await removal('done')
  assert.equal(done.removed, 1)
  assert.equal(done.failed, 1)
  assert.equal(done.uncertain, 1)
  assert.deepEqual(
    opts.deletes.sort((a, b) => b - a),
    [10, 9, 8],
  )
  assert.deepEqual(steps, [])
  assert.ok(!JSON.stringify(opts.emitted).includes(key))
})

test('Stopping bulk deletion lets pending actions finish and prevents new requests', async (t) => {
  const { send, opts, removal, until } = await fixture(t)
  opts.files = Array.from({ length: 20 }, (_, i) => item(20 - i))
  const pending = Promise.withResolvers<Status>()
  opts.status = () => (opts.polls.length === 1 ? 'success' : pending.promise)
  await send(login)
  await send({ action: 'deleteAll' })
  const { token } = await removal('confirm')
  await send({ action: 'confirmDelete', token })
  await until((s) => s.removal?.phase === 'running' && s.removal.removed === 1 && opts.polls.length > 1)
  const started = opts.deletes.length
  assert.ok(started > 1 && started <= 5)
  await send({ action: 'stopDelete', token })
  pending.resolve('success')
  const done = await removal('done')
  assert.ok(done.stopped)
  assert.equal(done.removed, started)
  assert.equal(opts.deletes.length, started)
})

test('Validator monitoring skips the initial catalog and follows new versions independently from searches', async (t) => {
  const { send, opts, root, until } = await fixture(t)
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  assert.deepEqual(opts.links, [])
  await send({ action: 'search', page: 1, filter: { ...filter, search: 'other' } })
  opts.files.unshift(item(12), item(11))
  const ready = await until((s) => s.transfers.length === 2 && s.transfers.every((x) => x.status === 'done' && x.auto))
  assert.deepEqual(ready.monitor!.filter, { ...filter, latest: false })
  assert.equal(ready.filter.search, 'other')
  assert.equal(opts.lists.at(-1)!.query.search, filter.search)
  assert.deepEqual(opts.links, [11, 12])
  assert.deepEqual(await readdir(root), ['board.bin'])
  await wait(50)
  await send({ action: 'stop' })
  opts.files.unshift(item(13))
  await wait(50)
  assert.deepEqual(opts.links, [11, 12])
  assert.deepEqual(opts.notifications, [])
})

test('Validator restores the watch before opening the tab and catches uploads made while closed', async (t) => {
  const { send, start, opts, root, until, service, settings } = await fixture(t)
  await send(login)
  await writeFile(join(root, 'board.bin'), 'old')
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  await send({ action: 'notifications', enabled: true })
  await send({ action: 'search', filter: { ...filter, search: 'unrelated' }, page: 1 })
  service.close()
  assert.ok(!(await readFile(settings, 'utf8')).includes(key))
  opts.folder = await openFolder(root)
  opts.files[0] = { ...item(10), created_at: '2026-03-20T00:00:02Z' }
  opts.files.unshift(item(11, 'other.stk'))
  const resumed = start()
  // No renderer command is needed to resume the background service.
  await until(() => opts.refreshes === 2)
  const ready = await resumed.request(state)
  assert.deepEqual(ready.filter, filter)
  assert.deepEqual(ready.monitor!.filter, { ...filter, latest: false })
  assert.equal(ready.notifications, true)
  assert.deepEqual(
    opts.links.sort((a, b) => a - b),
    [10, 11],
  )
  assert.deepEqual(await readFile(join(root, 'board.bin')), payload)
  assert.deepEqual((await readdir(root)).sort(), ['board.bin', 'other.stk'])
  resumed.close()
  const again = start()
  await until((s) => s.monitor?.lastCheck, again.request)
  await wait(60)
  assert.equal(opts.links.length, 2, 'unchanged revisions are not re-downloaded on startup')
  assert.equal((await again.request({ action: 'stop' })).monitor, undefined)
  again.close()
  assert.equal((await start().request(state)).monitor, undefined)
})

test('Validator tracks newer upload times under the same ID and ignores stale or equal timestamps', async (t) => {
  const { send, opts, root, until } = await fixture(t)
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  async function replace(data: string, stamp: string) {
    const bytes = Buffer.from(data)
    opts.stream = async function* () {
      yield bytes
    }
    opts.files[0] = {
      ...item(10),
      created_at: stamp,
      size: bytes.length,
      etag: createHash('md5').update(bytes).digest('hex'),
    }
    const count = opts.refreshes
    await until(() => opts.refreshes > count)
    assert.deepEqual(await readFile(join(root, 'board.bin')), bytes)
  }
  await replace('first', '2026-03-20T00:00:01Z')
  await replace('newer', '2026-03-20T00:00:02Z')
  for (const stamp of ['2026-03-20T03:00:02+03:00', '2026-02-01T00:00:00Z', 'invalid']) {
    const count = opts.lists.length
    opts.files[0] = { ...item(10), created_at: stamp }
    await until(() => opts.lists.length >= count + 2)
  }
  opts.files.unshift(item(12)) // A different ID with an older timestamp must not roll the file back.
  await wait(70)
  assert.deepEqual(opts.links, [10, 10])
  assert.equal(await readFile(join(root, 'board.bin'), 'utf8'), 'newer')
  assert.deepEqual(await readdir(root), ['board.bin'])
})

test('an upload made during a transfer is not lost behind the active job with the same ID', async (t) => {
  const { send, opts, root, until } = await fixture(t)
  await send(login)
  await send({ action: 'search', filter, page: 1 })
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  const newer = Buffer.from('newer')
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  opts.stream = async function* (file) {
    if (file.etag === item(10).etag) {
      await gate
      yield payload
    } else yield newer
  }
  opts.files[0] = { ...item(10), created_at: '2026-03-21T00:00:00Z' }
  await until(() => opts.links.length === 1)
  opts.files[0] = {
    ...item(10),
    created_at: '2026-03-22T00:00:00Z',
    etag: createHash('md5').update(newer).digest('hex'),
  }
  await until((s) => s.files[0]?.created_at === opts.files[0].created_at)
  release()
  await until(() => opts.refreshes === 2)
  assert.deepEqual(opts.links, [10, 10])
  assert.deepEqual(await readFile(join(root, 'board.bin')), newer)
  assert.deepEqual(await readdir(root), ['board.bin'])
})

test('closing mid-download keeps the old file and retries the incomplete revision on startup', async (t) => {
  const { send, service, start, opts, root, until } = await fixture(t)
  await writeFile(join(root, 'board.bin'), 'old')
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  const normal = opts.stream
  opts.stream = async function* (_, signal) {
    yield payload.subarray(0, 1)
    await wait(5000, undefined, { signal })
  }
  opts.files[0] = { ...item(10), created_at: '2026-03-22T00:00:00Z' }
  await until((s) => s.transfers[0]?.bytes === 1)
  service.close()
  assert.equal(await readFile(join(root, 'board.bin'), 'utf8'), 'old')
  opts.stream = normal
  opts.folder = await openFolder(root)
  const resumed = start()
  await until((s) => s.transfers[0]?.status === 'done', resumed.request)
  assert.deepEqual(opts.links, [10, 10])
  assert.deepEqual(await readFile(join(root, 'board.bin')), payload)
  assert.deepEqual(await readdir(root), ['board.bin'])
})

test('a failed download cannot roll back a higher ID with the same timestamp on restart', async (t) => {
  const { send, service, start, opts, root, until } = await fixture(t)
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  opts.files.unshift(item(12), { ...item(11), etag: 'a'.repeat(32) })
  await until((s) => s.transfers.some((x) => x.id === 12 && x.status === 'done'))
  assert.deepEqual(opts.links, [11, 12])
  service.close()
  const resumed = start()
  await until((s) => s.monitor?.lastCheck, resumed.request)
  await wait(60)
  assert.deepEqual(opts.links, [11, 12])
  assert.deepEqual(await readFile(join(root, 'board.bin')), payload)
})

test('Validator never resumes automatic overwrites into a different TFTP folder', async (t) => {
  const { send, opts, service, start, dir, until } = await fixture(t)
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  service.close()
  opts.files.unshift(item(11))
  opts.folder = await openFolder(dir)
  const restored = await start().request(state)
  assert.equal(restored.monitor, undefined)
  assert.ok(restored.error)
  assert.match(restored.error, /Папка TFTP/)
  assert.deepEqual(opts.links, [])
})

test('Validator notification preference is opt-in and scoped to the saved server', async (t) => {
  const { send, start } = await fixture(t)
  const enable = { action: 'notifications' as const, enabled: true }
  assert.equal((await send(login)).notifications, false)
  assert.ok((await send({ ...enable, enabled: 'true' } as unknown as ValidatorCommand)).error)
  assert.equal((await send(enable)).notifications, true)
  const restored = start().request
  assert.equal((await restored(state)).notifications, true)
  const changed = await restored({ ...login, origin: 'https://other.example.org' })
  assert.equal(changed.origin, 'https://other.example.org')
  assert.equal(changed.notifications, false)
  assert.equal((await restored(enable)).notifications, true)
  assert.equal((await restored({ action: 'forget' })).notifications, false)
  assert.equal((await start().request(state)).notifications, false)
})

test('Validator alerts only for published automatic imports and survives an OS notification failure', async (t) => {
  const { send, opts, until, start } = await fixture(t)
  const finished = (id: number, status = 'done') =>
    until((s) => s.transfers.some((x) => x.id === id && x.status === status))
  await send(login)
  await send({ action: 'monitor', filter })
  await until((s) => s.monitor?.lastCheck)
  assert.equal((await send({ action: 'notifications', enabled: true })).notifications, true)
  await send({ action: 'download', id: 10 })
  await finished(10)
  opts.files.unshift({ ...item(11), etag: 'a'.repeat(32) })
  await finished(11, 'error')
  assert.deepEqual(opts.notifications, [])
  opts.files.unshift(item(12))
  await finished(12)
  assert.deepEqual(opts.notifications, [{ name: 'board.bin', folder: opts.folder!.path, published: true }])
  opts.failNotification = true
  opts.files.unshift(item(13))
  await finished(13)
  assert.equal(opts.notifications.length, 2)
  assert.equal((await send({ action: 'notifications', enabled: false })).notifications, false)
  opts.files.unshift(item(14))
  await finished(14)
  assert.equal(opts.notifications.length, 2)
  assert.equal((await start().request(state)).notifications, false)
})

test('Validator cancels partial files on folder change, and can retry a failed or cancelled import', async (t) => {
  const { send, service, opts, until, root } = await fixture(t)
  await send(login)
  const original = opts.stream
  opts.stream = async function* (_, signal) {
    yield payload.subarray(0, 1)
    await wait(5000, undefined, { signal })
  }
  await send({ action: 'download', id: 10 })
  await until((s) => s.transfers[0]?.bytes === 1)
  assert.deepEqual((await opts.folder!.list()).files, [])
  opts.folder = undefined
  service.folderChanged()
  assert.equal((await send(state)).transfers[0].status, 'cancelled')
  assert.ok((await send({ action: 'monitor', filter })).error)
  assert.ok((await send({ action: 'download', id: 10 })).error)
  opts.stream = original
  opts.folder = await openFolder(root)
  service.folderChanged()
  await send({ action: 'retry', id: 10 })
  await until((s) => s.transfers[0]?.status === 'done')
  assert.deepEqual(await readdir(root), ['board.bin'])
})

test('Changing the TFTP folder cancels an import waiting for certificate approval', async (t) => {
  const { send, service, opts, until, root } = await fixture(t)
  opts.check = (_, host) => {
    if (host === storageOrigin) throw new CertificateRequired(host, fingerprint)
  }
  await send(login)
  await send({ action: 'download', id: 10 })
  const { certificate } = await until((s) => s.certificate)
  assert.ok(certificate)
  opts.folder = undefined
  service.folderChanged()
  const result = await send({ action: 'trust', ...certificate })
  assert.ok(result.error)
  assert.equal(result.certificate, undefined)
  assert.equal(result.transfers[0].status, 'cancelled')
  assert.deepEqual(await readdir(root), [])
})

test('Validator notices a newer upload on a later catalog page after restart', async () => {
  const rows = Array.from({ length: 460 }, (_, i) => item(460 - i, 'board-' + i + '.bin'))
  const source: Pick<ValidatorClient, 'list'> = {
    async list(_, page, limit) {
      return rows.slice(limit * (page - 1), limit * page)
    },
  }
  const poll = watchFiles(source, filter)
  const signal = new AbortController().signal
  assert.deepEqual(await poll(signal), [])
  let catalog: MonitorSettings['catalog']
  poll.checkpoint((data) => {
    catalog = data
  })
  assert.ok(catalog)
  assert.equal(catalog.length, rows.length)
  const resumed = watchFiles(source, filter, catalog)
  rows[421] = { ...rows[421], created_at: '2026-03-21T00:00:00Z' }
  assert.deepEqual(await resumed(signal), [])
  assert.deepEqual(await resumed(signal), [rows[421]])
  assert.deepEqual(await resumed(signal), [])
  const repeated = watchFiles(
    {
      async list() {
        return rows.slice(0, 100)
      },
    },
    filter,
  )
  await assert.rejects(repeated(signal), /повторил страницу/)
  repeated.checkpoint(() => assert.fail('an incomplete first scan must not be stored'))
})

test('Validator handles paged bursts, late approvals, lost connections and archival records revealed by deletion', async () => {
  let records = Array.from({ length: 200 }, (_, i) => item(200 - i)).filter((x) => x.id !== 124)
  let fail = false
  const poll = watchFiles(
    {
      async list(_, page, limit) {
        if (fail && page === 2) throw new Error('offline')
        return records.slice(limit * (page - 1), page * limit)
      },
    },
    filter,
  )
  const signal = new AbortController().signal
  assert.deepEqual(await poll(signal), [])
  assert.deepEqual(await poll(signal), [])
  records.splice(0, 8)
  assert.deepEqual(await poll(signal), [])
  records.splice(68, 0, item(124))
  assert.deepEqual(
    (await poll(signal)).map((f) => f.id),
    [124],
  )
  records.unshift(...Array.from({ length: 135 }, (_, n) => item(335 - n)))
  fail = true
  await assert.rejects(poll(signal), /offline/)
  fail = false
  const burst = await poll(signal)
  assert.equal(burst.length, 135)
  assert.equal(burst[0].id, 201)
  assert.equal(burst.at(-1)!.id, 335)
  assert.deepEqual(await poll(signal), [])
  records.splice(140, 0, item(198))
  assert.deepEqual(await poll(signal), [])
  const later = watchFiles(
    {
      async list(_, page, limit) {
        return records.slice(limit * (page - 1), limit * page)
      },
    },
    filter,
  )
  records = [item(100)]
  await later(signal)
  records = Array.from({ length: 105 }, (_, idx) => item(206 - idx))
  await later(signal)
  records.push(item(101))
  assert.deepEqual(
    (await later(signal)).map((f) => f.id),
    [101],
  )
  records.unshift(...Array.from({ length: 600 }, (_, idx) => item(806 - idx)))
  const newest = await later(signal)
  assert.equal(newest.length, 400)
  records.unshift(item(807))
  const rest = await later(signal)
  assert.equal(rest.length, 201)
  assert.equal(rest.at(-1)!.id, 807)
  assert.deepEqual(await later(signal), [])
})
