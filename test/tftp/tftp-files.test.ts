import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openFolder } from '../../src/tftp/files.ts'
const windows = process.platform === 'win32'

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), 'sb512-tftp-files-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const path = join(tmp, 'shared')
  await mkdir(path)
  const folder = await openFolder(path)
  const upload = async (name: string, size?: number, signal = new AbortController().signal) => {
    const file = await folder.open({ name, direction: 'write', size, signal }, true)
    assert.ok(file.write)
    return { ...file, write: file.write }
  }
  const download = async (name: string) => {
    const file = await folder.open({ name, direction: 'read', signal: new AbortController().signal }, false)
    assert.ok(file.read)
    return { ...file, read: file.read }
  }
  return { tmp, path, folder, upload, download }
}

test('TFTP listing and direct reads share name and file type restrictions', async (t) => {
  const { tmp, path, folder, download } = await fixture(t)
  const outside = join(tmp, 'outside.txt')
  await writeFile(outside, 'private')
  await link(outside, join(path, 'hardlink'))
  await symlink(windows ? tmp : outside, join(path, 'symlink'), windows ? 'junction' : 'file')
  await mkdir(join(path, 'directory'))
  const hidden = ['.secret', 'app.ASAR', 'line\nbreak', '\u200b.hidden', 'a\\b']
  for (const name of [...hidden, 'file10', 'file2']) {
    if (!windows || !/[\n\\]/.test(name)) await writeFile(join(path, name), 'hello')
  }
  const { files, truncated } = await folder.list()
  assert.equal(truncated, false)
  assert.deepEqual(
    files.map((item) => item.name),
    ['file2', 'file10'],
  )
  assert.ok(files.every((item) => item.size === 5 && item.modified > 0))
  for (const name of [...hidden, 'hardlink', 'symlink', 'directory', '../outside.txt', '/etc/hosts']) {
    await assert.rejects(download(name), { code: 2 })
  }
  await assert.rejects(
    download('missing'),
    (e) => e instanceof Error && 'code' in e && e.code === 1 && !e.message.includes(path),
  )
})

test('TFTP rejects Win32 devices, streams, alternate paths and disguised archives in both directions', async (t) => {
  const { upload, download, path } = await fixture(t)
  for (const name of [
    'NUL.bin',
    'con',
    'CoNIN$',
    'LPT¹.txt',
    'aux .cfg',
    'COM1',
    'prn.',
    'Lpt9',
    'CONOUT$.bin',
    'app.asar ',
    'app.ASAR.',
    'a:b.bin',
    'C:\\private',
    '\\\\host\\share',
    'a*',
    'f?',
    'a|b',
  ]) {
    await assert.rejects(upload(name), { code: 2 })
    await assert.rejects(download(name), { code: 2 })
  }
  assert.deepEqual(await readdir(path), [])
  if (windows) {
    for (const dir of ['C:\\', '\\\\host\\share', '\\\\?\\C:\\', 'C:\\tmp\\..\\Windows', 'C:\\app.asar.\\files'])
      await assert.rejects(openFolder(dir), { code: 2 })
  }
})

test('TFTP pins the real directory and rejects a replacement or virtual archive', async (t) => {
  const { tmp, path, folder, upload, download } = await fixture(t)
  await symlink(path, join(tmp, 'alias'), windows ? 'junction' : 'dir')
  await assert.rejects(openFolder(join(tmp, 'alias') + '/'), { code: 2 })
  await mkdir(join(tmp, 'app.asar', 'data'), { recursive: true })
  await assert.rejects(openFolder(join(tmp, 'app.asar', 'data')), { code: 2 })
  await rename(path, join(tmp, 'original'))
  await mkdir(path)
  await writeFile(join(path, 'new'), 'private')
  await assert.rejects(folder.list(), { code: 2 })
  await assert.rejects(download('new'), { code: 2 })
  await assert.rejects(upload('new2'), { code: 2 })
})

test('TFTP never overwrites a file created while an upload was in progress', async (t) => {
  const { path, folder, upload } = await fixture(t)
  const file = await upload('Документ.bin')
  await file.write(Buffer.from('remote'))
  assert.deepEqual((await folder.list()).files, [])
  await assert.rejects(upload('документ.BIN'), { code: 6 })
  const target = join(path, 'Документ.bin')
  await writeFile(target, 'local')
  await assert.rejects(file.finish(), { code: 6 })
  assert.equal(await readFile(target, 'utf8'), 'local')
  assert.equal((await readdir(path)).length, 1)
})

test('TFTP cleans up interrupted and short uploads and accepts an empty file', async (t) => {
  const { path, upload, download } = await fixture(t)
  const controller = new AbortController()
  const active = await upload('upload', undefined, controller.signal)
  await active.write(Buffer.from('incomplete'))
  controller.abort()
  await active.discard()
  await assert.rejects(active.finish(), { code: 0 })
  const short = await upload('upload', 10)
  await short.write(Buffer.from('short'))
  await assert.rejects(short.finish(), { code: 0 })
  await assert.rejects(upload('huge', 2 ** 32 + 1), { code: 3 })
  assert.deepEqual(await readdir(path), [])
  const empty = await upload('upload', 0)
  await empty.write(Buffer.alloc(0))
  await empty.finish()
  assert.deepEqual(await readdir(path), ['upload'])
  const received = await download('upload')
  assert.equal(received.size, 0)
  assert.equal((await received.read(512)).length, 0)
  await received.finish()
})
