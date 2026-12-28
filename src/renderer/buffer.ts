import {
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  BookOpen,
  Cable,
  ChevronRight,
  CircleQuestionMark,
  CircleStop,
  CodeXml,
  Copy,
  Maximize2,
  Minimize2,
  RotateCcw,
  ScrollText,
  Settings2,
  SquareTerminal,
  Trash2,
  ExternalLink,
  WrapText,
  createElement,
} from 'lucide'
import type { BufferRequest, BufferState } from '../buffer-api'
import { groups, makeConfig } from '../buffer-config'
import { bridge, type Session } from './viewer'
import { button, dialog, el, number, renderIndex, renderLog, renderProfile, text } from './buffer-view'
import { hostName } from './platform.ts'

export const bufferIcons = {
  ArrowDownLeft,
  ArrowRightLeft,
  ArrowUpRight,
  BookOpen,
  Cable,
  ChevronRight,
  CircleQuestionMark,
  CircleStop,
  CodeXml,
  Copy,
  Maximize2,
  RotateCcw,
  ScrollText,
  Settings2,
  SquareTerminal,
  Trash2,
  ExternalLink,
  WrapText,
}

type Controls = {
  open(): void
  notify(message: string): void
  onTarget(id?: string): void
  onState?(state: BufferState): void
}
const tabs = ['log', 'index', 'code', 'link'] as const
type Page = (typeof tabs)[number]
const uiKey = 'mcp.ui.v1'
const codeLimit = 256 * 1024
const input = (id: string) => el(id) as HTMLInputElement
const sending = (s?: BufferState) => s && ['sending', 'receiving', 'testing'].includes(s.transfer.phase)

export function autoMcpStatus({ auto, autoGit }: Pick<BufferState, 'auto' | 'autoGit'>) {
  switch (auto) {
    case 'searching':
      return {
        label: 'Поиск Buffer512',
        note: 'Ищем Buffer512 на ВМ. Если включён «Автоприём MCP», Studio подключится автоматически.',
      }
    case 'pairing':
      return { label: 'Подключение MCP', note: 'Buffer512 найден. Ждём открытия проекта на ВМ.' }
    case 'connected':
      return {
        label: autoGit ? 'MCP + Git' : 'MCP без Git',
        note: 'Проект подключён. Доступны индекс и правки. Git ' + (autoGit ? 'включён.' : 'выключен.'),
      }
    case 'manual':
      return { label: 'Сверка MCP', note: 'Ручной режим. Сверьте код и папку в Buffer512 на ВМ.' }
  }
}

function confirm(question: string, detail: string, yes: string): Promise<boolean> {
  const box = dialog('confirm')
  if (box.open) return Promise.resolve(false)
  text('question', question)
  text('detail', detail)
  text('yes', yes)
  box.returnValue = ''
  box.showModal()
  return new Promise((resolve) => {
    button('yes').onclick = () => box.close('yes')
    box.onclose = () => resolve(box.returnValue === 'yes')
  })
}

