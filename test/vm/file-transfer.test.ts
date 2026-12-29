import type { FileTransfer } from '../../src/shared/ipc.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileTransfers } from '../../src/vm/file-transfer.ts'

function channel() {
  return {
    messages: [] as unknown[],
    postMessage(data: unknown) {
      this.messages.push(data)
    },
  }
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'sb512-files-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'Проект 512.bin')
  await writeFile(path, new Uint8Array([0, 1, 2, 255]))
  const notices: (FileTransfer & { sessionId: string })[] = [],
    problems: string[] = []
  const vm = { a: channel(), b: channel(), active: 'a', choose: async (): Promise<string | undefined> => path }
  const files = createFileTransfers({
    current: (id) => (id === vm.active && (id === 'a' || id === 'b') ? vm[id] : undefined),
    choose: () => vm.choose(),
    notify: (sessionId, transfer) => notices.push({ sessionId, ...transfer }),
    problem: (text) => problems.push(text),
  })
  return { dir, path, notices, problems, vm, files }
}

test('only the picker chooses the path and the renderer sees just the basename and byte counts', async (t) => {
  const { dir, path, notices, vm, files } = await fixture(t)
  await Reflect.apply(files.send, files, ['a', '/another/path'])
  await files.send('a')
  const { id } = notices[0]
  assert.deepEqual(vm.a.messages, [{ kind: 'send-file', path, id }])
  assert.deepEqual(notices, [{ id, sessionId: 'a', phase: 'sending', name: 'Проект 512.bin', sent: 0, total: 4 }])
  vm.active = 'b'
  files.progress(vm.b, { id, phase: 'sent', sent: 4, total: 4 })
  files.progress(vm.a, { id: 'expired', phase: 'sent', sent: 4, total: 4 })
  assert.equal(notices.length, 1)
  const extra = { id, phase: 'sending', sent: 4, total: 4, path } as const
  files.progress(vm.a, extra)
  assert.equal(files.busy, true, '100% sent is not a receipt')
  assert.equal(notices.at(-1)!.sent, 4)
  files.progress(vm.a, { id, phase: 'sent', sent: 4, total: 4 })
  assert.equal(files.busy, false)
  assert.equal(notices.at(-1)!.sessionId, 'a')
  assert.equal(notices.at(-1)!.phase, 'sent')
  assert.ok(!JSON.stringify(notices).includes(dir))
  assert.deepEqual(vm.b.messages, [])
})

test('cancellation, aliases, folders, unavailable files and inactive tabs cannot initiate a transfer', async (t) => {
  const { dir, path, notices, problems, vm, files } = await fixture(t)
  await files.send('b')
  const link = join(dir, 'link')
  await symlink(path, link)
  for (const value of [undefined, link, dir, join(dir, 'missing'), 'relative']) {
    vm.choose = async () => value
    await files.send('a')
    assert.equal(files.busy, false)
  }
  assert.equal(problems.length, 5)
  assert.ok(!JSON.stringify(problems).includes(dir))
  assert.deepEqual(vm.a.messages, [])
  assert.deepEqual(vm.b.messages, [])
  assert.deepEqual(notices, [])
})

test('changing tabs, reconnecting or losing the guest agent invalidates an open picker', async (t) => {
  for (const reason of ['tab', 'reconnect', 'agent']) {
    const { vm, files, path, problems } = await fixture(t)
    const old = vm.a
    const dialog = Promise.withResolvers<string>()
    vm.choose = () => dialog.promise
    const pending = files.send('a')
    assert.equal(files.busy, true)
    if (reason === 'tab') vm.active = 'b'
    if (reason === 'reconnect') vm.a = channel()
    if (reason === 'agent') files.lost(vm.a)
    dialog.resolve(path)
    await pending
    assert.deepEqual(old.messages, [])
    assert.deepEqual(vm.a.messages, [])
    assert.deepEqual(vm.b.messages, [])
    assert.equal(files.busy, false)
    assert.match(problems[0], /не отправлен/)
  }
})

test('cancel is scoped to one file and connection, and disconnect cleans up unfinished jobs', async (t) => {
  const { vm, files, notices } = await fixture(t)
  await files.send('a')
  const { id } = notices.at(-1)!
  vm.active = 'b'
  await files.send('b')
  const secondId = notices.at(-1)!.id
  files.cancel('b', id)
  files.cancel('a', id)
  assert.equal(vm.b.messages.length, 1)
  assert.equal(vm.a.messages.length, 1)
  vm.active = 'a'
  files.cancel('a', id)
  files.cancel('a', id)
  files.progress(vm.a, { id, phase: 'sending', sent: 2, total: 4 })
  assert.equal(notices.at(-1)!.phase, 'cancelling')
  assert.deepEqual(vm.a.messages.slice(1), [{ kind: 'cancel-file', id }])
  files.progress(vm.a, { id, phase: 'cancelled', sent: 2, total: 4 })
  assert.equal(notices.at(-1)!.phase, 'cancelled')
  assert.equal(files.busy, true)
  files.lost(vm.b)
  files.progress(vm.b, { id: secondId, phase: 'sent', sent: 4, total: 4 })
  assert.equal(notices.at(-1)!.phase, 'error')
  assert.equal(notices.at(-1)!.sessionId, 'b')
  assert.equal(files.busy, false)
})
