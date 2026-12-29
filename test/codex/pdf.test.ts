import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { existsSync } from 'node:fs'
import { buildPdfReader } from '../../scripts/compilation/build-pdf.ts'
import { parseScreen } from '../../src/buffer/screen.ts'
import { pdfPage, pdfText } from '../../src/codex/pdf.ts'
import { fixture } from './pdf-fixture.ts'

const skip = process.platform === 'win32' && !existsSync('build/pdfinfo.exe')
before(() => {
  if (process.platform === 'darwin') buildPdfReader()
})

test('PDF text preserves page boundaries and blank entries for graphics', { skip }, async () => {
  const pages = await pdfText(fixture())
  assert.equal(pages.length, 2)
  assert.equal(pages[0].trim(), 'Packet "ACK" 0x7F')
  assert.equal(pages[1], '')
})

test('PDF images are bounded, one-based and honor native page rotation', { skip }, async () => {
  const pdf = fixture()
  for (const [page, width, height] of [
    [1, 2000, 1000],
    [2, 1000, 2000],
  ]) {
    const { mimeType, data } = parseScreen(await pdfPage(pdf, page))
    assert.equal(mimeType, 'image/jpeg')
    const jpg = Buffer.from(data, 'base64')
    const start = jpg.indexOf(Buffer.from([0xff, 0xc0]))
    assert.ok(start >= 0)
    assert.equal(jpg.readUInt16BE(start + 5), height)
    assert.equal(jpg.readUInt16BE(start + 7), width)
  }
  await assert.rejects(pdfPage(pdf, 3), /страницы/)
})

test('invalid PDF bytes fail without disclosing their contents', { skip }, async () => {
  await assert.rejects(pdfText(Buffer.from('%PDF-1.5\nprivate')), {
    message: 'Не удалось прочитать PDF. Проверьте, что файл не повреждён.',
  })
})

test('reject invalid page and size before calling a PDF helper', async () => {
  for (const page of [0, -1, 1.5, '2', NaN, 2001]) await assert.rejects(pdfPage(fixture(), page as number), /страницы/)
  await assert.rejects(pdfText(new Uint8Array(32 * 1024 * 1024 + 1)), /32 МиБ/)
  await assert.rejects(pdfText(new Uint8Array()), /повреждён/)
})
