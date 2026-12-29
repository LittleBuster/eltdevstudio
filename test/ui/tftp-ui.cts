// Run with Node after building the renderer. Exercise the real preload, UI, server and UDP sockets.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { createSocket }: typeof import('node:dgram') = require('node:dgram')
const { once }: typeof import('node:events') = require('node:events')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const os: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(os.tmpdir(), 'sb512-tftp-ui-')
if (!process.versions.electron) {
  const profile = mkdtempSync(prefix)
  try {
    for (const phase of ['transfers', 'restore', 'stopped']) {
      const { error, status } = child.spawnSync(require('electron'), [__filename, phase, profile], {
        stdio: 'inherit',
        timeout: 30000,
      })
      if (error) throw error
      assert.equal(status, 0, 'TFTP UI test failed during ' + phase)
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, dialog }: typeof import('electron') = require('electron')
  const profile = process.argv.at(-1)
  const phase = process.argv.at(-2)
  assert.ok(profile && profile.startsWith(prefix), 'Run with node test/ui/tftp-ui.cts')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setActivationPolicy('prohibited')
  const offline = (): never => {
    throw Error('Offline UI test')
  }
  global.fetch = offline
  Object.assign(child, { execFile: offline, spawn: offline })
  // Keep the address picker realistic without exposing this Mac's interfaces in screenshots.
  os.networkInterfaces = () => ({
    en0: [
      {
        family: 'IPv4',
        address: '192.0.2.1',
        internal: false,
        netmask: '255.255.255.0',
        mac: '00:00:00:00:00:00',
        cidr: '192.0.2.1/24',
      },
    ],
  })
  const folder = join(profile, 'Прошивки')
  mkdirSync(folder, { recursive: true })
  dialog.showOpenDialog = async (
    ...args: [Electron.OpenDialogOptions] | [Electron.BaseWindow, Electron.OpenDialogOptions]
  ) => {
    const options = args.length === 1 ? args[0] : args[1]
    assert.ok(options.properties?.includes('openDirectory'))
    return { canceled: false, filePaths: [folder] }
  }

  const host = '127.0.0.1'
  const clients: import('node:dgram').Socket[] = []
  async function socket() {
    const udp = createSocket('udp4')
    udp.bind(0, host)
    await once(udp, 'listening')
    return udp
  }

  // Real octet requests. Stop sending at a chosen block to inspect both progress bars.
  async function transfer(port: number, write: boolean, name: string, data: Buffer, pauseAfter = Infinity) {
    const client = await socket()
    clients.push(client)
    async function exchange(packet: Buffer) {
      const received = once(client, 'message', { signal: AbortSignal.timeout(2500) })
      client.send(packet, port, host)
      const [reply, peer] = await received
      assert.equal(peer.address, host)
      port = peer.port
      return reply
    }
    const fields = [name, 'octet', 'blksize', 1024, 'timeout', 10, 'tsize', write ? data.length : 0, '']
    const options = Buffer.concat([Buffer.from([0, write ? 2 : 1]), Buffer.from(fields.join('\0'))])
    assert.equal((await exchange(options)).readUInt16BE(), 6, 'Expected option acknowledgement')
    const block = (op: number, i: number) => Buffer.from([0, op, i >> 8, i & 255])
    for (let i = 0; ; i++) {
      if (i && i % 4 === 0) await wait(8)
      const part = data.subarray(i * 1024, (i + 1) * 1024)
      const payload = Buffer.concat([block(3, i + 1), part])
      const ack = block(4, i + 1)
      if (write) assert.deepEqual(await exchange(payload), ack)
      else assert.deepEqual(await exchange(block(4, i)), payload)
      if (part.length < 1024) {
        if (!write) client.send(ack, port, host)
        return
      }
      if ((write ? i + 1 : i) === pauseAfter) return
    }
  }

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    const js = (code: string) =>
      wc.executeJavaScript(`(() => {const $ = s => document.querySelector(s); return (${code})})()`, true)
    const click = (selector: string) => js(`$(${JSON.stringify(selector)}).click()`)
    const state = (): Promise<import('../../src/tftp/api.ts').TftpState> => js("window.spice.tftp({action:'state'})")
    async function until(condition: string) {
      for (let i = 0; i < 100; i++) {
        if (await js(condition)) return
        await wait(35)
      }
      throw Error('Timed out waiting for ' + condition)
    }
    async function capture(name: string) {
      const dir = process.env.SB512_SCREENSHOTS
      if (!dir) return
      mkdirSync(dir, { recursive: true })
      await wait(180)
      const frame = await wc.capturePage()
      writeFileSync(join(dir, name + '.png'), frame.resize({ width: win.getContentSize()[0] }).toPNG())
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 860)
        wc.focus()
        const firmware = Buffer.alloc(256 * 1024, 0x5a)
        const config = Buffer.from('hostname switch-01\n')
        if (phase !== 'transfers') {
          const restored = await state()
          assert.equal(restored.running, phase === 'restore', restored.error)
          assert.equal(restored.allowWrite, true)
          assert.equal(restored.address, host)
          assert.equal(restored.folder, folder)
          if (phase === 'restore') {
            await until("$('#tftp-indicator').checkVisibility()")
            await transfer(restored.port, false, 'startup.cfg', config)
            await click('#tftp')
            await until("!$('#tftp-toggle').disabled && $('#tftp-page').classList.contains('tf-running')")
            await click('#tftp-toggle')
            assert.equal((await state()).running, false)
          }
          console.log('TFTP restart phase OK:', phase)
          return app.quit()
        }
        writeFileSync(join(folder, 'firmware-2.6.1.bin'), firmware)
        writeFileSync(join(folder, 'startup.cfg'), config)
        writeFileSync(join(folder, 'u-boot.bin'), Buffer.alloc(512 * 1024))
        writeFileSync(join(folder, 'recovery.itb'), Buffer.alloc(8 * 1024 * 1024))
        writeFileSync(join(folder, '.hidden'), 'private')
        const probe = await socket()
        const port = process.env.SB512_TFTP_PORT_69 === '1' ? 69 : probe.address().port
        await new Promise<void>((resolve) => probe.close(resolve))

        await click('#tftp')
        await until("$('#tftp-page').checkVisibility() && !$('#tftp-choose').disabled")
        await capture('tftp-empty')
        await click('#tftp-choose')
        await until("$('#tftp-files').textContent.includes('firmware-2.6.1.bin')")
        assert.equal(await js("$('#tftp-files').textContent.includes('.hidden')"), false)
        await click('#tftp-address')
        await click('#tftp-address-menu [data-value="127.0.0.1"]')
        assert.equal(await js("$('#tftp-address').value"), host)
        await js(`(() => {
        const p = $('#tftp-port')
        p.value = '${port}'
        for (const event of ['input', 'change']) p.dispatchEvent(new Event(event, { bubbles: true }))
      })()`)
        await click('#tftp-write')
        await click('#tftp-toggle')
        const running = await state()
        assert.equal(running.running, true, running.error)
        assert.equal(running.address, host)
        assert.equal(running.allowWrite, true)
        assert.equal(running.port, port)

        await transfer(port, false, './startup.cfg', config)
        await transfer(port, true, 'switch-01.cfg', config)
        await until("$('#tftp-history').rows.length === 2 && $('#tftp-files').textContent.includes('switch-01.cfg')")
        assert.deepEqual(readFileSync(join(folder, 'switch-01.cfg')), config)
        await Promise.all([
          transfer(port, false, 'firmware-2.6.1.bin', firmware, 168),
          transfer(port, true, 'diagnostics.tar', Buffer.alloc(128 * 1024), 44),
        ])
        await until(`(() => {
        const bars = [...document.querySelectorAll('#tftp-active progress')].map(p => p.position).sort()
        return bars.length === 2 && Math.abs(bars[0] - 44 / 128) < 0.01 && Math.abs(bars[1] - 168 / 256) < 0.01
      })()`)
        await capture('tftp')
        await click('#tftp')
        await until("!$('#tftp-page').checkVisibility() && $('#tftp-indicator').checkVisibility()")
        assert.match(await js("$('#tftp-indicator').textContent"), /2/)
        assert.equal((await state()).operations.filter((item) => item.status === 'active').length, 2)
        await click('#tftp')
        await until("$('#tftp-page').checkVisibility() && $('#tftp-active progress')?.offsetWidth > 0")
        win.setContentSize(920, 600)
        await until('innerWidth === 920')
        await capture('tftp-narrow')
        assert.ok(
          await js("['header','#tftp-page','#tftp-active'].every(s => $(s).scrollWidth <= $(s).clientWidth + 1)"),
          'The header, page and active transfers fit the minimum width',
        )
        await click('#tftp-active button')
        await until("document.querySelectorAll('#tftp-active progress').length === 1")
        assert.equal((await state()).operations.filter((item) => item.status === 'cancelled').length, 1)
        await click('#tftp-active button')
        await until("!$('#tftp-active progress') && $('#tftp-history').rows.length === 4")
        const final = await state()
        assert.equal(final.running, true)
        assert.equal(final.operations.filter((item) => item.status === 'done').length, 2)
        assert.ok(!final.files.some((item) => item.name === 'diagnostics.tar'))
        const missing = await socket()
        clients.push(missing)
        for (let i = 0; i < 12; i++) {
          const reply = once(missing, 'message', { signal: AbortSignal.timeout(2500) })
          missing.send(Buffer.from('\0\x01./missing.stk\0octet\0'), port, host)
          const [packet] = await reply
          assert.equal(packet.readUInt16BE(), 5)
          assert.equal(packet.readUInt16BE(2), 1)
        }
        await until("$('#tftp-history').rows.length === 16")
        assert.equal(await js("$('#tftp-history .tf-log-message').textContent"), 'Файл не найден.')
        assert.ok(await js("$('#tftp-idle').scrollHeight <= $('#tftp-idle').clientHeight + 1"))
        await capture('tftp-log-errors')
        const requestConfig = (options: string) => {
          const reply = once(missing, 'message', { signal: AbortSignal.timeout(2500) })
          missing.send(Buffer.from('\0\x01./startup.cfg\0octet\0' + options), port, host)
          return reply
        }
        for (const [options, reason] of [
          ['', 'Клиент не указал размер блока'],
          ['blksize\0' + '512\0', 'Размер задал клиент'],
        ]) {
          let [packet, remote] = await requestConfig(options)
          if (options) {
            assert.equal(packet.readUInt16BE(), 6)
            const next = once(missing, 'message', { signal: AbortSignal.timeout(2500) })
            missing.send(Buffer.from([0, 4, 0, 0]), remote.port, host)
            packet = (await next)[0]
          }
          assert.deepEqual(packet, Buffer.concat([Buffer.from([0, 3, 0, 1]), config]))
          const detail = JSON.stringify('Блок 512 Б · ' + reason)
          await until(`$('#tftp-active').textContent.includes(${detail})`)
          missing.send(Buffer.from([0, 4, 0, 1]), remote.port, host)
          await until(`$('#tftp-history').rows[0].textContent.includes(${detail})`)
        }
        const [negotiation] = await requestConfig('blksize\0' + '1024\0')
        assert.equal(negotiation.readUInt16BE(), 6)
        const [data, peer] = await requestConfig('')
        assert.equal(peer.port, port)
        assert.deepEqual(data, Buffer.concat([Buffer.from([0, 3, 0, 1]), config]))
        await until("$('#tftp-active').textContent.includes('Режим совместимости')")
        assert.ok(await js("$('#tftp-active').textContent.includes('Нет подтверждения параметров')"))
        assert.ok(
          await js(
            "[...document.querySelectorAll('.tf-transfer-bottom span')].every(s => s.scrollWidth <= s.clientWidth + 1)",
          ),
        )
        missing.send(Buffer.from([0, 4, 0, 1]), port, host)
        await until("$('#tftp-history').textContent.includes('Режим совместимости')")
        assert.ok(await js("$('#tftp-history').rows[0].textContent.includes('Нет подтверждения параметров')"))
        assert.ok(
          await js(
            "$('#tftp-history .tf-log-message').scrollWidth <= $('#tftp-history .tf-log-message').clientWidth + 1",
          ),
        )
        await capture('tftp-compatible')
        await requestConfig('tsize\0' + '0\0')
        const [fast, source] = await requestConfig(['blksize', '1468', 'windowsize', '8', ''].join('\0'))
        assert.equal(source.port, port)
        assert.equal(fast.readUInt16BE(), 6)
        const packet = once(missing, 'message', { signal: AbortSignal.timeout(2500) })
        missing.send(Buffer.from([0, 4, 0, 0]), port, host)
        assert.deepEqual((await packet)[0], Buffer.concat([Buffer.from([0, 3, 0, 1]), config]))
        await until("$('#tftp-active').textContent.includes('1468 Б · окно 8')")
        assert.ok(await js("!$('#tftp-active').textContent.includes('Нет подтверждения параметров')"))
        assert.ok(
          await js(
            "[...document.querySelectorAll('.tf-transfer-bottom span')].every(s => s.scrollWidth <= s.clientWidth + 1)",
          ),
        )
        await capture('tftp-window')
        missing.send(Buffer.from([0, 4, 0, 1]), port, host)
        await until("$('#tftp-history').textContent.includes('1468 Б · окно 8')")
        console.log('TFTP tab, live UDP progress, background activity, cancellation and narrow layout passed')
        app.quit()
      } catch (error) {
        console.error(error)
        app.exit(1)
      } finally {
        for (const client of clients) client.close()
      }
    })
  })
  require('../../dist/main.cjs')
}
