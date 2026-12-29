import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { copyNodeNotices } from '../../scripts/packaging/package-notices.ts'

test('packaged notices include mail, nested dependencies and the vendored punycode license', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eds-notices-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  copyNodeNotices(dir)
  const notice = (name: string) => readFileSync(join(dir, name + '.txt'), 'utf8')
  const check = (name: string, file: string, parent = import.meta.url) => {
    const manifest = findPackageJSON(name, parent)
    assert.ok(manifest)
    assert.equal(notice(name.replace('/', '-')), readFileSync(join(dirname(manifest), file), 'utf8'))
    return manifest
  }
  check('nodemailer', 'LICENSE')
  check('postal-mime', 'LICENSE.txt')
  const imap = check('imapflow', 'LICENSE.txt')
  check('@zone-eu/mailsplit', 'LICENSE.MIT', imap)
  check('safer-buffer', 'LICENSE', check('iconv-lite', 'LICENSE', imap))
  check('debug', 'LICENSE', import.meta.resolve('@serialport/bindings-cpp'))
  assert.match(notice('nodemailer-punycode'), /Copyright Mathias Bynens[\s\S]*THE SOFTWARE IS PROVIDED/)
})
