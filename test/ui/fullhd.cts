// Optional end-to-end test. Start test/ui/fullhd.sh separately and pass its .vv path.
const { app, ipcMain, nativeImage }: typeof import('electron') = require('electron')
const { writeFileSync, mkdtempSync, readFileSync }: typeof import('node:fs') = require('node:fs')
const { join, resolve }: typeof import('node:path') = require('node:path')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const file = resolve(process.argv.pop()!)
assert.ok(file.endsWith('.vv'), 'Expected the test VM .vv file')
assert.match(readFileSync(file, 'utf8'), /^host=127\.0\.0\.1$/m, 'Only the local test fixture is supported')
const user = mkdtempSync(join(tmpdir(), 'spicebridge-fixture-'))
app.setPath('userData', user)
console.log('Full HD results', user)
app.once('browser-window-created', (_, win) => {
  const wc = win.webContents
  const js = (code: string) => wc.executeJavaScript(code, true)
  const click = (selector: string) => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const press = async (keyCode: string) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await wait(60)
  }
  const capture = async (name: string) => {
    await wait(300)
    const img = await wc.capturePage()
    writeFileSync(join(user, name + '.png'), img.resize({ width: 1320 }).toPNG())
  }
  const until = async (cond: string) => {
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
      await click('#tftp')
      await until("!document.querySelector('#tftp-page').hidden && document.querySelector('main').inert")
      assert.equal(await js("document.querySelectorAll('#tabs .select-tab').length"), 1)
      await click('#tabs .select-tab')
      await until("document.querySelector('#tftp-page').hidden && !document.querySelector('main').inert")
      await until("document.getElementById('brief-size').textContent.includes('1920 × 1080')")
      await click('#display')
      await capture('display')
      assert.equal(await js("document.querySelector('#preset').disabled"), true)
      await click('#preset')
      assert.equal(await js("document.querySelector('#preset-menu').hidden"), true)
      await click('#filter')
      await capture('display-filter')
      await press('Down')
      assert.equal(await js("document.querySelector('#filter-menu .highlight').dataset.value"), 'smooth')
      await press('Escape')
      assert.equal(await js("document.querySelector('#filter').value"), 'sharp')
      assert.equal(await js("document.querySelector('#filter-menu').hidden"), true)
      for (const mode of ['fill', 'stretch', 'native', 'fit']) {
        await click('#display-panel [data-zoom="' + mode + '"]')
        assert.equal(await js("document.querySelector('#display-panel [aria-pressed=true]').dataset.zoom"), mode)
      }
      await click('#display-panel [data-zoom="fill"]')
      // The two antialiased modes deliberately share their minification
      // kernel. Compare enlarged text even on a non-Retina test display.
      const needsZoom = await js(
        "devicePixelRatio * parseFloat(document.querySelector('#zoom-value').textContent) <= 102",
      )
      if (needsZoom) await click('#zoom-menu [data-zoom="125"]')
      const samples: Buffer[] = []
      for (const value of ['sharp', 'smooth', 'pixel']) {
        await click('#filter')
        await click('#filter-menu [data-value="' + value + '"]')
        assert.equal(await js("document.querySelector('#filter-menu [aria-selected=true]').dataset.value"), value)
        assert.equal(await js("document.querySelector('#filter-menu').hidden"), true)
        await wait(300)
        const area = await wc.capturePage({ x: 125, y: needsZoom ? 400 : 170, width: 500, height: 160 })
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
      ] as const) {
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
      // Only compare the key glyph. The BIOS paints its hex scan code
      // independently and that region can arrive several frames later.
      const keyRegion = async () => (await wc.capturePage({ x: 320, y: 450, width: 110, height: 55 })).toBitmap()
      async function sendKey(keyCode: string) {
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
        await js("document.querySelector('aside').offsetHeight === document.querySelector('#workspace').offsetHeight"),
      )
      await capture('work-layout')
      const { x, y } = await js(
        "(()=>{const r=document.getElementById('activity-resizer').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()",
      )
      for (const [type, dy] of [
        ['mouseDown', 0],
        ['mouseMove', -40],
        ['mouseUp', -40],
      ] as const) {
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
      const sideWidth = await js("document.querySelector('aside').offsetWidth")
      await click('#vm-layout')
      await until("document.querySelector('aside').hidden && document.activeElement.matches('#surfaces canvas')")
      assert.equal(await drawerHeight(), 0)
      await capture('vm-layout')
      await click('#work-layout')
      assert.equal(await drawerHeight(), manualHeight)
      assert.equal(await js("document.querySelector('aside').offsetWidth"), sideWidth)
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
      await click('#vm-layout')
      await until("!document.body.classList.contains('codex-main') && document.querySelector('aside').hidden")
      assert.equal(await drawerHeight(), 0)
      assert.ok(await js("document.activeElement.matches('#surfaces canvas')"))
      await wait(1200)
      assert.ok(second.equals(await keyRegion()), 'Typing in the main chat must not change the guest')
      assert.ok(!second.equals(await sendKey('B')), 'Guest input resumes after restoring the desktop')
      await checkGuestImages({ wc, js, click, capture, until, press })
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
// Exercise the real SPICE frame and both renderer flows without sending any
// guest data off this Mac. The actual CLI is tested in scripts/checks/check-chat.ts.
type GuestTest = {
  wc: Electron.WebContents
  js: Electron.WebContents['executeJavaScript']
  click: (selector: string) => Promise<unknown>
  capture: (name: string) => Promise<void>
  until: (condition: string) => Promise<void>
  press: (key: string) => Promise<void>
}
async function checkGuestImages({ wc, js, click, capture, until, press }: GuestTest) {
  const state: import('../../src/codex/api.ts').ChatState = {
    status: 'ready',
    runtime: { phase: 'ready', version: '0.180.0' },
    account: {},
    models: [{ id: 'test', name: 'Vision', vision: true, efforts: ['high'], defaultEffort: 'high' }],
    model: 'test',
    effort: 'high',
    projects: [],
    threads: [],
    items: [],
    running: false,
    loading: false,
  }
  const sent: Extract<import('../../src/codex/api.ts').ChatRequest, { action: 'send' }>[] = [],
    replies: unknown[][] = []
  ipcMain.removeHandler('codex')
  ipcMain.handle('codex', (_, cmd) => {
    if (cmd.action === 'send') sent.push(cmd)
    if (cmd.action === 'vmUse') state.vmUse = cmd.sessionId
    return state
  })
  const inputReplies: unknown[][] = []
  ipcMain.on('vm-input-reply', (_, ...reply) => inputReplies.push(reply))
  ipcMain.on('screen-reply', (_, ...reply) => replies.push(reply))
  const publish = () => wc.send('codex-event', { type: 'state', state })
  const ready =
    "document.querySelector('#guest-image-window').open && !document.querySelector('#guest-image-accept').disabled"
  const closed = "!document.querySelector('#guest-image-window').open"
  const removed = "document.querySelector('#codex-attachment').hidden"
  const attach = async () => {
    await until("!document.querySelector('#codex-screen').disabled")
    // Detect even a brief modal that closes before the image is encoded.
    await js(`(() => {
      const dialog = document.querySelector('#guest-image-window')
      delete dialog.dataset.toggled
      dialog.addEventListener('beforetoggle', () => { dialog.dataset.toggled = 'yes' }, { once: true })
      const camera = document.querySelector('#codex-screen')
      camera.focus()
      camera.click()
    })()`)
    await until(`document.querySelector('#guest-image-window').dataset.toggled ||
      (!document.querySelector('#codex-attachment').hidden &&
       document.querySelector('#codex-attachment img').naturalWidth > 0)`)
    assert.ok(
      await js(closed + " && !document.querySelector('#guest-image-window').dataset.toggled"),
      'Camera must attach directly without opening a dialog',
    )
    assert.equal(await js('document.activeElement.id'), 'codex-input')
    assert.deepEqual(
      await js(`(() => {
      const img = document.querySelector('#codex-attachment img')
      return [img.naturalWidth, img.naturalHeight]
    })()`),
      [1920, 1080],
    )
  }
  publish()
  await click('#codex')
  await until("!document.querySelector('#codex-screen').disabled")
  const draft = 'Какое разрешение указано на экране?'
  const fillDraft = () =>
    js(`(() => {
    const input = document.querySelector('#codex-input')
    input.value = ${JSON.stringify(draft)}
    input.dispatchEvent(new Event('input'))
  })()`)
  await fillDraft()
  await attach()
  await capture('guest-direct')
  assert.equal(sent.length, 0)
  assert.equal(await js("document.querySelector('#codex-input').value"), draft)
  await click('#codex-remove')
  await until(removed)
  assert.equal(await js("document.querySelector('#codex-input').value"), draft)
  await attach()
  await click('#codex-crop')
  await until(ready)
  assert.deepEqual(
    await js(`(() => {
    const c = document.querySelector('#guest-image-frame canvas')
    const pixel = (x,y) => [...c.getContext('2d').getImageData(x,y,1,1).data]
    return [c.width,c.height,pixel(40,1),pixel(40,1078),pixel(220,880)]
  })()`),
    [1920, 1080, [97, 245, 194, 255], [69, 207, 250, 255], [255, 72, 72, 255]],
  )
  const rect = await js("document.querySelector('#guest-image-frame').getBoundingClientRect().toJSON()")
  for (const [type, x, y] of [
    ['mouseDown', 0.06, 0.1],
    ['mouseMove', 0.74, 0.6],
    ['mouseUp', 0.74, 0.6],
  ] as const) {
    wc.sendInputEvent({
      type,
      button: 'left',
      clickCount: 1,
      x: Math.round(rect.x + x * rect.width),
      y: Math.round(rect.y + y * rect.height),
      modifiers: type === 'mouseMove' ? ['leftbuttondown'] : [],
    })
    await wait(50)
  }
  const size = await js("document.querySelector('#guest-image-size').textContent")
  const [w, h] = size.split(' × ').map(Number)
  assert.ok(Math.abs(w - 1920 * 0.68) < 5 && Math.abs(h - 540) < 5, size)
  await capture('guest-selection')
  await click('#guest-image-accept')
  await until(closed)
  await until(`document.querySelector('#codex-attachment img').naturalWidth === ${w}`)
  await capture('guest-attachment')
  assert.equal(await js("document.querySelector('#codex-suggestions button').textContent"), 'Прочитать текст')
  assert.equal(sent.length, 0)
  // Use real drag-and-drop bytes with an isolated account. The CLI smoke test
  // exercises the native PDF reader and the file tools separately.
  const { fixture } = await import('../codex/pdf-fixture.ts')
  const files = [
    { name: 'protocol.pdf', kind: 'pdf', pages: 2, data: fixture() },
    { name: 'gateway.log', kind: 'text', data: Buffer.from('TX: ACK\nRX: TIMEOUT\n') },
  ]
  const paths = files.map(({ name, data }) => {
    const path = join(user, name)
    writeFileSync(path, data)
    return path
  })
  const prepared: [string, Uint8Array][] = []
  ipcMain.removeHandler('chat-prepare-file')
  ipcMain.handle('chat-prepare-file', (_, name, data) => {
    prepared.push([name, data])
    const file = files.find((f) => f.name === name)
    assert.ok(file)
    return { file: { id: name, name, kind: file.kind, pages: file.pages, bytes: data.byteLength } }
  })
  const { x, y } = await js(`(() => {
    const box=document.querySelector('#codex-input').getBoundingClientRect()
    return { x:Math.round(box.left+15), y:Math.round(box.top+10) }
  })()`)
  wc.debugger.attach()
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await wc.debugger.sendCommand('Input.dispatchDragEvent', {
        type,
        x,
        y,
        data: { items: [], files: paths, dragOperationsMask: 1 },
      })
  } finally {
    wc.debugger.detach()
  }
  await until(
    "document.querySelector('#codex-files .cx-file[data-kind=pdf]') && document.querySelector('#codex-files .cx-file[data-kind=text]')",
  )
  for (const [i, { name, data }] of files.entries()) {
    assert.equal(prepared[i][0], name)
    assert.ok(prepared[i][1] instanceof Uint8Array)
    assert.ok(Buffer.from(prepared[i][1]).equals(data))
  }
  await capture('guest-files')
  assert.equal(sent.length, 0)
  await click('#codex-send')
  await until(removed)
  await until("document.querySelector('#codex-files').hidden")
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, draft)
  assert.deepEqual(
    sent[0].files,
    files.map((item) => item.name),
  )
  assert.ok(sent[0].image)
  const { sessionId, url } = sent[0].image
  const { width, height } = nativeImage.createFromDataURL(url).getSize()
  assert.equal(width + ' × ' + height, size)
  await click('#codex-dock')
  await until("document.body.classList.contains('codex-main')")
  await attach()
  await click('#codex-remove')
  await until(removed)
  assert.equal(sent.length, 1)
  state.running = true
  publish()
  wc.send('screen-request', { id: 'deny', sessionId })
  await until(ready)
  await press('Escape')
  await until(closed)
  await wait(100)
  assert.deepEqual(replies, [['deny', sessionId, undefined]])
  wc.send('screen-request', { id: 'allow', sessionId })
  await until(ready)
  await click('#guest-image-retake')
  await until(ready)
  assert.equal(await js("document.querySelector('#guest-image-size').textContent"), '1920 × 1080')
  await capture('guest-request')
  assert.equal(replies.length, 1)
  await click('#guest-image-accept')
  await until(closed)
  await wait(100)
  assert.equal(replies.length, 2)
  assert.equal(replies[1][0], 'allow')
  assert.equal(replies[1][1], sessionId)
  assert.equal(typeof replies[1][2], 'string')
  const full = nativeImage.createFromDataURL(String(replies[1][2]))
  assert.deepEqual(full.getSize(), { width: 1920, height: 1080 })
  assert.deepEqual([...full.crop({ x: 220, y: 880, width: 1, height: 1 }).toBitmap()], [72, 72, 255, 255])
  state.running = false
  publish()
  const vmButton = '#codex-vm-use'
  const startVmUse = async (container: string, screenshot: string) => {
    const selector = container + ' ' + vmButton
    await until(`document.querySelector('${selector}:enabled[aria-pressed=false]')?.offsetWidth > 0`)
    const bounds = () => js(`document.querySelector('${selector}').getBoundingClientRect().toJSON()`)
    const original = await bounds()
    await click(selector)
    await until(`document.querySelector('${selector}:enabled[aria-pressed=true]')?.offsetWidth > 0`)
    await capture(screenshot)
    assert.equal(state.vmUse, sessionId)
    assert.deepEqual(await bounds(), original, 'The stop action stays in the same position')
    assert.ok(await js("!document.querySelector('#vm-use-stop, #vm-use-floating')"))
    assert.ok(await js(`document.querySelector('${selector} svg rect')?.getBoundingClientRect().width > 0`))
    const [red, green, blue] = await js(
      `getComputedStyle(document.querySelector('${selector}')).borderTopColor.match(/\\d+/g).map(Number)`,
    )
    assert.ok(red > green && red > blue, 'VM Use must turn red in place')
  }
  const checkStopped = async () => {
    await until(`document.querySelector('${vmButton}').getAttribute('aria-pressed') === 'false'`)
    assert.equal(state.vmUse, undefined)
    assert.equal(await js("document.querySelector('#codex-input').value"), draft)
    assert.equal(sent.length, 1)
  }
  await fillDraft()
  await startVmUse('#codex-main', 'vm-use')
  state.running = true
  publish()
  await click('#codex-project-toggle')
  await click('#work-layout')
  await click('#codex-layout')
  await until(
    "document.querySelector('#codex-projects').offsetWidth > 0 && document.activeElement.id === 'codex-input'",
  )
  assert.ok(await js("document.querySelector('aside #mcp-log-page').offsetWidth > 0"))
  assert.equal(await js("document.querySelector('#codex-input').value"), draft)
  assert.equal(state.vmUse, sessionId)
  const replyTo = async (replies: unknown[][], id: string) => {
    for (let n = 0; n < 100; n++) {
      const reply = replies.find(([key]) => key === id)
      if (reply) {
        assert.equal(reply[1], sessionId)
        return reply[2]
      }
      await wait(60)
    }
    throw Error('Timeout waiting for ' + id)
  }
  const auto = async (id: string) => {
    wc.send('screen-request', { id, sessionId, automatic: true })
    const url = await replyTo(replies, id)
    assert.ok(await js(closed), 'VM Use must not open a preview')
    return url
  }
  const perform = (id: string, input: import('../../src/vm/vm-input.ts').VmInput) => {
    wc.send('vm-input', { id, sessionId, input })
    return replyTo(inputReplies, id)
  }
  const glyph = async (id: string) => {
    const url = await auto(id)
    assert.ok(typeof url === 'string')
    const frame = nativeImage.createFromDataURL(url)
    assert.deepEqual(frame.getSize(), { width: 1920, height: 1080 })
    return frame.crop({ x: 512, y: 548, width: 32, height: 64 }).toBitmap()
  }
  const before = await glyph('auto1')
  // The guest BIOS paints one character at a time. Never assume the drawing
  // is done just because SPICE has accepted the key event.
  const waitGlyph = async (label: string, same: boolean) => {
    for (let n = 0; n < 12; n++) {
      await wait(300)
      const current = await glyph(label + n)
      if (before.equals(current) === same) return
    }
    assert.fail('Unexpected key glyph after ' + label)
  }
  assert.equal(await perform('type', { action: 'type', text: 'r' }), undefined)
  await waitGlyph('type', false)
  assert.equal(await perform('key', { action: 'key', keys: ['KeyB'] }), undefined)
  await waitGlyph('key', true)
  assert.ok(await perform('outside', { action: 'click', x: 1920, y: 500 }), 'Reject an out-of-bounds click')
  await click(vmButton)
  await checkStopped()
  assert.equal(await auto('denied'), undefined)
  assert.ok(await perform('denied', { action: 'key', keys: ['KeyV'] }), 'Reject stale input after revocation')
  state.running = false
  publish()
  await click('#codex-dock')
  await startVmUse('aside', 'vm-use-sidebar')
  await click('#hide')
  await until("document.querySelector('aside').hidden")
  assert.equal(state.vmUse, sessionId)
  wc.sendInputEvent({ type: 'keyDown', keyCode: '.', modifiers: ['meta'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: '.', modifiers: ['meta'] })
  await checkStopped()
  console.log('VM Use native frames, SPICE text and key input, immediate revocation passed')
  console.log('Full HD image capture, crop, consent and hidden guest passed')
}
require('../../dist/main.cjs')
