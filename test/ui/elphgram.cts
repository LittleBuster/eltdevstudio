// Real Studio shell, WebContentsView and both preloads, with a loopback-only Nova fixture.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { X509Certificate }: typeof import('node:crypto') = require('node:crypto')
const { once }: typeof import('node:events') = require('node:events')
const {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
}: typeof import('node:fs') = require('node:fs')
const { createServer }: typeof import('node:https') = require('node:https')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'eds-elphgram-')

async function run() {
  const dir = mkdtempSync(prefix)
  try {
    const openssl =
      ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl'
    child.execFileSync(openssl, [
      'req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-sha256', '-days', '1',
      '-keyout', 'local.key', '-out', 'local.pem', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { cwd: dir, stdio: 'pipe' })
    const key = readFileSync(join(dir, 'local.key'))
    const cert = readFileSync(join(dir, 'local.pem'))
    const fingerprint = new X509Certificate(cert).fingerprint256
    let loads = 0
    let loginRequired = false
    const server = createServer({ key, cert }, (req, res) => {
      if (req.method !== 'GET' || req.url !== '/web/') return res.writeHead(404).end()
      loads++
      res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('<!doctype html><title>Nova</title><link rel="icon" href="data:,"><textarea id="draft"></textarea>' +
        (loginRequired ? '<script>history.replaceState(null, "", "/auth/login")</script>' : ''))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const origin = 'https://127.0.0.1:' + address.port
      for (const phase of ['connect', 'login', 'restore']) {
        loads = 0
        loginRequired = phase === 'login'
        const options = phase === 'connect' ? [] : ['--splash']
        const test = child.spawn(require('electron'), [__filename, ...options, dir, phase, origin, fingerprint], {
          stdio: 'inherit',
          timeout: 45000,
        })
        const [code, signal] = await once(test, 'exit')
        assert.equal(code, 0, 'Elphgram failed during ' + phase + (signal ? ' (' + signal + ')' : ''))
        assert.equal(loads, 1, 'Expected one navigation per launch, independent of tab switches')
      }
    } finally {
      server.close()
      server.closeAllConnections()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.versions.electron) runElectron()
else run().catch(error => {
  console.error(error)
  process.exitCode = 1
})

function runElectron() {
  const { app, WebContentsView, Notification }: typeof import('electron') = require('electron')
  const [dir, phase, origin, fingerprint] = process.argv.slice(-4)
  assert.ok(dir.startsWith(prefix) && /^https:\/\/127\.0\.0\.1:\d+$/.test(origin))
  const profile = join(dir, 'profile')
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('no-proxy-server')
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
  const allowNova = Promise.withResolvers<void>()
  app.on('session-created', session => {
    session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const url = new URL(details.url)
      if (phase !== 'connect' && url.origin === origin && url.pathname === '/web/')
        return void allowNova.promise.then(() => callback({ cancel: false }))
      callback({ cancel: url.origin !== origin })
    })
    session.setCertificateVerifyProc(({ hostname, certificate }, done) => {
      done(hostname === '127.0.0.1' && new X509Certificate(certificate.data).fingerprint256 === fingerprint ? 0 : -2)
    })
  })
  const offline = (): never => { throw Error('Offline UI test') }
  global.fetch = offline
  Object.assign(child, { spawn: offline, execFile: offline })
  require('node:https').request = require('node:tls').connect = offline
  const alerts: Electron.Notification[] = []
  Notification.isSupported = () => true
  Notification.prototype.show = function () { alerts.push(this) }
  Notification.prototype.close = function () { this.emit('close') }
  const errors: string[] = []
  app.on('web-contents-created', (_, contents) => {
    contents.on('preload-error', (_event, file, error) => errors.push(file + ': ' + error.message))
    contents.setBackgroundThrottling(false)
  })

  let splash: Electron.BrowserWindow | undefined
  app.on('browser-window-created', (_, win) => {
    win.show = win.focus = () => {}
    if (phase !== 'connect' && !splash) {
      splash = win
      return
    }
    const host = win.webContents
    const js = (expr: string) => host.executeJavaScript(`(() => {const $ = s => document.querySelector(s); return (${expr})})()`, true)
    async function until<T>(check: () => T | Promise<T>, description: string) {
      for (let n = 0; n < 180; n++) {
        const result = await check()
        if (result) return result
        await wait(40)
      }
      throw Error('Timeout waiting for ' + description)
    }
    const visible = (id: string) => until(() => js(`$('#${id}')?.checkVisibility()`), id)
    async function click(id: string) {
      await visible(id)
      await js(`$('#${id}').click()`)
    }
    async function capture(name: string) {
      const out = process.env.SB512_SCREENSHOTS
      if (!out) return
      mkdirSync(out, { recursive: true })
      await js('document.activeElement?.blur()')
      await js('document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))')
      writeFileSync(join(out, name + '.png'), (await host.capturePage()).resize({ width: 1320 }).toPNG())
    }
    host.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 840)
        if (phase === 'connect') {
          await click('elphgram')
          await visible('elphgram-server')
          await capture('elphgram')
          await js("$('#elphgram-server').value = 'http://127.0.0.1'")
          await click('elphgram-connect')
          await visible('elphgram-error')
          assert.equal(win.contentView.children.some(v => v instanceof WebContentsView), false)
          await js(`(() => {
            const input = $('#elphgram-server')
            input.value = ${JSON.stringify(origin + '/web/')}
            input.dispatchEvent(new Event('input', { bubbles: true }))
          })()`)
          await click('elphgram-connect')
        }
        if (splash) {
          const status = () => splash!.webContents.executeJavaScript(
            "document.querySelector('[data-step=elphgram]')?.dataset.status")
          await until(async () => await status() === 'running', 'waiting for the saved Nova server')
          assert.ok(!splash.isDestroyed())
          allowNova.resolve()
          const expected = phase === 'login' ? 'warning' : 'done'
          await until(async () => await status() === expected, 'splash Elphgram status ' + expected)
          await until(() => splash!.isDestroyed(), 'startup handoff')
          if (phase === 'login') {
            assert.equal(await js("$('#elphgram-status').textContent"), 'Вход')
            console.log('Elphgram startup detects when a saved server requires sign-in')
            return app.quit()
          }
        }
        const guest = await until(() => win.contentView.children.find(
          (view): view is Electron.WebContentsView =>
            view instanceof WebContentsView && view.webContents.getURL() === origin + '/web/',
        ), 'embedded web client')
        const wc = guest.webContents
        assert.notEqual(wc.session, host.session)
        const theme = (name: string) => until(() =>
          wc.executeJavaScript(`document.documentElement?.dataset.macTheme === '${name}'`), 'Nova theme ' + name)
        await theme(phase === 'restore' ? 'light' : 'mint')
        assert.ok(await wc.executeJavaScript("typeof spice === 'undefined' && typeof process === 'undefined' && typeof require === 'undefined'"))
        if (phase === 'restore') {
          assert.equal(guest.getVisible(), false, 'A restored guest must not cover the Studio start page')
          assert.equal(await wc.executeJavaScript("localStorage.getItem('nova-test')"), 'saved')
          await click('elphgram')
          await until(() => guest.getVisible(), 'restored session')
          await click('elphgram-settings')
          await click('elphgram-disconnect')
          await until(() => wc.isDestroyed() && !win.contentView.children.includes(guest), 'guest cleanup')
          assert.equal(await js("$('#elphgram-server').value"), '')
          assert.deepEqual(errors, [])
          console.log('Elphgram server and dedicated browser storage restored in the background')
          return app.quit()
        }
        const checkBounds = () => until(async () => {
          if (!guest.getVisible()) return false
          const viewport = await js("$('#elphgram-view').getBoundingClientRect().toJSON()")
          const actual = guest.getBounds()
          return actual.y > 0 && actual.height > 100 && actual.width > 400 &&
            (['x', 'y', 'width', 'height'] as const).every(key => Math.abs(viewport[key] - actual[key]) <= 1)
        }, 'native guest matching the chat viewport')
        await checkBounds()
        // Nova also changes routes without creating a new document.
        await wc.executeJavaScript(`
          const loginForm = document.createElement('form')
          document.body.append(loginForm)
          history.pushState(null, '', '/auth/login')
        `)
        await until(() => wc.executeJavaScript("!!document.querySelector('.elphgram-server')"), 'server on sign-in form')
        assert.equal(await wc.executeJavaScript("document.querySelector('.elphgram-server span').textContent"), origin)
        // Simulated page clicks must not open Studio settings. The local toolbar is available during login.
        await wc.executeJavaScript("document.querySelector('.elphgram-server').click()")
        await until(() => js("$('#elphgram-status').textContent === 'Вход'"), 'Studio login status')
        assert.equal(await js("$('#elphgram-config').checkVisibility()"), false)
        await click('elphgram-settings')
        await visible('elphgram-config')
        await click('elphgram-cancel')
        await checkBounds()
        await wc.executeJavaScript("loginForm.remove(); history.pushState(null, '', '/web/chats')")
        await until(() => wc.executeJavaScript("document.documentElement.hasAttribute('data-mac-design') && !document.querySelector('.elphgram-server')"), 'back to Nova chats')
        await wc.executeJavaScript("localStorage.setItem('nova-test','saved'); document.querySelector('#draft').value = 'Черновик'")
        await click('elphgram-settings')
        await visible('elphgram-config')
        await until(() => !guest.getVisible(), 'settings above guest')
        await capture('elphgram-settings')
        await click('elphgram-cancel')
        await checkBounds()
        await click('elphgram-settings')
        await js("$('#elphgram-theme').value = 'light'")
        await click('elphgram-connect')
        await theme('light')
        await checkBounds()
        win.setContentSize(920, 600)
        await until(() => js('innerWidth === 920'), 'narrow shell')
        await checkBounds()
        assert.ok(await js("$('header').scrollWidth <= $('header').clientWidth + 1"))
        await click('connections')
        await visible('ovirt-window')
        await until(() => !guest.getVisible(), 'modal above guest')
        await click('ovirt-close')
        await checkBounds()
        await click('notes')
        await until(() => !guest.getVisible(), 'other tab')
        await wc.executeJavaScript("document.title = '(7) Nova'")
        await until(() => js("$('#elphgram-badge').checkVisibility() && $('#elphgram-badge').textContent.trim() === '7'"), 'unread count')
        await wc.executeJavaScript(`
          window.banner = new Notification('Nova', {tag:'MESSAGE', body:'private text'})
          window.banner.onclick = () => { window.clicked = true }
          void 0
        `)
        const banner = await until(() => alerts[0], 'system notification')
        assert.equal(banner.body, 'Новое сообщение')
        banner.emit('click')
        await checkBounds()
        await until(() => wc.executeJavaScript('window.clicked'), 'native notification opening the source chat')
        assert.equal(await wc.executeJavaScript("document.querySelector('#draft').value"), 'Черновик')
        await click('elphgram-back')
        await until(() => !guest.getVisible(), 'return to workspace')
        assert.deepEqual(errors, [])
        console.log('Elphgram isolated guest, resizing, settings, overlays, unread, notification and draft passed')
        app.quit()
      } catch (error) {
        console.error(phase, error, errors)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
