import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openFolder } from '../../src/tftp/files.ts'
import { download } from '../../src/validator/download.ts'

const name = 'board.stk'
const payload = Buffer.from('new firmware')
const file = {
  user: 'lab',
  validator: 'MES',
  created_at: '2026-03-20T00:00:00Z',
  version: '1',
  comment: '',
  id: 21,
  filename: 'MES/' + name,
  size: payload.length,
  etag: createHash('md5').update(payload).digest('hex'),
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'eds-validator-overwrite-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const folder = await openFolder(dir)
  const path = join(dir, name)
  await writeFile(path, 'old')
  const controller = new AbortController()
  const run = (stream: () => AsyncIterable<Buffer>, replace = true) =>
    download({ download: async () => stream() }, folder, file, controller.signal, () => {}, replace)
  return { dir, folder, path, controller, run }
}

test('a monitored import publishes under the original TFTP name only after validation', async (t) => {
  const { dir, folder, path, run } = await fixture(t)
  await run(async function* () {
    yield payload.subarray(0, 3)
    assert.equal(await readFile(path, 'utf8'), 'old')
    assert.deepEqual(
      (await folder.list()).files.map((f) => f.name),
      [name],
    )
    yield payload.subarray(3)
  })
  assert.deepEqual(await readFile(path), payload)
  assert.deepEqual(await readdir(dir), [name])
  await assert.rejects(folder.open({ name, direction: 'write', signal: new AbortController().signal }, true), {
    code: 6,
  })
  await run(async function* () {
    yield payload
  }, false)
  assert.deepEqual(await readFile(join(dir, 'board-21.stk')), payload)
})

test('failed and cancelled monitored imports keep the previous firmware and remove temporary files', async (t) => {
  const { dir, path, controller, run } = await fixture(t)
  await assert.rejects(
    run(async function* () {
      yield payload.subarray(0, 2)
    }),
    /Размер/,
  )
  await assert.rejects(
    run(async function* () {
      yield Buffer.alloc(payload.length)
    }),
    /Контрольная сумма/,
  )
  await assert.rejects(
    run(async function* () {
      yield payload
      controller.abort()
    }),
    { name: 'AbortError' },
  )
  assert.equal(await readFile(path, 'utf8'), 'old')
  assert.deepEqual(await readdir(dir), [name])
})

test('a monitored import does not overwrite a concurrent local edit or follow links', async (t) => {
  const { dir, path, run } = await fixture(t)
  await assert.rejects(
    run(async function* () {
      yield payload
      await writeFile(path, 'local')
    }),
    /изменился/,
  )
  assert.equal(await readFile(path, 'utf8'), 'local')
  const other = join(dir, 'other.stk')
  await link(path, other)
  await assert.rejects(
    run(async function* () {
      yield payload
    }),
    { code: 2 },
  )
  await rm(path)
  if (process.platform === 'win32') await symlink(dir, path, 'junction')
  else await symlink(other, path)
  await assert.rejects(
    run(async function* () {
      yield payload
    }),
    { code: 2 },
  )
  assert.equal(await readFile(other, 'utf8'), 'local')
})
