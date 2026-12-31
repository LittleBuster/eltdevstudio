// Run with node test/ui/startup.cts after building the renderer.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { createSocket }: typeof import('node:dgram') = require('node:dgram')
const { EventEmitter, once }: typeof import('node:events') = require('node:events')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
}: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'sb512-startup-')
const productName = 'Eltex Developer Studio'
const legacyName = 'SpiceBridge512'
const address = 'https://engine.example.test'
const vm = { id: '11111111-1111-4111-8111-111111111111', name: 'Ubuntu', status: 'up' }
const host = '127.0.0.1'
const appRelease = 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases/latest'

async function configure(profile: string) {
  const { OvirtProfiles }: typeof import('../../src/ovirt/profiles.ts') = require('../../src/ovirt/profiles.ts')
  const { openFolder }: typeof import('../../src/tftp/files.ts') = require('../../src/tftp/files.ts')
  const settings = new OvirtProfiles(join(profile, 'ovirt.json'), {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s) => Buffer.from(s).reverse(),
    decryptStringAsync: async (bytes) => ({ result: bytes.reverse().toString(), shouldReEncrypt: false }),
  })
  const server = await settings.save({ address, name: 'Lab', username: 'dev@test', password: 'demo', remember: true })
  settings.auto(server.id, vm.id, true)
  const folder = join(profile, 'firmware')
  mkdirSync(folder)
  const socket = createSocket('udp4')
  socket.bind(0, host)
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise<void>((resolve) => socket.close(resolve))
  const device = process.platform === 'darwin' ? 'Этот Mac' : 'Этот ПК'
  const { identity } = await openFolder(folder)
  writeFileSync(
    join(profile, 'tftp.json'),
    JSON.stringify({ folder, identity, device, address: host, port, running: true }),
  )
}

