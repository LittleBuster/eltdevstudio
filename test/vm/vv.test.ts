import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseVV, MAX_VV } from '../../src/vm/vv.ts'
const base = '[virt-viewer]\ntype=spice\nhost=vm.test\nport=5900\n'
test('connection file with a UTF-8 BOM, escaped values, mixed groups and Windows newlines', () => {
  const text = '\ufeff' + base + 'title=Разработка\npassword=abc=+\\s#1\\\\a\nfullscreen=1\n[ovirt]\nhost=unrelated\n'
  const { options, fullscreen, title } = parseVV(text.replaceAll('\n', '\r\n'))
  assert.equal(title, 'Разработка')
  assert.equal(options.host, 'vm.test')
  assert.equal(options.port, 5900)
  assert.equal(options.password, 'abc=+ #1\\a')
  assert.equal(options.clipboard, false)
  assert.equal(fullscreen, true)
})
test('oVirt TLS port, certificate, proxy, channel policy and disabled clipboard', () => {
  const text =
    base +
    'port=-1\ntls-port=5901\nsecure-channels=main;inputs;display;\ndisable-channels=record,usbredir\n' +
    'ca=-----BEGIN CERTIFICATE-----\\nAQID\\n-----END CERTIFICATE-----\\n\n' +
    'host-subject=O=Lab,CN=node.test\nproxy=http://proxy.test:3128\ndisable-copy-paste=true\n'
  const { options, clipboardAllowed } = parseVV(text)
  assert.equal(options.port, undefined)
  assert.equal(options.tlsPort, 5901)
  assert.equal(options.ca, '-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----')
  assert.deepEqual(options.secureChannels, ['main', 'inputs', 'display'])
  assert.deepEqual(options.disableChannels, ['record', 'usbredir'])
  assert.equal(options.hostSubject, 'O=Lab,CN=node.test')
  assert.equal(options.proxy, 'http://proxy.test:3128')
  assert.equal(clipboardAllowed, false)
})
test('file transfer policy is independent of text clipboard sharing', () => {
  assert.equal(parseVV(base + 'disable-copy-paste=1').options.disableFileTransfer, false)
  for (const policy of ['disable-file-transfer=1', 'disable-file-xfer=yes', 'enable-file-transfer=false']) {
    const { options, clipboardAllowed } = parseVV(base + policy)
    assert.equal(options.disableFileTransfer, true)
    assert.equal(clipboardAllowed, true)
  }
})
test('IPv6, missing title and optional fields', () => {
  const { title, options } = parseVV(base + 'host=[::1]\ncolor-depth=16')
  assert.equal(title, '::1')
  assert.equal(options.colorDepth, 16)
})
test('rejects invalid connections without disclosing ticket or proxy', () => {
  for (const s of [
    'port=65536',
    'port=123abc',
    'port=-1',
    'secure-channels=main',
    'ca=not-a-cert',
    'host=',
    'host=user@host',
    'type=vnc',
    'disable-channels=display',
    'proxy=file:///tmp/path',
    'host=x\0y',
  ]) {
    assert.throws(
      () => parseVV(base + 'password=cannot-appear\n' + s),
      (e) => e instanceof Error && !e.message.includes('cannot-appear'),
    )
  }
  assert.throws(() => parseVV('type=spice\nhost=s\nport=5900'))
  assert.throws(() => parseVV(base + ' '.repeat(MAX_VV)))
})
