import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { OvirtManager, type OvirtTarget } from '../../src/ovirt/manager.ts'
import { OvirtProfiles } from '../../src/ovirt/profiles.ts'

const vm = { id: randomUUID(), status: 'up', name: 'Ubuntu' }
const down = { id: randomUUID(), status: 'down', name: 'Debian' }
function account(host: string) {
  return { name: host, address: host, username: 'test@profile', password: 'synthetic', remember: true }
}
function setup(
  t: import('node:test').TestContext,
  respond: (url: URL, init: RequestInit & { signal: AbortSignal }) => Response | Promise<Response>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'sb512-ovirt-manager-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profiles = new OvirtProfiles(join(dir, 'profiles.json'), {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(text).reverse(),
    decryptStringAsync: async (bytes) => ({ result: bytes.reverse().toString(), shouldReEncrypt: false }),
  })
  const opened: Array<{ target: OvirtTarget; automatic: boolean }> = []
  const calls: URL[] = []
  const manager = new OvirtManager(
    profiles,
    async (address, init) => {
      assert.ok(typeof address === 'string' && init?.signal)
      const url = new URL(address)
      calls.push(url)
      return respond(url, { ...init, signal: init.signal })
    },
    (target, automatic) => opened.push({ target, automatic }),
  )
  t.after(() => manager.close())
  return { profiles, calls, opened, manager }
}
test('startup isolates failing servers, skips unavailable and unselected VMs, and shares login with the dialog', async (t) => {
  const { profiles, manager, opened, calls } = setup(t, (url) => {
    if (url.hostname === 'offline.invalid') throw Error('private')
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'token' })
    return Response.json({ vm: [vm, down, { ...vm, id: randomUUID() }] })
  })
  const first = await profiles.save(account('lab.invalid'))
  const offline = await profiles.save(account('offline.invalid'))
  await profiles.save({ ...account('unused.invalid'), remember: false })
  profiles.auto(first.id, vm.id, true)
  profiles.auto(first.id, down.id, true)
  profiles.auto(first.id, randomUUID(), true)
  profiles.auto(offline.id, vm.id, true)
  const [message, list] = await Promise.all([manager.startup(), manager.request({ type: 'list', id: first.id })])
  assert.match(message ?? '', /выключена|недоступна/)
  assert.equal(list.machines?.length, 3)
  assert.equal(calls.filter((u) => u.hostname === 'lab.invalid').length, 2)
  assert.equal(calls.filter((u) => u.hostname === 'unused.invalid').length, 0)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].target.profileId, first.id)
  assert.equal(opened[0].target.vmId, vm.id)
  assert.equal(opened[0].automatic, true)
  const status = await manager.request({ type: 'connect', id: first.id, vmId: down.id })
  assert.match(status.error ?? '', /не запущена/)
  assert.equal(opened.length, 1)
})
test('startup signs into saved accounts without selected VMs and reuses fresh lists until refresh', async (t) => {
  let machines = [vm]
  const { profiles, calls, opened, manager } = setup(t, (url, init) => {
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'token' })
    assert.equal(url.pathname, '/ovirt-engine/api/vms')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer token')
    return Response.json({ vm: machines })
  })
  const { id } = await profiles.save(account('saved.invalid'))
  await profiles.save({ ...account('temporary.invalid'), remember: false })
  assert.equal(await manager.startup(), undefined)
  assert.deepEqual((await manager.request({ type: 'state' })).signedIn, [id])
  assert.deepEqual(
    calls.map((url) => url.hostname),
    ['saved.invalid', 'saved.invalid'],
  )
  machines = [down]
  assert.deepEqual((await manager.request({ type: 'list', id })).machines, [vm])
  assert.equal(calls.length, 2)
  assert.deepEqual((await manager.request({ type: 'list', id, refresh: true })).machines, [down])
  assert.deepEqual((await manager.request({ type: 'list', id })).machines, [down])
  assert.equal(calls.length, 3)
  const later = performance.now() + 60_000
  t.mock.method(performance, 'now', () => later)
  machines = [vm, down]
  assert.deepEqual((await manager.request({ type: 'list', id })).machines, [vm, down])
  assert.equal(calls.length, 4)
  assert.equal(calls.filter((url) => url.pathname.endsWith('/token')).length, 1)
  assert.deepEqual(opened, [])
})
test('closing the manager during startup cancels login and never attaches to a VM', async (t) => {
  const entered = Promise.withResolvers<void>()
  const { profiles, manager, opened } = setup(
    t,
    (_, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Error('cancelled')))
        entered.resolve()
      }),
  )
  const profile = await profiles.save(account('saved.invalid'))
  profiles.auto(profile.id, vm.id, true)
  const startup = manager.startup()
  await entered.promise
  manager.close()
  assert.equal(await startup, undefined)
  assert.deepEqual((await manager.request({ type: 'state' })).signedIn, [])
  assert.deepEqual(opened, [])
})
test('identity changes clear auto-connect, reject old-tab retries, and supersede in-flight tickets', async (t) => {
  const pending = Promise.withResolvers<Response>()
  const entered = Promise.withResolvers<void>()
  const { manager, opened, calls } = setup(t, async (url) => {
    const path = url.pathname
    if (path.endsWith('/token')) return Response.json({ access_token: 'token' })
    if (path.endsWith('/vms')) return Response.json({ vm: [vm] })
    if (path.endsWith('/' + vm.id)) return Response.json(vm)
    if (path.endsWith('/graphicsconsoles')) return Response.json({ graphics_console: [{ id: '2', protocol: 'spice' }] })
    entered.resolve()
    return pending.promise
  })
  const { id } = await manager.request({ type: 'save', draft: account('lab.invalid') })
  assert.ok(id)
  await manager.request({ type: 'auto', id, vmId: vm.id, enabled: true })
  await manager.request({ type: 'connect', id, vmId: vm.id })
  const signal = new AbortController().signal
  const ticket = manager.ticket(opened[0].target, signal)
  await entered.promise
  const replacement = await manager.request({ type: 'save', draft: { id, ...account('other.invalid') } })
  assert.deepEqual(replacement.profiles[0].autoConnect, [])
  pending.resolve(Response.json({ remote_viewer_connection_file: 'old connection data' }))
  await assert.rejects(ticket, /Профиль изменился/)
  const count = calls.length
  await assert.rejects(manager.ticket(opened[0].target, signal), /Профиль изменился/)
  assert.equal(calls.length, count)
})
test('a cancelled login cannot save the profile or its credentials', async (t) => {
  const entered = Promise.withResolvers<void>()
  const { manager, profiles } = setup(
    t,
    (_, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Error('private')))
        entered.resolve()
      }),
  )
  const operation = manager.request({ type: 'save', draft: account('lab.invalid') })
  await entered.promise
  await manager.request({ type: 'cancel' })
  const result = await operation
  assert.match(result.error ?? '', /отменён/)
  assert.deepEqual(profiles.list(), [])
})
