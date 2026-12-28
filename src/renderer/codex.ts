import {
  createElement as icon,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Box,
  BrainCircuit,
  Camera,
  CircleCheck,
  CircleUserRound,
  FolderCog,
  FolderPlus,
  PanelLeft,
  MousePointer2,
  GitBranch,
  History,
  LoaderCircle,
  LockOpen,
  LogOut,
  MessageSquareText,
  Paperclip,
  Search,
  ShieldCheck,
  Square,
  SquarePen,
  SquareTerminal,
  Wrench,
  CircleAlert,
} from 'lucide'
import { bridge } from './viewer'
import type { ChatState, ChatItem, ChatRequest } from '../codex-api'
import type { BufferState } from '../buffer-api'
import { autoMcpStatus } from './buffer'
import { copyButton, markdown, node } from './codex-content'
import { listbox } from './listbox'
import { updates } from './update-view'
import { guestImages, type Guest } from './guest-image'
import { chatFiles, fileLabels } from './chat-files'
import { projectSidebar, type OpenChat } from './projects'
import { vmControl } from './vm-control'
import { weeklyIndicator } from './weekly'
import { compactFolder, isMac, hostName, shiftCommandKey } from './platform.ts'

export const codexIcons = {
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Box,
  BrainCircuit,
  CircleUserRound,
  FolderCog,
  FolderPlus,
  PanelLeft,
  MousePointer2,
  GitBranch,
  History,
  LoaderCircle,
  LockOpen,
  LogOut,
  Paperclip,
  Search,
  ShieldCheck,
  Square,
  SquarePen,
  SquareTerminal,
}

const el = (id: string) => document.getElementById('codex-' + id)!
const button = (id: string) => el(id) as HTMLButtonElement
const set = (id: string, value: string) => {
  if (el(id).textContent !== value) el(id).textContent = value
}
const when = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
const effortLevels = new Map<string, [string, string]>([
  ['none', ['Отключено', 'Без дополнительного рассуждения.']],
  ['minimal', ['Минимальное', 'Быстрые ответы на простые вопросы.']],
  ['low', ['Низкое', 'Для простых вопросов и небольших правок.']],
  ['medium', ['Среднее', 'Баланс скорости и глубины анализа.']],
  ['high', ['Высокое', 'Для сложных задач и поиска ошибок.']],
  ['xhigh', ['Очень высокое', 'Для глубокого анализа и проверки кода.']],
  ['max', ['Максимум', 'Максимальная глубина рассуждения.']],
  ['ultra', ['Ультра', 'Максимальная глубина с автоматическим делегированием задач.']],
  ['persistent', ['Длительное', 'Для долгой работы над одной задачей.']],
])

function message(item: ChatItem) {
  const row = node('div', 'cx-message cx-' + item.role)
  row.dataset.status = item.status || ''
  if (item.role === 'assistant') {
    const label = node('div', 'cx-author')
    label.append(icon(SquareTerminal), 'Codex')
    const body = node('div', 'cx-markdown')
    body.append(markdown(item.text))
    row.append(label, body)
    if (item.status !== 'running' && item.text) label.append(copyButton(item.text, 'Копировать ответ'))
  } else if (item.role === 'tool') {
    const stateIcon =
      item.status === 'running'
        ? LoaderCircle
        : item.status === 'error'
          ? CircleAlert
          : item.status === 'stopped'
            ? Square
            : CircleCheck
    row.append(icon(Wrench), node('span', '', item.text), icon(stateIcon))
  } else {
    if (item.image) {
      const label = node('div', 'cx-image-label')
      label.append(icon(Camera), 'Снимок ВМ')
      row.append(label)
    }
    if (item.files?.length) row.append(fileLabels(item.files))
    row.append(item.text)
  }
  return row
}

type Options = {
  bytes(size: number): string
  guest(): Guest | undefined
  openMcp(): void
  closeMenus(): void
  notify(text: string): void
}

