// Run with Node after building the app. No physical serial port is opened.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { once }: typeof import('node:events') = require('node:events')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'sb512-terminal-ui-')
if (!process.versions.electron) {
  const profile = mkdtempSync(prefix)
  try {
    const { error, status } = child.spawnSync(require('electron'), [__filename, profile], {
      stdio: 'inherit',
      timeout: 30000,
    })
    if (error) throw error
    assert.equal(status, 0, 'Terminal UI test failed')
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, ipcMain }: typeof import('electron') = require('electron')
  const { serialIdentity }: typeof import('../../src/serial/api.ts') = require('../../src/serial/api.ts')
  const profile = process.argv.at(-1)
  assert.ok(profile && profile.startsWith(prefix), 'Run with node test/ui/terminal-ui.cts')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  global.fetch = () => {
    throw Error('Offline UI test')
  }
  Object.assign(child, { execFile: global.fetch, spawn: global.fetch })

  const adapter = { manufacturer: 'FTDI', vendorId: '0403', productId: '6001', serialNumber: 'A502' }
  const devices = [
    { path: '/dev/cu.usbserial-A502', ...adapter },
    { path: '/dev/tty.usbserial-A502', ...adapter },
    { path: '/dev/cu.usbmodem1101', manufacturer: 'STMicroelectronics', vendorId: '0483', productId: '374B' },
  ]
  const bootLines = [
    '\x1b[1;36mU-Boot 2025.10\x1b[0m  (Oct 06 2025 - 08:42:16 +0000)',
    '',
    'CPU:   ARM Cortex-A53, 4 cores at 1.2 GHz',
    'Model: EDS development board',
    'DRAM:  512 MiB',
    'MMC:   mmc@10000000: 0',
    'Loading Environment from SPIFlash... \x1b[32mOK\x1b[0m',
    'In:    serial',
    'Out:   serial',
    'Err:   serial',
    'Net:   eth0: ethernet@20000000',
    '',
    'Hit any key to stop autoboot:  0',
    '\x1b[1;32m=>\x1b[0m printenv ipaddr serverip',
    'ipaddr=192.0.2.10',
    'serverip=192.0.2.1',
    '\x1b[1;32m=>\x1b[0m tftpboot 0x42000000 firmware.itb',
    'Using ethernet@20000000 device',
    'TFTP from server 192.0.2.1; our IP address is 192.0.2.10',
    "Filename 'firmware.itb'.",
    'Load address: 0x42000000',
    'Loading: \x1b[36m##################################################\x1b[0m',
    '         8.4 MiB/s',
    'done',
    'Bytes transferred = 4194304 (400000 hex)',
    '\x1b[1;32m=>\x1b[0m ',
  ]

  const grid = [
    [...bootLines.slice(0, 5), bootLines[6], ...bootLines.slice(11, 16), '\x1b[1;32m=>\x1b[0m '],
    [
      '\x1b[1;32mroot@gateway\x1b[0m:~# ip -br addr',
      'lo               UNKNOWN    127.0.0.1/8',
      'eth0             \x1b[32mUP\x1b[0m         192.0.2.1/24',
      'br-lan           \x1b[32mUP\x1b[0m         10.1.0.1/24',
      '\x1b[1;32mroot@gateway\x1b[0m:~# ping -c 2 192.0.2.2',
      'PING 192.0.2.2 (192.0.2.2) 56(84) bytes of data.',
      '64 bytes from 192.0.2.2: icmp_seq=1 ttl=64 time=0.42 ms',
      '64 bytes from 192.0.2.2: icmp_seq=2 ttl=64 time=0.35 ms',
      '',
      '--- 192.0.2.2 ping statistics ---',
      '2 packets transmitted, 2 received, \x1b[32m0% packet loss\x1b[0m',
      '\x1b[1;32mroot@gateway\x1b[0m:~# ',
    ],
    [
      '\x1b[1;36mlab-sw-01#\x1b[0m show interfaces status',
      '',
      'Port    Name           Status       VLAN  Speed  Duplex',
      '------  -------------  -----------  ----  -----  ------',
      'Gi1/1   gateway        \x1b[32mconnected\x1b[0m       10   1000  full',
      'Gi1/2   dev-board      \x1b[32mconnected\x1b[0m       10    100  full',
      'Gi1/3   access-point   \x1b[32mconnected\x1b[0m       20   1000  full',
      'Gi1/4   test-bench     \x1b[33mdisabled\x1b[0m        20      -     -',
      'Gi1/5   lab-nas        \x1b[32mconnected\x1b[0m       20   1000  full',
      'Gi1/6   uplink         \x1b[32mconnected\x1b[0m    trunk   1000  full',
      '',
      '\x1b[1;36mlab-sw-01#\x1b[0m ',
    ],
    [
      '\x1b[1;32mroot@ap-01\x1b[0m:~# iw dev wlan0 info',
      'Interface wlan0',
      '        ifindex 9',
      '        wdev 0x1',
      '        addr 02:00:00:00:00:02',
      '        ssid \x1b[36mLab-5G\x1b[0m',
      '        type AP',
      '        wiphy 0',
      '        channel 36 (5180 MHz), width: 80 MHz',
      '        txpower 18.00 dBm',
      '',
      '\x1b[1;32mroot@ap-01\x1b[0m:~# ',
    ],
  ]

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    wc.on('console-message', (event) => {
      if (event.level === 'error') console.error('Renderer error on line ' + event.lineNumber, event.message)
    })
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    const js = (code: string) =>
      wc.executeJavaScript(`(() => {const $ = s => document.querySelector(s); return (${code})})()`, true)
    const click = (selector: string) => js(`$('${selector}').click()`)
    async function choose(field: string, value: string) {
      await click('#terminal-' + field)
      assert.ok(
        await js(`(() => {
      const menu = $('#terminal-${field}-menu')
      const rect = menu.getBoundingClientRect()
      return menu.checkVisibility() && rect.width > 0 && rect.height > 0 &&
        rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
    })()`),
        field + ' menu fits in the window',
      )
      await click(`#terminal-${field}-menu [data-value="${value}"]`)
    }
    const input = (selector: string, value: string) =>
      js(`(() => {
    const input = $('${selector}')
    input.value = ${JSON.stringify(value)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
    const output = "$('#terminal-screen .xterm-rows')?.textContent"
    const typeText = (text: string) =>
      js(`document.activeElement.dispatchEvent(new InputEvent('input', {
    data: ${JSON.stringify(text)}, inputType: 'insertText', bubbles: true
  }))`)
    function enter() {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    async function restart(expected: 'done' | 'skipped' | 'warning') {
      const loaded = once(wc, 'did-finish-load')
      const restored = once(ipcMain, 'terminal-restored')
      wc.reload()
      await loaded
      const [event, result] = await restored
      assert.equal(event.sender, wc)
      assert.equal(result, expected)
    }
    async function reload() {
      await restart('skipped')
      await click('#terminal')
      await until("!$('#terminal-toggle').disabled")
    }
    async function until(condition: string | (() => boolean)) {
      for (let i = 0; i < 100; i++) {
        if (typeof condition === 'function' ? condition() : await js(condition)) return
        await wait(35)
      }
      throw Error('Timed out waiting for ' + condition)
    }
    async function capture(name: string) {
      const dir = process.env.SB512_SCREENSHOTS
      if (!dir) return
      mkdirSync(dir, { recursive: true })
      // Hidden Electron windows may return a stale frame after a resize or animation.
      async function paint() {
        wc.invalidate()
        await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      }
      await paint()
      await wait(180)
      await paint()
      const frame = await wc.capturePage()
      writeFileSync(join(dir, name + '.png'), frame.resize({ width: win.getContentSize()[0] }).toPNG())
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 860)
        wc.focus()
        // Exercise the real packaged binding and preload first. Keep real device names out of test output.
        assert.ok(await js("window.spice.serial({type:'list'}).then(s => Array.isArray(s.ports))"))
        let ports = devices.slice(0, 2)
        const commands: Exclude<import('../../src/serial/api.ts').SerialCommand, { type: 'list' }>[] = []
        let session = 30
        let unavailable = ''
        const identity = (path: string) => serialIdentity(ports.find(p => p.path === path)!)
        const sessions = new Map<string, number>()
        const receive = (data: string | Buffer, id = session) =>
          wc.send('serial-event', { type: 'data', id, data: Buffer.from(data) })
        ipcMain.removeHandler('serial')
        ipcMain.handle('serial', (_, cmd) => {
          if (cmd.type === 'list') return { ports }
          commands.push(cmd)
          if (cmd.type === 'open') {
            if (cmd.options.path === unavailable) return { error: 'Устройство отключено.' }
            // A board can send its banner before the open reply reaches the renderer.
            if (++session === 31) receive(bootLines.join('\r\n'))
            sessions.set(cmd.options.path, session)
            return { id: session, identity: identity(cmd.options.path) }
          }
          if (cmd.type === 'close') wc.send('serial-event', { type: 'closed', id: cmd.id })
          return {}
        })

        await click('#terminal')
        await until("$('#terminal-page').checkVisibility() && $('main').inert")
        const count = 'document.querySelectorAll("#terminal-ports button[data-path]").length'
        await until(count + ' === 2')
        ports = devices
        await click('#terminal-refresh')
        await until(count + ' === 3')
        await input('#terminal-filter', 'tty.usb')
        await until(
          'Array.from(document.querySelectorAll("#terminal-ports button[data-path]")).filter(p => p.checkVisibility()).length === 1',
        )
        await click('#terminal-ports button[data-path="/dev/tty.usbserial-A502"]')
        await input('#terminal-filter', '')
        await choose('presets', '9600')
        assert.equal(await js("$('#terminal-baud').value"), '9600')
        await input('#terminal-baud', '0')
        assert.ok(await js("$('#terminal-toggle').disabled"))
        await input('#terminal-baud', '115200')
        await click('#terminal-toggle')
        await until("$('#terminal-indicator').checkVisibility() && !$('#terminal-toggle').disabled")
        assert.deepEqual(commands[0], {
          type: 'open',
          options: { path: devices[1].path, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flow: 'none' },
        })
        assert.ok(await js("$('#terminal-baud').disabled"))
        await until(output + "?.includes('4194304')")
        assert.ok(!(await js(output)).includes('\x1b'))
        await typeText('iminfo 0x42000000')
        enter()
        const sent = (start = 0) =>
          Buffer.concat(
            commands
              .slice(start)
              .filter((c) => c.type === 'write')
              .map((c) => c.data),
          ).toString()
        await until(() => sent().includes('\r'))
        assert.equal(sent(), 'iminfo 0x42000000\r')
        receive(
          sent() +
            '\n   FIT image found\r\n   Verifying Hash Integrity ... sha256+ \x1b[32mOK\x1b[0m\r\n\x1b[1;32m=>\x1b[0m ',
        )
        await until(output + "?.includes('sha256')")
        await capture('terminal')

        await click('#terminal-break')
        await until(() => commands.some((c) => c.type === 'break'))
        assert.ok(commands.slice(1).every((c) => 'id' in c && c.id === session))
        await click('#tftp')
        await until("$('#tftp-page').checkVisibility() && !$('#terminal-page').checkVisibility()")
        assert.ok(await js("$('#terminal-indicator').checkVisibility()"))
        const data = Buffer.from('version\r\nПроверка канала\r\n')
        receive(data.subarray(0, 10))
        receive(data.subarray(10))
        await click('#terminal')
        await until(output + "?.includes('Проверка')")
        assert.ok(!commands.some((c) => c.type === 'close'))
        await click('#terminal-search')
        await input('#terminal-query', 'firmware')
        await until("$('#terminal-matches').textContent.endsWith('/ 2')")
        await click('#terminal-dismiss')
        await click('#terminal-settings')
        await until("!$('#terminal-config').checkVisibility()")
        await click('#terminal-settings')
        await until("$('#terminal-config').checkVisibility()")
        win.setContentSize(920, 600)
        await until('innerWidth === 920')
        await wait(150)
        assert.ok(
          await js(`['header', '#terminal-page', '#terminal-config', '#terminal-screen']
        .every(s => $(s).scrollWidth <= $(s).clientWidth + 1)`),
          'Terminal fits the smallest window',
        )
        await capture('terminal-narrow')
        await click('#terminal-clear')
        await until('!' + output + "?.includes('Проверка')")
        await click('#terminal-toggle')
        await until(() => commands.at(-1)?.type === 'close')
        await until("!$('#terminal-indicator').checkVisibility() && !$('#terminal-baud').disabled")
        await click('#terminal-ports button[data-path="/dev/cu.usbmodem1101"]')
        assert.ok(
          await js(
            "$('.term-caption').checkVisibility() && $('.term-caption').textContent.includes('tty.usbserial-A502')",
          ),
        )
        await click('#terminal-ports button[data-path="/dev/tty.usbserial-A502"]')
        await input('#terminal-baud', '250000')
        for (const [field, value] of Object.entries({
          parity: 'even',
          dataBits: '7',
          stopBits: '2',
          flow: 'hardware',
          ending: 'CR+LF',
        })) {
          await choose(field, value)
        }
        await click('#terminal-echo')
        await click('#terminal-toggle')
        await until("$('#terminal-indicator').checkVisibility()")
        const opened = commands.at(-1)
        assert.ok(opened?.type === 'open')
        assert.deepEqual(opened.options, {
          path: devices[1].path,
          baudRate: 250000,
          dataBits: 7,
          stopBits: 2,
          parity: 'even',
          flow: 'hardware',
        })
        wc.send('serial-event', { type: 'closed', id: session - 1 })
        receive('reconnected')
        await until(output + "?.includes('reconnected')")
        await typeText('local-echo')
        await until(output + "?.includes('local-echo')")
        enter()
        await until(() => sent().endsWith('local-echo\r\n'))
        wc.send('serial-event', { type: 'closed', id: session, error: 'Устройство отключено.' })
        await until("$('#terminal-error').checkVisibility() && !$('#terminal-baud').disabled")
        await click('#terminal-back')
        await until("!$('#terminal-page').checkVisibility() && !$('main').inert")
        await reload()
        assert.equal(await js("$('#terminal-baud').value"), '250000')
        assert.equal(await js("$('#terminal-path').textContent"), devices[1].path)
        assert.ok(await js("$('#terminal-echo').checked && $('#terminal-ending').value === 'CR+LF'"))
        assert.equal(commands.filter((c) => c.type === 'open').length, 2, 'No automatic open after reload')
        console.log(
          'Serial discovery, settings, ANSI, input, search, BREAK, switching, minimum window and restore passed',
        )

        win.setContentSize(1520, 900)
        await until('innerWidth === 1520')
        ports = [
          ...devices,
          ...['B613', 'C724'].map((serialNumber) => ({
            ...adapter,
            path: '/dev/cu.usbserial-' + serialNumber,
            serialNumber,
          })),
        ]
        await click('#terminal-refresh')
        await until(count + ' === 5')
        await click('#terminal-echo')
        for (const [field, value] of Object.entries({
          parity: 'none',
          dataBits: '8',
          stopBits: '1',
          flow: 'none',
          ending: 'CR',
        }))
          await choose(field, value)
        const tabs = 'document.querySelectorAll("#terminal-tabs .term-tab")'
        const panes = 'Array.from(document.querySelectorAll("#terminal-screen .term-pane:not([hidden])"))'
        const selectTab = (n: number, action = 'select') => js(`${tabs}[${n}].querySelector(".term-${action}").click()`)
        const ids: number[] = []
        const paths = ports.slice(1).map((p) => p.path)
        const rates = [115200, 230400, 9600, 115200]
        async function connect(n: number, restored = false) {
          if (!restored) {
            await click(`#terminal-ports button[data-path="${paths[n]}"]`)
            await input('#terminal-baud', String(rates[n]))
          }
          await click('#terminal-toggle')
          await until("!$('#terminal-break').disabled && !$('#terminal-toggle').disabled")
          assert.deepEqual(commands.at(-1), {
            type: 'open',
            options: { path: paths[n], baudRate: rates[n], dataBits: 8, stopBits: 1, parity: 'none', flow: 'none' },
          })
          ids[n] = session
        }
        await connect(0)
        await click('#terminal-add')
        await until(tabs + '.length === 2')
        for (const { path } of devices.slice(0, 2)) {
          assert.ok(
            await js(`$('#terminal-ports button[data-path="${path}"]').disabled`),
            'Both macOS aliases are busy',
          )
        }
        await connect(1)
        await click('#terminal-layout-2')
        await until(panes + '.length === 2')
        await click('#terminal-layout-4')
        await until(tabs + '.length === 4 && ' + panes + '.length === 4')
        for (const n of [2, 3]) {
          await selectTab(n)
          await connect(n)
        }
        assert.equal(new Set(ids).size, 4)
        await choose('font', '16')
        await until(panes + '.every(p => getComputedStyle(p.querySelector(".xterm-rows")).fontSize === "16px")')
        // Interleave input to catch accidental use of the currently focused session.
        for (let i = 0; i < Math.max(...grid.map((lines) => lines.length)); i++) {
          grid.forEach((lines, n) => {
            if (i < lines.length) receive(lines[i] + (i + 1 < lines.length ? '\r\n' : ''), ids[n])
          })
        }
        const marker = ['U-Boot', 'root@gateway', 'lab-sw-01', 'root@ap-01']
        const frames = panes + '.map(p => p.querySelector(".xterm-rows").textContent)'
        await until(`${JSON.stringify(marker)}.every(m => ${frames}.some(t => t.includes(m)))`)
        const contents = await js(frames)
        assert.deepEqual(
          contents.map((t: string) => marker.filter((m) => t.includes(m))),
          marker.map((m) => [m]),
        )
        await capture('terminal-grid')
        for (const slot of [2, 1, 3, 0]) {
          const pane = `#terminal-screen .term-pane[data-slot="${slot}"]`
          const n = await js(`${panes}.indexOf($('${pane}'))`)
          await click(pane)
          assert.equal(await js("$('#terminal-path').textContent"), paths[n])
          assert.equal(await js("$('#terminal-baud').value"), String(rates[n]))
          const before = commands.length
          const command = ['version', 'hostname', 'show version', 'iw dev'][n]
          await typeText(command)
          enter()
          await until(() => sent(before).endsWith('\r'))
          assert.equal(sent(before), command + '\r')
          assert.ok(commands.slice(before).every((c) => c.type === 'write' && c.id === ids[n]))
          await click('#terminal-break')
          await until(() => commands.at(-1)?.type === 'break')
          const pulse = commands.at(-1)
          assert.ok(pulse?.type === 'break')
          assert.equal(pulse.id, ids[n])
        }
        await click('#terminal-layout-1')
        await until(panes + '.length === 1')
        ids.forEach((id, n) => receive('response-' + n, id))
        await click('#terminal-layout-4')
        await until(frames + '.every((text, n) => text.includes("response-" + n))')
        assert.equal(commands.filter((c) => c.type === 'close').length, 1, 'Layout preserves all connections')

        for (const id of ids) wc.send('serial-event', { type: 'closed', id })
        await until("!$('#terminal-indicator').checkVisibility()")
        await click('#terminal-settings')
        await reload()
        await until(panes + '.length === 4')
        assert.ok(await js("!$('#terminal-config').checkVisibility()"))
        assert.equal(await js("$('#terminal-font').value"), '16')
        assert.equal(commands.filter((c) => c.type === 'open').length, 6, 'Restored tabs stay disconnected')
        await click('#terminal-settings')
        for (const n of [3, 2, 1, 0]) {
          await selectTab(n)
          assert.equal(await js("$('#terminal-path').textContent"), paths[n])
          assert.equal(await js("$('#terminal-baud').value"), String(rates[n]))
          await connect(n, true)
        }
        await click('#terminal-layout-1')
        for (const n of [3, 2, 1]) {
          await selectTab(n, 'close')
          await until(tabs + '.length === ' + n)
          assert.deepEqual(commands.at(-1), { type: 'close', id: ids[n] })
          assert.ok(await js("$('#terminal-indicator').checkVisibility()"))
        }
        await click('#terminal-toggle')
        await until("!$('#terminal-indicator').checkVisibility()")
        assert.deepEqual(commands.at(-1), { type: 'close', id: ids[0] })
        console.log('Four independent ports, input and BREAK routing, targeted close, grid and font restore passed')

        // Keep the first port manually disconnected and the third selected but never opened.
        await click('#terminal-layout-4')
        await until(tabs + '.length === 4 && ' + panes + '.length === 4')
        commands.length = 0
        for (const n of [1, 3]) {
          await selectTab(n)
          await connect(n)
        }
        await selectTab(2)
        await click(`#terminal-ports button[data-path="${paths[2]}"]`)
        await input('#terminal-baud', String(rates[2]))
        const opens = () => commands.filter(c => c.type === 'open')
          .sort((a, b) => a.options.path.localeCompare(b.options.path))
        const expected = opens().map(cmd => ({ ...cmd, resume: identity(cmd.options.path) }))
        assert.equal(expected.length, 2)
        commands.length = 0
        sessions.clear()
        await restart('done')
        // Startup must restore the ports before the user visits the Terminal page.
        assert.deepEqual(opens(), expected)
        assert.ok(await js("$('#terminal-indicator').checkVisibility()"))
        for (const n of [1, 3]) receive('restored-' + n, sessions.get(paths[n]))
        if (!(await js("$('#terminal-page').checkVisibility()"))) await click('#terminal')
        await until(count + ' === 5 && ' + panes + '.length === 4')
        assert.equal(await js("$('#terminal-path').textContent"), paths[2])
        assert.deepEqual(await js(panes + ".map(p => p.classList.contains('is-online'))"), [false, true, false, true])
        for (const n of [1, 3]) {
          await until(`$('.term-pane[data-slot="${n}"] .xterm-rows')?.textContent.includes('restored-${n}')`)
        }
        assert.deepEqual(opens(), expected, 'Showing the page must not reopen ports')

        // A failed restore on one adapter must not block the rest of the grid.
        unavailable = paths[3]
        commands.length = 0
        sessions.clear()
        await restart('warning')
        assert.deepEqual(opens(), expected)
        assert.deepEqual([...sessions.keys()], [paths[1]])
        assert.ok(await js("$('#terminal-indicator').checkVisibility()"))
        console.log('Serial startup restores only active ports, preserves the grid and handles a missing adapter')
        app.quit()
      } catch (error) {
        console.error(error)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
