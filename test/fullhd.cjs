// Optional end-to-end test. Start test/fullhd.sh separately and pass its .vv path.
const { app } = require('electron')
const { writeFileSync, mkdtempSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')
const file = resolve(process.argv.pop())
assert.ok(file.endsWith('.vv'), 'Expected the test VM .vv file')
assert.match(readFileSync(file, 'utf8'), /^host=127\.0\.0\.1$/m, 'Only the local test fixture is supported')
const user = mkdtempSync(join(tmpdir(), 'spicebridge-fixture-'))
app.setPath('userData', user)
console.log('Full HD results', user)
app.once('browser-window-created', (_, win) => {
  const wc = win.webContents
  const js = (code) => wc.executeJavaScript(code, true)
  const click = (selector) => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const press = async (keyCode) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await wait(60)
  }
  const capture = async (name) => {
    await wait(300)
    const img = await wc.capturePage()
    writeFileSync(join(user, name + '.png'), img.resize({ width: 1320 }).toPNG())
  }
  const until = async (cond) => {
    for (let i = 0; i < 100; i++) {
      if (await js(cond)) return
      await wait(150)
    }
    throw Error('Timeout: ' + cond)
  }
  wc.on('console-message', (info) => {
    if (info.level === 'error') console.error(info.message)
  })
  wc.once('did-finish-load', async () => {
    try {
      await wait(350)
      wc.debugger.attach()
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await wc.debugger.sendCommand('Input.dispatchDragEvent', {
          type,
          x: 492,
          y: 306,
          data: { items: [], files: [file], dragOperationsMask: 1 },
        })
      }
      wc.debugger.detach()
      await until("document.getElementById('brief-size').textContent.includes('1920 × 1080')")
      await wait(1400)
      await capture('guest')
      await click('#display')
      await capture('display')
      assert.equal(await js("document.querySelector('#preset').disabled"), true)
      await click('#preset')
      assert.equal(await js("document.querySelector('#preset-menu').hidden"), true)
      await click('#filter')
      await press('Down')
      assert.equal(await js("document.querySelector('#filter-menu .highlight').dataset.value"), 'smooth')
      await press('Escape')
      assert.equal(await js("document.querySelector('#filter').value"), 'sharp')
      assert.equal(await js("document.querySelector('#filter-menu').hidden"), true)
      for (const mode of ['fill', 'stretch', 'native', 'fit']) {
        await click('#display-panel [data-zoom="' + mode + '"]')
        assert.equal(
          await js("document.querySelector('#display-panel [aria-pressed=true]').dataset.zoom"),
          mode,
        )
      }
      await click('#display-panel [data-zoom="fill"]')
      const samples = []
      for (const value of ['sharp', 'smooth', 'pixel']) {
        await click('#filter')
        await click('#filter-menu [data-value="' + value + '"]')
        assert.equal(
          await js("document.querySelector('#filter-menu [aria-selected=true]').dataset.value"),
          value,
        )
        assert.equal(await js("document.querySelector('#filter-menu').hidden"), true)
        await wait(300)
        const area = await wc.capturePage({ x: 125, y: 170, width: 500, height: 160 })
        samples.push(area.toBitmap())
        writeFileSync(join(user, value + '.png'), area.toPNG())
      }
      assert.ok(
        !samples[0].equals(samples[1]) && !samples[1].equals(samples[2]),
        'different filtering at fractional zoom',
      )
      await click('#filter')
      await press('Home')
      await press('Enter')
      assert.equal(await js("document.querySelector('#filter').value"), 'sharp')
      await click('#reset')
      await click('#region')
      for (const [type, x, y] of [
        ['mouseDown', 100, 305],
        ['mouseMove', 580, 560],
        ['mouseUp', 580, 560],
      ]) {
        wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
        await wait(35)
      }
      assert.ok(parseInt(await js("document.querySelector('#zoom-value').textContent")) > 90)
      await capture('crop')
      await click('#reset')
      await click('#hide')
      win.focus()
      wc.focus()
      await js("document.querySelector('canvas').focus()")
      // Wait until closing the display sidebar has resized the canvas. Start
      // from a known key even when rerunning against the same test guest.
      await press('Q')
      await wait(1200)
      // Only compare the static BIOS key readout. QEMU can lag by several
      // display frames while the menu and clipboard services are starting.
      const keyRegion = async () =>
        (await wc.capturePage({ x: 320, y: 450, width: 375, height: 55 })).toBitmap()
      async function sendKey(keyCode) {
        const before = await keyRegion()
        wc.sendInputEvent({ type: 'keyDown', keyCode })
        wc.sendInputEvent({ type: 'keyUp', keyCode })
        for (let count = 0; count < 60; count++) {
          await wait(100)
          const current = await keyRegion()
          if (!current.equals(before)) {
            await wait(250)
            const settled = await keyRegion()
            if (current.equals(settled)) return settled
          }
        }
        throw Error('Guest did not display key ' + keyCode)
      }
      const first = await sendKey('V')
      const second = await sendKey('A')
      assert.ok(!first.equals(second), 'The guest changed the displayed key')
      await capture('key')
      await click('#work-layout')
      await until("document.getElementById('activity-panel').offsetHeight>=96")
      const drawerHeight = () => js("document.getElementById('activity-panel').offsetHeight")
      const autoHeight = await drawerHeight()
      assert.ok(
        await js(
          "Math.abs(document.getElementById('surfaces').offsetHeight - document.getElementById('workspace').clientWidth*9/16)<=1",
        ),
        'Both letterbox bands converted to useful space',
      )
      assert.ok(
        await js(
          "document.querySelector('aside').offsetHeight === document.querySelector('#workspace').offsetHeight",
        ),
      )
      await capture('work-layout')
      const { x, y } = await js(
        "(()=>{const r=document.getElementById('activity-resizer').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()",
      )
      for (const [type, dy] of [
        ['mouseDown', 0],
        ['mouseMove', -40],
        ['mouseUp', -40],
      ]) {
        wc.sendInputEvent({
          type,
          x,
          y: y + dy,
          button: 'left',
          clickCount: 1,
          modifiers: type === 'mouseMove' ? ['leftbuttondown'] : [],
        })
        await wait(60)
      }
      const manualHeight = await drawerHeight()
      assert.equal(manualHeight, autoHeight + 40)
      await click('#activity-close')
      assert.equal(await drawerHeight(), 0)
      await click('#activity-toggle')
      assert.equal(await drawerHeight(), manualHeight)
      await click('#mcp')
      assert.ok(
        await js(
          "!document.querySelector('.activity-log').offsetWidth && document.getElementById('activity-graph').clientWidth>0",
        ),
        'Do not show two MCP journals',
      )
      await click('#mcp-index')
      assert.ok(await js("!!document.querySelector('.activity-log').offsetWidth"))
      await click('#codex')
      await until("document.getElementById('codex-dock').getBoundingClientRect().width>0")
      await click('#codex-dock')
      await until("document.body.classList.contains('codex-main')")
      assert.equal(await drawerHeight(), 0)
      assert.ok(await js("!!document.querySelector('#codex-main #codex-panel')"))
      assert.ok(await js("document.querySelector('aside #mcp-index-page').getBoundingClientRect().width>0"))
      await click('#mcp-log')
      await capture('codex-main')
      await press('X')
      await click('#codex-dock')
      await until("!!document.querySelector('aside #codex-panel')")
      assert.equal(await drawerHeight(), manualHeight)
      await click('#codex-dock')
      await until("document.querySelector('aside #mcp-log-page').getBoundingClientRect().width>0")
      await click('#codex')
      await click('#activity-close')
      await click('#hide')
      await wait(1200)
      assert.ok(second.equals(await keyRegion()), 'Typing in the main chat must not change the guest')
      await js("document.querySelector('canvas').focus()")
      assert.ok(!second.equals(await sendKey('B')), 'Guest input resumes after restoring the desktop')
      await click('#fullscreen')
      await until("document.body.classList.contains('fullscreen')")
      await wait(500)
      await click('#display')
      await click('#filter')
      assert.equal(await js("document.querySelector('#filter-menu').hidden"), false)
      await press('Escape')
      assert.equal(await js("document.querySelector('#filter-menu').hidden"), true)
      assert.equal(await js("document.body.classList.contains('fullscreen')"), true)
      await press('Escape')
      await until("!document.body.classList.contains('fullscreen')")
      await click('.close-tab')
      assert.equal(await js("document.getElementById('welcome').hidden"), false)
      await capture('welcome')
      console.log('Full HD UI test passed')
      app.quit()
    } catch (error) {
      console.error(error)
      await capture('failed')
      app.exit(1)
    }
  })
})
require('../dist/main.cjs')
