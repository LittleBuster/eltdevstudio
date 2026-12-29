import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createErrorJournal } from '../../src/diagnostics/journal.ts'

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'studio-journal-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const dir = join(root, 'Logs')
  const opened: string[] = []
  const create = () => createErrorJournal(root, async path => {
    opened.push(path)
    return ''
  })
  return { root, dir, file: join(dir, 'exchange.jsonl'), create, opened }
}

const error = { source: 'mcp', operation: 'edit_file', message: 'Не удалось изменить файл.' } as const

test('journal persists a bounded diagnostic headline and opens only the application log directory', async t => {
  const { dir, file, create, opened } = fixture(t)
  const log = create()
  assert.deepEqual(log.read().entries, [])
  assert.equal(await log.openFolder(), '')
  assert.deepEqual(opened, [dir])
  log.record({ ...error, id: 'mcp-1', durationMs: 42, message: error.message + '\nprivate-code' })
  log.record({
    source: 'codex', operation: 'Команда', id: 'turn-2',
    message: 'Ошибка https://host/private-url Bearer private-token "api_key": "private-key"',
  })
  const { entries, truncated, warning } = create().read()
  assert.equal(warning, undefined)
  assert.equal(truncated, false)
  assert.deepEqual(entries.map(row => row.id), ['turn-2', 'mcp-1'])
  assert.deepEqual(entries[1], { ...error, id: 'mcp-1', durationMs: 42, at: entries[1].at })
  assert.match(entries[0].message, /^Ошибка/)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  }
})

test('only the redacted reason survives a JSON error response, even after a long echoed input', t => {
  const { file, create } = fixture(t)
  const log = create()
  const body = JSON.stringify({
    detail: { input: 'private-code'.repeat(500) },
    error: { message: 'Некорректный запрос\nprivate-details', param: 'private-input' },
  })
  log.record({
    ...error, source: 'codex',
    message: 'unexpected status 400 Bad Request: ' + body + ', url: https://host/private-url',
  })
  log.record({
    ...error, message: JSON.stringify({ message: 'Нет доступа. Bearer private-token', input: 'private-file' }),
  })
  log.record({ ...error, message: 'Ошибка команды\n{"message":"private-output"}' })
  assert.deepEqual(create().read().entries.map(e => e.message), [
    'Ошибка команды', 'Нет доступа. [скрыто]', 'Некорректный запрос',
  ])
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/)
})

test('incomplete or unsupported response bodies never become journal text', t => {
  const { file, create } = fixture(t)
  const log = create()
  const messages = [
    'HTTP 400: {"detail":{"input":"private-code"}',
    '{"error":{"detail":"private-input"}}',
    '{"message":{"input":"private-file"}}',
    JSON.stringify({ error: { message: 'Ошибка: {"input":"private-code"}' } }),
    '["private-input"]',
    '{"message":"private-code","detail":"' + 'a'.repeat(65536) + '"}',
  ]
  for (const message of messages) log.record({ ...error, message })
  const entries = create().read().entries
  assert.equal(entries.length, messages.length)
  for (const entry of entries) assert.match(entry.message, /без подробностей/)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/)
})

test('malformed lines and a torn final record do not hide subsequent failures', t => {
  const { file, create } = fixture(t)
  const log = create()
  log.record({ ...error, id: 'first' })
  fs.appendFileSync(file, '{"source":"unknown"}\n{"at":')
  log.record({ ...error, id: 'last' })
  const { entries, warning } = create().read()
  assert.deepEqual(entries.map(row => row.id), ['last', 'first'])
  assert.match(warning!, /пропущены/)
})

test('rotation bounds disk usage and the viewer reads the latest 500 records across files', t => {
  const { dir, create } = fixture(t)
  const log = create()
  const message = 'Причина ошибки. '.repeat(60)
  for (let i = 0; i < 2000; i++) log.record({ ...error, id: String(i), message })
  const files = fs.readdirSync(dir)
  assert.equal(files.length, 4)
  for (const file of files) assert.ok(fs.statSync(join(dir, file)).size <= 512 * 1024)
  const { entries, truncated, warning } = create().read()
  assert.equal(warning, undefined)
  assert.equal(truncated, true)
  assert.equal(entries.length, 500)
  assert.equal(entries[0].id, '1999')
  assert.equal(entries.at(-1)?.id, '1500')
  assert.ok(entries.every(entry => entry.message.length <= 600))
})

test('unavailable storage leaves new errors visible in memory, then resumes writing', async t => {
  const { dir, create, opened } = fixture(t)
  fs.writeFileSync(dir, 'unrelated file')
  const log = create()
  log.record({ ...error, id: 'memory' })
  assert.equal(log.read().entries[0].id, 'memory')
  assert.match(log.read().warning!, /не удалось сохранить/)
  assert.ok(await log.openFolder())
  assert.deepEqual(opened, [])
  assert.equal(fs.readFileSync(dir, 'utf8'), 'unrelated file')
  fs.unlinkSync(dir)
  log.record({ ...error, id: 'disk' })
  assert.equal(log.read().entries.length, 2)
  assert.deepEqual(create().read().entries.map(e => e.id), ['disk'])
})

test('a linked journal is neither followed nor overwritten', { skip: process.platform === 'win32' }, t => {
  const { root, dir, file, create } = fixture(t)
  const target = join(root, 'other')
  fs.mkdirSync(dir, { mode: 0o700 })
  fs.writeFileSync(target, 'private-content', { mode: 0o600 })
  fs.symlinkSync(target, file)
  const log = create()
  log.record(error)
  assert.equal(fs.readFileSync(target, 'utf8'), 'private-content')
  assert.equal(log.read().entries.length, 1)
  assert.doesNotMatch(JSON.stringify(log.read()), /private-content/)
  assert.match(create().read().warning!, /прочитать/)
})
