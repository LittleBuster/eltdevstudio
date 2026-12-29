import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { NotesCommand, NotesResult } from '../../src/notes/api.ts'
import { createNotes } from '../../src/notes/service.ts'

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'eds-notes-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(dir, 'Заметки')
  const other = join(dir, 'Архив')
  await Promise.all([mkdir(root), mkdir(other)])
  const trashed: string[] = []
  const options = {
    settings: join(dir, 'notes.json'),
    choose: async () => root,
    async trash(file: string) {
      await rename(file, join(dir, 'trash-' + trashed.length))
      trashed.push(file)
    },
  }
  const { request } = createNotes(options)
  const run = (action: NotesCommand['action'], fields: object = {}) =>
    request({ root, action, ...fields } as NotesCommand)
  return {
    root,
    other,
    options,
    request,
    run,
    trashed,
    reopen: () => createNotes(options).request({ action: 'state' }),
  }
}

const paths = (result: NotesResult) => result.library!.entries.map((e) => e.path).sort()

test('Notes restores the selected tree and refreshes it without copying data', async (t) => {
  const { root, run, options, reopen } = await fixture(t)
  await mkdir(join(root, 'Платы'))
  await writeFile(join(root, 'Платы/RS232.TXT'), 'Порт 1')
  await writeFile(join(root, 'Работа.md'), '# Проверка')
  await writeFile(join(root, 'firmware.bin'), 'other data')
  assert.deepEqual(await run('state'), {})
  const first = await run('choose')
  assert.deepEqual(paths(first), ['Платы', 'Платы/RS232.TXT', 'Работа.md'])
  assert.equal(first.library?.root, root)
  assert.deepEqual((await reopen()).library, first.library)
  assert.equal((await run('read', { path: 'Платы/RS232.TXT' })).document?.text, 'Порт 1')
  await writeFile(join(root, 'Second.txt'), 'hello')
  assert.ok(paths(await run('state')).includes('Second.txt'))
  assert.deepEqual(await readdir(join(root, 'Платы')), ['RS232.TXT'])
  assert.ok(!(await readFile(options.settings, 'utf8')).includes('Порт 1'))
  assert.equal(await readFile(join(root, 'Работа.md'), 'utf8'), '# Проверка')
})

test('Notes serializes folder changes with edits and keeps the previous folder on failure', async (t) => {
  const { root, other, options, reopen } = await fixture(t)
  await writeFile(join(root, 'log.md'), 'same')
  await writeFile(join(other, 'log.md'), 'same')
  const selections = [root, undefined, join(other, 'missing'), other]
  const { request } = createNotes({ ...options, choose: async () => selections.shift() })
  const choose = () => request({ action: 'choose' })
  await choose()
  assert.deepEqual(await choose(), {})
  await assert.rejects(choose())
  assert.equal((await reopen()).library?.root, root)
  const { document } = await request({ action: 'read', root, path: 'log.md' })
  assert.ok(document)
  const change = choose()
  const stale = request({ action: 'save', root, ...document, text: 'wrong folder' })
  assert.equal((await change).library?.root, other)
  await assert.rejects(stale)
  assert.equal((await reopen()).library?.root, other)
  for (const dir of [root, other]) assert.equal(await readFile(join(dir, 'log.md'), 'utf8'), 'same')
})

test('Notes creates nested groups, moves notes and trashes only notes or empty groups', async (t) => {
  const { root, run, trashed } = await fixture(t)
  await run('choose')
  const create = (kind: string, parent: string, name: string) => run('create', { parent, kind, name })
  await create('folder', '', 'Платы')
  await create('folder', 'Платы', 'Порты')
  const { path } = await create('note', 'Платы/Порты', 'USB')
  assert.equal(path, 'Платы/Порты/USB.md')
  const { document } = await run('read', { path })
  await run('save', { ...document, text: '# UART\n\n115200 8N1' })
  const renamed = await run('rename', { path: 'Платы', name: 'Проект' })
  assert.deepEqual(paths(renamed), ['Проект', 'Проект/Порты', 'Проект/Порты/USB.md'])
  await assert.rejects(run('remove', { path: 'Проект/Порты' }), /пустую/)
  const moved = await run('move', { path: 'Проект/Порты/USB.md', parent: '' })
  assert.equal(moved.path, 'USB.md')
  const note = await run('rename', { path: 'USB.md', name: 'Лог' })
  assert.equal(note.path, 'Лог.md')
  assert.equal(await readFile(join(root, 'Лог.md'), 'utf8'), '# UART\n\n115200 8N1')
  await run('remove', { path: 'Лог.md' })
  await run('remove', { path: 'Проект/Порты' })
  assert.deepEqual(trashed, [join(root, 'Лог.md'), join(root, 'Проект/Порты')])
})