export function createBufferPanel({ open, notify, onTarget, onState }: Controls) {
  let active: Session | undefined
  let connected = false
  let agent = false
  let visible = false
  let page: Page = 'log'
  let state: BufferState | undefined
  let requesting = false
  let updateBusy = false
  let watching = false
  let lastResult = 0
  let previousLog = ''
  let lastProfile = ''
  let raw = ''
  let size = 0
  const editor = el('editor') as HTMLTextAreaElement
  const editorDialog = dialog('editor-window')
  const configDialog = dialog('config-window')
  const release = dialog('updates-window')

  function error(message = '') {
    text('error', message)
    el('error').hidden = !message
    if (!message) return
    if (release.open) text('update-info', message)
    else if (configDialog.open) text('config-info', message)
    else if (editorDialog.open) text('editor-hint', message)
    else if (!visible) notify(message)
  }

  async function request(payload: BufferRequest) {
    if (!['indexWatch', 'result', 'state'].includes(payload.action)) error()
    try {
      const next = await bridge.buffer(payload)
      apply(next)
      if (!next.error) return next
      error(next.error)
    } catch {
      error('Не удалось получить ответ от Buffer512. Обновите состояние подключения.')
    }
    return undefined
  }

  function apply(next: BufferState) {
    const changed = next.target?.id !== state?.target?.id
    const { error: _error, text: _text, ...snapshot } = next
    state = snapshot
    onState?.(snapshot)
    if (changed) {
      onTarget(next.target?.id)
      el('probe-result').hidden = true
    }
    const result = next.transfer.resultId
    if (result > lastResult) {
      lastResult = result
      void readResult(result)
    } else if (result < lastResult) lastResult = result
    draw()
    if (release.open) renderRelease()
  }

  function rememberView() {
    try {
      localStorage.setItem(uiKey, JSON.stringify({ page, wrap: editor.wrap !== 'off' }))
    } catch {
      // Storage may be unavailable. Keep using the current view for this session.
    }
  }
  function setPage(next: Page, remember = true) {
    page = next
    if (remember) rememberView()
    for (const id of tabs) {
      const selected = id === next
      button(id).tabIndex = selected ? 0 : -1
      button(id).setAttribute('aria-selected', String(selected))
      el(id + '-page').hidden = !selected
    }
    error()
    watch()
    draw()
  }
  function watch() {
    const next = visible && page === 'index'
    if (next === watching) return
    watching = next
    void request({ action: 'indexWatch', watch: next })
  }
  for (const [i, id] of tabs.entries()) {
    button(id).onclick = () => setPage(id)
    button(id).onkeydown = (event) => {
      const keys: Record<string, number> = {
        ArrowLeft: (i + tabs.length - 1) % tabs.length,
        ArrowRight: (i + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }
      const index = keys[event.key]
      if (index == null) return
      event.preventDefault()
      setPage(tabs[index])
      button(page).focus()
    }
  }

  function renderConnection() {
    const target = state?.target
    const auto = state?.target && autoMcpStatus(state)
    text('vm', target?.title || active?.title || 'Нет подключения')
    el('vm').title = target?.title || active?.title || ''
    const blocked = active && !active.clipboardAllowed
    const status = target
      ? 'Прямой канал SPICE'
      : !active
        ? 'Подключите ВМ'
        : !connected
          ? 'Нет связи с машиной'
          : blocked
            ? 'Буфер запрещён в .vv'
            : !agent
              ? 'Ожидание spice-vdagent'
              : 'Поиск приостановлен'
    text('link-status', status)
    el('vm').closest('.mcp-top')!.toggleAttribute('data-linked', !!target)
    const link = button('connect')
    link.disabled = requesting || !state || (!target && (!active || !connected || blocked || !agent))
    link.setAttribute('aria-pressed', String(!!target))
    text('connect', target ? 'Отключить' : 'Подключить')
    link.title = target
      ? 'Отключить канал и остановить поиск на этой ВМ'
      : 'Подключить канал и запустить поиск Buffer512'
    const code = state?.auto === 'manual' && state.autoCode
    let note
    if (target && active?.id !== target.id)
      note = 'Канал закреплён за другой вкладкой. Для смены машины сначала отключите его.'
    else if (auto) note = auto.note + (code ? ' Код сверки · ' + code : '')
    else if (state?.invitation)
      note = 'Buffer512 ждёт ответа. Откройте Codex и нажмите «Получить код». Сверьте восемь цифр на ВМ.'
    else if (state?.session)
      note = 'Ключ сессии получен. Права на папку подтверждаются в Buffer512 на ВМ. Завершить сессию можно там же.'
    else if (target) note = 'Для ручного доступа выберите папку в Buffer512 на ВМ и нажмите «Сессия MCP».'
    else if (active && connected && !blocked && agent)
      note = 'Нажмите «Подключить», чтобы возобновить поиск Buffer512 на этой ВМ.'
    else note = `Обмен с Buffer512 идёт через гостевой буфер, без системного буфера ${hostName}.`
    text('link-note', note)
    if (!state) return
    const { clients, session, busy, probing, transfer } = state
    const waiting = auto && state.auto !== 'connected'
    el('led').dataset.state =
      busy || sending(state) || probing || waiting ? 'connecting' : target ? 'connected' : ''
    el('brief').title = target ? (auto?.label ?? 'Прямой канал') + ' · ' + target.title : 'MCP и передача кода'
    const task = probing
      ? 'Проверка'
      : busy
        ? 'Запрос'
        : sending(state)
          ? Math.floor(100 * transfer.progress) + ' %'
          : ''
    el('task').hidden = !task
    text('task', task)
    el('server-led').dataset.state = clients ? 'connected' : ''
    text(
      'clients',
      clients ? (clients === 1 ? 'Codex подключён' : 'Клиентов MCP · ' + clients) : 'Сервер MCP',
    )
    text(
      'session',
      auto
        ? auto.label
        : session
          ? 'Сессия MCP'
          : state.invitation
            ? 'Приглашение от Buffer512'
            : busy
              ? 'Выполняется запрос'
              : clients
                ? 'Нет активной сессии'
                : 'Ожидание Codex',
    )
    el('updates').classList.toggle('fresh', state.update.status === 'available')
    el('code').toggleAttribute('data-active', transfer.phase === 'sending' || transfer.phase === 'receiving')
    el('link').toggleAttribute('data-active', transfer.phase === 'testing' || probing)
  }

  button('connect').onclick = async () => {
    if (!state || requesting) return
    const id = state.target?.id
    if (id && (state.session || state.busy || sending(state) || state.probing)) {
      if (
        !(await confirm(
          'Отключить прямой канал?',
          'Обмен прервётся, поиск Buffer512 на этой ВМ остановится. Чтобы возобновить поиск, нажмите «Подключить».',
          'Отключить',
        ))
      )
        return
      if (id !== state.target?.id) return
    }
    await operation(id ? { action: 'disconnect' } : { action: 'connect', id: active?.id })
  }
  button('open-link').onclick = () => {
    open()
    setPage('link')
  }
  button('open-code').onclick = () => {
    open()
    setPage('code')
  }
  button('help').onclick = button('get-started').onclick = () => dialog('help-window').showModal()
  button('refresh').onclick = () => {
    error()
    void request({ action: 'state' })
  }
  button('clear-log').onclick = async () => {
    if (
      await confirm(
        'Очистить журнал MCP?',
        'Локальная история операций будет удалена. Файлы проекта и журнал на Ubuntu сохранятся.',
        'Очистить',
      )
    )
      await request({ action: 'clearMcpLog' })
  }
  button('forget').onclick = async () => {
    if (await confirm(`Удалить снимок с ${hostName}?`, 'Исходники на Ubuntu останутся без изменений.', 'Удалить'))
      await request({ action: 'forgetProject' })
  }
  for (const close of document.querySelectorAll<HTMLButtonElement>('.mcp-dialog [data-dismiss]'))
    close.onclick = () => close.closest('dialog')!.close()

  function draw() {
    renderConnection()
    if (!state || !visible) return
    if (page === 'log') {
      const key = JSON.stringify(state.entries)
      if (key !== previousLog) {
        renderLog(state.entries)
        previousLog = key
      }
    }
    if (page === 'index') renderIndex(state.indexStatus, state.saved)
    if (page === 'link') {
      const key = JSON.stringify([state.transfer.profile, state.transfer.persisted])
      if (key !== lastProfile) {
        renderProfile(state.transfer)
        lastProfile = key
      }
    }
    renderTransfer()
  }

  // The host watches the index and pushes changes. Update elapsed times locally.
  window.setInterval(() => {
    if (!visible || !state) return
    if (page === 'log' && state.entries.some((e) => e.status === 'running')) renderLog(state.entries)
  }, 1000)

  async function operation(payload: BufferRequest) {
    if (requesting) return
    requesting = true
    draw()
    const result = await request(payload)
    requesting = false
    draw()
    return result
  }

  function renderTransfer() {
    const transfer = state?.transfer
    const isBusy = !!sending(state)
    const lock = requesting || isBusy
    const channelBusy = !state || lock || state.busy || state.session || state.probing
    const blocked = !state?.target || channelBusy
    editor.readOnly = lock
    button('send').disabled = blocked || !size || size > codeLimit
    button('copy').disabled = lock || !size || size > codeLimit
    button('clear').disabled = lock || !size
    button('receive').disabled = blocked
    button('reset').disabled = channelBusy
    button('test').disabled = blocked
    button('probe').disabled = blocked
    button('cancel').hidden = !isBusy && !state?.probing
    if (!transfer) return
    const status = el('progress')
    const bar = status.querySelector('progress')!
    const ongoing = isBusy || state?.probing
    status.hidden = !ongoing && (transfer.phase === 'idle' || !['code', 'link'].includes(page))
    status.classList.toggle('error', !ongoing && transfer.phase === 'error')
    bar.hidden = !ongoing
    if (isBusy && transfer.total) bar.value = transfer.progress
    else bar.removeAttribute('value')
    text(
      'message',
      state?.probing
        ? 'Проверка связи с Ubuntu…'
        : transfer.message +
            (isBusy && transfer.total ? ' · ' + transfer.current + ' / ' + transfer.total : ''),
    )
    const hint = !state?.target
      ? 'Для передачи подключите прямой канал SPICE.'
      : state.auto === 'connected'
        ? 'Для ручного обмена нажмите «Завершить сессию» в Buffer512 на ВМ. После обмена возобновите поиск.'
        : state.session || (state.busy && !state.probing)
          ? 'Для ручного обмена завершите операцию и сессию MCP.'
          : 'До 256 КиБ в UTF-8. Сначала нажмите «Принимать» у получателя, затем «Передать» у отправителя.'
    text('editor-hint', size > codeLimit ? 'Слишком большой текст. Лимит передачи — 256 КиБ.' : hint)
    el('editor-hint').classList.toggle('error', size > codeLimit)
  }

  // Keep the original line endings until the first edit. Textareas normalize CRLF on assignment.
  function content(value: string) {
    raw = value
    size = new TextEncoder().encode(value).length
    const lines = value ? value.split(/\r\n|\r|\n/).length : 0
    text('size', number(size) + ' Б · ' + number(lines) + ' стр.')
    el('size').classList.toggle('error', size > codeLimit)
    renderTransfer()
  }
  async function readResult(id: number) {
    const previous = raw
    const result = await request({ action: 'result' })
    if (!result || result.transfer.resultId !== id || result.text === undefined) return
    if (
      previous !== raw &&
      !(await confirm('Заменить текст?', 'Содержимое редактора изменилось во время приёма.', 'Заменить'))
    )
      return
    editor.value = result.text
    content(result.text)
  }
  editor.oninput = () => content(editor.value)
  editor.onpaste = (event) => {
    const data = event.clipboardData
    if (!data || editor.readOnly || data.files.length) {
      event.preventDefault()
      return
    }
    // Preserve CRLF when a whole document is pasted. Native paste handles all
    // partial edits, selection, and undo as usual.
    const value = data.getData('text/plain')
    if (value.includes('\r') && !editor.selectionStart && editor.selectionEnd === editor.value.length) {
      event.preventDefault()
      editor.value = value
      content(value)
    }
  }
  editor.onkeydown = (event) => {
    if (event.key === 'Tab' && !event.shiftKey && !event.metaKey && !editor.readOnly) {
      event.preventDefault()
      editor.setRangeText('\t', editor.selectionStart, editor.selectionEnd, 'end')
      content(editor.value)
    }
  }
  function setWrap(wrap: boolean) {
    editor.wrap = wrap ? 'soft' : 'off'
    button('wrap').setAttribute('aria-pressed', String(wrap))
  }
  button('wrap').onclick = () => {
    setWrap(editor.wrap === 'off')
    rememberView()
  }
  function expand(on: boolean) {
    const action = button('expand')
    action.replaceChildren(createElement(on ? Minimize2 : Maximize2))
    action.title = on ? 'Свернуть редактор' : 'Развернуть редактор'
    action.setAttribute('aria-label', action.title)
    if (on) {
      editorDialog.append(el('edit'), el('progress'))
      editorDialog.showModal()
    } else {
      el('code-page').append(el('edit'))
      el('panel').append(el('progress'))
    }
    editor.focus()
  }
  editorDialog.onclose = () => expand(false)
  button('expand').onclick = () => (editorDialog.open ? editorDialog.close() : expand(true))
  button('clear').onclick = async () => {
    if (raw && !(await confirm('Очистить редактор?', 'Введённый текст будет удалён.', 'Очистить'))) return
    if (await operation({ action: 'clear' })) {
      editor.value = ''
      content('')
    }
  }
  button('send').onclick = () => void operation({ action: 'send', text: raw })
  button('receive').onclick = async () => {
    if (
      raw &&
      !(await confirm(
        'Принять новый текст?',
        'После успешного приёма текст в редакторе будет заменён.',
        'Принимать',
      ))
    )
      return
    await operation({ action: 'receive' })
  }
  button('copy').onclick = async () => {
    if (await request({ action: 'copy', text: raw })) {
      if (editorDialog.open) text('editor-hint', `Код скопирован в буфер ${hostName}.`)
      else notify(`Код скопирован в буфер ${hostName}.`)
    }
  }
  button('cancel').onclick = () => void request({ action: 'cancel' })
  button('test').onclick = () => void operation({ action: 'test' })
  button('reset').onclick = async () => {
    if (
      await confirm(
        'Сбросить параметры буфера?',
        'Удалится сохранённый результат теста. Для обмена будут использоваться исходные настройки.',
        'Сбросить',
      )
    )
      await operation({ action: 'reset' })
  }
  button('probe').onclick = async () => {
    el('probe-result').hidden = true
    const reply = await operation({ action: 'probe' })
    if (reply?.text) {
      text('probe-result', reply.text)
      el('probe-result').hidden = false
    }
  }

  const approvals = groups.map((group) => {
    const label = document.createElement('label')
    const toggle = document.createElement('input')
    toggle.type = 'checkbox'
    toggle.id = group.id
    toggle.setAttribute('role', 'switch')
    toggle.setAttribute('aria-describedby', 'mcp-permission-note')
    label.title = group.tools.join(', ')
    toggle.checked = !['mcpAutoEdit', 'mcpAutoGitWrite'].includes(group.id)
    toggle.onchange = () => renderConfig(true)
    label.append(group.label, toggle)
    el('permissions').append(label)
    return toggle
  })
  try {
    const saved: unknown = JSON.parse(localStorage.getItem('spicebridge512.approvals') || 'null')
    if (Array.isArray(saved)) for (const toggle of approvals) toggle.checked = saved.includes(toggle.id)
  } catch {
    /* An unavailable preference store leaves the safe defaults in place. */
  }

  function renderConfig(save = false) {
    if (!state) return
    const selected = approvals.filter((item) => item.checked).map((item) => item.id)
    const git = selected.includes('mcpAutoGitWrite')
    const writes = selected.includes('mcpAutoEdit')
    el('permission-note').classList.toggle('warn', writes || git)
    const warning =
      selected.length === groups.length
        ? 'Codex сможет выполнять любые команды этого сервера без подтверждения, включая удаление файлов и веток на origin.'
        : writes || git
          ? 'Без запроса Codex сможет ' +
            [writes && 'удалять файлы', git && 'отправлять изменения и удалять ветки на origin']
              .filter(Boolean)
              .join(', ') +
            '.'
          : 'Для правок и изменений Git Codex будет запрашивать подтверждение.'
    text('permission-note', warning + ' Права на папку выдаются отдельно в Buffer512 на Ubuntu.')
    text('config', makeConfig(state.path, state.args, selected))
    el('config').scrollTop = 0
    text('config-info', 'После перемещения приложения обновите путь в Codex.')
    if (save) {
      try {
        localStorage.setItem('spicebridge512.approvals', JSON.stringify(selected))
      } catch {
        text('config-info', `Не удалось сохранить выбор на этом ${hostName}.`)
      }
    }
  }
  button('setup').onclick = button('settings').onclick = async () => {
    if (!state && !(await request({ action: 'state' }))) return
    renderConfig()
    configDialog.showModal()
  }
  button('copy-config').onclick = async () => {
    const toml = el('config').textContent || ''
    if (toml && (await request({ action: 'copy', text: toml })))
      text('config-info', `Настройки скопированы в буфер ${hostName}.`)
  }

  const auth = el('auth') as HTMLDetailsElement
  function renderRelease() {
    if (!state) return
    const { update, remembered } = state
    text(
      'versions',
      'Eltex Developer Studio · ' + update.current + (update.latest ? '     GitHub · ' + update.latest : ''),
    )
    text('update-info', updateBusy ? 'Проверяем GitHub…' : update.message)
    auth.hidden = update.authorized
    button('logout').hidden = !update.authorized && !remembered
    button('release').hidden = update.status !== 'available'
    for (const id of ['update-check', 'login', 'logout', 'release']) button(id).disabled = updateBusy
  }
  async function update(payload: BufferRequest) {
    if (updateBusy) return
    updateBusy = true
    renderRelease()
    const result = await request(payload)
    updateBusy = false
    renderRelease()
    if (!result) text('update-info', el('error').textContent || 'Проверка не удалась.')
  }
  button('updates').onclick = () => {
    renderRelease()
    release.showModal()
  }
  release.onclose = () => {
    input('token').value = ''
    input('remember').checked = false
    auth.open = false
  }
  function login() {
    const token = input('token').value.trim()
    input('token').value = ''
    void update({ action: 'authorize', text: token, remember: input('remember').checked })
  }
  button('login').onclick = login
  input('token').onkeydown = (event) => {
    if (event.key === 'Enter' && !updateBusy) login()
  }
  button('update-check').onclick = () => void update({ action: 'updates' })
  button('release').onclick = () => void request({ action: 'openRelease' })
  button('logout').onclick = () => void update({ action: 'signout' })

  // Restore presentation only. Never persist editor contents or restart transfers.
  try {
    const saved = JSON.parse(localStorage.getItem(uiKey) || 'null')
    if (typeof saved?.wrap === 'boolean') setWrap(saved.wrap)
    if (tabs.includes(saved?.page)) setPage(saved.page, false)
  } catch {
    // Missing or malformed preferences leave the initial layout intact.
  }
  content('')
  bridge.onBuffer(apply)
  void request({ action: 'state' })
  return {
    showLog() {
      if (page !== 'log') setPage('log')
    },
    show(opened: boolean) {
      visible = opened
      button('help').hidden = !opened
      watch()
      if (opened) draw()
    },
    setActive(session: Session | undefined, live: boolean, available: boolean) {
      active = session
      connected = live
      agent = available
      if (visible) renderConnection()
    },
  }
}
