// node test/ui/ovirt-https.cts after building the UI. No system trust changes or real credentials.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { X509Certificate }: typeof import('node:crypto') = require('node:crypto')
const { once }: typeof import('node:events') = require('node:events')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
}: typeof import('node:fs') = require('node:fs')
const { createServer }: typeof import('node:https') = require('node:https')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')

const phases = ['confirm', 'restore', 'rotated']
const vm = { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Ubuntu · dev', status: 'up' }
const login = 'demo@profile'
const password = 'demo-https-123&+'
const token = 'demo-only-token'
const prefix = join(tmpdir(), 'spicebridge-ovirt-https-')

function certificates(dir: string) {
  const openssl =
    ['/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'].find(existsSync) ?? 'openssl'
  const issue = (name: string, cn: string, options: string[]) => {
    child.execFileSync(
      openssl,
      [
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-x509',
        '-sha256',
        '-keyout',
        name + '.key',
        '-out',
        name + '.pem',
        '-subj',
        '/O=Eltex Developer Studio Laboratory/CN=' + cn,
        ...options,
      ],
      { cwd: dir, stdio: 'pipe' },
    )
    return readFileSync(join(dir, name + '.pem'), 'utf8')
  }
  const ca = issue('root', 'Eltex Developer Studio Test Certificate Authority', [
    '-days',
    '3650',
    '-addext',
    'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ])
  const leaf = (name: string) => {
    const pem = issue(name, '127.0.0.1', [
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-days',
      '2',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment',
    ])
    const cert = new X509Certificate(pem)
    assert.ok(cert.verify(new X509Certificate(ca).publicKey))
    assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1')
    return {
      tls: { key: readFileSync(join(dir, name + '.key')), cert: pem + ca },
      fingerprint: cert.fingerprint256,
    }
  }
  return [leaf('first'), leaf('next')]
}

async function run() {
  const dir = mkdtempSync(prefix)
  try {
    const [first, next] = certificates(dir)
    assert.notEqual(first.fingerprint, next.fingerprint)
    const profile = join(dir, 'gui')
    mkdirSync(profile, { mode: 0o700 })
    const requests: string[] = []
    let stage: string, requestError: unknown
    // Keep the address and CA unchanged. Only the server leaf changes on the final launch.
    async function respond(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) {
      const action = req.method + ' ' + req.url
      requests.push(action)
      assert.ok(
        stage === 'restore' || (stage === 'confirm' && existsSync(join(dir, 'approved'))),
        'HTTP request before certificate approval during ' + stage + ': ' + action,
      )
      res.setHeader('content-type', 'application/json')
      res.setHeader('connection', 'close')
      if (action === 'POST /ovirt-engine/sso/oauth/token') {
        let body = ''
        for await (const chunk of req) body += chunk
        const data = new URLSearchParams(body)
        assert.equal(data.get('username'), login)
        assert.equal(data.get('password'), password)
        res.end(JSON.stringify({ access_token: token }))
      } else {
        assert.equal(action, 'GET /ovirt-engine/api/vms')
        assert.equal(req.headers.authorization, 'Bearer ' + token)
        res.end(JSON.stringify({ vm: [vm] }))
      }
    }
    const server = createServer(first.tls, (req, res) => {
      respond(req, res).catch((error) => {
        requestError ??= error
        res.writeHead(500).end()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const origin = 'https://127.0.0.1:' + address.port
      for (stage of phases) {
        requests.length = 0
        const rotated = stage === 'rotated'
        const saved = rotated && readFileSync(join(profile, 'ovirt.json'), 'utf8')
        if (rotated) server.setSecureContext(next.tls)
        const fingerprint = rotated ? next.fingerprint : first.fingerprint
        const test = child.spawn(require('electron'), [__filename, dir, stage, origin, fingerprint], {
          stdio: 'inherit',
          timeout: 30000,
        })
        const [code, signal] = await once(test, 'exit')
        if (requestError) throw requestError
        assert.equal(code, 0, 'Electron failed during ' + stage + (signal ? ' (' + signal + ')' : ''))
        assert.deepEqual(requests, rotated ? [] : ['POST /ovirt-engine/sso/oauth/token', 'GET /ovirt-engine/api/vms'])
        if (rotated)
          assert.equal(
            readFileSync(join(profile, 'ovirt.json'), 'utf8'),
            saved,
            'Rejecting a rotated certificate changed the profile',
          )
      }
      console.log('oVirt HTTPS: approval before login, saved trust and rejection of a rotated leaf passed')
    } finally {
      server.close()
      server.closeAllConnections()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (!process.versions.electron) {
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
} else runElectron()

function runElectron() {
  const { app, safeStorage }: typeof import('electron') = require('electron')
  const [dir, stage, origin, fingerprint] = process.argv.slice(-4)
  assert.ok(dir.startsWith(prefix) && phases.includes(stage) && /^https:\/\/127\.0\.0\.1:\d+$/.test(origin))
  app.setPath('userData', join(dir, 'gui'))
  app.setPath('sessionData', join(dir, 'gui'))
  app.setActivationPolicy('prohibited')
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('no-proxy-server')
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
  app.on('session-created', (session) => {
    session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      callback({ cancel: new URL(details.url).origin !== origin })
    })
  })
  // Leave Electron's TLS validation and Chromium network stack intact. Isolate other startup work.
  const offline = (): never => {
    throw Error('Offline HTTPS test')
  }
  global.fetch = offline
  Object.assign(child, { execFile: offline, spawn: offline })
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.isAsyncEncryptionAvailable = async () => true
  safeStorage.encryptString = (s) => Buffer.from(s).reverse()
  safeStorage.decryptString = (b) => Buffer.from(b).reverse().toString('utf8')
  safeStorage.encryptStringAsync = async (s) => safeStorage.encryptString(s)
  safeStorage.decryptStringAsync = async (b) => ({
    result: safeStorage.decryptString(b),
    shouldReEncrypt: false,
  })

  async function exercise(step: string, { stage, origin, login, password, fingerprint, id }: Record<string, string>) {
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!
    const visible = (selector: string) => get(selector)?.checkVisibility()
    const check = (val: unknown, msg: string) => {
      if (!val) throw Error(msg)
    }
    async function wait(selector: string) {
      const end = performance.now() + 9000
      while (!visible(selector)) {
        if (performance.now() >= end || visible('#ovirt-message.error'))
          throw Error('Expected ' + selector + ' · ' + get('#ovirt-message').textContent)
        await new Promise(requestAnimationFrame)
      }
    }
    const click = (sel: string) => {
      check(visible(sel) && !get<HTMLInputElement | HTMLButtonElement>(sel).disabled, 'Unavailable: ' + sel)
      get(sel).click()
    }
    const fill = (sel: string, value: string) => {
      check(visible(sel), 'Hidden field: ' + sel)
      get<HTMLInputElement>(sel).value = value
      get(sel).dispatchEvent(new Event('input', { bubbles: true }))
    }
    const prompt = async () => {
      await wait('#ovirt-window #ovirt-trust')
      check(get('#ovirt-fingerprint').textContent.trim() === fingerprint, 'Expected SHA-256 of current leaf')
      check(!get<HTMLInputElement>('#ovirt-password').value, 'Clear password while confirming')
    }
    if (step === 'open') {
      click('#connections')
      if (stage === 'confirm') {
        await wait('#ovirt-address')
        fill('#ovirt-name', 'Лаборатория')
        fill('#ovirt-address', origin)
        fill('#ovirt-username', login)
        fill('#ovirt-password', password)
        click('#ovirt-remember')
        click('#ovirt-save')
        await prompt()
        click('#ovirt-reject')
        await wait('#ovirt-password')
        check(!get<HTMLInputElement>('#ovirt-password').value, 'Clear password on rejection')
        check(
          !(
            await (window as typeof window & { spice: import('../../src/shared/ipc.ts').Client }).spice.ovirt({
              type: 'state',
            })
          ).profiles.length,
          'Rejection saved a new profile',
        )
        fill('#ovirt-password', password)
        click('#ovirt-save')
        await prompt()
        return
      }
      if (stage === 'rotated') {
        await prompt()
        click('#ovirt-reject')
        await wait('#ovirt-password')
        check(
          !visible('#ovirt-trust') && !get<HTMLInputElement>('#ovirt-password').value,
          'Dismiss rotated certificate prompt',
        )
        return
      }
    } else {
      click('#ovirt-accept')
    }
    await wait('#ovirt-vms [data-vm="' + id + '"]')
    const state = await (window as typeof window & { spice: import('../../src/shared/ipc.ts').Client }).spice.ovirt({
      type: 'state',
    })
    check(state.profiles.length === 1 && state.profiles[0].saved, 'One saved profile expected')
    check(state.profiles[0].fingerprint === fingerprint, 'Expected saved certificate fingerprint')
  }

  app.once('browser-window-created', (_, win) => {
    win.show = () => {}
    const wc = win.webContents
    wc.setBackgroundThrottling(false)
    const args = JSON.stringify({ stage, origin, login, password, fingerprint, id: vm.id })
    async function step(name: string) {
      const script = '(' + exercise + ')(' + JSON.stringify(name) + ',' + args + ')'
      const error = await wc.executeJavaScript(script + '.catch(e => e.message)', true)
      if (error) throw Error(name + ': ' + error)
    }
    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 840)
        await step('open')
        if (stage === 'confirm') {
          const folder = process.env.SB512_SCREENSHOTS
          if (folder) {
            mkdirSync(folder, { recursive: true })
            await wc.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
            const frame = await wc.capturePage()
            writeFileSync(join(folder, 'ovirt-trust.png'), frame.resize({ width: 1320 }).toPNG())
          }
          writeFileSync(join(dir, 'approved'), '')
          await step('accept')
        }
        app.quit()
      } catch (error) {
        console.error(stage, error)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
