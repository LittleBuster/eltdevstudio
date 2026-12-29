import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { OvirtProfiles } from '../../src/ovirt/profiles.ts'

const draft = {
  address: 'https://PORTAL.example:443/ovirt-engine/web-ui/?locale=en_US',
  name: '',
  username: ' dev@domain ',
  password: '  тест+&=%  ',
  remember: true,
}

// Two bundled public certificates stand in for self-signed servers. No network
// or system Keychain access is needed to exercise persistence and pin changes.
const [approved, replacement] = rootCertificates.slice(0, 2).map((pem) => {
  const cert = new X509Certificate(pem)
  return { fingerprint: cert.fingerprint256, leaf: cert.toString(), ca: cert.toString() }
})

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sb512-ovirt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'profiles.json')
  // Opaque handles in a local map. Tests never touch the user's Keychain.
  const values = new Map<string, string>()
  const vault = {
    reads: 0,
    rotate: false,
    async isAsyncEncryptionAvailable() {
      return true
    },
    async encryptStringAsync(s: string) {
      const handle = randomUUID()
      values.set(handle, s)
      return Buffer.from(handle)
    },
    async decryptStringAsync(bytes: Buffer) {
      this.reads++
      return { result: values.get(bytes.toString())!, shouldReEncrypt: this.rotate }
    },
  }
  const load = () => new OvirtProfiles(file, vault)
  const data = () => readFileSync(file, 'utf8')
  return { file, dir, load, vault, data, store: load() }
}

test('oVirt profiles normalize portal URLs, persist private metadata and resolve credentials only on demand', async (t) => {
  const { store, vault, file, data, load, dir } = fixture(t)
  const account = await store.prepare(draft)
  assert.deepEqual(store.list(), [])
  assert.deepEqual(readdirSync(dir), [])
  const profile = await store.save(account)
  assert.deepEqual(profile, {
    id: profile.id,
    name: 'portal.example',
    address: 'https://portal.example',
    username: 'dev@domain',
    saved: true,
    autoConnect: [],
  })
  const vm = randomUUID()
  store.auto(profile.id, vm, true)
  const restored = load()
  const rows = restored.list()
  assert.deepEqual(rows, [{ ...profile, autoConnect: [vm] }])
  rows[0].autoConnect.length = 0
  assert.deepEqual(restored.get(profile.id).autoConnect, [vm])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), ['profiles.json'])
  assert.equal(data().includes(draft.password), false)
  assert.equal(vault.reads, 0)
  assert.equal(await restored.password(profile.id), draft.password)
  assert.equal(vault.reads, 1)
  const before = data()
  vault.rotate = true
  assert.equal(await restored.password(profile.id), draft.password)
  assert.notEqual(data(), before)
  const renamed = await restored.save({ ...draft, id: profile.id, name: 'Лаборатория', password: '' })
  assert.deepEqual(renamed.autoConnect, [vm])
  assert.equal(await load().password(profile.id), draft.password)
})

test('session-only passwords disappear on restart and turning off saving forgets prior credentials and startup choices', async (t) => {
  const { store, load, data, vault } = fixture(t)
  const { id } = await store.save({ ...draft, remember: false })
  const vm = randomUUID()
  assert.equal(await store.password(id), draft.password)
  assert.equal(data().includes(draft.password), false)
  assert.throws(() => store.auto(id, vm, true), /сохраните пароль/)
  await assert.rejects(load().password(id), /Введите пароль/)
  await store.save({ ...draft, id, password: '', remember: true })
  store.auto(id, vm, true)
  await store.save({ ...draft, id, password: '', remember: false })
  assert.equal(vault.reads, 1)
  assert.equal(await store.password(id), draft.password)
  assert.equal(data().includes('secret'), false)
  const restored = load()
  assert.deepEqual(restored.get(id).autoConnect, [])
  assert.equal(restored.get(id).saved, false)
  await assert.rejects(restored.password(id), /Введите пароль/)
  store.remove(id)
  assert.deepEqual(load().list(), [])
  await assert.rejects(store.password(id), /не найден/)
})

test('an empty password cannot transfer credentials or startup choices to another login, origin or port', async (t) => {
  const { store, vault } = fixture(t)
  const { id } = await store.save(draft)
  const vm = randomUUID()
  store.auto(id, vm, true)
  for (const change of [{ address: 'other.example' }, { address: 'portal.example:8443' }, { username: 'other' }])
    await assert.rejects(store.prepare({ ...draft, id, password: '', ...change }), /Введите пароль/)
  assert.equal(vault.reads, 0)
  const updated = await store.save({ ...draft, id, username: 'other', password: 'replacement' })
  assert.deepEqual(updated.autoConnect, [])
  assert.equal(await store.password(id), 'replacement')
})

