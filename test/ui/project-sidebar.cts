import type { ChatState, ChatItem, ChatThread, ChatRequest } from '../../src/codex/api.ts'
import type { FileTransfer } from '../../src/shared/ipc.ts'
// npm run test:projects after building the UI. No VM, Codex CLI or sign-in required.
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const child: typeof import('node:child_process') = require('node:child_process')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync }: typeof import('node:fs') = require('node:fs')
const { tmpdir }: typeof import('node:os') = require('node:os')
const { join }: typeof import('node:path') = require('node:path')

if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'spicebridge-projects-'))
  try {
    const { error, status } = child.spawnSync(require('electron'), [__filename, profile], {
      stdio: 'inherit',
      timeout: 30000,
    })
    if (error) throw error
    assert.equal(status, 0, 'Electron project sidebar test failed')
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
} else runElectron()

function runElectron() {
  const { app, ipcMain, MessageChannelMain }: typeof import('electron') = require('electron')
  const profile = process.argv.at(-1)
  assert.ok(profile && profile.startsWith(join(tmpdir(), 'spicebridge-projects-')), 'Run with npm run test:projects')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  // Electron defaults to "0.0" on Linux when started with a standalone test script.
  if (process.platform !== 'darwin')
    app.whenReady().then(() => {
      assert.ok('setVersion' in app && typeof app.setVersion === 'function')
      app.setVersion(require('../../package.json').version)
    })
  // Block startup version checks as well as the actual app-server.
  function offline(): never {
    throw Error('Offline UI test')
  }
  global.fetch = offline
  Object.assign(child, { execFile: offline, spawn: offline })

  const threads: ChatThread[] = [
    ['header', 'Заголовок кадра', 'protocol'],
    ['timeout', 'Повторная отправка пакетов', 'protocol'],
    ['compat', 'Совместимость версий', 'protocol'],
    ['trace', 'Разбор трассировки', 'lab'],
    ['delay', 'Задержка сети', 'lab'],
    ['audio', 'Звук в гостевой системе', 'client'],
    ['scale', 'Масштабирование экрана', 'client'],
    ['notes', 'Заметки к выпуску'],
  ].map(([id, title, projectId], i) => ({
    id,
    title,
    projectId,
    updatedAt: Date.now() - (1 + i * i) * 3600000,
  }))

  const model = {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    efforts: ['medium', 'high'],
    defaultEffort: 'medium',
    vision: true,
  }
  const defaultLibrary = { path: '/Users/test/Library/Application Support/Eltex Developer Studio/Codex', custom: false }
  const libraryRequests: string[] = []
  const state: ChatState & { library: typeof defaultLibrary } = {
    items: [],
    status: 'ready',
    library: defaultLibrary,
    weekly: { remaining: 68, resetsAt: Date.now() + (3 * 24 + 6.5) * 3600000 },
    runtime: { phase: 'ready', version: '0.1.0' },
    models: [model],
    model: model.id,
    effort: 'high',
    projects: [
      { id: 'protocol', name: 'Сетевой протокол' },
      { id: 'lab', name: 'Тестовый стенд' },
      { id: 'client', name: 'Eltex Developer Studio' },
    ],
    threads,
    running: false,
    loading: false,
  }
  const defaultProjects = state.projects
  const dialogue: ChatItem[] = [
    {
      id: 'question',
      role: 'user',
      text: 'Как передавать несколько сообщений по одному TCP-соединению? Предложи компактный заголовок кадра.',
    },
    {
      id: 'reply',
      role: 'assistant',
      text: [
        'Предлагаю **заголовок из 4 байт**. Первые два байта задают версию и тип сообщения, следующие два — длину данных.',
        '',
        '| Смещение | Поле | Размер |',
        '| --- | --- | --- |',
        '| 0 | Версия протокола | 1 байт |',
        '| 1 | Тип сообщения | 1 байт |',
        '| 2 | Длина данных | 2 байта |',
        '',
        'Например, `01 02 00 10` означает версию 1, тип 2 и **16 байт** данных.',
        '',
        'TCP может разбить кадр на части. Сначала накопи 4 байта заголовка, затем прочитай указанное число байт. Остаток сохрани для следующего кадра.',
      ].join('\n'),
    },
  ]
  function resume(id: string) {
    const thread = state.threads.find((t) => t.id === id)
    assert.ok(thread, 'Unknown chat ' + id)
    state.threadId = id
    state.projectId = thread.projectId
    state.items = id === 'header' ? dialogue : [{ id, role: 'user', text: thread.title }]
  }
  resume('trace')

  let refreshes = 0
  const target = { id: 'fixture-vm', title: 'Ubuntu · dev' }
  const invitation = 'fixture-invite'
  let pairRequests = 0
  const folders = [
    {
      id: 'alternate',
      path: '/home/dev/' + (process.env.SB512_SCREENSHOTS ? 'projects/' : 'sources/'.repeat(20)) + 'прошивки',
      git: true,
    },
    { id: 'current', path: '/home/dev/lab', git: false },
  ]
  const binds: (string | undefined)[] = []
  let folderReads = 0
  function codex(_: Electron.IpcMainInvokeEvent, request: ChatRequest) {
    delete state.error
    delete state.vmFolders
    switch (request.action) {
      case 'vmFolders':
        assert.deepEqual(request, { action: 'vmFolders' })
        if (++folderReads === 1) state.error = 'Buffer512 ещё не готов'
        else state.vmFolders = { active: 'current', folders }
        break
      case 'bindProject': {
        const { id, folderId } = request
        assert.deepEqual(request, { action: 'bindProject', id: 'lab', ...(folderId && { folderId }) })
        binds.push(folderId)
        const project = state.projects.find((item) => item.id === id)
        assert.ok(project)
        project.vmFolder = folders.find((item) => item.id === folderId)
        if (state.projectId === id) state.vmProject = project.vmFolder ? { status: 'switching' } : undefined
        break
      }
      case 'retryProject':
        assert.deepEqual(request, { action: 'retryProject' })
        state.vmProject = { status: 'ready' }
        break
      case 'chooseLibrary':
        assert.deepEqual(request, { action: 'chooseLibrary' })
        libraryRequests.push(request.action)
        if (libraryRequests.length === 1) break // Cancel the native picker once.
        state.library = { path: '/Volumes/Рабочие проекты/Резервная копия/История Codex', custom: true }
        state.projects = [{ id: 'archive', name: 'Прошивки' }]
        state.threads = [{ id: 'flash', title: 'Проверка загрузчика', projectId: 'archive', updatedAt: Date.now() }]
        resume('flash')
        break
      case 'defaultLibrary':
        assert.deepEqual(request, { action: 'defaultLibrary' })
        libraryRequests.push(request.action)
        state.library = defaultLibrary
        state.projects = defaultProjects
        state.threads = threads
        resume('header')
        break
      case 'pairMcp':
        assert.deepEqual(request, { action: 'pairMcp', sessionId: target.id, invitation })
        pairRequests++
        state.pairingCode = '01234567'
        break
      case 'hidePairing':
        delete state.pairingCode
        break
      case 'usage':
        refreshes++
        if (refreshes === 2) state.weekly = { remaining: 0, resetsAt: Date.now() + 7900000 }
        if (refreshes === 3) delete state.weekly
        break
      case 'state':
      case 'start':
      case 'history':
        break
      case 'resume':
        resume(request.id)
        state.vmProject = state.projects.find((p) => p.id === state.projectId)?.vmFolder
          ? { status: 'switching' }
          : undefined
        break
      case 'createProject':
        state.projects.push({ id: 'new-group', name: request.name })
        break
      case 'renameProject':
        state.projects.find((p) => p.id === request.id)!.name = request.name
        break
      case 'renameThread':
        threads.find((t) => t.id === request.id)!.title = request.name
        break
      case 'moveThread':
        threads.find((t) => t.id === request.id)!.projectId = request.projectId
        if (state.threadId === request.id) state.projectId = request.projectId
        break
      case 'removeProject':
        state.projects = state.projects.filter((p) => p.id !== request.id)
        for (const t of threads) if (t.projectId === request.id) delete t.projectId
        if (state.projectId === request.id) delete state.projectId
        break
      case 'new':
        state.projectId = request.projectId
        state.threadId = undefined
        state.items = []
        break
      case 'send':
        assert.equal(state.threadId, undefined)
        threads.unshift({ id: 'saved', projectId: state.projectId, title: request.text, updatedAt: Date.now() })
        resume('saved')
        break
      default:
        throw Error('Unexpected request: ' + request.action)
    }
    return state
  }

  // Run against the actual renderer. Wait for IPC and the batched chat log instead of sleeping.
  async function exercise(phase: string) {
    const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!
    const visible = (selector: string) =>
      !!document.querySelector(selector)?.checkVisibility({ visibilityProperty: true })
    function check(condition: unknown, message: string): asserts condition {
      if (!condition) throw Error(message)
    }
    async function until(condition: () => boolean, message: string) {
      const deadline = performance.now() + 2000
      while (!condition()) {
        check(performance.now() < deadline, 'Timed out: ' + message)
        await new Promise(requestAnimationFrame)
      }
    }
    const click = (selector: string) => {
      check(visible(selector) && !get<HTMLButtonElement>(selector).disabled, 'Unavailable: ' + selector)
      get(selector).click()
    }
    async function checkErrorFocus(rows: string) {
      const failed = rows + ' [data-entry=mcp-test] button'
      const elapsed = rows + ' [data-entry=mcp-running] td:last-child'
      await until(() => visible(failed) && visible(elapsed), 'Concurrent MCP operations')
      const button = get<HTMLButtonElement>(failed)
      button.focus()
      const before = get(elapsed).textContent
      await until(() => get(elapsed).textContent !== before, 'Refresh elapsed time in ' + rows)
      check(button.isConnected && document.activeElement === button, 'Retain error button focus in ' + rows)
    }
    const fill = (selector: string, value: string) => {
      check(visible(selector), 'Missing field: ' + selector)
      const field = get<HTMLInputElement | HTMLTextAreaElement>(selector)
      field.focus()
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const message = (text: string) =>
      until(() => visible('#codex-chat') && get('#codex-messages').textContent.includes(text), text)
    const nav = 'nav#codex-projects'
    const chooseLibrary = nav + ' #codex-project-library'
    const toggle = '#codex-project-toggle'
    const dock = '#codex-dock'
    const thread = (id: string) => nav + ' button[data-thread-id="' + id + '"]'
    const group = (id: string) => nav + ' [data-project-id="' + id + '"]'
    const project = group('new-group')
    const saved = thread('saved')
    const more = (selector: string) => {
      const button = get(selector)
        .closest('.cx-folder-row, .cx-thread-row')!
        .querySelector<HTMLButtonElement>('.cx-more')!
      button.focus()
      button.click()
    }
    const menu = (title: string) => {
      const buttons = document.querySelectorAll<HTMLButtonElement>('#codex-project-menu button')
      const option = [...buttons].find((b) => b.textContent.trim() === title)
      check(option && option.checkVisibility() && !option.disabled, 'Menu action: ' + title)
      option.click()
    }
    const fits = () => {
      for (const selector of [
        '#codex-main .panel-heading',
        'aside .panel-heading',
        '#codex-main',
        '#codex-body',
        '#codex-panel',
        '#codex-controls',
        '#codex-vm-project',
        '#codex-folder-window',
        '#codex-folder-list',
        '#codex-options',
        '#codex-pair',
        '#codex-pair > div',
        '#codex-pair-start',
        '#codex-chat',
        '#codex-log',
        '#codex-compose',
        '#codex-howto',
        '#codex-library',
        chooseLibrary,
        '#codex-project-list',
        '#codex-project-form',
      ]) {
        const element = get(selector)
        if (visible(selector)) check(element.scrollWidth <= element.clientWidth + 1, 'Clipped content: ' + selector)
      }
    }

    if (phase === 'sidebar') {
      check(get<HTMLButtonElement>('#send-file').disabled, 'Require a connected guest for file transfer')
      click('#codex')
      await message('Разбор трассировки')
      check(!visible(nav) && !visible(toggle), 'Project navigation belongs in the main view only')
      check(visible('#codex-usage') && get('#codex-remaining').textContent === '68%', 'Remaining weekly quota')
      check(get('#codex-reset').textContent === '3 д 6 ч', 'Reset countdown in days')
      const grip = get('#panel-resizer')
      grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      check(get('aside').offsetWidth === 360, 'Minimum chat width')
      check(
        visible('#codex-access svg') && get('#codex-access').title.includes('VM Use'),
        'Mac access indicator and separate VM control',
      )
      fits()
      grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      click('#codex-history')
      await until(() => visible('#codex-thread-list button'), 'Side panel history')
    } else if (phase === 'main') {
      fill('#codex-search', 'заголовок')
      check(get('#codex-thread-list').childElementCount === 1, 'History search')
      click('#codex-thread-list button')
      await message('заголовок из 4 байт')
      click(dock)
      click('#hide')
      await until(() => visible(toggle) && visible(thread('header')), 'Main view with projects')
      check(visible('#codex-usage') && get('#codex-remaining').textContent === '68%', 'Remaining quota in main view')
      check(get(group('')).textContent.includes('Без проекта'), 'Ungrouped chats')
      check(get(group('protocol')).contains(get(thread('header'))), 'Correct parent project')
      fits()
    } else if (phase === 'library') {
      click('#codex-usage')
      await until(
        () => visible('#codex-weekly') && !get<HTMLButtonElement>('#codex-usage-refresh').disabled,
        'Account usage',
      )
      check(visible('#codex-library-choose:enabled') && !visible('#codex-library-default'), 'Default library')
      check(get('#codex-library-path').textContent.includes('/Users/test/'), 'Default history location')
      check(get('#codex-weekly-detail').textContent.includes('Осталось 68%'), 'Quota information')
      check(get('#codex-weekly-date').textContent.includes('Сброс'), 'Local reset timestamp')
      click('#codex-usage-refresh')
      await until(() => get('#codex-remaining').textContent === '0%', 'Depleted allowance')
      check(get('#codex-reset').textContent === '2 ч 11 м', 'Countdown under one day')
      click('#codex-usage-refresh')
      await until(() => get('#codex-remaining').textContent === '—', 'No invented quota when unknown')
      check(!visible('#codex-reset'), 'Do not show a stale countdown')
      click('#codex-account-close')

      fill('#codex-project-search', 'заголовок')
      await until(() => visible(thread('header')) && !visible(thread('trace')), 'Filter before picker')
      click(chooseLibrary)
      await until(() => visible(chooseLibrary + ':enabled'), 'Dismiss native picker')
      check(get<HTMLInputElement>('#codex-project-search').value === 'заголовок', 'Cancel keeps the project filter')
      check(visible(thread('header')) && !visible(thread('trace')), 'Cancel keeps the current history')
      await message('заголовок из 4 байт')

      click(chooseLibrary)
      await message('Проверка загрузчика')
      check(get<HTMLInputElement>('#codex-project-search').value === '', 'Reset the filter after switching libraries')
      check(visible(thread('flash')) && get(group('archive')).contains(get(thread('flash'))), 'New history')
      check(
        !document.querySelector(group('protocol')) && !document.querySelector(thread('header')),
        'Remove projects and chats from prior library',
      )
      check(get(chooseLibrary).title.includes('История Codex'), 'Current folder in project tooltip')
      fill('#codex-input', 'Черновик прошивки')
      await until(() => get<HTMLButtonElement>(chooseLibrary).disabled, 'Keep a draft in its original library')
      click('#codex-account')
      await until(() => !get<HTMLButtonElement>('#codex-usage-refresh').disabled, 'Account refresh with a draft')
      check(
        visible('#codex-library-reason') && get('#codex-library-reason').textContent.trim(),
        'Explain why library selection is disabled',
      )
      check(visible('#codex-library-choose:disabled') && visible('#codex-library-default:disabled'), 'Protect draft')
      click('#codex-account-close')
      check(get<HTMLTextAreaElement>('#codex-input').value === 'Черновик прошивки', 'Preserve unsent text')
      fill('#codex-input', '')
      click('#codex-account')
      await until(() => visible('#codex-library-default:enabled'), 'Allow reset once the draft is cleared')
      fits()
      return get('#codex-library-path').textContent
    } else if (phase === 'library-default') {
      fits()
      click('#codex-library-default')
      await message('заголовок из 4 байт')
      check(!visible('#codex-account-window'), 'Close account after switching')
      check(
        visible(thread('header')) && !document.querySelector(group('archive')),
        'Restore the default projects and chat',
      )
      check(get(chooseLibrary).title.includes('/Users/test/'), 'Restore default folder in project tooltip')
    } else if (phase === 'navigation') {
      const resizer = get('#codex-project-resizer')
      const width = get(nav).offsetWidth
      resizer.focus()
      const arrow = (key: string) => resizer.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      arrow('ArrowRight')
      check(get(nav).offsetWidth > width, 'Resize the project list')
      arrow('ArrowLeft')
      check(get(nav).offsetWidth === width, 'Restore the original width')
      const folder = group('protocol') + ' .cx-folder-button'
      click(folder)
      check(!visible(thread('header')), 'Collapse the active project')
      click(folder)
      check(visible(thread('header')), 'Reopen the active project')
      fill('#codex-project-search', 'трАсСир')
      await until(() => visible(thread('trace')) && !visible(thread('header')), 'Filter by chat title')
      fill('#codex-project-search', '')
      await until(() => visible(thread('header')), 'Clear the filter')
      click(thread('trace'))
      await message('Разбор трассировки')
      click('#codex-add-project')
      await until(() => visible('input#codex-project-name'), 'Inline project name')
      fits()
      fill('#codex-project-name', 'Телеметрия')
    } else if (phase === 'create') {
      await until(() => visible(project) && get(project).textContent.includes('Телеметрия'), 'Create project')
      check(get('#codex-messages').textContent.includes('Разбор трассировки'), 'Keep the current chat')
      click(project + ' .cx-add-chat')
      await until(() => visible('#codex-empty'), 'New draft')
      check(!document.querySelector(project + ' button[data-thread-id]'), 'Draft should not be listed before sending')
      fill('#codex-input', 'Текст для телеметрии')
      click(group('client') + ' .cx-add-chat')
      await until(
        () => visible(group('client') + ' .cx-draft') && !get<HTMLTextAreaElement>('#codex-input').value,
        'Independent project draft',
      )
      click(project + ' .cx-add-chat')
      await until(
        () => get<HTMLTextAreaElement>('#codex-input').value === 'Текст для телеметрии',
        'Restore draft in its own project',
      )
      fill('#codex-input', 'Счётчики пакетов')
      click('#codex-send')
      await message('Счётчики пакетов')
      check(get(project).contains(get(saved)), 'Save first message in the chosen project')
      click(thread('header'))
      await message('заголовок из 4 байт')
      click(saved)
      await message('Счётчики пакетов')
      click(toggle)
      check(!visible(nav), 'Hide project list')
      click(dock)
      check(visible('aside #codex-chat') && !visible(nav) && !visible(toggle), 'Return to side panel')
      click(dock)
      check(!visible(nav), 'Keep hidden after docking again')
      click(toggle)
      check(visible(saved), 'Restore project list')
      fits()
      more(project + ' .cx-folder-button')
      menu('Переименовать')
      fill('#codex-project-name', 'Радиоканал')
    } else if (phase === 'rename') {
      await until(() => get(project).textContent.includes('Радиоканал'), 'Rename project')
      more(saved)
      menu('Переименовать')
      fill('#codex-project-name', 'Потерянные пакеты')
    } else if (phase === 'move') {
      await until(() => get(saved).textContent.includes('Потерянные пакеты'), 'Rename chat')
      more(thread('trace'))
      menu('Переместить в проект')
      menu('Радиоканал')
      await until(() => get(project).contains(get(thread('trace'))), 'Move chat')
      more(project + ' .cx-folder-button')
      menu('Убрать проект')
      menu('Убрать')
      await until(() => !document.querySelector(project), 'Remove project')
      check(get(group('')).contains(get(saved)), 'Removed project keeps the active chat')
      check(get(group('')).contains(get(thread('trace'))), 'Removed project keeps the moved chat')
      const dataTransfer = new DataTransfer()
      get(thread('trace')).dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }))
      get(group('lab')).dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
      await until(() => get(group('lab')).contains(get(thread('trace'))), 'Drag a chat between projects')
    } else if (phase === 'narrow') {
      check(visible(toggle), 'Project toggle should remain reachable in a narrow workspace')
      check(!visible(nav), 'A narrow workspace starts with the drawer closed')
      fits()
      click(toggle)
      check(visible(nav), 'Show the project drawer')
      fits()
      click(thread('header'))
      await message('заголовок из 4 байт')
      check(!visible(nav), 'Choosing a chat dismisses the drawer')
      check(visible('#codex-input') && visible('#codex-send'), 'Composer in narrow workspace')
      fits()
    } else if (phase === 'persist') {
      await until(() => visible(thread('header')), 'Docked projects available again')
      click(group('lab') + ' .cx-folder-button')
      const grip = get('#codex-project-resizer')
      grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      const width = get(nav).offsetWidth
      click(toggle)
      return width
    } else if (phase === 'restore') {
      await until(() => visible(toggle), 'Restored Codex main window')
      check(!visible(nav), 'Project sidebar stays hidden on relaunch')
      click(toggle)
      check(visible(thread('header')) && !visible(thread('trace')), 'Remember collapsed projects')
      return get(nav).offsetWidth
    } else if (phase === 'invitation') {
      click(dock)
      get('#panel-resizer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      check(get('aside').offsetWidth === 360, 'Minimum pairing panel width')
      await until(() => visible('aside #codex-pair-start'), 'Incoming invitation in Codex')
      check(get<HTMLButtonElement>('#codex-pair-start').disabled, 'Require the active guest before pairing')
      check(!visible('#codex-pair-code'), 'Do not show a code before pairing')
      fits()
    } else if (phase === 'buffer-text') {
      const editor = get<HTMLTextAreaElement>('#mcp-editor')
      editor.value = '/* Данные */\r\n'.repeat(100000)
      editor.dispatchEvent(new Event('input'))
      check(
        !get<HTMLButtonElement>('#mcp-send').disabled && !get<HTMLButtonElement>('#mcp-copy').disabled,
        'Allow large Buffer512 text',
      )
      const size = get('#mcp-size').textContent.replace(/\s/g, '')
      check(size === new TextEncoder().encode(editor.value).length + 'Б·100001стр.', 'UTF-8 size and line count')
      editor.value = ''
      editor.dispatchEvent(new Event('input'))
      check(
        get<HTMLButtonElement>('#mcp-send').disabled && get<HTMLButtonElement>('#mcp-copy').disabled,
        'Block empty Buffer512 text',
      )
    } else if (phase === 'guest') {
      await until(() => visible('#codex-pair-start:enabled'), 'Pair with the active guest')
      check(get('#codex-pair-title').textContent === 'Приглашение Buffer512', 'Invitation title')
      fits()
    } else if (phase === 'pair') {
      click('#codex-pair-start')
      await until(() => visible('aside #codex-pair-code'), 'Pairing code in Codex')
      check(get('#codex-pair-code').textContent === '01234567', 'Keep all eight digits')
      check(!visible('#codex-pair-start') && visible('#codex-pair-hide'), 'Replace the pairing action')
      check(get('#codex-pair-code').getClientRects().length === 1, 'Keep the code on one line')
      check(visible('#codex-input') && visible('#codex-send'), 'Keep the composer visible')
      fits()
    } else if (phase === 'paired') {
      click('#codex-pair-hide')
      await until(() => !visible('#codex-pair') && get('#codex-target').classList.contains('linked'), 'MCP key')
      check(!get('#codex-pair-code').textContent, 'Clear the hidden code')
      check(get<HTMLButtonElement>('#send-file').disabled, 'A connected agent can still prohibit file transfer')
      fits()
    } else if (phase.startsWith('auto-')) {
      const labels: Record<string, string> = {
        'auto-searching': 'Поиск Buffer512',
        'auto-pairing': 'Подключение MCP',
        'auto-connected': 'MCP без Git',
        'auto-git': 'MCP + Git',
        'auto-manual': 'Сверка MCP',
      }
      const label = labels[phase]
      await until(() => get('#codex-target-name').textContent.startsWith(label + ' · '), label)
      check(get('#mcp-session').textContent === label, 'MCP and Codex session states agree')
      check(get('#mcp-connect').textContent === 'Отключить', 'Can stop automatic search')
      const connected = phase === 'auto-connected' || phase === 'auto-git'
      check(get('#codex-target').classList.contains('linked') === connected, 'Wait for confirmed access')
      check(!visible('#codex-pair-start'), 'No request for a code during automatic connection')
      if (phase === 'auto-manual') {
        check(visible('#codex-pair-code') && get('#codex-pair-code').textContent === '00011223', 'Manual guest code')
        click('#codex-pair-hide')
        check(get('#mcp-link-note').textContent.includes('00011223'), 'Manual code still available in MCP')
      } else check(!get('#mcp-link-note').textContent.includes('00011223'), 'Clear the previous manual code')
      check(!visible('#codex-pair') && !get('#codex-pair-code').textContent, 'No stale pairing prompt')
      fits()
    } else if (phase === 'codex-layout') {
      click('#codex-layout')
      await until(() => visible(thread('header')) && visible('aside #mcp-log-rows tr'), 'Projects and MCP log')
      await message('заголовок из 4 байт')
      check(visible('#codex-main #codex-chat') && !visible('#activity-panel'), 'Chat replaces VM and bottom panel')
      check(document.activeElement === get('#codex-input'), 'Typing goes to the conversation')
      fits()
    } else if (phase === 'error-log') {
      const selected = '#error-entries li[aria-current=true]'
      const closeLog = async () => {
        const closed = new Promise(resolve => get('#error-log').addEventListener('close', resolve, { once: true }))
        click('#error-close')
        await closed
      }
      await until(() => visible('.cx-tool[data-status=error]'), 'Codex error action')
      click('.cx-tool[data-status=error]')
      await until(() => visible(selected + '[data-source=codex]'), 'Show the matching Codex error')
      check(get(selected).textContent.includes('кодом 2'), 'Command exit code')
      check(get('#error-directory').textContent.endsWith('Logs'), 'Show the log directory')
      check(visible('#error-folder') && visible('#error-refresh'), 'Journal controls')
      fill('#error-search', 'ФАЙЛА')
      check(visible('#error-entries [data-entry=mcp-test]') && !visible(selected), 'Search messages')
      const source = get<HTMLSelectElement>('#error-source')
      source.value = 'codex'
      source.dispatchEvent(new Event('change'))
      check(!visible('#error-entries [data-entry=mcp-test]'), 'Filter by source')
      await closeLog()
      await checkErrorFocus('#mcp-log-rows')
      click('#mcp-log-rows [data-entry=mcp-test] button')
      await until(() => visible(selected + '[data-source=mcp]'), 'Show the matching MCP error')
      check(get(selected).textContent.includes('Размер файла'), 'Details survive filtering and reopening')
      check(!get(selected).querySelector('b'), 'Error text is never interpreted as HTML')
      check(get('#error-log').scrollWidth <= get('#error-log').clientWidth, 'Journal fits')
    } else if (phase === 'error-refresh') {
      click('#error-refresh')
      await until(() => visible('#error-entries [data-entry=refresh-test]'), 'Reload file on request')
      click('#error-close')
    } else if (phase === 'activity-errors') {
      click('#work-layout')
      await until(() => visible('#activity-errors svg') && visible('#codex-errors svg'), 'Journal shortcuts')
      await checkErrorFocus('#activity-rows')
      click('#activity-rows [data-entry=mcp-test]')
      await until(() => visible('#error-entries [aria-current=true][data-entry=mcp-test]'), 'Activity error')
      check(get('#error-log').scrollWidth <= get('#error-log').clientWidth, 'Journal fits at minimum width')
      click('#error-close')
    } else if (phase === 'vm-folders') {
      const folder = group('lab') + ' .cx-folder-button'
      more(folder)
      menu('Папка на ВМ')
      await until(() => get('#codex-folder-info').textContent.includes('ещё не готов'), 'Folder request failed')
      check(
        !document.querySelector('#codex-folder-list button') && !visible('#codex-folder-unbind'),
        'No stale choices after error',
      )
      click('#codex-folder-refresh')
      await until(() => visible('#codex-folder-list button:enabled'), 'Allowed folders in Studio')
      check(get('#codex-folder-list button bdi').textContent === '/home/dev/lab', 'Current VM folder first')
      check(get('#codex-folder-list button:last-child').textContent.includes('Git включён'), 'Folder Git access')
      fits()
    } else if (phase === 'vm-bind') {
      const folder = group('lab') + ' .cx-folder-button'
      click('#codex-folder-list button')
      await until(() => !visible('#codex-folder-window') && get(folder).title.includes('/home/dev/lab'), 'Bound')
      check(!visible('#codex-vm-project'), 'Binding another project leaves this chat alone')
      more(folder)
      menu('Открыть проект')
      await message('Разбор трассировки')
      check(visible('#codex-vm-project[data-status=switching]'), 'Switching to the project of the latest chat')
      check(get('#codex-vm-folder-name').textContent === 'lab', 'Compact VM path')
      fits()
    } else if (phase === 'vm-folder-error') {
      await until(() => visible('#codex-vm-project-retry:enabled'), 'Allow retry after switching error')
      check(get('#codex-vm-project-message').textContent.includes('недоступна'), 'Show switching failure')
      click('#codex-vm-project-retry')
      await until(() => visible('#codex-vm-project[data-status=ready]'), 'Retry succeeded')
      check(!visible('#codex-vm-project-retry'), 'Retry no longer needed')
      click(dock)
      await until(() => visible('aside #codex-vm-folder'), 'Bound folder also in the side panel')
      click('#codex-vm-folder')
      await until(() => visible('#codex-folder-list button:enabled'), 'Reload before replacing')
      check(get<HTMLButtonElement>('#codex-folder-list button').disabled, 'Already bound folder')
      click('#codex-folder-list button:last-child')
      await until(() => get('#codex-vm-folder-name').textContent === 'прошивки', 'Replace folder')
      fits()
    } else if (phase === 'vm-folder-offline') {
      await until(() => visible('aside #codex-vm-project[data-status=waiting]'), 'Offline status')
      click('#codex-vm-folder')
      check(
        visible('#codex-folder-unbind:enabled') && !document.querySelector('#codex-folder-list button'),
        'Unbind offline',
      )
      click('#codex-folder-unbind')
      await until(() => !visible('#codex-vm-project') && !visible('#codex-folder-window'), 'Unbound')
      fits()
    } else if (phase === 'file-ready') {
      await until(() => visible('#send-file:enabled'), 'Allow sending through the guest agent')
      check(visible('#send-file svg') && get('#send-file').innerText.includes('Отправить файл'), 'File action')
    } else if (phase === 'sending') {
      click('#send-file')
      await until(() => visible('#file-transfer progress'), 'Show sending progress')
      check(
        get<HTMLButtonElement>('#send-file').disabled && visible('#cancel-file:enabled'),
        'One cancellable transfer per VM',
      )
      check(get('#file-name').textContent === 'Прошивка.zip', 'Local basename')
      const host = navigator.platform.startsWith('Mac') ? 'Mac' : 'ПК'
      check(get('#file-target').textContent === host + ' → Ubuntu · dev', 'Show destination and direction')
      check(Math.abs(get<HTMLProgressElement>('#file-transfer progress').position - 0.375) < 0.01, 'Progress by bytes')
      for (const selector of ['body > nav', '#send-file', '#file-transfer', '#cancel-file']) {
        const element = get(selector)
        const bounds = element.getBoundingClientRect()
        check(bounds.left >= 0 && bounds.right <= innerWidth, 'Outside the window: ' + selector)
        check(element.scrollWidth <= element.clientWidth + 1, 'Clipped content: ' + selector)
      }
    } else if (phase === 'file-cancel') {
      click('#cancel-file')
      await until(() => visible('#cancel-file:disabled'), 'Wait for guest cancellation')
    } else if (phase === 'file-cancelled') {
      await until(
        () => !visible('#file-transfer') && !get<HTMLButtonElement>('#send-file').disabled,
        'Cancel and reset',
      )
    } else if (phase === 'file-sent' || phase === 'file-error') {
      const expected = phase === 'file-sent' ? 'отправлен' : 'Недостаточно места'
      await until(() => visible('#notice') && get('#notice').textContent.includes(expected), expected)
      check(
        !visible('#file-transfer') && !get<HTMLButtonElement>('#send-file').disabled,
        'Release toolbar on completion',
      )
    } else if (phase === 'file-offline') {
      await until(() => get<HTMLButtonElement>('#send-file').disabled, 'Disable the action after the agent disconnects')
    }
  }

  app.once('browser-window-created', (_, win) => {
    const wc = win.webContents
    win.show = () => {}
    wc.setBackgroundThrottling(false)
    ipcMain.removeHandler('codex')
    ipcMain.handle('codex', codex)
    // Ignore unsolicited runtime notifications from the real startup version check.
    const send = wc.send.bind(wc)
    wc.send = (name, ...args) => {
      if (name !== 'codex-event') send(name, ...args)
    }
    const painted = () =>
      wc.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    const run = (phase: string) => wc.executeJavaScript('(' + exercise + ')(' + JSON.stringify(phase) + ')', true)
    const enter = () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    const capture = async (name: string, panelOnly: boolean | string = false) => {
      const folder = process.env.SB512_SCREENSHOTS
      if (!folder) return
      mkdirSync(folder, { recursive: true })
      await painted()
      const selector = typeof panelOnly === 'string' ? panelOnly : 'aside'
      const area = panelOnly
        ? await wc.executeJavaScript(`document.querySelector('${selector}').getBoundingClientRect().toJSON()`)
        : undefined
      const frame = await wc.capturePage(area)
      writeFileSync(join(folder, name + '.png'), (panelOnly ? frame : frame.resize({ width: 1320 })).toPNG())
    }
    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1320, 860)
        wc.focus()
        await painted()
        await run('sidebar')
        await capture('sidebar')
        await run('main')
        await capture('main')
        assert.equal(await run('library'), state.library.path, 'Full custom path')
        await capture('library')
        win.setContentSize(920, 600)
        await painted()
        await run('library-default')
        assert.deepEqual(libraryRequests, ['chooseLibrary', 'chooseLibrary', 'defaultLibrary'])
        win.setContentSize(1320, 860)
        await painted()
        await run('navigation')
        enter()
        await run('create')
        assert.equal(state.projectId, 'new-group')
        assert.equal(state.threadId, 'saved')
        enter()
        await run('rename')
        enter()
        await run('move')
        assert.equal(state.projectId, undefined)
        assert.equal(state.threadId, 'saved')
        win.setContentSize(920, 600)
        await painted()
        await run('narrow')
        win.setContentSize(1320, 860)
        await painted()
        const width = await run('persist')
        const loaded = new Promise<void>((resolve) => wc.once('did-finish-load', () => resolve()))
        wc.reload()
        await loaded
        assert.equal(await run('restore'), width, 'Saved project width after reload')

        state.target = target
        send('codex-event', { type: 'state', state: { ...state, running: true } })
        send('codex-event', { type: 'progress', text: 'read_ranges · Получение ответа · 35% · 7/20' })
        await painted()
        assert.ok(await wc.executeJavaScript(`(() => {
          const bar = document.querySelector('#codex-work progress')
          return bar.value === 35 && bar.getBoundingClientRect().width > 0 &&
            bar.parentElement.textContent.includes('read_ranges')
        })()`))
        send('codex-event', { type: 'progress' })
        await painted()
        assert.ok(await wc.executeJavaScript("document.querySelector('#codex-work progress').hidden"))
        send('codex-event', { type: 'state', state })
        const buffer = await wc.executeJavaScript("window.spice.buffer({action: 'state'})")
        wc.send('buffer-state', { ...buffer, target, invitation })
        await run('invitation')
        await run('buffer-text')
        // Only the renderer has this session. Supply its first frame without a SPICE process.
        const { port1, port2 } = new MessageChannelMain()
        ipcMain.once('connect', (_, id) => {
          assert.equal(id, target.id)
          wc.postMessage('channel', id, [port2])
          port1.postMessage({ type: 'agent', connected: true, fileTransfer: false })
          port1.postMessage({
            type: 'frame',
            width: 1920,
            height: 1080,
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
            data: new Uint8Array(1920 * 1080 * 4),
          })
        })
        wc.send('session', { ...target, host: 'guest.test', displayKey: target.id, clipboardAllowed: true })
        await run('guest')
        assert.equal(pairRequests, 0, 'The renderer never starts pairing on its own')
        await capture('invitation', true)
        await run('pair')
        await capture('pairing', true)
        // An automatic attempt owns the channel even when the previous chat still has a pairing code.
        wc.send('buffer-state', { ...buffer, target, auto: 'pairing', invitation, session: true })
        await run('auto-pairing')
        const entries = ['Канал SPICE подключён', 'Согласование сессии MCP', 'Сессия · project_tree'].map(
          (action, i) => {
            const start = Date.now() - (3 - i) * 5000
            return { id: String(i), action, start, end: start + [4, 3100, 382][i], status: 'done' }
          },
        )
        const active = { ...buffer, target, session: true, clients: 1, entries }
        wc.send('buffer-state', active)
        await run('paired')
        wc.send('buffer-state', { ...active, auto: 'connected', autoGit: false })
        await run('auto-connected')
        wc.send('buffer-state', { ...active, auto: 'connected', autoGit: true })
        await run('auto-git')
        wc.send('buffer-state', { ...active, auto: 'manual', autoCode: '00011223' })
        await run('auto-manual')
        wc.send('buffer-state', { ...active, auto: 'searching', session: false })
        await run('auto-searching')
        wc.send('buffer-state', active)
        await run('codex-layout')
        await capture('codex-layout')
        // Test the production journal reader and preload in a throwaway profile.
        const at = Date.now()
        const errors = [
          { source: 'mcp', id: 'mcp-test', at, operation: 'edit_file', message: 'Размер файла изменился. <b>Текст</b>', durationMs: 214 },
          { source: 'codex', id: 'tool-test', at: at + 1, operation: 'Команда', message: 'Команда завершилась с кодом 2.' },
        ]
        const logs = join(profile, 'Logs')
        mkdirSync(logs, { recursive: true, mode: 0o700 })
        const writeErrors = () => writeFileSync(join(logs, 'exchange.jsonl'),
          errors.map(entry => JSON.stringify(entry) + '\n').join(''), { mode: 0o600 })
        writeErrors()
        send('codex-event', { type: 'state', state: { ...state, items: [
          ...state.items, { id: 'tool-test', role: 'tool', text: 'Команда', status: 'error' },
        ] } })
        const concurrent = [
          { id: 'mcp-running', action: 'Сессия · read_file', start: at - 500, end: null, status: 'running' },
          { id: 'mcp-test', action: 'Сессия · edit_file', start: at - 214, end: at, status: 'error' },
        ]
        wc.send('buffer-state', { ...active, entries: [...entries, ...concurrent] })
        await run('error-log')
        await capture('error-log', '#error-log')
        errors.push({ source: 'mcp', id: 'refresh-test', at: at + 2, operation: 'file_info', message: 'Нет ответа' })
        writeErrors()
        await run('error-refresh')
        send('codex-event', { type: 'state', state })
        wc.send('buffer-state', active)
        await run('vm-folders')
        await capture('project-folders', '#codex-folder-window')
        await run('vm-bind')
        state.vmProject = { status: 'error', message: 'Папка недоступна на ВМ.' }
        send('codex-event', { type: 'state', state })
        await run('vm-folder-error')
        delete state.target
        state.vmProject = { status: 'waiting' }
        send('codex-event', { type: 'state', state })
        await run('vm-folder-offline')
        assert.deepEqual(binds, ['current', 'alternate', undefined])
        assert.equal(folderReads, 3, 'Refresh choices and do not request folders offline')
        state.target = target
        send('codex-event', { type: 'state', state })
        assert.equal(pairRequests, 1)

        // Exercise the real preload. Only main may choose a path, so the renderer sends the VM id alone.
        const requests: unknown[][] = []
        const transfer = (phase: FileTransfer['phase'], message?: string) =>
          send('file-transfer', target.id, {
            id: 'file-' + requests.length,
            name: 'Прошивка.zip',
            phase,
            sent: (phase === 'sent' ? 8 : 3) * 1048576,
            total: 8 * 1048576,
            message,
          })
        ipcMain.removeAllListeners('send-file')
        ipcMain.removeAllListeners('cancel-file')
        ipcMain.on('send-file', (_, ...args) => {
          requests.push(args)
          transfer('sending')
        })
        ipcMain.on('cancel-file', (_, ...args) => {
          assert.deepEqual(args, [target.id, 'file-1'])
          transfer('cancelling')
        })
        port1.postMessage({ type: 'agent', connected: true, fileTransfer: true })
        await run('file-ready')
        await capture('file-toolbar')
        win.setContentSize(920, 600)
        await painted()
        await run('sending')
        await capture('file-progress')
        await run('file-cancel')
        transfer('cancelled')
        await run('file-cancelled')
        await run('sending')
        transfer('sent')
        await run('file-sent')
        await run('sending')
        transfer('error', 'Недостаточно места на ВМ.')
        await run('file-error')
        assert.deepEqual(requests, [[target.id], [target.id], [target.id]])
        port1.postMessage({ type: 'agent', connected: false, fileTransfer: false })
        await run('file-offline')
        wc.send('buffer-state', { ...active, entries: concurrent })
        await run('activity-errors')
        port1.close()
        console.log('Codex sidebar, chat history, Buffer512 pairing, file transfer and layout passed')
        app.quit()
      } catch (error) {
        console.error(error)
        app.exit(1)
      }
    })
  })
  require('../../dist/main.cjs')
}
