import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatProjects } from '../../src/codex/projects.ts'

const account = { email: 'qa@example.invalid', workspace: 'QA workspace' }
const row = { id: 'thread', title: 'Private question', updatedAt: 12345 }
function directory(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'sb-projects-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('project labels are private to the account and workspace, without automatic previews or account details', (t) => {
  const root = directory(t)
  const first = chatProjects(root, account)
  first.create('  Протокол  ')
  const [{ id, name }] = first.list
  assert.equal(name, 'Протокол')
  first.draft(id)
  const second = chatProjects(root, account)
  assert.equal(second.selected(), id)
  second.started(row.id)
  assert.equal(second.selected(), undefined)
  assert.deepEqual(second.decorate(row), { ...row, projectId: id })
  assert.equal(readdirSync(root).length, 1)
  const path = join(root, readdirSync(root)[0])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /Private question|qa@example|QA workspace/)
  assert.equal(chatProjects(root, account).selected(row.id), id)
  for (const other of [
    { ...account, email: 'other@example.invalid' },
    { ...account, workspace: 'Other' },
  ]) {
    const next = chatProjects(root, other)
    assert.deepEqual(next.list, [])
    assert.deepEqual(next.decorate(row), row)
  }
  chatProjects(root, {}).create('Temporary')
  assert.deepEqual(chatProjects(root, {}).list, [])
  assert.equal(readdirSync(root).length, 1)
})

test('a guest folder stays with a renamed Codex project in its own library and account', (t) => {
  const root = directory(t)
  const store = chatProjects(root, account)
  store.create('First')
  const [{ id }] = store.list
  const folder = { id: randomUUID(), path: '/home/user/Исходники проекта', git: false }
  const withPrivateId = { ...folder, rootId: 'private' }
  store.bind(id, withPrivateId)
  store.rename(id, 'Second')
  store.moveThread(row.id, id)
  const next = chatProjects(root, account)
  assert.deepEqual(next.list, [{ id, name: 'Second', vmFolder: folder }])
  assert.equal(next.selected(row.id), id)
  assert.deepEqual(chatProjects(root, { ...account, workspace: 'Other' }).list, [])
  assert.deepEqual(chatProjects(directory(t), account).list, [])
  assert.throws(() => next.bind(id, { ...folder, path: 'relative' }))
  assert.throws(() => next.bind(id, { ...folder, id: '/usr' }))
  assert.throws(() => next.bind('missing', folder))
  next.bind(id)
  assert.deepEqual(chatProjects(root, account).list, [{ id, name: 'Second' }])
  const file = join(root, readdirSync(root)[0])
  assert.doesNotMatch(readFileSync(file, 'utf8'), /Исходники|rootId/)
})

test('removing a group unassigns its chats and draft while keeping explicit titles and unrelated projects', (t) => {
  const root = directory(t)
  const store = chatProjects(root, account)
  store.create('First')
  store.create('Second')
  const [second, first] = store.list
  store.rename(first.id, 'Renamed')
  assert.equal(store.list[1].name, 'Renamed')
  store.moveThread(row.id, first.id)
  store.renameThread(row.id, ' My task ')
  store.moveThread('another', second.id)
  store.draft(first.id)
  store.remove(first.id)
  const restored = chatProjects(root, account)
  assert.deepEqual(restored.list, [second])
  assert.deepEqual(restored.decorate(row), { ...row, title: 'My task' })
  assert.equal(restored.selected('another'), second.id)
  assert.equal(restored.selected(), undefined)
  restored.moveThread('another')
  assert.equal(chatProjects(root, account).selected('another'), undefined)
})

test('reject invalid, duplicate, reserved and multiline labels and nonexistent groups before mutation', () => {
  const store = chatProjects()
  store.create('Гость')
  const [{ id }] = store.list
  for (const bad of [null, 8, '', '\n', 'x'.repeat(81), 'a\nb', 'a\u0000b', '  гость ', ' БЕЗ  проекта ']) {
    assert.throws(() => store.create(bad as string))
  }
  for (const bad of [false, null, '', '  ', 'a\tb', 'x'.repeat(141)]) {
    assert.throws(() => store.renameThread(row.id, bad as string))
  }
  assert.throws(() => store.rename(id, 'Без проекта'))
  assert.throws(() => store.rename('missing', 'renamed'))
  assert.throws(() => store.remove('missing'))
  assert.throws(() => store.moveThread(row.id, 'missing'))
  assert.throws(() => store.draft('missing'))
  assert.deepEqual(store.list, [{ id, name: 'Гость' }])
  assert.deepEqual(store.decorate(row), row)
})

test('ignore malformed local metadata, dangling assignments and unexpected fields', (t) => {
  const root = directory(t)
  chatProjects(root, account).create('Valid')
  const path = join(root, readdirSync(root)[0])
  writeFileSync(path, '{')
  assert.deepEqual(chatProjects(root, account).list, [])
  writeFileSync(
    path,
    JSON.stringify({
      projects: [
        null,
        { id: '/invalid', name: 'Unsafe' },
        { id: 'id', name: ' Kept ' },
        { id: 'bad', name: 'БЕЗ ПРОЕКТА' },
        { id: 'id', name: 'Repeated' },
      ],
      draftId: 'stale',
      threads: [{ id: row.id, projectId: 'stale', title: 'a\nb', preview: 'local preview' }],
    }),
  )
  const loaded = chatProjects(root, account)
  assert.deepEqual(loaded.list, [{ id: 'id', name: 'Kept' }])
  assert.equal(loaded.selected(), undefined)
  assert.deepEqual(loaded.decorate(row), row)
})
