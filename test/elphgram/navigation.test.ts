import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { setImmediate } from 'node:timers/promises'

// Supply just the Electron exports used by navigation.ts. No Chromium profile, OS prompt
// or external application is opened by the Node tests.
export const session = { fromPartition: (partition: string) => partition }
export const dialog = { showMessageBox: async () => ({ response: 0 }) }
export const shell = { openExternal: async (_url: string) => {} }
let navigation: typeof import('../../src/elphgram/navigation.ts')
before(async () => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier === 'electron' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context)
    },
  })
  try {
    navigation = await import('../../src/elphgram/navigation.ts')
  } finally {
    hook.deregister()
  }
})

const origin = 'https://nova.example'
const remote = 'https://example.org/message'
class Partition extends EventEmitter {
  request!: (view: object, permission: string, reply: (ok: boolean) => void, details: Electron.PermissionRequest) => void
  setPermissionCheckHandler() {}
  setPermissionRequestHandler(handler: Partition['request']) {
    this.request = handler
  }
}

function fixture(site = new Partition()) {
  const state = { visible: true, blocked: 0, page: origin + '/web/' }
  const downloads: string[] = []
  const view = Object.assign(new EventEmitter(), {
    session: site, isDestroyed: () => false, getURL: () => state.page,
    setWindowOpenHandler() {}, downloadURL: (url: string) => downloads.push(url),
  })
  const win = { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true }
  navigation.restrictNavigation(win as Electron.BrowserWindow, view as unknown as Electron.WebContents,
    origin, () => true, () => state.visible, () => { state.blocked++ })
  function navigate(url: string, event = 'will-navigate') {
    let prevented = false
    view.emit(event, { url, isMainFrame: true, preventDefault() { prevented = true } })
    return !prevented
  }
  function download(...urls: string[]) {
    let prevented = false
    site.emit('will-download', { preventDefault() { prevented = true } },
      { getURL: () => urls[0], getURLChain: () => urls }, view)
    return !prevented
  }
  function request(permission: string, isMainFrame = true) {
    return new Promise<boolean>(resolve => site.request(view, permission, resolve,
      { requestingUrl: state.page, isMainFrame }))
  }
  return { view, state, navigate, download, downloads, request }
}

test('Nova profiles are persistent and separate per HTTPS origin including the port', () => {
  const key = navigation.profile(origin)
  assert.match(String(key), /^persist:nova-[a-f0-9]{64}$/)
  assert.equal(key, navigation.profile(origin))
  assert.notEqual(key, navigation.profile(origin + ':8443'))
})

test('Nova blocks off-site sign-in redirects and confirms later external links only in the active tab', async t => {
  const { view, state, navigate } = fixture()
  const open = t.mock.method(shell, 'openExternal')
  const prompt = t.mock.method(dialog, 'showMessageBox', async () => ({ response: 1 }))
  assert.equal(navigate(origin + '/auth/', 'will-redirect'), true)
  assert.equal(navigate(remote, 'will-redirect'), false)
  assert.equal(state.blocked, 1)
  view.emit('did-navigate')
  assert.equal(navigate('file:///etc/hosts'), false)
  state.visible = false
  assert.equal(navigate(remote), false)
  assert.equal(prompt.mock.callCount(), 0)
  state.visible = true
  assert.equal(navigate(remote), false)
  state.visible = false
  await setImmediate()
  assert.equal(open.mock.callCount(), 0)
  state.visible = true
  assert.equal(navigate(remote), false)
  await setImmediate()
  assert.equal(open.mock.callCount(), 1)
  assert.deepEqual(open.mock.calls[0].arguments, [remote])
})

test('Nova accepts only local attachments from the current, visible WebContents', () => {
  const site = new Partition()
  const old = fixture(site)
  const next = fixture(site)
  const url = origin + '/files/notes.txt'
  assert.equal(old.download(url), false)
  old.view.emit('destroyed')
  assert.equal(site.listenerCount('will-download'), 1)
  assert.equal(next.download(url), true)
  assert.equal(next.download(url, remote), false)
  assert.equal(next.navigate('blob:' + url), false)
  assert.deepEqual(next.downloads, ['blob:' + url])
  next.state.visible = false
  assert.equal(next.download(url), false)
  next.navigate('blob:' + url)
  assert.equal(next.downloads.length, 1)
  next.view.emit('destroyed')
  assert.equal(site.listenerCount('will-download'), 0)
})

test('only visible top-level chats can request camera or microphone access, with confirmation', async t => {
  const { view, state, request } = fixture()
  const prompt = t.mock.method(dialog, 'showMessageBox', async () => ({ response: 1 }))
  assert.equal(await request('fullscreen'), false)
  assert.equal(await request('media', false), false)
  state.page = origin + '/auth/'
  assert.equal(await request('media'), false)
  assert.equal(prompt.mock.callCount(), 0)
  state.page = origin + '/web/'
  assert.equal(await request('media'), true)
  const pending = request('media')
  view.emit('did-navigate')
  assert.equal(await pending, false)
  view.emit('destroyed')
  assert.equal(await request('media'), false)
})
