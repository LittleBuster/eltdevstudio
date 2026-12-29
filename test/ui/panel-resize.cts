// Run with npm run test:panel after building the renderer. No VM required.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const { spawnSync }: typeof import('node:child_process') = require('node:child_process')
const { mkdtempSync, rmSync, readFileSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')

// Chromium flushes some data after Electron's quit event. Clean up from the
// parent only after every instance has exited.
const phases = ['resize', 'restore', 'hidden', 'vm-only', 'codex-mcp', 'toolbar', 'toolbar-restore']
if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'spicebridge-panel-'))
  try {
    for (const phase of phases) {
      const { error, status } = spawnSync(require('electron'), [__filename, profile, phase], {
        stdio: 'inherit',
        timeout: 30000,
      })
      if (error) throw error
      assert.equal(status, 0, 'Electron test failed during ' + phase)
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, ipcMain, MessageChannelMain }: typeof import('electron') = require('electron')
  const [profile, phase] = process.argv.slice(-2)
  assert.ok(phases.includes(phase), 'Run with npm run test:panel')
  const expected = join(profile, 'expected-widths.json')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setActivationPolicy('prohibited')
  global.fetch = async () => {
    throw Error('Offline UI test')
  }

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    const js = (code: string) => wc.executeJavaScript(code, true)
    const click = (id: string) => js('document.getElementById(' + JSON.stringify(id) + ').click()')
    const painted = () => js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    const width = () => js("document.querySelector('aside').offsetWidth")
    async function checkToolbar(restored: boolean) {
      async function until(condition: string) {
        const deadline = Date.now() + 3500
        do {
          await painted()
          if (await js(condition)) return
        } while (Date.now() < deadline)
        assert.fail(condition)
      }
      const move = (y: number) => wc.sendInputEvent({ type: 'mouseMove', x: 400, y })
      // Let both the hide timer and the slide animation elapse before checking
      // that pinned controls stayed visible.
      const moveAway = async () => {
        move(320)
        await new Promise((resolve) => setTimeout(resolve, 950))
      }
      const pressed = () => js("document.querySelector('#auto-hide-toolbar').getAttribute('aria-pressed')")
      const header = `document.querySelector('body > header').checkVisibility({ visibilityProperty: true }) &&
      document.querySelector('body > header').getBoundingClientRect().top === 0`
      const visible = header + " && document.querySelector('body > nav').getBoundingClientRect().top > 0"
      const hidden = `['body > header', 'body > nav'].every(s => !document.querySelector(s)
      .checkVisibility({ visibilityProperty: true })) && document.querySelector('.surface').getBoundingClientRect().top === 0`
      const pinned =
        visible +
        ` && document.querySelector('.surface').getBoundingClientRect().top >=
      document.querySelector('body > nav').getBoundingClientRect().bottom`

      // Test the renderer's real session and full-screen notifications without a
      // SPICE process or changing the desktop's native full-screen Space.
      await click('vm-layout')
      if (restored) {
        wc.send('fullscreen', true, true)
        await until("document.body.classList.contains('fullscreen') && " + visible)
      }
      const { port1, port2 } = new MessageChannelMain()
      ipcMain.once('connect', (_, id) => {
        wc.postMessage('channel', id, [port2])
        port1.postMessage({
          type: 'frame',
          x: 0,
          y: 0,
          width: 64,
          height: 36,
          w: 64,
          h: 36,
          data: new Uint8Array(64 * 36 * 4),
        })
      })
      wc.send('session', {
        id: 'toolbar-vm',
        title: 'VM',
        host: 'guest.test',
        displayKey: 'a'.repeat(64),
        clipboardAllowed: false,
      })
      await until("document.querySelector('.tab.active')?.dataset.state === 'connected'")
      if (!restored) wc.send('fullscreen', true, false)
      await until("document.body.classList.contains('fullscreen')")
      assert.equal(await pressed(), String(restored))
      if (!restored) {
        await until(pinned)
        win.setContentSize(920, 600)
        await until('innerWidth === 920')
        assert.ok(await js("document.querySelector('body > nav #auto-hide-toolbar').offsetWidth > 0"))
        const clipped = await js(`[...document.querySelectorAll('body > nav, body > nav button')]
        .filter(el => el.offsetWidth && el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.id || el.tagName, el.scrollWidth, el.clientWidth])`)
        assert.deepEqual(clipped, [], 'Full-screen controls fit the minimum window width')
        await click('auto-hide-toolbar')
        assert.equal(await pressed(), 'true')
      }
      move(300)
      await until(hidden)
      move(1)
      await until(visible)
      if (restored) {
        await click('auto-hide-toolbar')
        await moveAway()
        await until(pinned)
        assert.equal(await pressed(), 'false')
        assert.notEqual(await js("localStorage.getItem('autoHideToolbar')"), 'true')
        console.log('Full-screen VM toolbar opt-in and restart passed')
      } else {
        await click('tftp')
        await moveAway()
        await until("!document.querySelector('#tftp-page').hidden && " + header)
        await click('tftp-back')
        wc.send('fullscreen', false)
        await until("!document.body.classList.contains('fullscreen') && " + pinned)
        await click('codex-layout')
        wc.send('fullscreen', true)
        await until("document.body.classList.contains('fullscreen') && " + visible)
        assert.ok(
          await js(
            "document.querySelector('#auto-hide-toolbar').hidden && !document.querySelector('#codex-main').hidden",
          ),
        )
      }
      port1.close()
    }
    async function checkCodexLayout() {
      await painted()
      assert.ok(await js("document.querySelector('#codex-main #codex-panel').offsetWidth > 0"))
      assert.ok(await js("document.querySelector('aside #mcp-log-page').offsetWidth > 0"))
      assert.ok(
        await js("document.querySelector('#surfaces').hidden && document.querySelector('#activity-panel').hidden"),
      )
    }
    async function checkActivityLayout() {
      const layout = await js(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect()
      return {
        left: box('.activity-traffic').left - box('#activity-panel').left,
        graph: box('#activity-graph').width,
        journal: box('.activity-log').width,
        gap: box('aside').left - box('.activity-log').right,
        clearance: box('#activity-auto').left - box('.activity-log h3').right,
      }
    })()`)
      assert.ok(layout.graph > 0 && layout.journal > 0)
      assert.ok(Math.abs(layout.left) < 1, 'Traffic starts at the left edge')
      assert.ok(Math.abs(layout.gap) < 1, 'The MCP log touches the Codex sidebar')
      assert.ok(layout.clearance > 0, 'Panel controls do not cover the log title')
    }
    async function key(keyCode: string) {
      wc.sendInputEvent({ type: 'keyDown', keyCode })
      wc.sendInputEvent({ type: 'keyUp', keyCode })
      await painted()
    }
    async function drag(dx: number, cancel = false) {
      const { x, y } = await js(`(() => {
      const r = document.getElementById('panel-resizer').getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
      const mouse = (type: 'mouseDown' | 'mouseMove' | 'mouseUp', x: number, clickCount = 1) =>
        wc.sendInputEvent({
          type,
          x,
          y,
          button: 'left',
          clickCount,
          modifiers: type === 'mouseMove' ? ['leftbuttondown'] : [],
        })
      mouse('mouseDown', x)
      if (dx) {
        mouse('mouseMove', x + dx)
        await painted()
        if (cancel) await key('Escape')
        mouse('mouseUp', x + dx)
      } else {
        mouse('mouseUp', x)
        mouse('mouseDown', x, 2)
        mouse('mouseUp', x, 2)
      }
      await painted()
    }
    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 840)
        wc.focus()
        await painted()
        if (phase === 'resize') {
          await click('mcp')
          const original = await width()
          await drag(-160)
          const expanded = await width()
          assert.ok(Math.abs(expanded - original - 160) <= 1, 'Dragging left expands the panel')
          await drag(70, true)
          assert.equal(await width(), expanded, 'Escape cancels the gesture')
          await js("document.getElementById('panel-resizer').focus()")
          await key('Right')
          assert.ok((await width()) < expanded, 'Right arrow narrows the panel')
          await key('Left')
          assert.equal(await width(), expanded)
          win.setContentSize(920, 600)
          await painted()
          assert.equal(await width(), 460, 'The workspace keeps enough room')
          win.setContentSize(1320, 840)
          await painted()
          assert.equal(await width(), expanded, 'Window resize preserves the preferred width')

          await click('mcp-code')
          await click('mcp-wrap')
          await js("document.getElementById('mcp-editor').value = 'temporary text'")
          await click('mcp-index')
          await click('activity-toggle')
          await js("document.getElementById('activity-resizer').focus()")
          await key('Up')
          const height = await js("document.getElementById('activity-panel').offsetHeight")
          assert.equal(height, 166)
          await click('codex')
          await drag(350)
          assert.equal(await width(), 360)
          await click('codex-dock')
          assert.equal(await width(), expanded, 'The MCP width is independent of the chat width')
          assert.ok(await js("document.getElementById('activity-panel').hidden"))
          writeFileSync(expected, JSON.stringify({ original, expanded, height }))
        } else if (phase === 'restore') {
          const { original, expanded, height } = JSON.parse(readFileSync(expected, 'utf8'))
          assert.ok(await js("document.getElementById('activity-panel').hidden"))
          assert.ok(await js("document.body.classList.contains('codex-main')"))
          assert.ok(await js("document.querySelector('aside #mcp-index-page').offsetWidth > 0"))
          assert.equal(await js("document.getElementById('mcp-editor').wrap"), 'off')
          assert.equal(await js("document.getElementById('mcp-editor').value"), '')
          assert.equal(await width(), expanded)
          await drag(460)
          assert.equal(await width(), 340)
          for (const id of ['mcp-index', 'mcp-code', 'mcp-log', 'mcp-link']) {
            await click(id)
            const fits = await js(`[...document.querySelectorAll('aside, #mcp-panel, .mcp-page')]
            .every(e => !e.clientWidth || e.scrollWidth <= e.clientWidth)`)
            assert.ok(fits, id + ' fits the minimum panel width')
          }
          await drag(0)
          assert.equal(await width(), original, 'Double click restores the default')
          await click('codex-dock')
          assert.equal(await js("document.getElementById('activity-panel').offsetHeight"), height)
          assert.equal(await width(), 360, 'Resetting MCP leaves the chat unchanged')
          await click('activity-close')
        } else if (phase === 'hidden') {
          const { height } = JSON.parse(readFileSync(expected, 'utf8'))
          assert.ok(await js("!!document.querySelector('aside #codex-panel').offsetWidth"))
          assert.ok(await js("document.getElementById('activity-panel').hidden"))
          await click('work-layout')
          assert.equal(await js("document.getElementById('activity-panel').offsetHeight"), height)
          await checkActivityLayout()
          assert.deepEqual(await js("[...document.querySelectorAll('.workspace-presets button')].map(b => b.id)"), [
            'work-layout',
            'vm-layout',
            'codex-layout',
          ])
          assert.equal(await js("document.querySelector('#codex-layout').textContent.trim()"), 'Codex + MCP')
          win.setContentSize(920, 600)
          await painted()
          const presetsFit = await js(`(() => {
          const footer = document.querySelector('footer')
          const buttons = [...footer.querySelectorAll('.workspace-presets button')]
          const boxes = buttons.map(button => button.getBoundingClientRect())
          return footer.scrollWidth <= footer.clientWidth
            && buttons.every(button => button.querySelector('svg')?.getBoundingClientRect().width > 0)
            && boxes.every((box, i) => !i || boxes[i - 1].right <= box.left)
        })()`)
          assert.ok(presetsFit, 'All three preset icons fit the narrow footer without overlap')
          await drag(-100)
          await checkActivityLayout()
          await drag(100)
          win.setContentSize(1320, 840)
          await painted()
          await click('mcp')
          await click('mcp-log')
          assert.equal(await js("document.querySelector('.activity-log').offsetHeight"), 0)
          await click('codex')
          await click('codex-dock')
          assert.ok(await js("document.getElementById('activity-panel').hidden"))
          assert.ok(await js("!!document.querySelector('aside #mcp-log-page').offsetWidth"))
          await click('codex-dock')
          await checkActivityLayout()
          await click('codex-dock')
          await click('vm-layout')
          assert.ok(await js("!document.body.classList.contains('codex-main')"))
          assert.ok(
            await js("document.querySelector('aside').hidden && document.querySelector('#activity-panel').hidden"),
          )
          assert.ok(await js("document.activeElement.id === 'choose'"))
        } else if (phase === 'vm-only') {
          assert.ok(
            await js("document.querySelector('aside').hidden && document.querySelector('#activity-panel').hidden"),
          )
          assert.ok(await js("JSON.parse(localStorage.getItem('panelLayout')).vmOnly"))
          await click('codex-layout')
          await checkCodexLayout()
          await click('mcp-index')
          await click('work-layout')
          await checkActivityLayout()
          await click('codex-layout')
          await checkCodexLayout()
        } else if (phase === 'codex-mcp') {
          const { original, height } = JSON.parse(readFileSync(expected, 'utf8'))
          await checkCodexLayout()
          assert.equal(await width(), original, 'The preset restores the independent MCP width')
          await click('work-layout')
          assert.equal(await js("document.getElementById('activity-panel').offsetHeight"), height)
          assert.equal(await width(), 360)
          await checkActivityLayout()
          console.log('Panel resizing and layout restoration passed')
        } else {
          await checkToolbar(phase === 'toolbar-restore')
        }
        app.quit()
      } catch (error) {
        console.error(error)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
