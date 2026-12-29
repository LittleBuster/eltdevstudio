import type { Firmware, ValidatorCommand, ValidatorState, ValidatorTransfer } from '../../src/validator/api.ts'
// Run with Node after building. Exercise the renderer and preload without live keys, downloads or network calls.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'sb512-validator-ui-')
if (!process.versions.electron) {
  const profile = mkdtempSync(prefix)
  try {
    const { error, status } = child.spawnSync(require('electron'), [__filename, profile], {
      stdio: 'inherit',
      timeout: 30000,
    })
    if (error) throw error
    assert.equal(status, 0, 'Validator UI test failed')
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, ipcMain }: typeof import('electron') = require('electron')
  const profile = process.argv.at(-1)
  assert.ok(profile && profile.startsWith(prefix), 'Run with node test/ui/validator-ui.cts')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  const offline = (require('node:https').request = () => {
    throw Error('Offline UI test')
  })
  global.fetch = offline
  Object.assign(child, { spawn: offline, execFile: offline })

  const origin = 'https://validator.example.org'
  const certificate = {
    origin,
    fingerprint: Array.from({ length: 32 }, (_, i) => (224 + i).toString(16).toUpperCase()).join(':'),
  }
  const startupFolder = join(profile, 'TFTP')
  mkdirSync(startupFolder)
  writeFileSync(join(profile, 'tftp.json'), JSON.stringify({ folder: startupFolder, port: 1069, running: false }))
  const folder = '/Users/demo/Downloads/TFTP'
  const catalog = (
    [
      ['ESR', 'lab', 'edge/edge-3.8.2-rc4.bin', 48, 'Сборка для стенда'],
      ['MES', 'qa', 'switch/switch-2.6.1.img', 28, 'Проверка VLAN'],
      ['XPON', 'test', 'optics/ont-1.12.0.bin', 16, ''],
      ['ESR', 'lab', 'gateway/gateway-4.1.0.itb', 64, 'Полный образ'],
      ['ME', 'build', 'metro/metro-5.0.3.bin', 32, ''],
      ['MES', 'lab', 'switch/access-2.5.8.img', 24, 'Стабильная версия'],
      ['XPON', 'qa', 'optics/olt-3.2.0-rc1.bin', 40, ''],
      ['ESR', 'build', 'edge/recovery-3.8.1.itb', 12, 'Восстановление'],
    ] as const
  ).map(([validator, user, path, mib, comment], i) => ({
    id: 8150 - i,
    filename: user + '/' + path,
    user,
    size: mib * 1024 ** 2,
    validator,
    comment,
    created_at: new Date(Date.UTC(2026, 8, 15, 8, 25) - i * 7800000).toISOString(),
    version: 'v' + (8 - i),
    etag: String(i).repeat(32),
  }))
  function transfer(
    file: Firmware,
    auto: boolean,
    status: ValidatorTransfer['status'],
    fraction: number,
  ): ValidatorTransfer {
    return {
      id: file.id,
      name: file.filename.split('/').at(-1)!,
      path: file.filename,
      auto,
      total: file.size,
      bytes: Math.floor(file.size * fraction),
      status,
    }
  }

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    let startup: ValidatorState | undefined
    const send = wc.send.bind(wc)
    wc.send = (name, ...args) => {
      if (name === 'validator-state') startup ??= args[0]
      send(name, ...args)
    }
    const errors: string[] = []
    wc.on('console-message', (event) => {
      if (event.level === 'error') errors.push(event.message)
    })
    const js = (code: string) =>
      wc.executeJavaScript(`(() => {const $ = s => document.querySelector(s); return (${code})})()`, true)
    const click = (selector: string) => js(`$(${JSON.stringify(selector)}).click()`)
    const input = (selector: string, value: string) =>
      js(`(() => {
    const field = $(${JSON.stringify(selector)})
    field.value = ${JSON.stringify(value)}
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
    async function until(condition: string | (() => unknown)) {
      for (let i = 0; i < 100; i++) {
        if (typeof condition === 'function' ? condition() : await js(condition)) return
        await wait(35)
      }
      throw Error('Timed out waiting for ' + condition)
    }
    async function capture(name: string, inspect = false) {
      const dir = process.env.SB512_SCREENSHOTS
      if (!dir && !inspect) return
      await js('document.activeElement?.blur()')
      for (let i = 0; i < 2; i++) {
        await wait(190)
        wc.invalidate()
        await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      }
      const frame = await wc.capturePage()
      if (dir) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, name + '.png'), frame.resize({ width: win.getContentSize()[0] }).toPNG())
      }
      return frame
    }

    async function checkRemovalColor() {
      const frame = await capture('validator-delete-progress', true)
      assert.ok(frame)
      const { x, y, mint } = await js(`(() => {
      const bar = $('#validator-delete-progress')
      const rect = bar.getBoundingClientRect()
      return {
        x: (rect.left + rect.width * bar.position / 2) / innerWidth,
        y: (rect.top + rect.height / 2) / innerHeight,
        mint: getComputedStyle(bar).getPropertyValue('--mint').trim(),
      }
    })()`)
      // Sample the centre of the fill in actual bitmap pixels, including Retina displays.
      const [scaleFactor] = frame.getScaleFactors()
      const { width, height } = frame.getSize(scaleFactor)
      const bitmap = frame.toBitmap({ scaleFactor })
      assert.equal(bitmap.length, width * height * 4)
      const offset = 4 * (Math.floor(y * height) * width + Math.floor(x * width))
      const [b, g, r] = bitmap.subarray(offset, offset + 3)
      assert.match(mint, /^#[\da-f]{6}$/i)
      const expected = Buffer.from(mint.slice(1), 'hex')
      assert.ok(
        [r, g, b].every((v, i) => Math.abs(v - expected[i]) <= 6),
        `Expected --mint (${mint}) inside the deletion progress bar, got rgb(${r}, ${g}, ${b})`,
      )
    }

    const initial: ValidatorState = {
      revision: 1,
      origin: '',
      configured: false,
      saved: false,
      folder: '',
      notifications: false,
      filter: { search: '', validator: '', all: false, latest: true },
      page: 1,
      more: false,
      files: [],
      loading: false,
      transfers: [],
    }
    let state = initial
    const actions: ValidatorCommand[] = []
    const last = <T extends ValidatorCommand['action']>(action: T) =>
      actions.findLast((c): c is ValidatorCommand & { action: T } => c.action === action)
    function update(patch: Partial<ValidatorState>) {
      state = { ...state, ...patch, revision: state.revision + 1 }
      return state
    }
    function push(patch: Partial<ValidatorState>) {
      wc.send('validator-state', update(patch))
    }
    // The account owns only the "lab" files. Include an older version that is
    // absent from the current page when "Только последние версии" is checked.
    const previous = { ...catalog[0], id: 8021, version: 'v7' }
    function prepareRemoval(cmd: Extract<ValidatorCommand, { action: 'delete' | 'deleteAll' }>) {
      const all = cmd.action === 'deleteAll'
      const preview = all
        ? [...state.files.filter((file) => file.user === 'lab'), previous]
        : state.files.filter((file) => file.id === cmd.id)
      return update({
        removal: {
          phase: all ? 'preparing' : 'confirm',
          token: 'test-' + state.revision,
          all,
          total: preview.length,
          preview,
          size: preview.reduce((sum, file) => sum + file.size, 0),
          removed: 0,
          failed: 0,
          uncertain: 0,
        },
      })
    }
    ipcMain.removeHandler('validator')
    ipcMain.handle('validator', (_, cmd: ValidatorCommand) => {
      actions.push(cmd)
      switch (cmd.action) {
        case 'state':
          return state
        case 'configure':
          if (cmd.key === keys[2]) return update({ error: 'Ключ не принят.' })
          return state.configured ? update({ saved: true, error: undefined }) : update({ certificate })
        case 'trust':
          return update({ certificate: undefined, configured: true, saved: true, origin, files: [catalog[3]] })
        case 'forget':
          return update({ ...initial, folder })
        case 'search': {
          const { filter, page } = cmd
          const hits = catalog.filter(
            (file) =>
              (!filter.validator || file.validator === filter.validator) && file.filename.includes(filter.search),
          )
          const paging = filter.validator === 'ESR' && hits.length > 1
          return update({ filter, page, more: paging && page === 1, files: paging ? [hits[page - 1]] : hits })
        }
        case 'monitor':
          return update({ monitor: { filter: cmd.filter, lastCheck: Date.now() } })
        case 'notifications':
          return update({ notifications: cmd.enabled })
        case 'stop':
          return update({ monitor: undefined })
        case 'download':
        case 'save':
        case 'retry': {
          const job = transfer(catalog.find((f) => f.id === cmd.id)!, false, 'active', 0.25)
          if (cmd.action === 'save' || ('local' in cmd && cmd.local)) job.local = true
          return update({ transfers: [job] })
        }
        case 'cancel':
          return update({ transfers: [{ ...state.transfers[0], status: 'cancelled' }] })
        case 'clear':
          return update({ transfers: [] })
        case 'delete':
        case 'deleteAll':
          return prepareRemoval(cmd)
        case 'confirmDelete':
          return update({ removal: { ...state.removal!, phase: 'running' } })
        case 'stopDelete':
          return update({ removal: { ...state.removal!, stopped: true } })
        case 'dismissDelete':
          return update({ removal: undefined })
        default:
          throw Error('Unexpected Validator command')
      }
    })

    const files = "$('#validator-files').textContent"
    const progress = "$('#validator-transfers progress')?.position"
    const monitoring = "$('#validator-monitor').getAttribute('aria-pressed') === 'true'"
    const notifications = "$('#validator-notifications').getAttribute('aria-pressed') === 'true'"
    const keys = ['test-key-first-1234567890', 'test-key-second-0987654321', 'test-key-denied-0123456789']
    async function checkNoKey() {
      assert.equal(await js("$('#validator-key').value"), '')
      const visible = await js(
        'document.body.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)',
      )
      assert.ok(!keys.some((key) => visible.includes(key)), 'API key disclosed in UI or browser storage')
    }

    async function checkRemoval() {
      const bar = "$('#validator-delete-progress')"
      const phase = (name: string) =>
        until(
          name === 'confirm'
            ? "$('#validator-delete-dialog[open]')?.checkVisibility()"
            : `$('#validator-delete-status[data-phase="${name}"]')?.checkVisibility()`,
        )
      const closed = "!$('#validator-delete-dialog').open && !$('#validator-delete-status').checkVisibility()"
      const preview = "$('#validator-delete-preview').textContent"
      async function dismiss(token: string) {
        await click('#validator-delete-dismiss')
        await until(() => last('dismissDelete')?.token === token)
        await until(closed)
        assert.deepEqual(last('dismissDelete'), { action: 'dismissDelete', token })
      }

      await click('.val-delete[data-id="8145"]')
      await phase('confirm')
      assert.deepEqual(last('delete'), { action: 'delete', id: 8145 })
      assert.ok(await js(preview + ".includes('access-2.5.8.img')"))
      assert.equal(await js('document.activeElement.id'), 'validator-delete-dismiss')
      await dismiss(state.removal!.token)
      assert.ok(!last('confirmDelete'), 'Dismissal must not delete files')
      assert.ok(await js(files + ".includes('access-2.5.8.img')"))

      await click('.val-delete[data-id="8145"]')
      await phase('confirm')
      const single = state.removal!.token
      await click('#validator-delete-confirm')
      await phase('running')
      assert.deepEqual(last('confirmDelete'), { action: 'confirmDelete', token: single })
      push({
        files: state.files.filter((file) => file.id !== 8145),
        removal: { ...state.removal!, phase: 'done', removed: 1 },
      })
      await phase('done')
      assert.ok(
        await js(bar + '.checkVisibility() && ' + bar + '.position === 1'),
        'Success keeps the full progress bar',
      )
      await dismiss(single)
      assert.ok(!(await js(files + ".includes('access-2.5.8.img')")))

      assert.ok(state.filter.all && state.filter.latest)
      assert.equal(await js("$('#validator-delete-all').textContent.trim()"), 'Очистить всё')
      await click('#validator-delete-all')
      await phase('preparing')
      assert.deepEqual(last('deleteAll'), { action: 'deleteAll' }, 'Bulk deletion must not reuse search filters')
      const bulk = state.removal!.token
      push({ removal: { ...state.removal!, phase: 'confirm' } })
      await phase('confirm')
      const rows: string[] = await js(
        "Array.from(document.querySelectorAll('#validator-delete-preview li'), li => li.textContent)",
      )
      assert.equal(rows.length, 3)
      for (const id of [8150, 8147, previous.id]) assert.ok(rows.some((row) => row.includes(String(id))))
      assert.ok(!rows.some((row) => row.includes('switch-2.6.1.img')), 'Exclude files from other accounts')
      assert.equal(last('confirmDelete')!.token, single, 'Bulk removal waits for explicit confirmation')
      await capture('validator-delete-all')
      await click('#validator-delete-confirm')
      await phase('running')
      assert.deepEqual(last('confirmDelete'), { action: 'confirmDelete', token: bulk })
      push({ removal: { ...state.removal!, removed: 1 } })
      await until(bar + '.checkVisibility() && ' + bar + '.position === 1 / 3')
      await checkRemovalColor()
      await click('#validator-delete-stop')
      await until(() => !!last('stopDelete'))
      assert.deepEqual(last('stopDelete'), { action: 'stopDelete', token: bulk })
      const message = 'Удаление остановлено.'
      push({
        files: state.files.filter((file) => file.id !== 8150),
        removal: { ...state.removal!, phase: 'done', message },
      })
      await phase('done')
      assert.ok(!(await js(bar + '.checkVisibility()')), 'Stopped deletion hides the progress bar')
      assert.ok(await js(`$('#validator-delete-message').textContent.includes('${message}')`))
      await dismiss(bulk)

      await click('.val-delete[data-id="8147"]')
      await phase('confirm')
      await click('#validator-delete-confirm')
      await phase('running')
      push({ removal: { ...state.removal!, phase: 'done', failed: 1 } })
      await phase('done')
      assert.ok(!(await js(bar + '.checkVisibility()')), 'Failed deletion hides the progress bar')
      await dismiss(state.removal!.token)
      assert.ok(await js(files + ".includes('switch-2.6.1.img')"))
      assert.equal(actions.filter((cmd) => cmd.action === 'clear').length, 1)
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1420, 870)
        wc.focus()
        // The real main process initializes the service before any tab request,
        // taking its destination from the restored but stopped TFTP service.
        await until(() => !!startup)
        assert.ok(startup)
        assert.equal(startup.folder, startupFolder)
        assert.equal(actions.length, 0)
        assert.equal((await js("window.spice.tftp({action: 'state'})")).running, false)
        await click('#validator')
        await until(
          "$('#validator-page').checkVisibility() && $('#validator-config').checkVisibility() && $('main').inert",
        )
        assert.ok(await js("$('#tftp').nextElementSibling === $('#validator')"))
        assert.equal(await js("$('#validator-key').type"), 'password')
        assert.ok(await js("$('#validator-save').disabled"))
        await capture('validator-setup')
        await input('#validator-origin', origin)
        await input('#validator-key', keys[0])
        await click('#validator-save')
        await until("$('#validator-trust').checkVisibility()")
        assert.deepEqual(last('configure'), { action: 'configure', origin, key: keys[0] })
        assert.ok(await js("$('#validator-fingerprint').textContent.includes('E0:E1')"))
        await capture('validator-certificate')
        await click('#validator-trust')
        await until(files + ".includes('gateway-4.1.0.itb')")
        assert.deepEqual(last('trust'), { action: 'trust', ...certificate })
        await checkNoKey()
        assert.ok(await js("$('#validator-monitor').disabled"), 'Cannot monitor without a TFTP folder')
        assert.equal(await js(notifications), false)
        assert.ok(await js("$('.val-download').disabled"), 'TFTP requires a configured folder')
        assert.ok(await js("!$('.val-save').disabled && $('.val-save').textContent.trim() === 'Сохранить'"))
        await click('.val-save[data-id="8147"]')
        await until(progress + ' === 0.25')
        assert.deepEqual(last('save'), { action: 'save', id: 8147 }, 'Only the main process chooses the destination')
        await click('.val-cancel[data-id="8147"]')
        await until('$(\'.val-retry[data-id="8147"]\')?.checkVisibility()')
        assert.deepEqual(last('cancel'), { action: 'cancel', id: 8147, local: true })
        await click('.val-retry[data-id="8147"]')
        await until(progress + ' === 0.25')
        assert.deepEqual(last('retry'), { action: 'retry', id: 8147, local: true })
        push({ transfers: [{ ...transfer(catalog[3], false, 'done', 1), local: true }] })
        await until('!' + progress)
        await click('#validator-tftp')
        await until("$('#tftp-page').checkVisibility()")
        push({ folder })
        await click('#validator')
        await until("$('#validator-page').checkVisibility() && !$('#validator-monitor').disabled")

        await input('#validator-search', 'edge')
        await click('#validator-department')
        await click('#validator-department-menu [data-value="ESR"]')
        await click('#validator-all')
        await click('#validator-latest')
        await click('#validator-find')
        await until(files + ".includes('edge-3.8.2-rc4.bin')")
        const filter = { search: 'edge', validator: 'ESR', all: true, latest: false }
        assert.deepEqual(last('search'), { action: 'search', filter, page: 1 })
        await click('#validator-next')
        await until(files + ".includes('recovery-3.8.1.itb')")
        assert.equal(last('search')!.page, 2)
        await click('#validator-prev')
        await until(files + ".includes('edge-3.8.2-rc4.bin')")
        await click('.val-download[data-id="8150"]')
        await until(progress + ' === 0.25')
        assert.deepEqual(last('download'), { action: 'download', id: 8150 })
        const stale = state
        await input('#validator-search', 'draft')
        push({ transfers: [transfer(catalog[0], false, 'active', 0.5)] })
        await until(progress + ' === 0.5')
        wc.send('validator-state', stale)
        await wait(60)
        assert.equal(await js(progress), 0.5, 'Old progress did not replace newer state')
        assert.equal(await js("$('#validator-search').value"), 'draft')
        await click('.val-cancel[data-id="8150"]')
        await until('$(\'.val-retry[data-id="8150"]\')?.checkVisibility()')
        assert.equal(last('cancel')!.id, 8150)
        assert.ok(!last('cancel')!.local)
        await click('.val-retry[data-id="8150"]')
        await until(progress + ' === 0.25')
        assert.equal(last('retry')!.id, 8150)
        assert.ok(!last('retry')!.local)
        const done = transfer(catalog[0], false, 'done', 1)
        push({ transfers: [done] })
        await until('!' + progress)

        await input('#validator-search', 'gateway')
        assert.ok(await js("$('#validator-monitor-info').textContent.includes('заменят одноимённые файлы')"))
        await click('#validator-monitor')
        await until(monitoring)
        assert.deepEqual(last('monitor')!.filter, { ...filter, search: 'gateway' })
        await click('#validator-notifications')
        await until(notifications)
        assert.deepEqual(last('notifications'), { action: 'notifications', enabled: true })
        assert.ok(await js(monitoring), 'Notifications must not interrupt monitoring')
        await input('#validator-search', '')
        await click('#validator-department')
        await click('#validator-department-menu [data-value=""]')
        await click('#validator-latest')
        await click('#validator-find')
        await until(files + ".includes('switch-2.6.1.img')")
        assert.equal(state.monitor!.filter.search, 'gateway')
        await click('#terminal')
        await until("$('#terminal-page').checkVisibility() && !$('#validator-page').checkVisibility()")
        assert.ok(await js("$('#validator-indicator').checkVisibility()"))
        push({ transfers: [transfer(catalog[3], true, 'active', 0.625), done] })
        await click('#validator')
        await until(progress + ' === 0.625 && ' + monitoring)
        assert.ok(await js(notifications), 'Notification settings survive tab changes and download progress updates')
        assert.ok(!last('stop'), 'Switching tools left the monitor running')
        assert.ok(
          await js(`$('.val-delete[data-id="8147"]').disabled`),
          'Do not delete a firmware while downloading it',
        )
        await capture('validator')
        win.setContentSize(920, 600)
        await until('innerWidth === 920')
        await wait(160)
        assert.ok(
          await js(`['header', '#validator-page', '#validator-files', '#validator-transfers', '.val-toggles', '#validator-notifications']
        .every(s => $(s).scrollWidth <= $(s).clientWidth + 1)`),
          'Validator fits the minimum width',
        )
        await capture('validator-narrow')
        await click('#validator-monitor')
        await until("$('#validator-monitor').getAttribute('aria-pressed') === 'false'")
        assert.ok(last('stop') && (await js(notifications)), 'Stopping monitoring keeps notification preferences')
        await click('#validator-notifications')
        await until("$('#validator-notifications').getAttribute('aria-pressed') === 'false'")
        assert.deepEqual(last('notifications'), { action: 'notifications', enabled: false })
        assert.equal(
          actions.filter((c) => c.action === 'monitor').length,
          1,
          'Changing notifications does not start a monitor',
        )
        push({ transfers: [transfer(catalog[3], true, 'done', 1), done] })
        await until('!' + progress)
        assert.ok(
          await js(`['.val-download', '.val-save', '.val-delete'].every(selector => {
        const button = $(selector + '[data-id="8150"]')
        const { x, y, width, height } = button.getBoundingClientRect()
        return !button.disabled && width > 0 && height > 0 &&
          button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })`),
          'All three firmware actions are reachable at 920 × 600',
        )
        await until("!$('#validator-clear').disabled")
        await click('#validator-clear')
        await until(() => !!last('clear'))
        assert.ok(!last('delete') && !last('deleteAll'), 'Clearing download history must not delete firmware')
        win.setContentSize(1420, 870)
        await until('innerWidth > 920')
        await checkRemoval()
        win.setContentSize(920, 600)
        await until('innerWidth === 920')

        await click('#validator-settings')
        await until("$('#validator-config').checkVisibility()")
        await checkNoKey()
        await capture('validator-settings-narrow')
        assert.ok(await js("$('#validator-form').scrollWidth <= $('#validator-form').clientWidth + 1"))
        const newOrigin = 'https://staging.example.org'
        await input('#validator-origin', newOrigin)
        await input('#validator-key', keys[2])
        await click('#validator-save')
        await until("$('#validator-error').checkVisibility() && $('#validator-config').checkVisibility()")
        await checkNoKey()
        assert.equal(await js("$('#validator-origin').value"), newOrigin, 'Keep the typed address after a rejected key')
        await input('#validator-origin', origin)
        await input('#validator-key', keys[1])
        await click('#validator-save')
        await until("!$('#validator-config').checkVisibility()")
        assert.deepEqual(last('configure'), { action: 'configure', origin, key: keys[1] })
        await click('#validator-settings')
        await until("$('#validator-forget').checkVisibility()")
        await checkNoKey()
        await click('#validator-forget')
        await until(() => !!last('forget'))
        await until("$('#validator-key').checkVisibility() && !$('#validator-forget').checkVisibility()")
        await checkNoKey()
        await click('#validator-back')
        await until("!$('#validator-page').checkVisibility() && !$('main').inert")
        // A restored monitor arrives while the tab is hidden. Its initial
        // catalog search keeps the user's latest-only setting independently.
        const restored = { search: 'switch', validator: 'MES', all: true, latest: true }
        push({
          origin,
          configured: true,
          saved: true,
          filter: restored,
          monitor: { filter: { ...restored, latest: false } },
        })
        await until("$('#validator-indicator').checkVisibility()")
        await click('#validator')
        await until(monitoring + ' && ' + files + ".includes('switch-2.6.1.img')")
        assert.deepEqual(last('search'), { action: 'search', filter: restored, page: 1 })
        assert.equal(await js("$('#validator-search').value"), restored.search)
        assert.ok(await js("$('#validator-monitor-info').textContent.includes('Автозамена в TFTP')"))
        assert.equal(actions.filter((c) => c.action === 'monitor').length, 1, 'No manual start command on restore')
        const stamp = "$('#validator-files td:nth-child(4) small').textContent"
        const time = await js(stamp)
        const [original] = state.files
        push({ files: [{ ...original, created_at: new Date(Date.parse(original.created_at) + 3000).toISOString() }] })
        await until(stamp + ' !== ' + JSON.stringify(time))
        assert.deepEqual(errors, [])
        console.log(
          'Validator keys, trust, search, local and TFTP downloads, monitor, notifications, confirmed deletion and minimum window passed',
        )
        app.quit()
      } catch (error) {
        console.error(error, errors)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
