// Run with node test/ui/ovirt.cts after building the UI. No Engine, VM, or Keychain access.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { EventEmitter }: typeof import('node:events') = require('node:events')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
}: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')

const phases = ['configure', 'restore', 'signed-out', 'removed']
if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'spicebridge-ovirt-'))
  try {
    for (const phase of phases) {
      const result = child.spawnSync(require('electron'), [__filename, profile, phase], {
        stdio: 'inherit',
        timeout: 30000,
      })
      if (result.error) throw result.error
      assert.equal(result.status, 0, 'Electron oVirt test failed during ' + phase)
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, net, safeStorage, utilityProcess }: typeof import('electron') = require('electron')
  const [profile, phase] = process.argv.slice(-2)
  assert.ok(phases.includes(phase) && profile.startsWith(join(tmpdir(), 'spicebridge-ovirt-')))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setActivationPolicy('prohibited')
  function offline(): never {
    throw Error('Offline oVirt UI test')
  }
  global.fetch = offline
  Object.assign(child, { execFile: offline, spawn: offline })
  // Make both sync and async storage local to this process.
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.isAsyncEncryptionAvailable = async () => true
  safeStorage.encryptString = (s) => Buffer.from(s).reverse()
  safeStorage.decryptString = (b) => Buffer.from(b).reverse().toString('utf8')
  safeStorage.encryptStringAsync = async (s) => safeStorage.encryptString(s)
  safeStorage.decryptStringAsync = async (b) => ({
    result: safeStorage.decryptString(b),
    shouldReEncrypt: false,
  })

  const running = '11111111-1111-4111-8111-111111111111'
  const stopped = '22222222-2222-4222-8222-222222222222'
  const vms = [
    { id: running, name: 'Ubuntu · dev', status: 'up' },
    { id: stopped, name: 'Debian 13 · тест', status: phase === 'configure' ? 'up' : 'down' },
    { id: '33333333-3333-4333-8333-333333333333', name: 'build-server', status: 'up' },
    { id: '44444444-4444-4444-8444-444444444444', name: 'test-lab', status: 'down' },
  ]
  const password = 'demo-test-&+secret'
  const invalid = 'wrong-password'
  const token = 'demo-api-token'
  const origin = 'https://ovirt.example.test'
  const requests: string[] = [],
    unexpected: string[] = [],
    tickets: string[] = [],
    workerTickets: string[] = []
  net.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const path = url.pathname
    const method = options.method || 'GET'
    const headers = new Headers(options.headers)
    requests.push(path)
    if (url.origin === origin) {
      if (path === '/ovirt-engine/sso/oauth/token' && method === 'POST') {
        assert.ok(typeof options.body === 'string')
        const body = new URLSearchParams(options.body)
        assert.equal(body.get('username'), 'demo@profile')
        if (body.get('password') === invalid) return Response.json({ error: invalid }, { status: 401 })
        assert.equal(body.get('password'), password)
        return Response.json({ access_token: token })
      }
      assert.equal(headers.get('authorization'), 'Bearer ' + token)
      const list = '/ovirt-engine/api/vms'
      if (path === list && method === 'GET') return Response.json({ vm: vms })
      const vm = vms.find((vm) => path === list + '/' + vm.id)
      if (vm && method === 'GET') return Response.json(vm)
      const consoles = list + '/' + running + '/graphicsconsoles'
      if (path === consoles && method === 'GET')
        return Response.json({
          graphics_console: [
            { id: '1', protocol: 'vnc' },
            { id: '2', protocol: 'spice' },
          ],
        })
      if (path === consoles + '/2/remoteviewerconnectionfile' && method === 'POST') {
        const ticket = 'ticket-' + phase + '-' + (tickets.length + 1)
        tickets.push(ticket)
        return Response.json({
          remote_viewer_connection_file: [
            '[virt-viewer]',
            'type=spice',
            'host=127.0.0.1',
            'port=1',
            'title=demo:%d',
            'password=' + ticket,
          ].join('\n'),
        })
      }
    }
    unexpected.push(method + ' ' + path)
    throw Error('Unexpected request during oVirt test')
  }

  // Exercise the normal session and MessagePort path without opening any SPICE socket.
  function fork() {
    const worker = new EventEmitter()
    const postMessage = (
      message: { kind: string; options: { password: string } },
      ports: Electron.MessagePortMain[],
    ) => {
      if (message.kind !== 'start') return
      workerTickets.push(message.options.password)
      ports[0].postMessage({ type: 'error', message: 'Test disconnect' })
      worker.emit('message', { type: 'done' })
      ports[0].close()
    }
    return Object.assign(worker, { postMessage })
  }
  Object.assign(utilityProcess, { fork })

  async function exercise(
    step: string,
    { running, stopped, password, invalid, token, origin }: Record<string, string>,
  ) {
    const get = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!
    const visible = (sel: string) => !!get(sel)?.checkVisibility()
    const check = (val: unknown, msg: string) => {
      if (!val) throw Error(msg)
    }
    const state = async () => {
      const result = await (window as typeof window & { spice: import('../../src/shared/ipc.ts').Client }).spice.ovirt({
        type: 'state',
      })
      check(
        [password, invalid, token].every((secret) => !JSON.stringify(result).includes(secret)),
        'Secret in state',
      )
      return result.profiles
    }
    async function until(fn: () => boolean | Promise<boolean>, msg: string) {
      const end = performance.now() + 5000
      while (!(await fn())) {
        check(performance.now() < end, 'Timed out: ' + msg)
        await new Promise(requestAnimationFrame)
      }
    }
    const click = (sel: string) => {
      check(visible(sel) && !get<HTMLInputElement | HTMLButtonElement>(sel).disabled, 'Unavailable: ' + sel)
      get(sel).click()
    }
    const fill = (sel: string, value: string) => {
      check(visible(sel), 'Missing field: ' + sel)
      get<HTMLInputElement>(sel).value = value
      get(sel).dispatchEvent(new Event('input', { bubbles: true }))
    }
    const checkLogin = (profile = 'profile') => {
      check(get<HTMLInputElement>('#ovirt-username').value === 'demo', 'Login field contains the username only')
      check(get<HTMLInputElement>('#ovirt-profile').value === profile, 'Separate authentication profile')
      check(
        visible('#ovirt-login-preview') && get('#ovirt-login-preview').textContent === 'demo@' + profile,
        'Preview of the full oVirt login',
      )
    }
    const row = (id: string) => '#ovirt-vms [data-vm="' + id + '"]'
    const toggle = (id: string) => row(id) + ' input[type=checkbox]'
    const failed = async () => {
      await until(() => visible('#retry') && get('#state-detail').textContent === 'Test disconnect', 'SPICE worker')
      check(document.querySelectorAll('#tabs .tab').length === 1, 'Expected one tab')
      check(!document.body.innerText.includes('ticket-'), 'Secret in UI')
    }
    if (step === 'form' || step === 'removed') {
      check(!visible('#tabs'), 'Empty VM strip takes no space')
      check(
        get('.brand').getBoundingClientRect().right === get('#connections').getBoundingClientRect().left,
        'Connections follows the brand when no VM is open',
      )
      click('#connections')
      await until(() => visible('#ovirt-address'), 'New server form')
      check(!(await state()).length && !get<HTMLInputElement>('#ovirt-password').value, 'Empty server list')
      check(!get<HTMLInputElement>('#ovirt-remember').checked, 'Saving a password must be opt-in')
      if (step === 'removed') return
      fill('#ovirt-name', 'Лаборатория')
      fill('#ovirt-address', origin + '/ovirt-engine/web-ui/?locale=en_US')
      fill('#ovirt-username', 'demo@realm')
      fill('#ovirt-profile', 'profile')
      check(get('#ovirt-login-preview').textContent === 'demo@realm@profile', 'Keep the UPN before the profile')
      fill('#ovirt-username', 'demo')
      fill('#ovirt-profile', 'profile')
      checkLogin()
      fill('#ovirt-password', password)
      click('#ovirt-remember')
    } else if (step === 'reject') {
      const before = await state()
      fill('#ovirt-password', invalid)
      if (before.length) fill('#ovirt-name', 'Invalid edit')
      click('#ovirt-save')
      await until(() => visible('#ovirt-message.error'), 'Rejected password')
      check(get('#ovirt-message').textContent.includes('войти'), 'Login error')
      check(visible('#ovirt-password') && !get<HTMLInputElement>('#ovirt-password').value, 'Clear rejected password')
      check(!document.body.innerText.includes(invalid), 'Do not echo server error body')
      check(JSON.stringify(await state()) === JSON.stringify(before), 'Failed login changed profiles')
    } else if (step === 'save') {
      fill('#ovirt-password', password)
      click('#ovirt-save')
      await until(() => visible(row(running)), 'VM list after saving')
      check((await state())[0].address === origin, 'Normalize pasted portal URL')
      check(!get<HTMLInputElement>('#ovirt-password').value, 'Clear password after save')
      for (const id of [running, stopped]) {
        click(toggle(id))
        await until(
          async () =>
            (await state())[0].autoConnect.includes(id) &&
            get<HTMLInputElement>(toggle(id))?.checked &&
            !get<HTMLInputElement>(toggle(id)).disabled,
          'Save startup choice',
        )
      }
      check(get(row(running)).textContent.includes('Ubuntu · dev'), 'VM name')
      fill('#ovirt-search', ' ТеСт ')
      check(visible(row(stopped)) && !visible(row(running)), 'Search ignores case and surrounding spaces')
      fill('#ovirt-search', 'missing-vm')
      check(!get('#ovirt-vms [data-vm]') && visible('#ovirt-vms p'), 'No search matches')
      fill('#ovirt-search', '')
      check(
        get<HTMLInputElement>(toggle(running)).checked && get<HTMLInputElement>(toggle(stopped)).checked,
        'Filtering preserves selection',
      )
    } else if (step === 'connect') {
      click(row(running) + ' button')
      await failed()
      check(!visible('#ovirt-window'), 'Dismiss settings after connecting')
    } else if (step === 'toolbar-wide' || step === 'toolbar-narrow') {
      const width = step === 'toolbar-wide' ? 1320 : 920
      await until(() => innerWidth === width, 'Resize to ' + width)
      const header = [...document.querySelectorAll<HTMLElement>('header > :is(button, #tabs)')]
      const [tabs, ...tools] = header
      const panels = [...document.querySelectorAll<HTMLButtonElement>('body > nav > button')].slice(-4)
      check(header.map((e) => e.id).join() === 'tabs,connections,tftp,validator,terminal,mail,elphgram,notes', 'Header order')
      check(panels.map((e) => e.id).join() === 'clipboard,mcp,codex,settings', 'Session toolbar order')
      const reachable = (button: HTMLElement) => {
        const { x, y, width, height } = button.getBoundingClientRect()
        return (
          button.checkVisibility() &&
          !('disabled' in button && button.disabled) &&
          width > 0 &&
          height > 0 &&
          button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        )
      }
      for (const bar of [get('header'), get('body > nav')]) {
        check(bar.scrollWidth <= bar.clientWidth + 1, bar.tagName + ' overflows at ' + width)
      }
      for (const button of [...tools, ...panels]) {
        check(reachable(button), 'Unreachable ' + button.id)
      }
      const base = getComputedStyle(panels[0])
      for (const button of panels.slice(1, 3)) {
        const style = getComputedStyle(button)
        for (const prop of [
          'height',
          'paddingInline',
          'gap',
          'color',
          'backgroundColor',
          'borderColor',
          'fontSize',
          'fontWeight',
        ] as const) {
          check(style[prop] === base[prop], button.id + ' differs from clipboard in ' + prop)
        }
        const icon = getComputedStyle(button.querySelector('svg')!)
        check(
          icon.color === base.color && icon.width === getComputedStyle(panels[0].querySelector('svg')!).width,
          'Mismatched icon for ' + button.id,
        )
      }
      const fixed = tools.map((button) => button.getBoundingClientRect().left)
      check(
        visible('.brand') &&
          get('.brand').getBoundingClientRect().right <= tabs.getBoundingClientRect().left &&
          tabs.getBoundingClientRect().right < fixed[0],
        'VM tabs fit between the brand and Connections',
      )
      check(reachable(get('#tabs .select-tab')) && reachable(get('#tabs .close-tab')), 'Active VM tab is accessible')
      const copies = Array.from({ length: 12 }, () => tabs.firstElementChild!.cloneNode(true) as Element)
      tabs.append(...copies)
      check(tabs.scrollWidth > tabs.clientWidth && tabs.clientWidth > 0, 'Extra VM tabs scroll inside their strip')
      tabs.scrollLeft = tabs.scrollWidth
      check(
        fixed.every((left, i) => tools[i].getBoundingClientRect().left === left && reachable(tools[i])),
        'Fixed header buttons',
      )
      check(tabs.scrollLeft > 0 && reachable(get('#tabs .tab:last-child .close-tab')), 'Last VM tab is accessible')
      for (const copy of copies) copy.remove()
    } else if (step === 'restore') {
      await failed()
      click('#retry')
      await failed()
      click('#tabs .close-tab')
      click('#connections')
      await until(() => visible(row(stopped)), 'Restored server')
      check(
        get<HTMLInputElement>(toggle(running)).checked && get<HTMLInputElement>(toggle(stopped)).checked,
        'Startup choices persist',
      )
      check(get<HTMLButtonElement>(row(stopped) + ' button').disabled, 'Cannot connect to a powered-off VM')
      click('#ovirt-edit')
      checkLogin()
      check((await state())[0].username === 'demo@profile', 'Restore the full oVirt login')
      const secret = get<HTMLInputElement>('#ovirt-password')
      check(!secret.value && !secret.required, 'Saved password is absent from the edit form')
      fill('#ovirt-profile', 'other')
      checkLogin('other')
      check(secret.required && secret.validity.valueMissing, 'Changing the profile requires a new password')
      fill('#ovirt-profile', 'profile')
      checkLogin()
      check(!secret.value && !secret.required && secret.validity.valid, 'Allow reuse for the original profile')
    } else if (step === 'forget') {
      fill('#ovirt-name', 'Лаборатория')
      click('#ovirt-remember')
      click('#ovirt-save')
      await until(() => visible(row(running)), 'Change to session-only password')
      const [server] = await state()
      check(!server.saved && !server.autoConnect.length, 'Forget password and clear startup choices')
      for (const id of [running, stopped])
        check(
          get<HTMLInputElement>(toggle(id)).disabled && !get<HTMLInputElement>(toggle(id)).checked,
          'No automatic login without saved password',
        )
      check(!get<HTMLButtonElement>(row(running) + ' button').disabled, 'Manual connection still available')
    } else if (step === 'signed-out') {
      click('#connections')
      await until(() => visible('#ovirt-password'), 'Require login again after restart')
      checkLogin()
      check((await state())[0].username === 'demo@profile', 'Preserve the full login without a saved password')
      check(
        !get<HTMLInputElement>('#ovirt-password').value && get<HTMLInputElement>('#ovirt-password').required,
        'Session password forgotten',
      )
      check(!get<HTMLInputElement>('#ovirt-remember').checked, 'Saving remains disabled')
      click('#ovirt-delete')
      click('#ovirt-confirm')
      await until(async () => !(await state()).length, 'Remove server')
    }
  }

  app.once('browser-window-created', (_, win) => {
    win.show = () => {}
    const wc = win.webContents
    wc.setBackgroundThrottling(false)
    const args = JSON.stringify({ running, stopped, password, invalid, token, origin })
    const run = async (step: string) => {
      const script = '(' + exercise + ')(' + JSON.stringify(step) + ',' + args + ')'
      const error = await wc.executeJavaScript(script + '.catch(e => e.message)', true)
      if (error) throw Error(step + ': ' + error)
    }
    const file = join(profile, 'ovirt.json')
    const snapshot = () => (existsSync(file) ? readFileSync(file, 'utf8') : '')
    const reject = async () => {
      const before = snapshot()
      await run('reject')
      assert.equal(snapshot(), before, 'Rejected password must not create or overwrite a profile')
    }
    const capture = async (name: string, area?: Electron.Rectangle) => {
      const folder = process.env.SB512_SCREENSHOTS
      if (!folder) return
      mkdirSync(folder, { recursive: true })
      await wc.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
      const frame = await wc.capturePage(area)
      writeFileSync(join(folder, name + '.png'), frame.resize({ width: area?.width ?? 1320 }).toPNG())
    }
    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 840)
        if (phase === 'configure') {
          await run('form')
          await capture('ovirt-form')
          await reject()
          await capture('ovirt-error')
          await run('save')
          await capture('ovirt-machines')
          await run('connect')
          await run('toolbar-wide')
          await capture('header', { x: 0, y: 0, width: 1320, height: 98 })
          win.setContentSize(920, 600)
          await run('toolbar-narrow')
          win.setContentSize(1320, 840)
          const contents = readFileSync(file, 'utf8')
          for (const secret of [password, token, ...tickets]) assert.ok(!contents.includes(secret))
        } else if (phase === 'restore') {
          await run('restore')
          await reject()
          await run('forget')
        } else {
          await run(phase)
          assert.equal(requests.length, 0, 'No requests without saved credentials')
        }
        assert.deepEqual(unexpected, [], 'No power actions or connections to other machines')
        assert.equal(tickets.length, { configure: 1, restore: 2 }[phase] ?? 0, 'Fresh ticket on every attempt')
        assert.deepEqual(workerTickets, tickets, 'Pass only the newly issued ticket to SPICE')
        if (phase === 'removed') {
          console.log('oVirt login, search, selective startup, fresh tickets, password settings and removal passed')
        }
        app.quit()
      } catch (error) {
        console.error(phase, error, unexpected)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
