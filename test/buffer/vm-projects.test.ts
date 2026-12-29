import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { vmProjects } from '../../src/buffer/vm-projects.ts'

const a = { id: randomUUID(), path: '/home/dev/a', git: false }
const b = { id: randomUUID(), path: '/home/dev/b', git: true }
const c = { id: randomUUID(), path: '/home/dev/c', git: false }
function fixture() {
  type Fixture = import('../../src/buffer/core/types.ts').SessionClient & {
    catalog: import('../../src/codex/api.ts').VmFolders
  }
  let session: Fixture | undefined
  const calls: string[] = []
  const channel = {
    current: () => session,
    unavailable: (): string | undefined => undefined,
    busy: () => false,
    read: async (client: Fixture) => client.catalog,
    async switchTo(_: unknown, id: string) {
      calls.push(id)
      session = undefined
    },
    notify: () => queueMicrotask(() => link.refresh()),
  }
  const link = vmProjects(channel)
  function connect(folder: typeof a, folders = [a, b, c]) {
    session = { catalog: { active: folder.id, folders } } as Fixture
    link.refresh()
  }
  return { link, channel, connect, calls }
}

test('no file operation is unblocked by a switch receipt before confirmation on a fresh session', async () => {
  const { link, connect, calls } = fixture()
  link.select(b)
  assert.equal(link.state?.status, 'waiting')
  connect(a)
  let ran = false
  const first = link.waitReady(AbortSignal.timeout(2000)).then(() => {
    ran = true
  })
  await tick()
  assert.deepEqual(calls, [b.id])
  assert.equal(ran, false)
  assert.equal(link.state?.status, 'waiting')
  connect(b)
  await first
  assert.ok(ran)
  assert.equal(link.state?.status, 'ready')
  link.select(b)
  await tick()
  assert.deepEqual(calls, [b.id])
  connect(a)
  await tick()
  connect(a)
  await tick()
  assert.equal(link.state?.status, 'error')
  assert.deepEqual(calls, [b.id, b.id], 'do not loop when the guest ignores a change')
})

test('coalesce rapid project changes, reject stale calls and drop old VM choices', async () => {
  const { link, channel, connect, calls } = fixture()
  const pending = Promise.withResolvers<import('../../src/codex/api.ts').VmFolders>()
  connect(a)
  await link.list()
  assert.deepEqual(link.resolve(a.id), a)
  channel.read = () => pending.promise
  connect(a)
  assert.throws(() => link.resolve(a.id), /Обновите/)
  link.select(b)
  const wait = assert.rejects(link.waitReady(AbortSignal.timeout(2000)), /другой проект/)
  link.select(c)
  pending.resolve({ active: a.id, folders: [a, b, c] })
  await wait
  assert.deepEqual(calls, [c.id])
  assert.equal(link.state?.status, 'waiting')
})

test('a same-named folder on a different VM never grants access and a busy channel is left alone', async () => {
  const { link, channel, connect, calls } = fixture()
  channel.busy = () => true
  connect(a, [a, { ...b, id: randomUUID() }])
  link.select(b)
  await tick()
  assert.equal(link.state?.status, 'switching')
  const abort = new AbortController()
  const waiting = link.waitReady(abort.signal)
  abort.abort()
  await assert.rejects(waiting, /abort/i)
  channel.busy = () => false
  link.refresh()
  await tick()
  assert.equal(link.state?.status, 'error')
  connect(b, [a, { ...b, path: a.path }])
  await tick()
  assert.equal(link.state?.status, 'error')
  assert.deepEqual(calls, [])
  connect(b)
  await tick()
  assert.equal(link.state?.status, 'ready')
  channel.unavailable = () => 'Другой клиент'
  await assert.rejects(link.list(), /Другой клиент/)
  assert.equal(link.state?.status, 'error')
  link.select(undefined)
  assert.equal(link.state, undefined)
})
