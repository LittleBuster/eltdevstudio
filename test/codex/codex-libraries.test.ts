import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { chatLibraries } from '../../src/codex/libraries.ts'
import { chatProjects } from '../../src/codex/projects.ts'
import { profile } from '../../src/codex/server.ts'

const account = { email: 'qa@example.invalid', workspace: 'QA' }
function setup(t: test.TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'sb512-lib-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'profile')
  const { config } = profile(root)
  const sessions = join(config, 'sessions')
  const a = join(temp, 'Тест А')
  const b = join(temp, 'Test B')
  mkdirSync(a)
  mkdirSync(b)
  const auth = join(config, 'auth.json')
  writeFileSync(auth, 'private-placeholder')
  const make = (choose?: string) => chatLibraries(root, async () => choose)
  return { make, sessions, auth, a, b, root }
}

function label(library: ReturnType<typeof chatLibraries>, id: string) {
  const projects = chatProjects(library.projectRoot, account)
  projects.create(id)
  projects.draft(projects.list[0].id)
  projects.started(id)
  library.preferences.write({ model: 'test', efforts: {}, threadId: id })
}

test('restart and A → B → A restore the selected library, labels, last thread and private index', async (t) => {
  const { make, sessions, auth, a, b, root } = setup(t)
  mkdirSync(sessions)
  const file = join(sessions, 'example.jsonl')
  writeFileSync(file, 'local')
  const first = make(a)
  first.open()
  assert.equal(first.state.custom, false)
  label(first, 'default')
  first.open(await first.pick(false))
  label(first, 'alpha')
  writeFileSync(file, 'external A')
  const cacheA = first.sqliteHome
  assert.ok(cacheA?.startsWith(root + sep))
  const next = make(b)
  next.open()
  assert.deepEqual(next.state, { path: a, custom: true })
  assert.equal(next.preferences.read().threadId, 'alpha')
  assert.equal(next.sqliteHome, cacheA)
  assert.equal(readFileSync(file, 'utf8'), 'external A')
  next.open(await next.pick(false))
  assert.notEqual(next.sqliteHome, cacheA)
  assert.equal(next.preferences.read().threadId, undefined)
  assert.deepEqual(chatProjects(next.projectRoot, account).list, [])
  assert.equal(existsSync(file), false)
  label(next, 'bravo')
  writeFileSync(file, 'external B')
  const again = make(join(a, 'Eltex Developer Studio Chats'))
  again.open()
  assert.equal(again.preferences.read().threadId, 'bravo')
  again.open(await again.pick(false))
  assert.equal(again.sqliteHome, cacheA)
  assert.equal(again.preferences.read().threadId, 'alpha')
  assert.equal(chatProjects(again.projectRoot, account).list[0].name, 'alpha')
  assert.equal(readFileSync(file, 'utf8'), 'external A')
  assert.equal(readFileSync(join(b, 'Eltex Developer Studio Chats', 'sessions', 'example.jsonl'), 'utf8'), 'external B')
  again.open(await again.pick(true))
  assert.ok(lstatSync(sessions).isDirectory())
  assert.equal(again.sqliteHome, undefined)
  assert.equal(again.preferences.read().threadId, 'default')
  assert.equal(readFileSync(file, 'utf8'), 'local')
  assert.equal(readFileSync(auth, 'utf8'), 'private-placeholder')
})

test('legacy library keeps its chats and cache on restart and alongside a renamed copy', async (t) => {
  const { make, sessions, a, root } = setup(t)
  const old = join(a, 'SpiceBridge512 Chats')
  const copy = join(a, 'Eltex Developer Studio Chats')
  const id = randomUUID()
  mkdirSync(join(old, 'sessions'), { recursive: true })
  writeFileSync(join(old, 'library.id'), id)
  writeFileSync(join(old, 'sessions', 'old.jsonl'), 'old')
  const first = make(a)
  first.open(await first.pick(false))
  assert.equal(first.projectRoot, old)
  assert.equal(existsSync(copy), false)
  const key = createHash('sha256')
    .update(JSON.stringify([a, id]))
    .digest('hex')
  assert.equal(first.sqliteHome, join(root, 'Chat', 'indexes', key))
  label(first, 'alpha')
  cpSync(old, copy, { recursive: true })
  const restart = make(copy)
  restart.open()
  assert.equal(restart.projectRoot, old)
  assert.equal(restart.preferences.read().threadId, 'alpha')
  assert.equal(readFileSync(join(sessions, 'old.jsonl'), 'utf8'), 'old')
  restart.open(await restart.pick(false))
  assert.equal(restart.projectRoot, copy)
  assert.notEqual(restart.sqliteHome, first.sqliteHome)
  const back = make(old)
  back.open(await back.pick(false))
  assert.equal(back.sqliteHome, first.sqliteHome)
  assert.equal(chatProjects(back.projectRoot, account).list[0].name, 'alpha')
})

test('missing volume presents recovery, never recreates it or loses the local history', async (t) => {
  const { make, sessions, a } = setup(t)
  mkdirSync(sessions)
  writeFileSync(join(sessions, 'old.jsonl'), 'old')
  const library = make(a)
  library.open(await library.pick(false))
  renameSync(a, a + '-disconnected')
  const restart = make()
  assert.throws(() => restart.open(), /недоступна/)
  assert.equal(restart.state.unavailable, true)
  assert.equal(restart.state.path, a)
  assert.equal(existsSync(a), false)
  assert.equal(await restart.pick(false), undefined)
  restart.open(await restart.pick(true))
  assert.equal(restart.state.custom, false)
  assert.equal(readFileSync(join(sessions, 'old.jsonl'), 'utf8'), 'old')
})

test('picker cancellation, invalid foreign data and symlinks do not alter the selected library', async (t) => {
  const { make, sessions, a, b } = setup(t)
  const library = make(a)
  library.open(await library.pick(false))
  const target = realpathSync(sessions)
  const cancel = make()
  cancel.open()
  assert.equal(await cancel.pick(false), undefined)
  const data = join(b, 'SpiceBridge512 Chats')
  mkdirSync(data)
  await assert.rejects(make(b).pick(false), /недоступна/)
  writeFileSync(join(data, 'library.id'), '12345678-1234-1234-1234-123456789012')
  symlinkSync(target, join(data, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(make(b).pick(false), /недоступна/)
  assert.equal(realpathSync(sessions), target)
})

test('a crash halfway through switching restores the parked sessions directory', (t) => {
  const { make, sessions } = setup(t)
  mkdirSync(sessions + '.spicebridge-local')
  writeFileSync(join(sessions + '.spicebridge-local', 'old.jsonl'), 'old')
  const library = make()
  library.open()
  assert.equal(library.state.custom, false)
  assert.equal(readFileSync(join(sessions, 'old.jsonl'), 'utf8'), 'old')
})
