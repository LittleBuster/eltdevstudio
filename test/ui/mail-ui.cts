import type { InboxState, InboxCommand, MailState, MailDraft, MailCommand } from '../../src/mail/api.ts'
// Isolated Electron renderer + real preload. Both mail IPC handlers are local fixtures.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'eds-mail-ui-')
if (!process.versions.electron) {
  const dir = mkdtempSync(prefix)
  try {
    const result = child.spawnSync(require('electron'), [__filename, dir], { stdio: 'inherit', timeout: 30000 })
    if (result.error) throw result.error
    assert.equal(result.status, 0, 'Mail UI test failed')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, ipcMain }: typeof import('electron') = require('electron')
  const profile = process.argv.at(-1)
  assert.ok(profile && profile.startsWith(prefix), 'Run with node test/ui/mail-ui.cts')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  const offline =
    (require('node:https').request =
    require('node:tls').connect =
      () => {
        throw Error('Offline UI test')
      })
  global.fetch = offline
  Object.assign(child, { spawn: offline, execFile: offline })

  const login = 'dev@example.org'
  const account = { host: 'imap.example.org', port: 993, login }
  const fingerprint = Array.from({ length: 32 }, (_, i) => (184 + i).toString(16).toUpperCase()).join(':')
  const certificate = {
    host: account.host,
    port: account.port,
    fingerprint,
    subject: 'CN=imap.example.org',
    issuer: 'CN=Example Lab CA',
    expires: '2029-03-15T10:00:00Z',
    changed: false,
  }
  const messages = [
    ['Сборки', 'Сборка MES · 2.6.1', 'ci'],
    ['Тестирование', 'Отчёт по стенду 12', 'qa'],
    ['Алексей', 'Новая сборка ESR', 'alex'],
    ['Мониторинг', 'Восстановлено подключение', 'net'],
    ['Валидатор', 'СБОРКА XPON готова', 'validator'],
    ['Мария', 'План релиза', 'maria'],
    ['Документация', 'Изменения в API', 'docs'],
    ['Лаборатория', 'Сборка для стенда', 'lab'],
  ].map(([from, subject, user], i) => ({
    uid: 128 - i,
    from,
    subject,
    address: user + '@example.org',
    size: 800,
    unread: i % 3 === 0,
    date: Date.now() - (i + 1) * 2700000,
  }))
  const password = 'fake-mail-test-secret'
  const report = 'Проверка завершена.\n\nСтенд MES-12 прошёл все тесты. Подробный отчёт во вложении.'
  const attachment = { id: 'report', name: 'MES-12.log', size: 84592 }
  const incoming = [
    { ...attachment, canOpen: true },
    { id: 'pdf', name: 'Протокол испытаний стенда MES-12 — сборка 2.6.1.pdf', size: 1258291, canOpen: true },
    { id: 'bin', name: 'MES-12-2.6.1.bin', size: 8388608, canOpen: false },
  ]
  const recipient = 'team@example.org',
    hidden = 'qa@example.org'

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    const errors: string[] = [],
      sent: MailDraft[] = [],
      actions: (InboxCommand & { id?: string; notify?: boolean })[] = []
    wc.on('console-message', (e) => {
      if (e.level === 'error') errors.push(e.message)
    })
    const inbox: InboxState = { saved: false, folders: [], items: [], more: false }
    const smtp: MailState = { saved: false, history: [], attachments: [] }
    ipcMain.removeHandler('inbox')
    ipcMain.handle('inbox', (_, cmd: InboxCommand) => {
      actions.push(cmd)
      switch (cmd.action) {
        case 'state':
        case 'reject':
          break
        case 'configure':
          return { ...inbox, certificate }
        case 'trust':
          Object.assign(inbox, { account, saved: true, items: messages, updated: Date.now(), fingerprint })
          break
        case 'folder':
          inbox.folders = [{ name: cmd.name, contains: cmd.contains, notify: cmd.notify, id: cmd.id || 'rule' }]
          break
        case 'deleteFolder':
          inbox.folders = []
          break
        case 'refresh':
          inbox.items = [{ ...messages[0], uid: 129, subject: 'НОВАЯ СБОРКА', date: Date.now() }, ...messages]
          break
        case 'read':
          inbox.body = {
            uid: cmd.uid,
            files: cmd.uid === 128 ? incoming : [],
            text: report + '\n\n<build> 2.6.1 </build>',
          }
          break
        case 'openAttachment':
          return cmd.id === 'pdf' ? { ...inbox, error: 'Ошибка открытия вложения.' } : inbox
        case 'saveAttachment':
          return cmd.id === 'bin' ? inbox : { ...inbox, notice: 'Вложение сохранено.' }
        default:
          throw Error(cmd.action)
      }
      return inbox
    })
    ipcMain.removeHandler('mail')
    ipcMain.handle('mail', (_, cmd: MailCommand) => {
      switch (cmd.action) {
        case 'state':
          break
        case 'configure':
          Object.assign(smtp, { account: cmd.account, saved: true })
          break
        case 'attach':
          smtp.attachments = [attachment]
          break
        case 'send': {
          sent.push(cmd.draft)
          if (sent.length === 1) return { ...smtp, error: 'Ошибка отправки' }
          const partial = sent.length === 2
          const receipt = {
            date: Date.now(),
            subject: cmd.draft.subject,
            accepted: [partial ? recipient : hidden],
            rejected: partial ? [hidden] : [],
          }
          smtp.history.unshift(receipt)
          if (!partial) smtp.attachments = []
          return { ...smtp, sent: receipt }
        }
        default:
          throw Error(cmd.action)
      }
      return smtp
    })

    const js = (code: string) =>
      wc.executeJavaScript('(() => {const $ = s => document.querySelector(s); return (' + code + ')})()', true)
    async function until(code: string) {
      for (let i = 0; i < 100; i++) {
        if (await js(code)) return
        await wait(35)
      }
      throw Error('Timed out waiting for ' + code)
    }
    async function click(selector: string) {
      await js('$(' + JSON.stringify(selector) + ').click()')
      await until("!$('#mail-page').matches('[aria-busy=true]')")
    }
    const input = (id: string, value: string) =>
      js(
        "(() => {const f = $('#mail-" +
          id +
          "'); f.value=" +
          JSON.stringify(value) +
          "; f.dispatchEvent(new Event('input',{bubbles:true}))})()",
      )
    const value = (id: string) => js("$('#mail-" + id + "').value")
    const uids = () => js("Array.from(document.querySelectorAll('.mail-summary'), b => +b.dataset.uid)")
    async function capture(name: string) {
      const dir = process.env.SB512_SCREENSHOTS
      if (!dir) return
      mkdirSync(dir, { recursive: true })
      await js('document.activeElement?.blur()')
      for (let i = 0; i < 2; i++) {
        await wait(175)
        wc.invalidate()
        await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      }
      const frame = await wc.capturePage()
      writeFileSync(join(dir, 'mail-' + name + '.png'), frame.resize({ width: win.getContentSize()[0] }).toPNG())
    }
    async function secrets() {
      assert.equal(await value('password'), '')
      assert.ok(
        !(await js('document.body.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)')).includes(
          password,
        ),
      )
    }
    async function narrow(id: string) {
      win.setContentSize(920, 600)
      await until('innerWidth === 920')
      await capture(id + '-narrow')
      assert.ok(
        await js("['header','#mail-page','#mail-" + id + "'].every(s => $(s).scrollWidth <= $(s).clientWidth + 1)"),
      )
      if (id === 'inbox') {
        assert.ok(
          await js(
            "['#mail-reader','#mail-read-files','.mail-attachment'].every(s => $(s).scrollWidth <= $(s).clientWidth + 1)",
          ),
        )
        assert.ok(
          await js(
            "Array.from(document.querySelectorAll('.mail-attachment button')).every(b => b.checkVisibility() && b.getAttribute('aria-label'))",
          ),
        )
      }
      win.setContentSize(1360, 800)
      await until('innerWidth > 920')
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1360, 800)
        wc.focus()
        await click('#mail')
        await until("$('#mail-config').checkVisibility() && $('#mail-security').disabled && $('main').inert")
        assert.equal(await value('port'), '993')
        assert.ok(await js("$('#mail-password').type === 'password' && $('#mail-save').disabled"))
        await input('host', account.host)
        await input('login', login)
        await capture('setup')
        await input('password', password)
        await click('#mail-save')
        assert.deepEqual(actions.at(-1), { action: 'configure', account, password, remember: true })
        await secrets()
        assert.equal(await js("$('#mail-fingerprint').textContent"), fingerprint)
        await capture('certificate')
        await click('#mail-reject')
        assert.equal(actions.at(-1)!.action, 'reject')
        await input('password', password)
        await click('#mail-save')
        await click('#mail-trust')
        assert.deepEqual(actions.at(-1), { action: 'trust', host: account.host, port: 993, fingerprint })
        await click('#mail-folder-add')
        assert.equal(await js("$('#mail-folder-notify').checked"), false)
        await input('folder-name', 'Сборки')
        await input('contains', 'сборка')
        assert.match(await js("$('#mail-match-count').textContent"), /4$/)
        await click('#mail-folder-notify')
        await capture('rule')
        await narrow('folder-dialog')
        await click('#mail-folder-save')
        assert.equal(actions.at(-1)!.notify, true)
        assert.ok(await js("$('.mail-folder .mail-bell').checkVisibility()"))
        assert.deepEqual(await uids(), [128, 126, 124, 121])
        assert.deepEqual(
          await js("Array.from(document.querySelectorAll('.mail-folder small'), s => +s.textContent)"),
          [8, 4, 4],
        )
        await click('.mail-summary')
        assert.ok(await js("$('#mail-body').textContent.includes('<build>') && !$('#mail-body').children.length"))
        await capture('inbox')
        await narrow('inbox')
        assert.equal(await js("document.querySelectorAll('.mail-attachment').length"), 3)
        assert.equal(await js("$('.mail-attachment:nth-child(2) bdi').textContent"), incoming[1].name)
        assert.match(await js("$('.mail-attachment small').textContent"), /КиБ/)
        await click('.mail-attachment bdi')
        assert.deepEqual(actions.at(-1), { action: 'openAttachment', uid: 128, id: 'report' })
        await click('.mail-attachment:nth-child(2) .mail-attachment-file')
        assert.deepEqual(actions.at(-1), { action: 'openAttachment', uid: 128, id: 'pdf' })
        assert.equal(await js("$('#mail-notice.mail-error').textContent"), 'Ошибка открытия вложения.')
        await click('.mail-attachment:nth-child(2) .mail-attachment-save')
        assert.deepEqual(actions.at(-1), { action: 'saveAttachment', uid: 128, id: 'pdf' })
        assert.equal(await js("$('#mail-notice:not(.mail-error)').textContent"), 'Вложение сохранено.')
        await click('.mail-attachment:last-child bdi')
        assert.deepEqual(actions.at(-1), { action: 'saveAttachment', uid: 128, id: 'bin' })
        assert.ok(await js("$('#mail-notice').hidden && $('#mail-message').checkVisibility()"))
        await input('query', 'ALEX')
        assert.deepEqual(await uids(), [126])
        await input('query', '')
        await click('#mail-refresh')
        assert.deepEqual(await uids(), [129, 128, 126, 124, 121])
        // Simulate background polling and a native notification click via IPC only.
        inbox.items.unshift({ ...messages[0], uid: 130, subject: 'Сборка MES · 2.6.2', date: Date.now() })
        inbox.updated = Date.now()
        wc.send('inbox-update', inbox)
        await until("$('.mail-folder:nth-child(2) small').textContent === '6'")
        assert.deepEqual(await uids(), [130, 129, 128, 126, 124, 121])
        await click('.mail-folder:last-child button')
        assert.deepEqual(await uids(), [127, 125, 123, 122])
        await input('query', 'стенд')
        assert.deepEqual(await uids(), [127])
        await click('#mail-outgoing')
        assert.equal(await value('host'), '')
        assert.equal(await value('port'), '587')
        await click('#mail-security')
        await click('#mail-security-menu [data-value=tls]')
        assert.equal(await value('port'), '465')
        await input('host', 'smtp.example.org')
        await input('login', login)
        assert.equal(await value('from'), login)
        await input('password', password)
        await click('#mail-save')
        await secrets()
        await input('to', recipient)
        await input('subject', 'Проверка стенда MES-12')
        await input('text', report)
        await click('#mail-attach')
        await capture('compose')
        await click('#mail-copies')
        await input('bcc', hidden)
        await click('#mail-back')
        await click('#mail')
        assert.equal(await value('text'), report)
        await narrow('workspace')
        await click('#mail-back')
        wc.send('inbox-open', 'rule', 130)
        await until(
          "$('#mail-message').checkVisibility() && $('#mail-read-subject').textContent === 'Сборка MES · 2.6.2'",
        )
        assert.deepEqual(actions.at(-1), { action: 'read', uid: 130 })
        assert.ok(await js("$('#mail-read-files').hidden && !$('#mail-read-files').children.length"))
        assert.equal(await value('query'), '')
        assert.deepEqual(await uids(), [130, 129, 128, 126, 124, 121])
        const pencil = '.mail-folder button[aria-label]'
        await click(pencil)
        assert.equal(await js("$('#mail-folder-notify').checked"), true)
        await click('#mail-folder-notify')
        await input('contains', 'ESR')
        await click('#mail-folder-save')
        assert.equal(actions.at(-1)!.id, 'rule')
        assert.equal(actions.at(-1)!.notify, false)
        assert.ok(await js("!$('.mail-folder .mail-bell')"))
        assert.deepEqual(await uids(), [126])
        await click(pencil)
        assert.equal(await js("$('#mail-folder-notify').checked"), false)
        await click('#mail-folder-delete')
        assert.equal(inbox.folders.length, 1)
        await click('#mail-folder-delete')
        assert.deepEqual(actions.at(-1), { action: 'deleteFolder', id: 'rule' })
        assert.equal((await uids()).length, 10)
        await click('#mail-outgoing')
        assert.equal(await value('text'), report)
        assert.equal(await value('bcc'), hidden)
        assert.ok(await js("$('#mail-files').checkVisibility()"))
        await click('#mail-send')
        assert.match(await js("$('#mail-notice').textContent"), /Ошибка отправки/)
        await click('#mail-send')
        assert.deepEqual(sent[0], sent[1])
        assert.equal(await value('to'), '')
        assert.equal(await value('bcc'), hidden)
        assert.ok(await js("$('#mail-files').checkVisibility() && !$('#mail-send').disabled"))
        await click('#mail-send')
        assert.deepEqual(sent[2], { ...sent[1], to: '', bcc: hidden })
        assert.equal(await value('text'), '')
        assert.ok(await js("$('#mail-files').hidden && $('#mail-send').disabled"))
        assert.deepEqual(errors, [])
        console.log(
          'IMAP folders, notification settings, trust, attachment actions and SMTP draft, attachments and Bcc retry passed',
        )
        app.quit()
      } catch (e) {
        console.error(e, errors)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
