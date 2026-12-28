// Run with node test/startup.cjs after building the renderer.
const assert = require('node:assert/strict')
const child = require('node:child_process')
const { createSocket } = require('node:dgram')
const { EventEmitter, once } = require('node:events')
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

const prefix = join(tmpdir(), 'sb512-startup-')
const productName = 'Eltex Developer Studio'
const legacyName = 'SpiceBridge512'
const address = 'https://engine.example.test'
const vm = { id: '11111111-1111-4111-8111-111111111111', name: 'Ubuntu', status: 'up' }
const host = '127.0.0.1'

async function configure(profile) {
  const { OvirtProfiles } = require('../src/ovirt/profiles.ts')
  const { openFolder } = require('../src/tftp/files.ts')
  const settings = new OvirtProfiles(join(profile, 'ovirt.json'), {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s) => Buffer.from(s).reverse(),
  })
  const server = await settings.save({ address, name: 'Lab', username: 'dev@test', password: 'demo', remember: true })
  settings.auto(server.id, vm.id, true)
  const folder = join(profile, 'firmware')
  mkdirSync(folder)
  const socket = createSocket('udp4')
  socket.bind(0, host)
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise((resolve) => socket.close(resolve))
  const device = process.platform === 'darwin' ? 'Этот Mac' : 'Этот ПК'
  const { identity } = await openFolder(folder)
  writeFileSync(join(profile, 'tftp.json'), JSON.stringify({ folder, identity, device, address: host, port, running: true }))
}

