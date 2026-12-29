// Real renderer, preload, notes service and two temporary libraries. No native dialogs.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
}: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')
const { setTimeout: wait }: typeof import('node:timers/promises') = require('node:timers/promises')

const prefix = join(tmpdir(), 'eds-notes-ui-')
if (!process.versions.electron) {
  const dir = mkdtempSync(prefix)
  try {
    for (const phase of ['edit', 'restore']) {
      const { error, status } = child.spawnSync(require('electron'), [__filename, phase, dir], {
        stdio: 'inherit',
        timeout: 30000,
      })
      if (error) throw error
      assert.equal(status, 0, 'Notes UI failed during ' + phase)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, dialog, shell }: typeof import('electron') = require('electron')
  const dir = process.argv.at(-1),
    restoring = process.argv.at(-2) === 'restore'
  assert.ok(dir && dir.startsWith(prefix), 'Run with node test/ui/notes-ui.cts')
  const profile = join(dir, 'profile')
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  global.fetch =
    child.spawn =
    require('node:https').request =
    require('node:tls').connect =
      () => {
        throw Error('Offline UI test')
      }

  Object.assign(child, { execFile: global.fetch })
  const library = join(dir, 'Рабочие заметки'),
    archive = join(dir, 'Архив')
  const folder = 'Стенды/MES-12'
  const guide = folder + '/Проверка прошивки.md'
  const log = 'Результаты.txt'
  const lastEdit = 'Правка перед выходом'
  const markdown = [
    '## Стенд MES-12',
    'Версия `2.6.1` · Консоль `115200 8N1` · Образ `firmware.bin`',
    '',
    '### Перед обновлением',
    '1. Сохранить текущую конфигурацию коммутатора.',
    '2. Сверить контрольную сумму образа в **Валидаторе**.',
    '3. Проверить доступность сервера **TFTP** со стенда.',
    '',
    '### Проверка связи',
    '```bash',
    'ping -c 3 192.0.2.12',
    'ip link show eth0',
    '```',
    '',
    '### После перезагрузки',
    '- [x] Сверить версию прошивки.',
    '- [x] Проверить состояние портов.',
    '- [ ] Приложить журнал загрузки к отчёту.',
  ].join('\n')
  if (!restoring) {
    mkdirSync(archive)
    for (const name of [folder, 'Стенды/ESR-21', 'Прошивки', 'Документация'])
      mkdirSync(join(library, name), { recursive: true })
    const examples = [
      'План работ',
      'Стенды/ESR-21/Маршрутизация',
      'Прошивки/Сборка 2.6.1',
      'Документация/Команды CLI',
      ...['Схема стенда', 'Настройка VLAN', 'Журнал загрузки', 'Конфигурация портов', 'Проверка связи'].map(
        (name) => folder + '/' + name,
      ),
    ]
    for (const [index, path] of examples.entries()) {
      const file = join(library, path + '.md'),
        time = new Date(Date.now() - (examples.length - index) * 7800000)
      writeFileSync(file, '# ' + path)
      utimesSync(file, time, time)
    }
    writeFileSync(join(library, guide), markdown)
    writeFileSync(join(library, log), 'В работе')
    writeFileSync(join(archive, log), 'Архивная копия')
    mkdirSync(join(archive, 'Сборки'))
    writeFileSync(join(archive, 'Сборки/Сводка.md'), 'Итоги проверки')
  } else {
    // The selected note should win over a newer file added while Studio was closed.
    writeFileSync(join(archive, 'Сборки/Новый отчёт.txt'), 'Изменение на диске')
  }

  let choice: string | undefined,
    dialogs = 0
  Object.assign(dialog, {
    showOpenDialog: async (_: Electron.BrowserWindow, options: Electron.OpenDialogOptions) => {
      dialogs++
      assert.ok(options.properties?.includes('openDirectory'))
      return { canceled: !choice, filePaths: choice ? [choice] : [] }
    },
  })
  shell.trashItem = async (file) => {
    assert.equal(realpathSync(file), realpathSync(join(archive, 'Сборки/Готово.md')))
    renameSync(file, join(dir, 'trash.md'))
  }

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents,
      errors: string[] = []
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    wc.on('console-message', (e) => {
      if (e.level === 'error') errors.push(e.message)
    })
    const js = (code: string) =>
      wc.executeJavaScript(`(() => {const $ = s => document.querySelector(s); return (${code})})()`, true)
    const element = (selector: string) => '$(' + JSON.stringify(selector) + ')'
    const note = (path: string) => '#notes-list button[data-path="' + path + '"]'
    const group = (path: string) => '#notes-folders button[data-path="' + path + '"]'
    const editor = (text: string) => "$('#notes-editor').value === " + JSON.stringify(text)
    async function until(code: string) {
      for (let i = 0; i < 140; i++) {
        if (await js(code)) return
        await wait(35)
      }
      throw Error('Timed out waiting for ' + code)
    }
    async function click(selector: string) {
      const target = element(selector)
      await until(`${target}?.checkVisibility() && !${target}.disabled`)
      await js(target + '.click()')
      await until("!$('#notes-page').matches('[aria-busy=true]')")
    }
    const input = (selector: string, value: string) =>
      js(`(() => {
    const f = ${element(selector)}
    f.value = ${JSON.stringify(value)}
    f.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
    async function nameItem(action: string, name: string) {
      await click('#notes-' + action)
      await until("$('#notes-dialog').open && $('#notes-name').checkVisibility()")
      await input('#notes-name', name)
      await click('#notes-confirm')
      await until("!$('#notes-dialog').open")
    }
    async function capture() {
      const out = process.env.SB512_SCREENSHOTS
      if (!out) return
      mkdirSync(out, { recursive: true })
      await js('document.activeElement?.blur()')
      await js(
        "Promise.all($('#notes-page').getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})))",
      )
      await js(
        'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))',
      )
      const frame = await wc.capturePage()
      writeFileSync(join(out, 'notes.png'), frame.resize({ width: 1320 }).toPNG())
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 840)
        wc.focus()
        await click('#notes')
        await until("$('#notes-page').checkVisibility() && $('main').inert")
        if (restoring) {
          assert.equal(readFileSync(join(archive, 'Сборки/Сводка.md'), 'utf8'), lastEdit)
          await until(editor(lastEdit))
          assert.equal(dialogs, 0)
          assert.ok(await js("$('#notes-choose').textContent.includes('Архив')"))
          assert.ok(await js(element(group('Сборки')) + ".getAttribute('aria-pressed') === 'true'"))
          assert.equal(await js("document.querySelectorAll('#notes-list button[data-path]').length"), 2)
          assert.ok(await js(element(note(log)) + ' === null'))
          assert.deepEqual(errors, [])
          console.log('Notes library, folder and last edit restored after immediate quit')
          return app.quit()
        }

        choice = library
        await click('#notes-choose')
        await click(group(folder))
        await click(note(guide))
        await until(editor(markdown))
        await click('#notes-preview')
        await until("$('#notes-rendered').checkVisibility() && $('#notes-rendered code')?.textContent === '2.6.1'")
        await capture()
        win.setContentSize(920, 600)
        await until('innerWidth === 920')
        assert.ok(
          await js("['header','#notes-page','#notes-rendered'].every(s => $(s).scrollWidth <= $(s).clientWidth + 1)"),
        )
        await click('#notes-preview')
        await click('#notes-all')
        await input('#notes-search', 'реЗУЛЬ')
        await until("document.querySelectorAll('#notes-list button[data-path]').length === 1")
        await click(note(log))
        await until(editor('В работе'))

        // Switch before the debounce timer fires. Only the original document should change.
        choice = archive
        await input('#notes-editor', 'Все тесты прошли')
        await click('#notes-choose')
        await until("$('#notes-choose').textContent.includes('Архив')")
        assert.equal(await js("$('#notes-all').getAttribute('aria-pressed')"), 'true')
        await click(note(log))
        await until(editor('Архивная копия'))
        assert.equal(readFileSync(join(library, log), 'utf8'), 'Все тесты прошли')
        assert.equal(readFileSync(join(archive, log), 'utf8'), 'Архивная копия')
        assert.ok(await js(element(group(folder)) + ' === null'))
        choice = undefined
        await click('#notes-choose')
        await click(group('Сборки'))
        assert.equal(dialogs, 3)
        await nameItem('new-folder', 'Декабрь')
        await click(group('Сборки/Декабрь'))
        await nameItem('new', 'Результат')
        await until(editor('') + " && $('#notes-editor').checkVisibility() && !$('#notes-editor').readOnly")
        await input('#notes-editor', 'Проверка завершена')
        await until("$('#notes-status').textContent.includes('Сохранено')")
        const original = join(archive, 'Сборки/Декабрь/Результат.md')
        assert.equal(readFileSync(original, 'utf8'), 'Проверка завершена')
        await nameItem('rename', 'Готово')
        await click('#notes-move')
        await click('#notes-destinations button[data-path="Сборки"]')
        await click('#notes-confirm')
        await until("!$('#notes-dialog').open")
        assert.equal(existsSync(original), false)
        assert.equal(readFileSync(join(archive, 'Сборки/Готово.md'), 'utf8'), 'Проверка завершена')
        await click('#notes-delete')
        await click('#notes-confirm')
        await until("!$('#notes-dialog').open")
        assert.equal(readFileSync(join(dir, 'trash.md'), 'utf8'), 'Проверка завершена')
        await click('#notes-root')
        await until(editor('Архивная копия'))

        // An external edit must prevent leaving the library without resolving the draft.
        writeFileSync(join(archive, log), 'Внешняя правка')
        await input('#notes-editor', 'Мой черновик')
        choice = library
        await click('#notes-choose')
        assert.equal(dialogs, 3)
        assert.ok(await js(editor('Мой черновик')))
        await nameItem('copy', 'Копия')
        assert.equal(readFileSync(join(archive, 'Копия.md'), 'utf8'), 'Мой черновик')
        assert.equal(readFileSync(join(archive, log), 'utf8'), 'Внешняя правка')

        await click(group('Сборки'))
        await click(note('Сборки/Сводка.md'))
        await until(editor('Итоги проверки'))
        await click('#notes-back')
        await until("!$('#notes-page').checkVisibility() && !$('main').inert")
        await click('#notes')
        await until(editor('Итоги проверки'))
        assert.deepEqual(errors, [])
        console.log('Notes folders, preview, narrow view, search, library switch, save, rename, move and trash passed')
        await input('#notes-editor', lastEdit)
        app.quit()
      } catch (error) {
        console.error(error, errors)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