async function launch() {
  const phases = ['restore', 'buffer', 'empty']
  if (process.platform === 'darwin') phases.push('update', 'install-failed')
  for (const phase of phases) {
    const profile = mkdtempSync(prefix)
    try {
      if (phase === 'restore' || phase === 'buffer') {
        const legacy = join(profile, legacyName)
        mkdirSync(legacy)
        await configure(legacy)
      }
      const { error, status } = child.spawnSync(require('electron'), [__filename, '--splash', phase, profile], {
        stdio: 'inherit',
        timeout: 25000,
      })
      if (error) throw error
      assert.equal(status, 0, 'Startup failed during ' + phase)
    } finally {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
if (!process.versions.electron) {
  launch().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
} else runElectron()

function runElectron() {
  const { app, net, safeStorage, screen, utilityProcess }: typeof import('electron') = require('electron')
  const [phase, profile] = process.argv.slice(-2)
  const withVm = phase === 'restore' || phase === 'buffer'
  const installFailed = phase === 'install-failed'
  const updating = phase === 'update' || installFailed
  assert.ok(profile.startsWith(prefix), 'Run with node test/ui/startup.cts')
  // Mirror the renamed package's default paths, plus a custom profile for the updater.
  const initialPath = updating ? profile : join(profile, productName)
  if (withVm) mkdirSync(initialPath)
  app.setName(productName)
  app.setPath('appData', profile)
  app.setPath('userData', initialPath)
  app.setPath('sessionData', initialPath)
  app.setPath('home', profile)
  app.setActivationPolicy?.('prohibited')
  const bundled =
    phase === 'restore' && process.platform === 'darwin' && existsSync(join(__dirname, '../../build/codex/codex'))
  const offline = (): never => {
    throw Error('Offline startup test')
  }
  global.fetch = offline
  if (bundled) {
    // Exercise an actual local CLI handshake in a fresh, signed-out profile.
    global.fetch = async (url) => {
      if (url === appRelease) return new Response(null, { status: 404 })
      assert.equal(url, 'https://api.github.com/repos/openai/codex/releases/latest')
      const name = 'codex-package-' + (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin.tar.gz'
      return Response.json({
        tag_name: 'rust-v0.1.0',
        prerelease: false,
        draft: false,
        assets: [
          {
            name,
            browser_download_url: 'https://github.com/openai/codex/releases/download/rust-v0.1.0/' + name,
            size: 1024,
            digest: 'sha256:' + '0'.repeat(64),
          },
        ],
      })
    }
  } else Object.assign(child, { execFile: offline, spawn: offline })
  const requests: string[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  if (updating) {
    // The development build has no install target. Use real metadata parsing,
    // download progress and an incomplete Codex stream. No DMG or unpacking.
    assert.equal(app.isPackaged, false)
    app.whenReady().then(() => {
      // Electron exposes this test hook at runtime only.
      assert.ok('setVersion' in app && typeof app.setVersion === 'function')
      app.setVersion('0.4.7')
    })
    const cli =
      'openai/codex/releases/download/rust-v0.181.0/codex-package-' +
      (process.arch === 'arm64' ? 'aarch64' : 'x86_64') +
      '-apple-darwin.tar.gz'
    const dmg =
      'LittleBuster/eltdevstudio/releases/download/v0.4.8/eltex-developer-studio-0.4.8-' + process.arch + '.dmg'
    global.fetch = async (url) => {
      requests.push(String(url))
      if (url === 'https://github.com/' + cli)
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller
              controller.enqueue(new Uint8Array(8 * 1048576))
            },
          }),
        )
      const path = [cli, dmg].find(
        (file) => url === 'https://api.github.com/repos/' + file.split('/download/')[0] + '/latest',
      )
      assert.ok(path, 'Unexpected download')
      return Response.json({
        tag_name: path.split('/').at(-2),
        prerelease: false,
        draft: false,
        assets: [
          {
            name: path.split('/').at(-1),
            browser_download_url: 'https://github.com/' + path,
            size: 16 * 1048576,
            digest: 'sha256:' + '0'.repeat(64),
            state: 'uploaded',
          },
        ],
      })
    }
  }
  safeStorage.isAsyncEncryptionAvailable = async () => true
  safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret'
  safeStorage.decryptStringAsync = async (data) => ({
    result: Buffer.from(data).reverse().toString(),
    shouldReEncrypt: false,
  })
  const list = '/ovirt-engine/api/vms'
  const machine = list + '/' + vm.id
  let logins = 0
  net.fetch = async (url) => {
    const { origin, pathname } = new URL(typeof url === 'string' ? url : url.url)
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
      return Response.json({
        remote_viewer_connection_file: '[virt-viewer]\ntype=spice\nhost=127.0.0.1\nport=1\npassword=ticket',
      })
    throw Error('Unexpected request ' + pathname)
  }

  // Hold the actual first frame until the hidden renderer has connected and the other services have settled.
  type Command =
    | { kind: 'clipboard'; direct: boolean; enabled: boolean; epoch: number }
    | { kind: 'send'; text: string }
  type WorkerMessage = Command | { kind: 'start'; options: { password: string } }
  const connected = Promise.withResolvers<{
    port: Electron.MessagePortMain
    worker: import('node:events').EventEmitter
  }>()
  const commands: Command[] = []
  let register = ''
  function fork() {
    const worker = new EventEmitter()
    const postMessage = (message: WorkerMessage, ports: Electron.MessagePortMain[]) => {
      if (message.kind === 'clipboard' || message.kind === 'send') commands.push(message)
      if (message.kind === 'send') register = message.text
      if (message.kind !== 'start') return
      assert.equal(message.options.password, 'ticket')
      ports[0].postMessage({ type: 'connected' })
      connected.resolve({ port: ports[0], worker })
    }
    return Object.assign(worker, { postMessage })
  }
  Object.assign(utilityProcess, { fork })

  const mainReady = Promise.withResolvers<Electron.BrowserWindow>()
  const windows: Electron.BrowserWindow[] = []
  const shown: Electron.BrowserWindow[] = []
  app.on('browser-window-created', (_, win) => {
    win.show = win.showInactive = () => {
      shown.push(win)
    }
    windows.push(win)
    win.webContents.once('did-finish-load', () => {
      const page = new URL(win.webContents.getURL()).pathname
      if (page.endsWith('/index.html')) mainReady.resolve(win)
      if (page.endsWith('/splash.html'))
        verify(win).then(
          () => app.quit(),
          (e) => {
            console.error(e)
            app.exit(1)
          },
        )
    })
  })

  async function verify(splash: Electron.BrowserWindow) {
    const inspect = (code: string) => splash.webContents.executeJavaScript(code)
    async function until(code: string) {
      for (let i = 0; i < 650; i++) {
        if (await inspect(code)) return
        await wait(20)
      }
      assert.fail(code)
    }
    const preview = async (name: 'startup' | 'download' | 'offer') => {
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
      if (!process.env.SB512_SCREENSHOTS || installFailed) return
      await wait(250)
      writeFileSync(
        join(process.env.SB512_SCREENSHOTS, name + '.png'),
        (await splash.webContents.capturePage()).toPNG(),
      )
      if (name === 'startup') {
        const height = await inspect("Math.floor(document.querySelector('.art').clientHeight)")
        const width = await inspect('innerWidth')
        const art = await splash.webContents.capturePage({ x: 0, y: 0, width, height })
        writeFileSync(join(process.env.SB512_SCREENSHOTS, 'banner.png'), art.toPNG())
        const header = await main.webContents.capturePage({ x: 0, y: 0, width: await js('innerWidth'), height: 49 })
        writeFileSync(join(process.env.SB512_SCREENSHOTS, 'header.png'), header.toPNG())
      }
    }
    if (updating) {
      await until("!document.querySelector('#offer').hidden")
      assert.match(await inspect("document.querySelector('#release').textContent"), /0\.4\.8/)
      assert.ok(await inspect("document.querySelector('#transfer').hidden && !window.spice"))
      await preview('offer')
      assert.equal(windows.length, 1, 'Only the splash may exist until the update decision')
      assert.deepEqual(requests, [appRelease], 'Studio must check its own release before Codex')
      assert.equal(await inspect("document.querySelector('[data-step]').dataset.step"), 'app')
      assert.ok(await inspect(`Array.from(document.querySelectorAll('[data-step]:not([data-step=app])'))
        .every(item => item.dataset.status === 'waiting')`))
      await inspect(`document.querySelector('#${installFailed ? 'install' : 'dismiss'}').click()`)
    }
    const main = await mainReady.promise
    const js = (script: string) => main.webContents.executeJavaScript(script)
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
    const expected = withVm ? join(profile, legacyName) : initialPath
    assert.equal(app.getPath('userData'), expected)
    assert.equal(app.getPath('sessionData'), expected)
    assert.equal(app.getName(), productName)
    assert.equal(await js('document.title'), productName)
    assert.equal(await js("document.querySelector('.brand').textContent.trim()"), productName)
    if (updating) {
      await until("!document.querySelector('#transfer').hidden && document.querySelector('#download').value === 50")
      await until("document.querySelector('[data-step=buffer]').dataset.status === 'skipped'")
      assert.equal(
        await inspect("document.querySelector('[data-step=app]').dataset.status"),
        installFailed ? 'warning' : 'done',
      )
      assert.match(await inspect("document.querySelector('#component').textContent"), /Codex CLI.*Code Mode Host/)
      assert.equal(await inspect("document.querySelector('#size').textContent"), '8 из 16 МиБ')
      assert.ok(await inspect("document.querySelector('#offer').hidden && !window.spice"))
      assert.ok(!shown.includes(main))
      await preview('download')
      assert.ok(stream)
      stream.close()
    }
    if (withVm) {
      const { port, worker } = await connected.promise
      await until(
        "document.querySelector('#overall').value === 82 && /изображения/.test(document.querySelector('#stage').textContent)",
      )
      for (const step of ['terminal', 'elphgram']) {
        assert.equal(await inspect(`document.querySelector('[data-step=${step}]').dataset.status`), 'skipped')
      }
      assert.equal(await inspect("document.querySelector('[data-step=buffer]').dataset.status"), 'waiting')
      assert.ok(shown.includes(splash) && !splash.isDestroyed(), 'Splash should still be open')
      assert.ok(!shown.includes(main), 'SPICE connected without a frame must not reveal the main window')
      await preview('startup')
      const server = await js("window.spice.tftp({action:'state'})")
      assert.ok(server.running && server.address === host, server.error)
      // Guest discovery must start on agent readiness, without opening the MCP panel or waiting for the frame.
      worker.emit('message', { type: 'agent', connected: true })
      for (let i = 0; i < 100 && !commands.some((m) => m.kind === 'send'); i++) await wait(20)
      const probe = commands.findIndex((m) => m.kind === 'send')
      assert.ok(probe > 0, 'Expected Buffer512 discovery while the main window is hidden')
      const clipboard = commands[probe - 1],
        request = commands[probe]
      assert.ok(
        clipboard.kind === 'clipboard' && clipboard.direct && clipboard.enabled,
        'Expected direct SPICE clipboard',
      )
      assert.equal(request.kind, 'send')
      assert.match(request.text, /^B512 FIND /)
      assert.ok(!shown.includes(main))
      if (phase === 'buffer') {
        const { exchange }: typeof import('../../src/buffer/core/mcp/mcp-link.ts') =
          require('../../src/buffer/core/mcp/mcp-link.ts')
        const id = 'abcdefghijklmnop'
        const board = {
          backend: 'test',
          async read() {
            return register
          },
          async write(text: string) {
            register = text
            worker.emit('message', { type: 'clipboard', epoch: clipboard.epoch, text })
          },
        }
        await board.write('B512 EDIT ' + id)
        const reply = await exchange({ board, id, platform: 'linux', signal: AbortSignal.timeout(5000) }, 'E512')
        assert.ok(JSON.parse(reply).key)
        await board.write('B512 ACTIVE ' + id + ' BOTH_GIT')
        assert.ok(!shown.includes(main))
      }
      const data = new Uint8Array(64 * 36 * 4)
      for (let i = 1; i < data.length; i += 4) data[i] = 224
      port.postMessage({ type: 'frame', x: 0, y: 0, width: 64, height: 36, w: 64, h: 36, data })
      // An absent guest app must leave the studio usable after a bounded wait.
      if (phase === 'restore') {
        await until("document.querySelector('[data-step=buffer]').dataset.status === 'running'")
        assert.match(await inspect("document.querySelector('#stage').textContent"), /Buffer512/)
      }
    }
    for (let i = 0; i < 250 && (!shown.includes(main) || !splash.isDestroyed()); i++) await wait(20)
    assert.equal(shown.length, 2, 'Reveal main exactly once, after showing splash')
    assert.equal(shown[0], splash)
    assert.equal(shown[1], main)
    assert.ok(splash.isDestroyed())
    assert.equal(logins, withVm ? 1 : 0)
    const codex = await js("window.spice.codex({action:'state'})")
    if (updating) {
      assert.equal(requests.filter(url => url === appRelease).length, 1, 'No second Studio update check')
      assert.ok(!requests.some(url => url.endsWith('.dmg')))
      assert.equal(await js("window.spice.appUpdate('state').then(s => s.phase)"), installFailed ? 'error' : 'idle')
      assert.ok(await js("!document.querySelector('dialog[open]')"))
    }
    if (bundled) assert.equal(codex.status, 'signedOut', 'Codex App Server should have read the empty profile')
    else assert.equal(codex.status, 'error', 'Unreachable Codex must not block startup')
    if (phase === 'empty') {
      // Exercise both real producers, the on-disk journal and the preload without a VM.
      const failed = await js("window.spice.buffer({action:'probe'})")
      const entry = failed.entries.at(-1)
      assert.equal(entry.status, 'error')
      await js("window.spice.buffer({action:'clearMcpLog'})")
      const log: import('../../src/diagnostics/api.ts').ErrorLog = await js('window.spice.errorLog()')
      assert.equal(log.warning, undefined)
      assert.equal(log.directory, join(initialPath, 'Logs'))
      assert.ok(existsSync(join(log.directory, 'exchange.jsonl')))
      assert.ok(log.entries.some(row => row.source === 'codex' && row.message))
      assert.equal(log.entries.find(row => row.source === 'mcp' && row.id === entry.id)?.message, failed.error)
    }
    if (withVm) {
      const state = await js("window.spice.buffer({action:'state'})")
      assert.equal(state.auto, phase === 'buffer' ? 'connected' : 'searching')
      assert.equal(state.session, phase === 'buffer')
      assert.equal(state.autoCode, undefined)
      assert.equal(state.invitation, undefined)
      assert.ok(await js("document.querySelector('#codex-pair').hidden"))
      assert.deepEqual(
        readdirSync(initialPath),
        [],
        'Do not write a second profile that would shadow existing data on restart',
      )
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
      assert.ok(!(await js("window.spice.tftp({action:'state'}).then(s => s.running)")))
    }
    console.log('Splash and main window startup OK:', phase)
  }
  require('../../dist/main.cjs')
}