async function launch() {
  const phases = ['restore', 'empty']
  if (process.platform === 'darwin') phases.push('update')
  for (const phase of phases) {
    const profile = mkdtempSync(prefix)
    try {
      if (phase === 'restore') {
        const legacy = join(profile, legacyName)
        mkdirSync(legacy)
        await configure(legacy)
      }
      const { error, status } = child.spawnSync(require('electron'), [
        __filename, '--splash', phase, profile,
      ], { stdio: 'inherit', timeout: 25000 })
      if (error) throw error
      assert.equal(status, 0, 'Startup failed during ' + phase)
    } finally {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
if (!process.versions.electron) {
  launch().catch((error) => { console.error(error); process.exitCode = 1 })
  return
}

const { app, net, safeStorage, screen, utilityProcess } = require('electron')
const [phase, profile] = process.argv.slice(-2)
assert.ok(profile.startsWith(prefix), 'Run with node test/startup.cjs')
// Mirror the renamed package's default paths, plus a custom profile for the updater.
const initialPath = phase === 'update' ? profile : join(profile, productName)
if (phase === 'restore') mkdirSync(initialPath)
app.setName(productName)
app.setPath('appData', profile)
app.setPath('userData', initialPath)
app.setPath('sessionData', initialPath)
app.setPath('home', profile)
app.setActivationPolicy?.('prohibited')
const bundled = phase === 'restore' && process.platform === 'darwin' && existsSync(join(__dirname, '../build/codex/codex'))
global.fetch = () => { throw Error('Offline startup test') }
if (bundled) {
  // Exercise an actual local CLI handshake in a fresh, signed-out profile.
  global.fetch = async url => {
    if (url === 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases/latest')
      return new Response(null, { status: 404 })
    assert.equal(url, 'https://api.github.com/repos/openai/codex/releases/latest')
    const name = 'codex-package-' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin.tar.gz'
    return Response.json({ tag_name: 'rust-v0.1.0', prerelease: false, draft: false, assets: [{
      name, browser_download_url: 'https://github.com/openai/codex/releases/download/rust-v0.1.0/' + name,
      size: 1024, digest: 'sha256:' + '0'.repeat(64),
    }] })
  }
} else child.execFile = child.spawn = global.fetch
let stream
if (phase === 'update') {
  // Use real metadata parsing, download progress, and a deliberately
  // incomplete stream. Never unpack an archive or start the installer.
  app.whenReady().then(() => app.setVersion('0.4.7'))
  const cli = 'openai/codex/releases/download/rust-v0.181.0/codex-package-' +
    (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin.tar.gz'
  const dmg = 'LittleBuster/eltdevstudio/releases/download/v0.4.8/eltex-developer-studio-0.4.8-' + process.arch + '.dmg'
  global.fetch = async url => {
    if (url === 'https://github.com/' + cli)
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          controller.enqueue(new Uint8Array(8 * 1048576))
        },
      }))
    const path = [cli, dmg].find(file => url === 'https://api.github.com/repos/' + file.split('/download/')[0] + '/latest')
    assert.ok(path, 'Unexpected download')
    return Response.json({
      tag_name: path.split('/').at(-2), prerelease: false, draft: false,
      assets: [{ name: path.split('/').at(-1), browser_download_url: 'https://github.com/' + path,
        size: 16 * 1048576, digest: 'sha256:' + '0'.repeat(64), state: 'uploaded' }],
    })
  }
}
safeStorage.isAsyncEncryptionAvailable = async () => true
safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret'
safeStorage.decryptStringAsync = async (data) => ({ result: Buffer.from(data).reverse().toString(), shouldReEncrypt: false })
const list = '/ovirt-engine/api/vms'
const machine = list + '/' + vm.id
let logins = 0
net.fetch = async (url) => {
  const { origin, pathname } = new URL(url)
  assert.equal(origin, address)
  if (pathname === '/ovirt-engine/sso/oauth/token') {
    logins++
    return Response.json({ access_token: 'test-token' })
  }
  if (pathname === list) return Response.json({ vm: [vm] })
  if (pathname === machine) return Response.json(vm)
  if (pathname === machine + '/graphicsconsoles')
    return Response.json({ graphics_console: [{ id: '1', protocol: 'spice' }] })
  if (pathname === machine + '/graphicsconsoles/1/remoteviewerconnectionfile')
    return Response.json({ remote_viewer_connection_file: '[virt-viewer]\ntype=spice\nhost=127.0.0.1\nport=1\npassword=ticket' })
  throw Error('Unexpected request ' + pathname)
}

// Hold the actual first frame until the hidden renderer has connected and the other services have settled.
const connected = Promise.withResolvers()
utilityProcess.fork = () => {
  const worker = new EventEmitter()
  worker.postMessage = (message, ports) => {
    if (message.kind !== 'start') return
    assert.equal(message.options.password, 'ticket')
    ports[0].postMessage({ type: 'connected' })
    connected.resolve(ports[0])
  }
  return worker
}

const windows = []
const shown = []
app.on('browser-window-created', (_, win) => {
  win.show = win.showInactive = () => { shown.push(win) }
  windows.push(win)
  win.webContents.once('did-finish-load', () => {
    if (new URL(win.webContents.getURL()).pathname.endsWith('/index.html'))
      verify(win).then(() => app.quit(), (e) => { console.error(e); app.exit(1) })
  })
})

async function verify(main) {
  const js = (script) => main.webContents.executeJavaScript(script)
  const splash = windows[0]
  assert.equal(windows[1], main)
  const display = screen.getDisplayMatching(main.getBounds())
  const frame = splash.getBounds()
  const { bounds, workArea } = display
  const x = bounds.x + Math.round((bounds.width - frame.width) / 2)
  const y = bounds.y + Math.round((bounds.height - frame.height) / 2)
  if (x >= workArea.x && x + frame.width <= workArea.x + workArea.width)
    assert.equal(frame.x, x, 'Splash must be horizontally centered on the main display')
  if (y >= workArea.y && y + frame.height <= workArea.y + workArea.height)
    assert.equal(frame.y, y, 'Splash must be vertically centered on the main display')
  const expected = phase === 'restore' ? join(profile, legacyName) : initialPath
  assert.equal(app.getPath('userData'), expected)
  assert.equal(app.getPath('sessionData'), expected)
  assert.equal(app.getName(), productName)
  assert.equal(await js("document.title"), productName)
  assert.equal(await js("document.querySelector('.brand').textContent.trim()"), productName)
  const preview = async name => {
    const row = { startup: 'services', download: 'transfer', offer: 'offer' }[name]
    const layout = await inspect(`(() => {
      const current = document.getElementById('${row}')
      const bounds = current.getBoundingClientRect()
      const track = document.querySelector('#overall').getBoundingClientRect()
      const end = current.lastElementChild.getBoundingClientRect().right
      return bounds.top > track.bottom && bounds.bottom < innerHeight &&
        innerHeight - bounds.bottom < innerWidth * .03 && Math.abs(end - track.right) < 2 &&
        current.scrollWidth <= current.clientWidth
    })()`)
    assert.ok(layout, 'The ' + row + ' row must fit beneath the progress bar and use its full width')
    if (!process.env.SB512_SCREENSHOTS) return
    await wait(250)
    writeFileSync(join(process.env.SB512_SCREENSHOTS, name + '.png'), (await splash.webContents.capturePage()).toPNG())
    if (name === 'startup') {
      const height = await inspect("Math.floor(document.querySelector('.art').clientHeight)")
      const width = await inspect("innerWidth")
      const art = await splash.webContents.capturePage({ x: 0, y: 0, width, height })
      writeFileSync(join(process.env.SB512_SCREENSHOTS, 'banner.png'), art.toPNG())
      const header = await main.webContents.capturePage({ x: 0, y: 0, width: await js('innerWidth'), height: 49 })
      writeFileSync(join(process.env.SB512_SCREENSHOTS, 'header.png'), header.toPNG())
    }
  }
  const inspect = code => splash.webContents.executeJavaScript(code)
  async function until(code) {
    for (let i = 0; i < 650; i++) {
      if (await inspect(code)) return
      await wait(20)
    }
    assert.fail(code)
  }
  if (phase === 'update') {
    await until("!document.querySelector('#transfer').hidden && document.querySelector('#download').value === 50")
    assert.match(await inspect("document.querySelector('#component').textContent"), /Codex CLI.*Code Mode Host/)
    assert.equal(await inspect("document.querySelector('#size').textContent"), '8 из 16 МиБ')
    assert.ok(await inspect("document.querySelector('#offer').hidden && !window.spice"))
    await preview('download')
    stream.close()
    await until("!document.querySelector('#offer').hidden")
    assert.match(await inspect("document.querySelector('#release').textContent"), /0\.4\.8/)
    assert.ok(await inspect("document.querySelector('#transfer').hidden"))
    assert.ok(!shown.includes(main))
    await preview('offer')
    await inspect("document.querySelector('#dismiss').click()")
  }
  if (phase === 'restore') {
    const port = await connected.promise
    await until("document.querySelector('#overall').value === 88 && /изображения/.test(document.querySelector('#stage').textContent)")
    assert.ok(shown.includes(splash) && !splash.isDestroyed(), 'Splash should still be open')
    assert.ok(!shown.includes(main), 'SPICE connected without a frame must not reveal the main window')
    await preview('startup')
    const server = await js("window.spice.tftp({action:'state'})")
    assert.ok(server.running && server.address === host, server.error)
    const data = new Uint8Array(64 * 36 * 4)
    for (let i = 1; i < data.length; i += 4) data[i] = 224
    port.postMessage({ type: 'frame', x: 0, y: 0, width: 64, height: 36, w: 64, h: 36, data })
  }
  for (let i = 0; i < 250 && (!shown.includes(main) || !splash.isDestroyed()); i++) await wait(20)
  assert.equal(shown.length, 2, 'Reveal main exactly once, after showing splash')
  assert.equal(shown[0], splash)
  assert.equal(shown[1], main)
  assert.ok(splash.isDestroyed())
  assert.equal(logins, phase === 'restore' ? 1 : 0)
  const codex = await js("window.spice.codex({action:'state'})")
  if (phase === 'update') {
    assert.equal(await js("window.spice.appUpdate('state').then(s => s.phase)"), 'idle')
    assert.ok(await js("!document.querySelector('dialog[open]')"))
  }
  if (bundled) assert.equal(codex.status, 'signedOut', 'Codex App Server should have read the empty profile')
  else assert.equal(codex.status, 'error', 'Unreachable Codex must not block startup')
  if (phase === 'restore') {
    assert.deepEqual(readdirSync(initialPath), [], 'Do not write a second profile that would shadow existing data on restart')
    // Sample the composited guest, independent of WebGL vs Canvas2D.
    const center = await js(`(() => {
      const c = document.querySelector('#surfaces canvas').getBoundingClientRect()
      return { x: Math.floor(c.left + c.width / 2), y: Math.floor(c.top + c.height / 2), width: 2, height: 2 }
    })()`)
    const pixel = (await main.webContents.capturePage(center)).toBitmap()
    assert.ok(pixel[1] > 200 && pixel[0] < 30 && pixel[2] < 30, 'The guest frame must already be on the canvas')
    assert.ok(await js("document.querySelector('#connection').hidden"))
  } else {
    assert.ok(await js("!document.querySelector('#welcome').hidden"))
    assert.ok(!await js("window.spice.tftp({action:'state'}).then(s => s.running)"))
  }
  console.log('Splash and main window startup OK:', phase)
}
require('../dist/main.cjs')
