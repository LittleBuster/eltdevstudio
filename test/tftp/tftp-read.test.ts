import assert from 'node:assert/strict'
import { mkdtemp, open, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openFolder, type TftpFile } from '../../src/tftp/files.ts'

async function fixture(t: TestContext, size: number) {
  const dir = await mkdtemp(join(tmpdir(), 'eds-tftp-read-'))
  const name = 'firmware.stk'
  const path = join(dir, name)
  const controller = new AbortController()
  let file: TftpFile | undefined
  t.after(async () => {
    await file?.discard()
    await rm(dir, { recursive: true, force: true })
  })
  const source = Buffer.alloc(size)
  for (let i = 0; i < size; i++) source[i] = i % 251
  await writeFile(path, source)
  const folder = await openFolder(dir)
  file = await folder.open({ name, direction: 'read', signal: controller.signal }, false)
  assert.ok(file.read)
  return { file: { ...file, read: file.read }, source, path, controller }
}

test('TFTP batches disk reads, fills blocks across short reads and ends an exact multiple with an empty block', async (t) => {
  const { file, source, path } = await fixture(t, 3 * 65536)
  const probe = await open(path, 'r')
  const prototype = Object.getPrototypeOf(probe)
  await probe.close()
  const read = prototype.read
  const calls = t.mock.method(
    prototype,
    'read',
    function (this: typeof probe, buffer: Buffer, start: number, length: number, position: number) {
      assert.ok(length <= 65536)
      return read.call(this, buffer, start, Math.min(8000, length), position)
    },
  )
  const chunks: Buffer[] = []
  for (let n = 0; n < source.length; n += 512) {
    const chunk = await file.read(512)
    assert.equal(chunk.length, 512)
    chunks.push(chunk)
  }
  assert.equal((await file.read(512)).length, 0)
  assert.deepEqual(Buffer.concat(chunks), source)
  assert.ok(calls.mock.callCount() < chunks.length / 2)
  await file.finish()
})

test('TFTP keeps the exact position across a change in requested block length and a short tail', async (t) => {
  const { file, source } = await fixture(t, 145800)
  let position = 0
  for (const length of [512, 65464, 1468, 512, 65464, 65464]) {
    const part = await file.read(length)
    assert.deepEqual(part, source.subarray(position, position + length))
    position += part.length
  }
  assert.equal(position, source.length)
  await file.finish()
})

test('TFTP checks cancellation before serving a cached block', async (t) => {
  const { file, controller } = await fixture(t, 4096)
  await file.read(512)
  controller.abort()
  await assert.rejects(file.read(512), { code: 0 })
})

test('TFTP rejects a cached final block if the source was truncated', async (t) => {
  const { file, path } = await fixture(t, 950)
  await file.read(512)
  await truncate(path, 512)
  await assert.rejects(file.read(512), { code: 0 })
})