test('oVirt credentials reject local reassignment to a different profile, server or username', async (t) => {
  const { store, vault, file, load, data } = fixture(t)
  await store.save(draft)
  const saved = data()
  for (const edit of [{ id: randomUUID() }, { address: 'https://other.example' }, { username: 'other' }]) {
    const updated = JSON.parse(saved)
    const row = Object.assign(updated.profiles[0], edit)
    writeFileSync(file, JSON.stringify(updated))
    const restored = load()
    await assert.rejects(restored.password(row.id), /Не удалось прочитать пароль/)
  }
  assert.equal(vault.reads, 3)
})

test('only an explicitly approved certificate is saved and only its fingerprint is exposed to the UI', async (t) => {
  const { store, load, vault } = fixture(t)
  const input = { ...approved }
  const saving = store.save(draft, undefined, input)
  input.ca = replacement.ca
  const profile = await saving
  const { id } = profile
  const vm = randomUUID()
  store.auto(id, vm, true)
  const restored = load()
  const trust = restored.trust(id)
  assert.deepEqual(trust, approved)
  trust.leaf = replacement.leaf
  assert.deepEqual(restored.trust(id), approved)
  assert.equal(profile.fingerprint, approved.fingerprint)
  assert.deepEqual(restored.list(), [{ ...profile, autoConnect: [vm] }])
  assert.doesNotMatch(JSON.stringify(restored.get(id)), /CERTIFICATE|secret|password|trust/)
  assert.equal(vault.reads, 0)
  vault.rotate = true
  assert.equal(await restored.password(id), draft.password)
  assert.equal(await load().password(id), draft.password)
  const updated = await restored.save({ ...draft, id }, undefined, replacement)
  assert.equal(updated.fingerprint, replacement.fingerprint)
  assert.deepEqual(load().trust(id), replacement)
  await restored.save({ ...draft, id })
  assert.equal(load().trust(id), undefined)
  assert.equal('fingerprint' in load().get(id), false)
  assert.equal(await load().password(id), draft.password)
})

test('oVirt keeps v1 passwords readable only with system trust and refuses tampered pins or CA changes', async (t) => {
  const { store, load, file, data, vault } = fixture(t)
  const { id, address, username } = await store.save(draft)
  const legacy = JSON.parse(data())
  legacy.profiles[0].secret = (
    await vault.encryptStringAsync(JSON.stringify(['ovirt/1', id, address, username, draft.password]))
  ).toString('base64')
  writeFileSync(file, JSON.stringify(legacy))
  assert.equal(await load().password(id), draft.password)
  legacy.profiles[0].trust = approved
  writeFileSync(file, JSON.stringify(legacy))
  await assert.rejects(load().password(id), /Не удалось прочитать пароль/)
  await store.save({ ...draft, id }, undefined, approved)
  const pinned = JSON.parse(data())
  for (const trust of [undefined, replacement, { ...approved, ca: replacement.ca }]) {
    pinned.profiles[0].trust = trust
    writeFileSync(file, JSON.stringify(pinned))
    await assert.rejects(load().password(id), /Не удалось прочитать пароль/)
    await assert.rejects(load().prepare({ ...draft, id, password: '' }), /Не удалось прочитать пароль/)
  }
})

test('oVirt accepts only a matching SHA-256 pin and one public certificate per PEM field', async (t) => {
  const { store, load, file, data, vault } = fixture(t)
  const { id } = await store.save(draft, undefined, approved)
  const saved = JSON.parse(data())
  for (const trust of [
    null,
    { ...approved, ca: '' },
    { ...approved, leaf: replacement.leaf },
    { ...approved, fingerprint: approved.fingerprint.toLowerCase() },
    { ...approved, fingerprint: approved.fingerprint.replaceAll(':', '') },
    { ...approved, ca: approved.ca + replacement.ca },
    { ...approved, leaf: approved.leaf + '-----BEGIN PRIVATE KEY-----' },
    { ...approved, ca: approved.ca + ' '.repeat(65536) },
    { ...approved, privateKey: 'secret' },
  ]) {
    // Feed malformed persisted values, including null, to the runtime validator.
    await assert.rejects(store.save({ ...draft, id }, undefined, trust as typeof approved), /Некорректный сертификат/)
    saved.profiles[0].trust = trust
    writeFileSync(file, JSON.stringify(saved))
    assert.throws(load, /настройки серверов/)
  }
  assert.equal(vault.reads, 0)
  assert.deepEqual(store.trust(id), approved)
})