export function createCodexPanel({ bytes, guest, openMcp, closeMenus, notify }: Options) {
  const input = el('input') as HTMLTextAreaElement
  const search = el('search') as HTMLInputElement
  const account = el('account-window') as HTMLDialogElement
  const log = el('log')
  const model = listbox(button('model'), closeMenus)
  const effort = listbox(button('effort'), closeMenus)
  function closeMenu() {
    model.close()
    effort.close()
  }
  const renderRuntime = updates(notify, () => request({ action: 'checkUpdate' }))
  let state: ChatState | undefined
  let visible = false,
    main = false,
    history = false,
    following = true
  let animation = 0,
    deferredFocus = false
  let modelsKey = '',
    effortsKey = '',
    suggestionKey = '',
    threadsKey = '',
    dismissed = ''
  const pending = new Set<ChatRequest['action']>()
  const vm = vmControl(guest, request, notify)
  const images = guestImages(guest, controls, notify, vm.allowed)
  const files = chatFiles(input, bytes, controls, error)
  const projects = projectSidebar(request, switchChat, focus)
  const usage = weeklyIndicator(() => request({ action: 'usage' }))
  let guestId: string | undefined
  let channel: Pick<BufferState, 'target' | 'invitation' | 'session' | 'auto' | 'autoCode' | 'autoGit'> | undefined
  let codeHidden = false
  const rows = new Map<
    string,
    { text: string; status?: string; image?: boolean; files?: string; node: HTMLElement }
  >()
  const drafts = new Map<string, string>()
  const draftKey = (s: ChatState) => (s.threadId ? 'chat:' + s.threadId : 'new:' + (s.projectId ?? ''))
  const historyKey = 'spicebridge512.codex.history'
  let restoringView = true
  let libraryError = ''
  const switchingLibrary = () => pending.has('chooseLibrary') || pending.has('defaultLibrary')
  function rememberView() {
    try {
      // Remember the screen only. The main process validates the conversation.
      if (history) localStorage.setItem(historyKey, state?.threadId ? 'thread' : 'empty')
      else localStorage.removeItem(historyKey)
    } catch {
      /* Session only. */
    }
  }

  function error(text = '') {
    const visibleError = text && text !== dismissed
    el('error').hidden = !visibleError
    el('error').querySelector('span')!.textContent = visibleError ? text : ''
  }
  button('dismiss').onclick = () => {
    dismissed = state?.error || ''
    error()
  }
  async function request(payload: ChatRequest) {
    if (pending.has(payload.action) || (switchingLibrary() && payload.action !== 'vmUse')) return
    pending.add(payload.action)
    dismissed = ''
    controls()
    const inPicker = payload.action === 'vmFolders' || payload.action === 'bindProject'
    try {
      const next = await bridge.codex(payload)
      // The folder picker reports its own errors, including when a VM is offline.
      apply(inPicker && next.error ? { ...next, error: undefined } : next)
      return next
    } catch {
      if (!inPicker) error('Нет ответа от Codex. Откройте чат ещё раз.')
    } finally {
      pending.delete(payload.action)
      controls()
    }
  }

  function libraryBlock(s: ChatState) {
    if (switchingLibrary()) return 'Открываем библиотеку…'
    if (s.running || s.approval) return 'Дождитесь окончания ответа Codex.'
    if (s.status === 'signingIn') return 'Завершите или отмените вход.'
    // Opening the account dialog also refreshes weekly usage in the background.
    const busy = [...pending].some((action) => action !== 'usage')
    if (busy || s.loading || s.status === 'starting' || images.capturing)
      return 'Дождитесь завершения операции.'
    if (files.count || images.attachment) return 'Отправьте или удалите вложения.'
    if (input.value) return 'Отправьте или очистите черновик.'
    // Text drafts also survive navigation to another chat in this library.
    for (const key of drafts.keys()) {
      if (key === draftKey(s)) continue
      const title = key === 'new:'
        ? 'Без проекта'
        : key.startsWith('chat:')
          ? s.threads.find((t) => 'chat:' + t.id === key)?.title
          : s.projects.find((p) => 'new:' + p.id === key)?.name
      if (title) return 'Отправьте или очистите черновик в «' + title + '».'
    }
    return ''
  }
  function renderLibrary(s: ChatState) {
    const library = s.library
    const shortcut = button('project-library')
    shortcut.hidden = el('library').hidden = !library
    el('library-recovery').hidden = !library || !(s.status === 'error' || s.status === 'signedOut')
    if (!library) return
    const path = library.path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')
    const reason = libraryBlock(s)
    const note = reason || libraryError
    const hint = el('library-note').textContent
    button('library-recover').title = hint || ''
    shortcut.title = ['Выбрать папку проектов и чатов', path, reason || hint].join('\n')
    set('project-library-label', reason || compactFolder(path))
    for (const id of ['library-path', 'library-location']) {
      set(id, path)
      el(id).title = path
    }
    button('library-default').hidden = button('library-reset').hidden = !library.custom
    for (const id of ['project-library', 'library-choose', 'library-default', 'library-recover', 'library-reset'])
      button(id).disabled = !!reason
    for (const id of ['library-reason', 'library-recovery-reason']) {
      set(id, note)
      el(id).hidden = !note
    }
  }
  async function changeLibrary(action: 'chooseLibrary' | 'defaultLibrary') {
    if (!state?.library || libraryBlock(state)) return
    libraryError = ''
    const result = await request({ action })
    if (result && !result.error) return
    libraryError = result?.error || 'Не удалось открыть библиотеку. Попробуйте ещё раз.'
    renderLibrary(state)
  }
  for (const id of ['project-library', 'library-choose', 'library-recover'])
    button(id).onclick = () => void changeLibrary('chooseLibrary')
  for (const id of ['library-default', 'library-reset'])
    button(id).onclick = () => void changeLibrary('defaultLibrary')

  function focus() {
    if (!visible || document.querySelector('dialog[open]')) return
    if (!state || ['idle', 'starting'].includes(state.status)) {
      deferredFocus = true
      button('target').focus()
    } else if (state.library?.unavailable && state.status === 'error') button('library-recover').focus()
    else if (history) search.focus()
    else if (state.approval) button('deny').focus()
    else if (state.status === 'ready') input.focus({ preventScroll: true })
    else
      button(state.status === 'signedOut' ? 'login' : state.status === 'error' ? 'retry' : 'reopen').focus()
  }

  function renderPairing() {
    const target = state?.target
    const linked = target && channel?.target?.id === target.id
    const auto = linked && channel ? autoMcpStatus(channel) : undefined
    const key = linked && (auto ? channel?.auto === 'connected' : channel?.session)
    const invitation = linked && !auto && channel?.invitation
    const manualCode = channel?.auto === 'manual' && !codeHidden ? channel.autoCode : undefined
    const code = auto ? manualCode : linked ? state?.pairingCode : undefined
    const loading = !auto && pending.has('pairMcp')
    const active = target && guestId === target.id
    const label = auto?.label ?? (key ? 'Ключ MCP' : 'Канал SPICE')
    set('target-name', target ? label + ' · ' + target.title : 'Подключить ВМ через MCP')
    button('target').classList.toggle('linked', !!key)
    button('target').title = auto?.note ?? (target ? 'Канал MCP · ' + target.title : 'Открыть панель MCP')
    el('pair').hidden =
      !linked || state?.status !== 'ready' || history || ((!!auto || !!key) && !code && !loading)
    el('pair').toggleAttribute('data-active', !!invitation || !!code || loading)
    set(
      'pair-title',
      code ? 'Код сверки' : loading ? 'Получаем код…' : invitation ? 'Приглашение Buffer512' : '',
    )
    set('pair-code', code ?? '')
    el('pair-code').hidden = !code
    button('pair-hide').hidden = !code
    button('pair-start').hidden = !invitation || !!code || loading
    button('pair-start').disabled = !active || !!state?.running || !!state?.loading
    set(
      'pair-note',
      code
        ? 'Сверьте все 8 цифр и папку на ВМ. Если всё совпадает, выберите права и нажмите «Разрешить».'
        : !active
          ? 'Откройте вкладку ВМ, к которой подключён канал.'
          : loading
            ? 'Не копируйте текст в гостевой системе до завершения обмена.'
            : invitation
              ? state?.running
                ? 'Дождитесь окончания ответа Codex.'
                : 'Согласуйте доступ к проекту в этом чате.'
              : 'Для доступа к проекту выберите папку на ВМ и нажмите «Сессия MCP» в Buffer512.',
    )
  }
  button('pair-start').onclick = () => {
    if (channel?.invitation && !channel.auto && channel.target && channel.target.id === state?.target?.id)
      void request({ action: 'pairMcp', sessionId: channel.target.id, invitation: channel.invitation })
  }
  button('pair-hide').onclick = () => {
    if (channel?.auto === 'manual') {
      codeHidden = true
      renderPairing()
    } else void request({ action: 'hidePairing' })
  }

  function controls() {
    if (!state) return
    renderPairing()
    const busy = state.running || !!state.approval
    const switching = switchingLibrary()
    const loading =
      switching ||
      state.loading ||
      pending.has('resume') ||
      pending.has('new') ||
      pending.has('logout') ||
      pending.has('pairMcp')
    const editing =
      pending.has('createProject') ||
      pending.has('renameProject') ||
      pending.has('removeProject') ||
      pending.has('vmFolders') ||
      pending.has('bindProject') ||
      pending.has('retryProject') ||
      pending.has('renameThread') ||
      pending.has('moveThread')
    const blocked =
      pending.has('vmUse') ||
      busy ||
      loading ||
      editing ||
      pending.has('send') ||
      pending.has('model') ||
      pending.has('effort')
    const vision = state.models.find((m) => m.id === state?.model)?.vision
    const reason =
      state.status !== 'ready' || !vision
        ? 'Выберите модель с поддержкой изображений'
        : state.target && state.target.id !== guest()?.sessionId
          ? 'Откройте вкладку ВМ, подключённой к MCP'
          : ''
    images.update(blocked, reason)
    const wait = blocked || images.capturing
    vm.update(state, wait, reason)
    files.update(wait || state.status !== 'ready', !!vision)
    input.readOnly = switching
    renderLibrary(state)
    if (state.status === 'ready') renderSuggestions(state, !!guestId && !reason)
    button('send').disabled =
      wait || !files.ready || (!input.value.trim() && !images.attachment && !files.count)
    input.placeholder = files.count
      ? 'Что нужно узнать?'
      : images.attachment
        ? 'Что видно на снимке?'
        : 'Задайте вопрос Codex…'
    button('send').hidden = busy
    button('stop').hidden = !busy
    button('stop').disabled = pending.has('stop')
    button('model').disabled = wait || !state.models.length
    button('effort').disabled = wait || !el('effort-menu').childElementCount
    if (button('model').disabled) model.close()
    if (button('effort').disabled) effort.close()
    button('history').disabled = button('new').disabled = button('logout').disabled = wait
    projects.update(state, wait || pending.has('history'))
    button('approve').disabled = button('deny').disabled = pending.has('approval') || pending.has('stop')
    const loggingIn = switching || pending.has('login') || pending.has('deviceLogin')
    button('login').disabled = button('device').disabled = loggingIn
    button('reopen').disabled = pending.has('reopenLogin')
    button('cancel-login').disabled = pending.has('cancelLogin')
    button('retry').disabled = switching || pending.has('start')
    el('work').hidden =
      !!state.approval || pending.has('pairMcp') || !(loading || busy || pending.has('send'))
    el('work').querySelector('span')!.textContent = switching
      ? 'Открываем библиотеку…'
      : loading
        ? 'Загружаем чат…'
        : pending.has('stop')
          ? 'Останавливаем…'
          : 'Codex работает…'
    el('indicator').hidden = !busy
    el('indicator').classList.toggle('needs-approval', !!state.approval)
  }

  function renderAuth(s: ChatState) {
    const waiting = s.status === 'signingIn',
      signedOut = s.status === 'signedOut',
      failed = s.status === 'error'
    if (waiting) deferredFocus = true
    set(
      'auth-title',
      signedOut
        ? 'Вход в Codex'
        : waiting
          ? s.loginCode
            ? 'Вход по коду'
            : 'Завершите вход в браузере'
          : failed
            ? s.library?.unavailable
              ? 'Папка чатов недоступна'
              : 'Codex недоступен'
            : 'Запуск Codex…',
    )
    set(
      'auth-note',
      signedOut
        ? `После входа Codex сможет без подтверждения читать и изменять файлы на ${hostName}, выполнять команды и выходить в интернет.`
        : waiting
          ? s.loginCode
            ? 'Введите этот код в браузере на странице входа ChatGPT. Не сообщайте его другим людям.'
            : 'После входа вернитесь в Eltex Developer Studio. Чат откроется автоматически.'
          : failed
            ? s.library?.unavailable
              ? 'Подключите диск и повторите запуск или выберите другую папку. Чаты останутся в прежней папке.'
              : 'Проверьте версию Codex CLI в настройках приложения.'
            : 'Подключаем встроенный клиент.',
    )
    el('login-code').hidden = !waiting || !s.loginCode
    set('login-code', waiting ? s.loginCode || '' : '')
    button('login').hidden = button('device').hidden = !signedOut
    button('reopen').hidden = button('cancel-login').hidden = !waiting
    button('retry').hidden = !failed
    el('auth').classList.toggle('loading', s.status === 'starting' || s.status === 'idle')
  }
  function renderSuggestions(s: ChatState, canSee: boolean) {
    const key = JSON.stringify([s.target?.id, s.vmUse, canSee, !!images.attachment, !!files.count])
    if (key === suggestionKey) return
    suggestionKey = key
    set(
      'hint',
      files.count
        ? `До отправки файлы остаются на ${hostName}. Проверьте вложения на наличие паролей и личных данных.`
        : images.attachment
          ? 'Снимок прикреплён. Задайте вопрос или отправьте его без текста, чтобы получить описание.'
          : s.vmUse
            ? `Codex может делать снимки ВМ и управлять мышью и клавиатурой. Для остановки нажмите VM Use ещё раз или ${isMac ? '⌘' : 'Ctrl'} + точка.`
            : canSee
              ? 'Нажмите на камеру, чтобы прикрепить экран ВМ. Снимок можно обрезать перед отправкой.'
              : s.target
                ? 'Используйте MCP для работы с проектом в гостевой системе.'
                : 'Задайте вопрос или подключите ВМ, чтобы работать с проектом через MCP.',
    )
    const examples = files.count
      ? [
          ['Краткое содержание', 'Кратко опиши содержимое каждого вложения и выдели главное.'],
          [
            'Найти ошибки',
            'Найди ошибки и несоответствия во вложениях. Укажи файлы и номера строк или страниц.',
          ],
        ]
      : images.attachment
        ? [
            ['Прочитать текст', 'Прочитай текст со снимка, сохрани переносы строк.'],
            ['Разобрать ошибку', 'Объясни ошибку на снимке и подскажи, как её исправить.'],
          ]
        : s.target
          ? [
              ['Проверить сессию MCP', 'Вызови project_status и объясни, доступен ли проект Buffer512.'],
              ['Изучить проект', 'Вызови project_summary и расскажи, как устроен проект.'],
              ['Проверить изменения', 'Проверь git_status и объясни, какие файлы изменились.'],
            ]
          : [
              ['Подключить ВМ к чату', ''],
              ['Объяснить фрагмент кода', 'Объясни, что делает этот код, и укажи возможные ошибки.\n\n'],
            ]
    if (!files.count && !images.attachment && canSee) {
      if (s.vmUse) {
        examples.splice(
          0,
          examples.length,
          ['Открыть терминал', 'Открой терминал в ВМ и проверь по снимку, что он готов к вводу.'],
          ['Проверить разрешение', 'Определи разрешение экрана ВМ. Ничего не меняй.'],
        )
      }
      examples.unshift([
        'Что на экране ВМ?',
        'Посмотри на экран виртуальной машины и расскажи, что на нём видно.',
      ])
    }
    el('suggestions').replaceChildren(
      ...examples.map(([label, prompt]) => {
        const b = node('button', '', label)
        b.append(icon(prompt ? ArrowUpRight : ArrowLeft))
        b.onclick = () => {
          if (switchingLibrary()) return
          if (!prompt) {
            openMcp()
            return
          }
          input.setRangeText(prompt, input.selectionStart, input.selectionEnd, 'end')
          resize()
          input.focus()
        }
        return b
      }),
    )
  }
  function renderModels(s: ChatState) {
    const key = JSON.stringify(s.models)
    if (key !== modelsKey) {
      modelsKey = key
      el('model-menu').replaceChildren(
        ...s.models.map(({ id, name }) => {
          const option = node('div', '', name || id)
          option.setAttribute('role', 'option')
          option.dataset.value = id
          option.title = name || id
          return option
        }),
      )
      model.refresh()
    }
    model.set(s.model, s.model || 'Авто')
    const selected = s.models.find((item) => item.id === s.model)
    button('model').title = 'Модель · ' + (selected?.name || s.model || 'Авто')
    const levels = selected?.efforts ?? []
    const levelKey = JSON.stringify([levels, selected?.defaultEffort])
    if (levelKey !== effortsKey) {
      effortsKey = levelKey
      el('effort-menu').replaceChildren(
        ...levels.map((id) => {
          const [name, hint] = effortLevels.get(id) ?? [id, '']
          const option = node('div')
          option.setAttribute('role', 'option')
          option.dataset.value = id
          option.dataset.label = name
          const info = node('div')
          info.append(node('span', '', name))
          if (id === selected?.defaultEffort) info.append(node('small', 'cx-default', 'По умолчанию'))
          if (hint) info.append(node('small', 'cx-level-note', hint))
          option.append(info)
          return option
        }),
      )
      effort.refresh()
    }
    const level = levels.length ? s.effort || selected?.defaultEffort || '' : ''
    const [label, hint] = effortLevels.get(level) ?? [level || 'Авто', '']
    button('effort').title = levels.length
      ? ['Усилие', label, hint].filter(Boolean).join(' · ')
      : 'Модель выбирает усилие автоматически'
    effort.set(level, label)
  }
  button('model').onchange = () => void request({ action: 'model', id: button('model').value })
  button('effort').onchange = () => void request({ action: 'effort', id: button('effort').value })

  function renderThreads() {
    if (!state || !history) return
    const filter = search.value.toLocaleLowerCase().trim()
    const key = JSON.stringify([state.threads, state.threadId, state.loading, filter])
    if (threadsKey === key) return
    threadsKey = key
    const list = state.threads.filter((t) => t.title.toLocaleLowerCase().includes(filter))
    const result = el('thread-list')
    result.replaceChildren(
      ...list.map((t) => {
        const b = node('button')
        const body = node('div')
        body.append(node('strong', '', t.title || 'Новый чат'), node('time', '', when.format(t.updatedAt)))
        b.append(icon(MessageSquareText), body)
        b.title = t.title
        b.setAttribute('aria-current', String(t.id === state?.threadId))
        b.onclick = () => void switchChat({ action: 'resume', id: t.id })
        return b
      }),
    )
    if (!list.length)
      result.append(
        node(
          'p',
          'helper',
          state.loading ? 'Загружаем…' : filter ? 'Чаты не найдены' : 'Здесь появятся ваши чаты.',
        ),
      )
  }
  function viewHistory(on: boolean) {
    history = on
    rememberView()
    el('options').hidden = on
    search.value = ''
    button('history').setAttribute('aria-pressed', String(on))
    el('threads').hidden = !on
    el('chat').hidden = on
    if (on) renderThreads()
    else scheduleLog()
    focus()
  }
  async function switchChat(payload: OpenChat) {
    if (!state || button('new').disabled) return
    if (
      payload.action === 'resume'
        ? payload.id === state.threadId
        : !state.threadId && payload.projectId === state.projectId
    ) {
      viewHistory(false)
      return
    }
    const key = draftKey(state)
    if (input.value) drafts.set(key, input.value)
    else drafts.delete(key)
    const result = await request(payload)
    if (result?.status !== 'ready' || result.error) return
    files.clear()
    images.clear()
    input.value = drafts.get(draftKey(result)) || ''
    following = true
    viewHistory(false)
    resize()
  }
  search.oninput = renderThreads
  el('threads').onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      viewHistory(false)
    }
  }
  button('back').onclick = () => viewHistory(false)
  button('history').onclick = () => {
    viewHistory(!history)
    if (history) void request({ action: 'history' })
  }
  button('new').onclick = () => void switchChat({ action: 'new', projectId: state?.projectId })

  function scheduleLog() {
    if (animation || !visible || history || state?.status !== 'ready') return
    // Batch streaming chunks independently of the guest's WebGL frame loop.
    animation = window.setTimeout(() => {
      animation = 0
      if (!visible || history || state?.status !== 'ready') return
      const container = el('messages'),
        live = new Set<string>()
      for (const [index, item] of state.items.entries()) {
        const key = item.role + ':' + item.id
        const names = item.files?.join('\0')
        live.add(key)
        let entry = rows.get(key)
        if (
          !entry ||
          entry.text !== item.text ||
          entry.status !== item.status ||
          entry.image !== item.image ||
          entry.files !== names
        ) {
          const rendered = message(item)
          if (entry) entry.node.replaceWith(rendered)
          entry = { text: item.text, status: item.status, image: item.image, files: names, node: rendered }
          rows.set(key, entry)
        }
        const current = container.children.item(index)
        if (current !== entry.node) container.insertBefore(entry.node, current)
      }
      for (const [id, entry] of rows) {
        if (!live.has(id)) {
          entry.node.remove()
          rows.delete(id)
        }
      }
      if (following) log.scrollTop = log.scrollHeight
      button('jump').hidden = following
    }, 32)
  }
  new ResizeObserver(() => {
    if (following && log.clientHeight) log.scrollTop = log.scrollHeight
  }).observe(log)
  log.onscroll = () => {
    if (!visible || history || !log.clientHeight) return
    following = log.scrollHeight - log.scrollTop - log.clientHeight < 30
    button('jump').hidden = following
  }
  button('jump').onclick = () => {
    following = true
    scheduleLog()
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = input.scrollHeight + 'px'
    controls()
    if (following) scheduleLog()
  }
  input.oninput = resize
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.altKey && !e.ctrlKey) {
      e.preventDefault()
      if (!e.repeat && !button('send').disabled) button('send').click()
    }
  }
  button('send').onclick = async () => {
    if (!state || button('send').disabled) return
    const image = images.attachment
    const ids = files.ids
    const text = input.value
    const key = draftKey(state)
    following = true
    input.focus()
    const next = await request({
      action: 'send',
      text,
      ...(image ? { image } : {}),
      ...(ids.length ? { files: ids } : {}),
    })
    if (next && !next.error) {
      if (ids.length) files.clear(true)
      if (image) images.clear()
      drafts.delete(key)
      if (input.value === text) {
        input.value = ''
        resize()
      }
    }
  }
  button('stop').onclick = () => {
    vm.cancel()
    void request({ action: 'stop' })
  }
  function approve(allow: boolean) {
    if (state?.approval) void request({ action: 'approval', id: state.approval.id, allow })
  }
  button('approve').onclick = () => approve(true)
  button('deny').onclick = () => approve(false)

  button('target').onclick = openMcp
  button('login').onclick = () => void request({ action: 'login' })
  button('device').onclick = () => void request({ action: 'deviceLogin' })
  button('cancel-login').onclick = () => void request({ action: 'cancelLogin' })
  button('reopen').onclick = () => void request({ action: 'reopenLogin' })
  button('retry').onclick = () => void request({ action: 'start' })
  button('usage').onclick = button('account').onclick = () => {
    const a = state?.account
    const info = el('account-info')
    info.replaceChildren()
    for (const [label, value] of [
      ['Почта', a?.email],
      ['План', a?.plan],
      ['Рабочее пространство', a?.workspace],
    ]) {
      if (!value) continue
      const row = node('div', 'row', label)
      row.append(node('span', '', value))
      info.append(row)
    }
    if (!info.childElementCount) info.textContent = 'Вы вошли через ChatGPT.'
    account.showModal()
    void usage.refresh()
  }
  button('account-close').onclick = () => account.close()
  button('logout').onclick = () => {
    account.close()
    void request({ action: 'logout' })
  }

  function apply(next: ChatState) {
    const previous = state
    state = next
    const changedLibrary = switchingLibrary() && previous?.library && next.library && (
      previous.library.path !== next.library.path ||
      (previous.library.unavailable && !next.library.unavailable)
    )
    if (changedLibrary) {
      if (account.open) account.close()
      closeMenu()
      projects.resetLibrary()
      vm.cancel()
      history = restoringView = false
      following = true
      search.value = libraryError = dismissed = ''
      rememberView()
      button('jump').hidden = true
      if (images.attachment) images.clear()
      files.clear()
    }
    if (changedLibrary || next.status === 'signedOut') {
      input.value = ''
      drafts.clear()
      rows.clear()
      el('messages').replaceChildren()
      el('thread-list').replaceChildren()
      threadsKey = ''
    }
    renderRuntime(next.runtime)
    const ready = next.status === 'ready'
    usage.update(ready ? next.weekly : undefined)
    if (!ready || (previous?.threadId !== next.threadId && !pending.has('send') && !pending.has('pairMcp')))
      files.clear()
    if (restoringView && ready && !next.loading) {
      restoringView = false
      try {
        const saved = localStorage.getItem(historyKey)
        history = !main && saved === (next.threadId ? 'thread' : 'empty') && !next.running && !next.error
        if (!history && saved) localStorage.removeItem(historyKey)
      } catch {
        /* Use the chat view. */
      }
    }
    if (!ready) {
      history = false
      if (next.status === 'signedOut' || next.status === 'error') rememberView()
      if (account.open) account.close()
      el('account-info').replaceChildren()
      renderAuth(next)
    }
    const a = next.approval
    if (a && a.id !== previous?.approval?.id) {
      history = false
      rememberView()
      if (!visible) notify(`Codex запрашивает подтверждение. Откройте чат (${shiftCommandKey}J).`)
    }
    el('actions').hidden = !visible || !ready
    button('history').setAttribute('aria-pressed', String(history))
    el('options').hidden = !ready || history
    if (el('options').hidden) closeMenu()
    el('threads').hidden = !ready || !history
    el('auth').hidden = ready
    el('chat').hidden = !ready || history
    el('approval').hidden = !a
    set('approval-title', a?.title || '')
    set('approval-message', a?.message || '')
    // Render control characters literally so arguments cannot visually reorder
    // paths or source text in an authorization prompt.
    set(
      'approval-details',
      (a?.details || '').replace(
        /[\p{Cf}\p{Zl}\p{Zp}]/gu,
        (value) => '\\u{' + value.codePointAt(0)!.toString(16) + '}',
      ),
    )
    el('approval-details').hidden = !a?.details
    if (previous?.approval?.id !== a?.id) el('approval-details').parentElement!.scrollTop = 0
    if (ready) {
      set('login-code', '')
      el('empty').hidden = !!next.items.length || next.loading || next.running
      if (previous?.threadId !== next.threadId) following = true
      renderModels(next)
      renderThreads()
      scheduleLog()
    }
    if (!next.error) dismissed = ''
    error(next.error)
    controls()
    if (
      visible &&
      (deferredFocus || (previous?.status === 'signingIn' && ready)) &&
      !['starting', 'idle'].includes(next.status)
    ) {
      deferredFocus = false
      if (document.activeElement === document.body || document.activeElement?.closest('#codex-panel')) focus()
    }
  }
  bridge.onCodex((event) => {
    if (event.type === 'state') apply(event.state)
    else {
      if (!state) return
      const index = state.items.findLastIndex((i) => i.id === event.id && i.role === 'assistant')
      if (index < 0) return
      const message = state.items[index]
      state = { ...state, items: state.items.with(index, { ...message, text: message.text + event.text }) }
      scheduleLog()
    }
  })
  void request({ action: 'state' })
  return {
    closeMenu,
    showProjects: projects.showSidebar,
    bufferState({ target, invitation, session, auto, autoCode, autoGit }: BufferState) {
      const sameCode =
        target?.id === channel?.target?.id && channel?.auto === auto && channel?.autoCode === autoCode
      if (
        sameCode &&
        channel?.autoGit === autoGit &&
        channel?.invitation === invitation &&
        channel?.session === session
      )
        return
      if (!sameCode) codeHidden = false
      if (!auto && invitation && !visible && invitation !== channel?.invitation)
        notify('Buffer512 ждёт ответа. Откройте Codex и нажмите «Получить код».')
      channel = { target, invitation, session, auto, autoCode, autoGit }
      renderPairing()
    },
    setMain(on: boolean) {
      main = on
      projects.setMain(on, on && history)
      if (on && history) viewHistory(false)
    },
    guestChanged() {
      const id = guest()?.sessionId
      if (id === guestId) return
      guestId = id
      controls()
    },
    focus,
    show(on: boolean) {
      visible = on
      el('actions').hidden = !on || state?.status !== 'ready'
      if (!on) {
        deferredFocus = false
        closeMenu()
        return
      }
      if (!state || state.status === 'idle') void request({ action: 'start' })
      resize()
      scheduleLog()
    },
  }
}