test('Notes rejects stale revisions, including overlapping saves, without losing external edits', async (t) => {
  const { root, run } = await fixture(t)
  await writeFile(join(root, 'Plan.txt'), 'before')
  await run('choose')
  const { document } = await run('read', { path: 'Plan.txt' })
  assert.ok(document)
  const first = run('save', { ...document, text: 'first' })
  const second = run('save', { ...document, text: 'second' })
  const updated = (await first).document
  await assert.rejects(second, /изменилась на диске/)
  assert.ok(updated)
  assert.notEqual(updated.version, document.version)
  await writeFile(join(root, 'Plan.txt'), 'external')
  await assert.rejects(run('save', { ...updated, text: 'overwrite' }), /изменилась на диске/)
  const renamed = await run('rename', { path: 'Plan.txt', name: 'Итог' })
  assert.equal(renamed.path, 'Итог.txt')
  assert.deepEqual(await readdir(root), ['Итог.txt'])
  assert.equal(await readFile(join(root, 'Итог.txt'), 'utf8'), 'external')
})

test('Notes preserves existing BOM and CRLF, and saves a Unicode copy with its own text', async (t) => {
  const { root, run } = await fixture(t)
  const name = process.platform === 'win32' ? 'Check.md' : 'To do: reboot?.md'
  await writeFile(join(root, name), '\ufeffПервая\r\nВторая\r\n')
  await run('choose')
  const { document } = await run('read', { path: name })
  assert.ok(document)
  assert.equal(document.text, 'Первая\nВторая\n')
  const text = document.text + 'Третья\n'
  const updated = await run('save', { ...document, text })
  assert.equal(await readFile(join(root, name), 'utf8'), '\ufeffПервая\r\nВторая\r\nТретья\r\n')
  assert.deepEqual((await run('read', { path: name })).document, updated.document)
  const copy = { kind: 'note', parent: '', name: 'Мой отчёт', text }
  const created = await run('create', copy)
  assert.ok(created.path)
  assert.ok(paths(created).includes(created.path))
  assert.equal(created.path.normalize(), 'Мой отчёт.md')
  assert.equal(await readFile(join(root, created.path), 'utf8'), text)
  const renamed = await run('rename', { path: created.path, name: 'Ещё один отчёт' })
  assert.ok(renamed.path)
  assert.ok(paths(renamed).includes(renamed.path))
  assert.equal(renamed.path.normalize(), 'Ещё один отчёт.md')
  await assert.rejects(run('create', { ...copy, text: null }))
  await assert.rejects(run('create', { ...copy, text: 'я'.repeat(4 * 1024 * 1024 + 1) }), /8 МиБ/)
})

test('Notes refuses invalid names, binary text, collisions and renaming trees with unrelated files', async (t) => {
  const { root, run } = await fixture(t)
  await mkdir(join(root, 'group'))
  await writeFile(join(root, 'group/plan.md'), 'keep')
  await writeFile(join(root, 'group/data.dat'), 'other')
  await writeFile(join(root, 'plan.md'), 'first')
  await writeFile(join(root, 'bytes.txt'), Buffer.from([255]))
  await run('choose')
  for (const name of ['', '..', 'a/b', '..\\outside', '.hidden', 'LPT1.txt', 'x:y', 'a\0']) {
    await assert.rejects(run('create', { kind: 'note', parent: '', name }))
  }
  await assert.rejects(run('read', { path: '../notes.json' }))
  await assert.rejects(run('create', { kind: 'note', parent: '..', name: 'Escape' }))
  await assert.rejects(run('read', { path: 'bytes.txt' }), /UTF-8/)
  await assert.rejects(run('create', { kind: 'note', parent: '', name: 'plan' }), /занято/)
  await assert.rejects(run('move', { path: 'plan.md', parent: 'group' }), /занято/)
  await assert.rejects(run('rename', { path: 'group', name: 'new' }), /другие файлы/)
  assert.equal(await readFile(join(root, 'group/plan.md'), 'utf8'), 'keep')
  assert.equal(await readFile(join(root, 'plan.md'), 'utf8'), 'first')
})

test('Notes rejects hidden entries and replaced or linked folders', async (t) => {
  const { root, other, run } = await fixture(t)
  await mkdir(join(root, 'group'))
  await writeFile(join(root, 'group/test.md'), 'original')
  await writeFile(join(other, 'test.md'), 'private')
  await writeFile(join(root, '.hidden.md'), 'hidden')
  await symlink(other, join(root, 'alias'), 'junction')
  await link(join(other, 'test.md'), join(root, 'linked.md'))
  assert.deepEqual(paths(await run('choose')), ['group', 'group/test.md'])
  await rm(join(root, 'linked.md'))
  const { document } = await run('read', { path: 'group/test.md' })
  await rename(join(root, 'group'), join(root, 'original'))
  await symlink(other, join(root, 'group'), 'junction')
  await assert.rejects(run('read', { path: 'group/test.md' }))
  await assert.rejects(run('save', { ...document, text: 'danger' }))
  await assert.rejects(run('remove', { path: 'group/test.md' }))
  await assert.rejects(run('create', { parent: 'group', kind: 'note', name: 'danger' }))
  assert.deepEqual(await readdir(other), ['test.md'])
  assert.equal(await readFile(join(other, 'test.md'), 'utf8'), 'private')
})