test('temporary passwords remain session-only even when a certificate was approved', async (t) => {
  const { store, load, data } = fixture(t)
  const { id } = await store.save({ ...draft, remember: false }, undefined, approved)
  assert.deepEqual(load().trust(id), approved)
  assert.equal(load().get(id).saved, false)
  assert.equal(await store.password(id), draft.password)
  assert.equal(data().includes(draft.password), false)
  await assert.rejects(load().password(id), /Введите пароль/)
  const untrustedDraft = { ...draft, address: 'another.example', trust: approved }
  const another = await store.save(untrustedDraft)
  assert.equal(load().trust(another.id), undefined)
})

test('oVirt rejects corrupt, untrusted or redirected files without decrypting credentials', async (t) => {
  const { store, load, file, data, vault } = fixture(t)
  await store.save(draft)
  const row = JSON.parse(data()).profiles[0]
  for (const profiles of [
    [row, row],
    [{ ...row, password: 'plaintext' }],
    [{ ...row, secret: '!' }],
    [{ ...row, address: 'http://portal.example' }],
    [{ ...row, autoConnect: ['../vm'] }],
  ]) {
    writeFileSync(file, JSON.stringify({ version: 1, profiles }))
    assert.throws(load, /настройки серверов/)
  }
  if (process.platform === 'win32') linkSync(file, file + '.alias')
  else symlinkSync(file, file + '.alias')
  assert.throws(() => new OvirtProfiles(file + '.alias', vault), /настройки серверов/)
  assert.equal(vault.reads, 0)
})

test('oVirt rejects a valid profile file with inherited Windows ACLs or public Unix permissions', (t) => {
  const { file, load } = fixture(t)
  writeFileSync(file, JSON.stringify({ version: 1, profiles: [] }))
  if (process.platform !== 'win32') chmodSync(file, 0o644)
  assert.throws(load, /настройки серверов/)
})

test('oVirt startup selection is idempotent and bounded across servers', async (t) => {
  const { store, load } = fixture(t)
  const a = await store.save(draft),
    b = await store.save({ ...draft, address: 'lab.example' })
  const vm = randomUUID()
  for (let n = 0; n < 15; n++) store.auto(a.id, randomUUID(), true)
  store.auto(b.id, vm, true)
  assert.deepEqual(store.auto(b.id, vm, true).autoConnect, [vm])
  assert.throws(() => store.auto(b.id, randomUUID(), true), /16/)
  assert.throws(() => store.auto(a.id, '../vms', true), /идентификатор/)
  assert.deepEqual(load().get(b.id).autoConnect, [vm])
  store.auto(b.id, vm, false)
  assert.equal(store.auto(a.id, vm, true).autoConnect.length, 16)
})

test('unavailable storage and encryption errors never downgrade to plaintext or replace a working account', async (t) => {
  const { store, vault, data } = fixture(t)
  const profile = await store.save(draft)
  const before = data()
  for (const fail of [
    async () => {
      throw Error(draft.password)
    },
    async (s: string) => Buffer.from(s),
  ]) {
    vault.encryptStringAsync = fail
    await assert.rejects(
      store.save({ ...draft, id: profile.id }),
      (e) => e instanceof Error && e.message.includes('связке ключей') && !e.message.includes(draft.password),
    )
  }
  vault.isAsyncEncryptionAvailable = async () => false
  await assert.rejects(store.save({ ...draft, id: profile.id }), /связке ключей/)
  await assert.rejects(store.password(profile.id), /связку ключей/)
  assert.equal(data(), before)
  assert.deepEqual(store.list(), [profile])
})

test('late login, aborted encryption and Keychain replies never overwrite new choices or resurrect deleted profiles', async (t) => {
  const { store, load, vault } = fixture(t)
  const { id } = await store.save(draft)
  const login = await store.prepare({ ...draft, id })
  const vm = randomUUID()
  store.auto(id, vm, true)
  await assert.rejects(store.save(login), /изменились/)
  const controller = new AbortController()
  const seal = vault.encryptStringAsync
  vault.encryptStringAsync = async (s) => {
    controller.abort()
    return seal(s)
  }
  await assert.rejects(store.save({ ...draft, id, name: 'aborted' }, controller.signal), {
    name: 'AbortError',
  })
  assert.deepEqual(load().get(id).autoConnect, [vm])
  assert.equal(load().get(id).name, 'portal.example')
  vault.encryptStringAsync = async (s) => {
    store.remove(id)
    return seal(s)
  }
  await assert.rejects(store.save({ ...draft, id }), /изменились/)
  assert.deepEqual(load().list(), [])
})
