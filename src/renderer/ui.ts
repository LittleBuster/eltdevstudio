import {
  createElement as icon,
  createIcons,
  Activity,
  Camera,
  Check,
  ChevronDown,
  Clipboard,
  Columns3,
  Crop,
  FileUp,
  FileWarning,
  FolderOpen,
  Grid2x2,
  HardDriveUpload,
  Keyboard,
  Laptop,
  LogIn,
  Server,
  ShieldAlert,
  LoaderCircle,
  Maximize,
  Minimize,
  Minus,
  Monitor,
  MonitorCog,
  MoveHorizontal,
  PanelBottom,
  PanelTopClose,
  PanelTopOpen,
  PanelsRightBottom,
  Play,
  ArrowUp,
  ArrowDown,
  ListChecks,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Scan,
  Settings,
  SquareDashedMousePointer,
  TriangleAlert,
  Unplug,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide'
import { bridge, Viewer, type Session, type Stats, type Zoom, type Filter } from './vm/viewer.ts'
import { sessionDisplay, type Display } from './vm/session-display.ts'
import { listbox } from './shell/listbox.ts'
import { panelResizer, panelTitles, readLayout, type Panel } from './shell/panel.ts'
import { createActivityPanel } from './activity/activity.ts'
import { createErrorLog } from './activity/error-log.ts'
import { createBufferPanel, bufferIcons } from './buffer/buffer.ts'
import { createCodexPanel, codexIcons } from './codex/codex.ts'
import { createConnections } from './ovirt/ovirt.ts'
import { createTftpPage } from './tftp/tftp.ts'
import { createValidatorPage, validatorIcons } from './validator/validator.ts'
import { createElphgramPage, elphgramIcons } from './elphgram/elphgram.ts'
import { createMailPage, mailIcons } from './mail/mail.ts'
import { createNotesPage, notesIcons } from './notes/notes.ts'
import { createTerminalPage, terminalIcons } from './terminal/terminal.ts'
import type { FileTransfer } from '../shared/ipc.ts'
import { hostName, shiftCommandKey, commandKey, fullscreenKey } from './shell/platform.ts'

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
const field = (id: string) => el(id) as HTMLInputElement
const preset = button('preset')
const filter = button('filter')
const presetList = listbox(preset, closeMenus)
const filterList = listbox(filter, closeMenus)
const aside = document.querySelector('aside')!
const setPanelWidth = panelResizer(aside)
type Tab = ReturnType<typeof sessionDisplay> & {
  session: Session
  viewer: Viewer
  surface: HTMLElement
  tab: HTMLElement
  clipboard: boolean
  transfer?: FileTransfer
  stats?: Stats
  traffic: number[]
}
const tabs: Tab[] = []
let active: Tab | undefined
let panel: Panel | undefined
let codexMain = false
const tools = ['tftp', 'validator', 'terminal', 'mail', 'elphgram', 'notes'] as const
type ToolPage = typeof tools[number]
let toolPage: ToolPage | undefined
let vmOnly = false
let previousPanel: Exclude<Panel, 'codex'> = 'mcp'
let previousDefaults = false
let editDefaults = false
let immersive = false
let restorePanel: Panel | undefined
let restoreDefaults = false
let autoPanel = true
let autoHideToolbar = false
const defaults: Display = { zoom: 'fit', automatic: false, retina: false, filter: 'sharp' }

function readPreferences() {
  try {
    autoHideToolbar = localStorage.getItem('autoHideToolbar') === 'true'
    const saved = JSON.parse(localStorage.getItem('display') || '{}')
    if (
      ['fit', 'fill', 'stretch', 'native'].includes(saved.zoom) ||
      (typeof saved.zoom === 'number' && saved.zoom >= 25 && saved.zoom <= 400)
    )
      defaults.zoom = saved.zoom
    for (const key of ['automatic', 'retina'] as const) {
      if (typeof saved[key] === 'boolean') defaults[key] = saved[key]
    }
    if (['sharp', 'smooth', 'pixel'].includes(saved.filter)) defaults.filter = saved.filter
    autoPanel = localStorage.getItem('autoPanel') !== 'false'
  } catch {
    /* Defaults also work with unavailable storage. */
  }
}
function savePreferences() {
  try {
    localStorage.setItem('display', JSON.stringify(defaults))
    localStorage.setItem('autoPanel', String(autoPanel))
    localStorage.setItem('autoHideToolbar', String(autoHideToolbar))
  } catch {
    notify(`Не удалось сохранить настройки на ${hostName}.`)
  }
}
readPreferences()
let pendingClipboardPanel = autoPanel

createIcons({
  icons: {
    ...bufferIcons,
    ...codexIcons,
    ...terminalIcons,
    ...validatorIcons,
    ...mailIcons,
    ...notesIcons,
    ...elphgramIcons,
    Activity,
    Camera,
    Check,
    ChevronDown,
    Clipboard,
    Columns3,
    Crop,
    FileUp,
    FileWarning,
    FolderOpen,
    Grid2x2,
    HardDriveUpload,
    Keyboard,
    Laptop,
    LogIn,
    Server,
    ShieldAlert,
    Maximize,
    Minus,
    Monitor,
    MonitorCog,
    MoveHorizontal,
    PanelBottom,
    PanelsRightBottom,
    Play,
    ArrowUp,
    ArrowDown,
    ListChecks,
    PanelRightOpen,
    Plus,
    RefreshCw,
    Scan,
    Settings,
    SquareDashedMousePointer,
    TriangleAlert,
    Volume2,
    X,
    ZoomIn,
    ZoomOut,
  },
})
for (const b of document.querySelectorAll('button[title]')) {
  if (!b.textContent?.trim()) b.setAttribute('aria-label', b.getAttribute('title')!)
}
function title(id: string, label: string) {
  button(id).title = label
  button(id).setAttribute('aria-label', label)
}
function pressed(id: string, on: boolean) {
  el(id).setAttribute('aria-pressed', String(on))
}
function text(id: string, value: string) {
  if (el(id).textContent !== value) el(id).textContent = value
}
let timeout = 0
function notify(message: string, duration = 6000) {
  window.clearTimeout(timeout)
  el('notice').querySelector('span')!.textContent = message
  el('notice').hidden = false
  timeout = window.setTimeout(() => {
    el('notice').hidden = true
  }, duration)
}
el('notice').querySelector('button')!.onclick = () => {
  el('notice').hidden = true
}

let directTarget: string | undefined
createErrorLog(bridge)
const activity = createActivityPanel(bytes)
const codex = createCodexPanel({
  bytes,
  guest() {
    const tab = active
    if (!tab?.stats?.width || tab.stats.state !== 'connected') return
    return {
      sessionId: tab.session.id,
      title: tab.session.title,
      capture: () => tab.viewer.captureGuest(),
      input: (input, signal) => tab.viewer.vmInput(input, signal),
    }
  },
  openMcp: () => {
    if (panel !== 'mcp') togglePanel('mcp')
    if (!button('mcp-connect').disabled) button('mcp-connect').focus()
    else if (!active && codexMain) button('codex-back-to-vm').focus()
  },
  notify,
  closeMenus,
})
const buffer = createBufferPanel({
  onState(state) {
    activity.buffer(state)
    codex.bufferState(state)
  },
  open: () => showPanel('mcp'),
  notify,
  onTarget(id) {
    directTarget = id
    if (id) for (const tab of tabs) tab.clipboard = false
    renderClipboard()
  },
})

const tftp = createTftpPage(bytes, closeMenus)
const terminal = createTerminalPage(bytes, closeMenus)
const mail = createMailPage(bytes, closeMenus)
const elphgram = createElphgramPage(() => showPage('elphgram'))
const notes = createNotesPage(() => showPage('notes'))
const validator = createValidatorPage(bytes, closeMenus, () => showPage('tftp'))
function showPage(next?: ToolPage) {
  if (toolPage === next) return
  closeMenus()
  toolPage = next
  const on = !!next
  if (on && document.pointerLockElement) document.exitPointerLock()
  document.body.classList.toggle('tool-open', on)
  syncToolbar()
  document.querySelector<HTMLElement>('body > nav')!.inert = on
  document.querySelector('main')!.inert = on
  for (const name of tools) pressed(name, next === name)
  pressed('codex', !on && (codexMain || panel === 'codex'))
  tftp.show(next === 'tftp')
  validator.show(next === 'validator')
  terminal.show(next === 'terminal')
  mail.show(next === 'mail')
  elphgram.show(next === 'elphgram')
  notes.show(next === 'notes')
  codex.show(!on && (codexMain || panel === 'codex'))
  active?.viewer.setVisible(!on && !codexMain)
  if (next === 'terminal') terminal.focus()
  else if (next) button(next).focus()
  else if (codexMain || panel === 'codex') codex.focus()
  else if (active) active.viewer.focus()
  else button('choose').focus()
}
for (const name of tools) {
  button(name).onclick = () => showPage(toolPage === name ? undefined : name)
  button(name + '-back').onclick = () => showPage()
}
function showPanel(next?: Panel, newConnections = false, remember = true) {
  closeMenus()
  if (next || codexMain) vmOnly = false
  if (next && next !== 'codex') {
    previousPanel = next
    previousDefaults = newConnections
  }
  panel = next
  editDefaults = newConnections
  aside.hidden = !panel
  buffer.show(panel === 'mcp')
  for (const name of Object.keys(panelTitles) as Panel[]) {
    const open = name === panel || (name === 'codex' && codexMain)
    el(name + '-panel').hidden = !open
    pressed(name, open && !toolPage)
  }
  if (panel) aside.querySelector('h2')!.textContent = panelTitles[panel]
  setPanelWidth(panel)
  if (remember && location.search !== '?smoke') {
    try {
      localStorage.setItem(
        'panelLayout',
        JSON.stringify({ panel, codexMain, vmOnly, previousPanel, previousDefaults, editDefaults }),
      )
    } catch {
      /* Use the in-memory layout. */
    }
  }
  el('codex-tools').hidden = !codexMain && panel !== 'codex'
  codex.show(!toolPage && (codexMain || panel === 'codex'))
  render()
}
// Keep one live conversation, including the draft and history filter.
function moveCodex(main: boolean) {
  codexMain = main
  document.body.classList.toggle('codex-main', main)
  syncToolbar()
  el('codex-main').hidden = !main
  el('surfaces').hidden = main
  el('workspace').setAttribute('aria-label', main ? 'Чат Codex' : 'Экран виртуальной машины')
  pressed('codex-dock', main)
  title('codex-dock', main ? 'Вернуть Codex в правую панель' : 'Перенести Codex в основное окно')
  button('codex-dock').replaceChildren(icon(main ? PanelRightClose : PanelRightOpen))
  button('codex').title = main ? `Скрыть Codex и вернуться к экрану (${shiftCommandKey}J)` : `Чат Codex (${shiftCommandKey}J)`
  if (main) {
    el('codex-main').querySelector('.panel-heading')!.append(el('codex-tools'))
    el('codex-conversation').append(el('codex-panel'))
  } else {
    aside.querySelector('.space')!.before(el('codex-tools'))
    el('display-panel').before(el('codex-panel'))
  }
  codex.setMain(main)
}
button('codex-dock').onclick = () => {
  if (codexMain) {
    moveCodex(false)
    showPanel('codex')
    active?.viewer.setVisible(true)
  } else {
    active?.viewer.setVisible(false)
    moveCodex(true)
    showPanel(previousPanel === 'stats' && !active ? 'mcp' : previousPanel, previousDefaults)
  }
  codex.focus()
}
function returnToViewer() {
  moveCodex(false)
  showPanel(panel, editDefaults)
  active?.viewer.setVisible(true)
  if (active) active.viewer.focus()
  else button('choose').focus()
}
button('codex-back-to-vm').onclick = returnToViewer
function workspacePreset(layout: 'work' | 'vm' | 'codex') {
  showPage()
  pendingClipboardPanel = false
  vmOnly = layout === 'vm'
  const mainChat = layout === 'codex'
  if (mainChat !== codexMain) moveCodex(mainChat)
  if (mainChat) {
    // The main chat hides the bottom panel without changing its saved height or visibility.
    buffer.showLog()
    showPanel('mcp')
    codex.showProjects()
  } else if (vmOnly) {
    activity.hide()
    showPanel()
  } else {
    activity.open()
    showPanel('codex')
  }
  active?.viewer.setVisible(!mainChat)
  if (!vmOnly) codex.focus()
  else if (active) active.viewer.focus()
  else button('choose').focus()
}
button('work-layout').onclick = () => workspacePreset('work')
button('vm-layout').onclick = () => workspacePreset('vm')
button('codex-layout').onclick = () => workspacePreset('codex')
function togglePanel(next: Panel) {
  if (toolPage) {
    showPage()
    if (next === panel || (next === 'codex' && codexMain)) return
  }
  if (next === 'codex' && codexMain) return returnToViewer()
  if (next === 'clipboard' || next === 'mcp' || next === 'codex') pendingClipboardPanel = false
  showPanel(next === panel ? undefined : next)
  if (panel === 'codex' || (codexMain && !panel)) codex.focus()
  else if (panel === 'mcp') document.querySelector<HTMLElement>('#mcp-tabs [aria-selected=true]')?.focus()
  else active?.viewer.focus()
}
for (const name of Object.keys(panelTitles) as Panel[]) {
  el(name).onclick = () => togglePanel(name)
}
el('brief').onclick = () => togglePanel('stats')
el('mcp-brief').onclick = () => togglePanel('mcp')
el('hide').onclick = () => {
  showPanel()
  if (codexMain) codex.focus()
  else active?.viewer.focus()
}
el('open-defaults').onclick = () => showPanel('display', true)
field('initial-panel').checked = autoPanel
field('initial-panel').onchange = () => {
  pendingClipboardPanel = autoPanel = field('initial-panel').checked
  savePreferences()
}

function closeMenus() {
  tftp.closeMenu()
  validator.closeMenu()
  mail.closeMenu()
  terminal.closeMenu()
  codex.closeMenu()
  presetList.close()
  filterList.close()
  for (const id of ['keys', 'zoom']) {
    el(id + '-menu').hidden = true
    button(id).setAttribute('aria-expanded', 'false')
  }
}
for (const id of ['keys', 'zoom']) {
  el(id).onclick = () => {
    const opening = el(id + '-menu').hidden
    closeMenus()
    if (opening) {
      el(id + '-menu').hidden = false
      button(id).setAttribute('aria-expanded', 'true')
    }
  }
}
document.addEventListener('pointerdown', (e) => {
  if (!(e.target as Element).closest('.dropdown')) closeMenus()
})
document.addEventListener('keydown', (e) => {
  if (!e.defaultPrevented && e.key === 'Escape' && document.querySelector('.menu:not([hidden])')) {
    e.preventDefault()
    closeMenus()
    active?.viewer.focus()
  }
})
window.addEventListener('keydown', (e) => {
  if (
    immersive &&
    !e.defaultPrevented &&
    !e.repeat &&
    e.key === 'Escape' &&
    !(toolPage === 'terminal' && (e.target as Element).closest('#terminal-screen')) &&
    !document.querySelector('dialog[open]')
  ) {
    e.preventDefault()
    bridge.fullscreen()
  }
})
window.addEventListener('blur', closeMenus)

function activate(tab?: Tab, keepChat = false) {
  if (!keepChat) showPage()
  if (active && active !== tab) {
    active.viewer.activate(false)
    active.surface.hidden = true
    active.tab.classList.remove('active')
  }
  active = tab
  syncToolbar()
  if (codexMain && !keepChat) {
    moveCodex(false)
    showPanel(panel, editDefaults)
  }
  closeMenus()
  resetPreset()
  if (!codexMain) editDefaults = false
  el('notice').hidden = true
  if (tab) {
    tab.surface.hidden = false
    tab.tab.classList.add('active')
    tab.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    tab.viewer.activate(true, !codexMain && !toolPage)
    if (!toolPage && !codexMain && !document.activeElement?.closest('#codex-panel')) tab.viewer.focus()
    render()
  } else if (codexMain) {
    if (panel === 'stats') showPanel('mcp')
    else render()
  } else {
    if (immersive) bridge.fullscreen()
    pendingClipboardPanel = autoPanel && !vmOnly
    showPanel(panel === 'codex' ? 'codex' : undefined)
  }
}
function close(tab?: Tab) {
  if (!tab) return
  const i = tabs.indexOf(tab)
  if (i < 0) return
  tabs.splice(i, 1)
  if (tab === active) {
    tab.viewer.activate(false)
    active = undefined
  }
  tab.viewer.destroy()
  tab.surface.remove()
  tab.tab.remove()
  if (!active) activate(tabs[i] || tabs[i - 1], true)
}
function cycle(direction: number) {
  if (active && tabs.length > 1)
    activate(tabs[(tabs.indexOf(active) + direction + tabs.length) % tabs.length])
}
function open(session: Session) {
  const existing = tabs.find((item) => item.session.id === session.id)
  if (existing) {
    activate(existing)
    if (existing.stats?.state === 'error' || existing.stats?.state === 'disconnected') retry()
    return
  }
  const tab = document.createElement('div')
  tab.className = 'tab'
  const select = document.createElement('button')
  const label = document.createElement('span')
  label.className = 'name'
  label.textContent = session.title
  select.title = session.title + ' · ' + session.host
  select.className = 'select-tab'
  select.append(icon(Monitor), label)
  const remove = document.createElement('button')
  remove.title = `Закрыть вкладку (${commandKey}W)`
  remove.className = 'close-tab'
  remove.setAttribute('aria-label', 'Закрыть вкладку ' + session.title)
  remove.append(icon(X))
  tab.append(select, remove)
  el('tabs').append(tab)
  const surface = document.createElement('div')
  surface.className = 'surface'
  el('surfaces').append(surface)
  const preferences = sessionDisplay(session.displayKey, defaults)
  let viewer: Viewer
  try {
    viewer = new Viewer(session, surface, preferences.display)
  } catch {
    surface.remove()
    tab.remove()
    bridge.close(session.id)
    notify('Не удалось создать экран сеанса. Проверьте поддержку WebGL 2.')
    return
  }
  const item: Tab = { tab, surface, viewer, session, ...preferences, clipboard: false, traffic: [] }
  tabs.push(item)
  viewer.onStats = (stats) => {
    item.stats = stats
    item.tab.dataset.state = stats.state
    if (active === item) render()
  }
  viewer.onAreaDone = () => {
    if (active === item && el('notice').textContent?.includes('Выделите область')) el('notice').hidden = true
  }
  viewer.onViewChange = (change) => {
    item.changeDisplay(change)
    if (active === item) renderDisplay()
  }
  select.onclick = () => activate(item)
  remove.onclick = () => close(item)
  if (session.automatic && active) {
    surface.hidden = true
    tab.dataset.state = 'connecting'
  } else activate(item, session.automatic)
}
const showConnections = createConnections(closeMenus)
for (const id of ['connections', 'ovirt-welcome', 'ovirt-settings']) el(id).onclick = showConnections
el('choose').onclick = () => bridge.open()
el('other').onclick = () => (active?.session.ovirt ? showConnections() : bridge.open())
el('cancel').onclick = () => close(active)
el('retry').onclick = retry
function retry() {
  if (!active) return
  active.traffic = []
  active.stats = undefined
  render()
  active.viewer.reconnect()
  active.viewer.activate(true)
  active.viewer.focus()
}
el('sound').onclick = () => {
  if (!active) return
  const muted = !active.stats?.muted
  active.changeDisplay({ muted })
  active.viewer.setMuted(muted)
  active.viewer.focus()
}
async function capture() {
  if (codexMain || !active?.stats?.width || active.stats.state !== 'connected') return
  try {
    if (await active.viewer.screenshot()) notify('Снимок экрана сохранён.', 2500)
  } catch {
    notify('Не удалось сохранить снимок экрана.')
  }
}
el('capture').onclick = capture
button('send-file').onclick = () => {
  if (!active || active.transfer || !active.stats?.fileTransfer) return
  closeMenus()
  bridge.sendFile(active.session.id)
}
button('cancel-file').onclick = () => {
  if (active?.transfer?.phase === 'sending') bridge.cancelFile(active.session.id, active.transfer.id)
}
bridge.onFileTransfer((sessionId, transfer) => {
  const tab = tabs.find((t) => t.session.id === sessionId)
  if (!tab || (tab.transfer && tab.transfer.id !== transfer.id)) return
  const { phase, name, message } = transfer
  if (phase === 'sending' || phase === 'cancelling') {
    tab.transfer = transfer
  } else {
    tab.transfer = undefined
    const target = '«' + tab.session.title + '»'
    if (phase === 'sent') notify('Файл «' + name + '» отправлен на ВМ ' + target + '.')
    else if (phase === 'cancelled') notify('Отправка файла «' + name + '» на ВМ ' + target + ' отменена.')
    else notify(target + ' · ' + (message || 'Не удалось отправить файл «' + name + '».'))
  }
  if (active === tab) renderFileTransfer()
})
function renderFileTransfer() {
  const s = active?.stats
  const transfer = active?.transfer
  const connected = s?.state === 'connected'
  button('send-file').disabled = !!transfer || !connected || !s?.fileTransfer
  button('send-file').classList.toggle('busy', !!transfer)
  title(
    'send-file',
    !connected
      ? 'Для отправки файла подключитесь к ВМ'
      : !s?.agent
        ? 'Для передачи файлов запустите spice-vdagent в гостевой системе'
        : !s.fileTransfer
          ? 'Передача файлов отключена для этой ВМ'
          : `Отправить файл с ${hostName} на ВМ «${active?.session.title}»`,
  )
  el('file-transfer').hidden = !transfer
  if (!transfer || !active) return
  const { name, phase, sent, total } = transfer
  const progress = el('file-transfer').querySelector('progress')!
  const fraction = total > 0 ? sent / total : 1
  text('file-name', name)
  el('file-name').title = name
  text('file-target', `${hostName} → ${active.session.title}`)
  button('cancel-file').disabled = phase === 'cancelling'
  progress.value = fraction
  text('file-percent', (Math.floor(fraction * 1000) / 10).toLocaleString('ru-RU') + ' %')
  text(
    'file-size',
    phase === 'cancelling'
      ? 'Отменяем отправку…'
      : sent === total
        ? 'Ждём подтверждения ВМ…'
        : bytes(sent) + ' из ' + bytes(total),
  )
}
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-keys]')) {
  b.onclick = () => {
    closeMenus()
    active?.viewer.focus()
    active?.viewer.shortcut(b.dataset.keys as Parameters<Viewer['shortcut']>[0])
  }
}

// Display defaults and live per-session preferences intentionally stay separate.
function displayTarget() {
  return editDefaults ? undefined : active
}
function setZoom(next: Zoom, target = displayTarget()) {
  if (target) {
    if (next === 'fit') target.viewer.resetView()
    else target.viewer.setZoom(next)
  } else {
    defaults.zoom = next
    savePreferences()
  }
  renderDisplay()
}
function scaleBy(factor: number, target = displayTarget()) {
  if (target) target.viewer.zoomBy(factor)
  else {
    const start = typeof defaults.zoom === 'number' ? defaults.zoom : 100
    setZoom(Math.min(400, Math.max(25, Math.round(start * factor))))
  }
}
const zoomButtons = document.querySelectorAll<HTMLButtonElement>('[data-zoom]')
for (const b of zoomButtons) {
  b.onclick = () => {
    const z = b.dataset.zoom!
    const toolbar = !!b.closest('nav')
    closeMenus()
    setZoom((Number(z) || z) as Zoom, toolbar ? active : displayTarget())
    if (toolbar) active?.viewer.focus()
  }
}
el('fit').onclick = () => {
  active?.viewer.resetView()
  active?.viewer.focus()
}
el('out').onclick = () => {
  active?.viewer.zoomBy(0.8)
  active?.viewer.focus()
}
el('in').onclick = () => {
  active?.viewer.zoomBy(1.25)
  active?.viewer.focus()
}
el('reset').onclick = () => setZoom('fit')
el('less').onclick = () => scaleBy(0.8)
el('more').onclick = () => scaleBy(1.25)
field('scale').oninput = () => setZoom(field('scale').valueAsNumber)
el('region').onclick = el('area-select').onclick = () => {
  active?.viewer.focus()
  active?.viewer.selectArea()
  notify('Выделите область мышью. Для отмены нажмите Esc.', 2500)
}
for (const key of ['automatic', 'retina'] as const) {
  field(key).onchange = () => {
    const target = displayTarget()
    const value = field(key).checked
    if (target) {
      target.changeDisplay({ [key]: value })
      if (key === 'automatic') target.viewer.setAutoResize(value)
      if (key === 'retina') target.viewer.setRetina(value)
    } else {
      defaults[key] = value
      savePreferences()
    }
    renderDisplay()
  }
}
filter.onchange = () => {
  const target = displayTarget()
  const value = filter.value as Filter
  if (target) {
    target.changeDisplay({ filter: value })
    target.viewer.setFilter(value)
  } else {
    defaults.filter = value
    savePreferences()
  }
  renderDisplay()
}
function resetPreset() {
  el('custom-size').hidden = true
}
function requestSize(w: number, h: number, custom = false) {
  if (!active?.stats?.agent || active.stats.state !== 'connected' || active.display.automatic || editDefaults)
    return
  if (custom) active.changeDisplay({ customSize: { width: w, height: h } })
  active.viewer.setResolution(w, h)
  resetPreset()
  renderDisplay()
  notify('Запрошено разрешение ' + w + ' × ' + h, 2200)
  active.viewer.focus()
}
preset.onchange = () => {
  if (preset.value === 'custom') {
    // Prefill only when editing. Never resize a guest to an old manual request.
    const size = active?.display.customSize
    field('width').value = size ? String(size.width) : field('width').defaultValue
    field('height').value = size ? String(size.height) : field('height').defaultValue
    el('custom-size').hidden = false
    field('width').select()
  } else if (preset.value) {
    const [w, h] = preset.value.split('x').map(Number)
    requestSize(w, h)
  } else resetPreset()
}
el('custom-size').onsubmit = (e) => {
  e.preventDefault()
  requestSize(field('width').valueAsNumber, field('height').valueAsNumber, true)
}
function renderDisplay() {
  const s = active?.stats
  activity.display(active, codexMain)
  const hasFrame = !codexMain && s?.state === 'connected' && !!s.width
  const percent = Math.round(s?.zoom || 100)
  text('zoom-value', percent + '%')
  for (const id of ['capture', 'fit', 'area-select', 'zoom']) button(id).disabled = !hasFrame
  button('out').disabled = !hasFrame || percent <= 25
  button('in').disabled = !hasFrame || percent >= 400
  for (const b of zoomButtons) {
    const zoom = (b.closest('nav') ? active : displayTarget())?.display.zoom ?? defaults.zoom
    b.setAttribute('aria-pressed', String(b.dataset.zoom === String(zoom)))
  }
  if (panel !== 'display') return
  const target = displayTarget()
  const display = target?.display ?? defaults
  const value = typeof display.zoom === 'number' ? display.zoom : target && hasFrame ? percent : null
  el('defaults').hidden = !!target
  field('scale').value = String(value ?? 100)
  text('scale-value', value === null ? 'Авто' : Math.round(value) + '%')
  button('more').disabled = (value ?? 100) >= 400
  button('less').disabled = (value ?? 100) <= 25
  button('region').disabled = !target || !hasFrame
  for (const key of ['automatic', 'retina'] as const) field(key).checked = display[key]
  filterList.set(display.filter)
  text(
    'filter-note',
    {
      sharp: 'Сглаживание с повышенной резкостью для текста и мелких деталей.',
      smooth: 'Плавное сглаживание при изменении масштаба.',
      pixel: 'Исходные пиксели без интерполяции.',
    }[display.filter],
  )
  el('retina-option').hidden = !display.automatic
  el('manual-size').hidden = !target || display.automatic
  const hasAgent = !!target?.stats?.agent && target.stats.state === 'connected'
  preset.disabled = !hasAgent
  el('agent-hint').hidden = hasAgent
  if (!hasAgent || display.automatic) resetPreset()
  if (el('custom-size').hidden) {
    if (hasAgent && s?.width) presetList.set(s.width + 'x' + s.height, dimensions(s))
    else presetList.set('', 'Выберите разрешение')
  }
}

function bytes(n: number) {
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return n.toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' ' + units[i]
}
function dimensions(s: Stats) {
  return s.width ? s.width + ' × ' + s.height : '—'
}
function metric(n: number | null, unit: string) {
  return n == null ? '—' : Math.round(n) + ' ' + unit
}

field('sync').onchange = () => {
  if (directTarget || !active?.session.clipboardAllowed || active.stats?.state !== 'connected') return
  active.clipboard = field('sync').checked
  active.viewer.setClipboard(active.clipboard)
  render()
}
function renderClipboard() {
  const s = active?.stats
  const allowed = !!active?.session.clipboardAllowed
  const connected = s?.state === 'connected'
  const synced = !directTarget && connected && allowed && !!active?.clipboard && s.agent
  el('clipboard-led').dataset.state = synced ? 'connected' : ''
  if (panel !== 'clipboard') return
  field('sync').disabled = !!directTarget || !connected || !allowed
  field('sync').checked = !!active?.clipboard && allowed
  text(
    'sync-info',
    directTarget
      ? `Для синхронизации с буфером ${hostName} нажмите «Отключить» в панели MCP. Поиск Buffer512 остановится.`
      : !connected
        ? 'Для синхронизации подключитесь к виртуальной машине.'
        : !allowed
          ? 'Передача текста запрещена в файле .vv.'
          : !s.agent
            ? 'Ожидание SPICE vdagent в гостевой системе.'
            : synced
              ? 'Синхронизация текста включена'
              : 'Синхронизация текста выключена',
  )
  el('sync-info').classList.toggle('ready', synced)
  text('rx', s ? bytes(s.received) : '—')
  text('tx', s ? bytes(s.sent) : '—')
  el('traffic').hidden = !connected || !allowed
  if (connected && active) {
    text('rate', bytes(s.rate) + '/с')
    const data = active.traffic
    const peak = Math.max(1, ...data)
    const points = data.map((v, i) => [((30 - data.length + i) * 300) / 29, 86 - (82 * v) / peak])
    const path = points.length > 1 ? 'M' + points.join('L') : ''
    el('trace').setAttribute('d', path)
    el('area').setAttribute('d', path ? path + 'L300 88 L' + points[0][0] + ' 88Z' : '')
  }
}
window.setInterval(() => {
  activity.sample(tabs)
  for (const t of tabs) {
    if (t.stats?.state !== 'connected') continue
    t.traffic.push(t.stats.rate)
    if (t.traffic.length > 30) t.traffic.shift()
  }
  if (panel === 'clipboard') renderClipboard()
}, 1000)

function render() {
  const s = active?.stats
  codex.guestChanged()
  const state = s?.state ?? (active ? 'connecting' : '')
  const connected = state === 'connected'
  el('welcome').hidden = codexMain || !!active
  el('connection').hidden = codexMain || !active || (connected && !!s?.width)
  if (codexMain) {
    const back = button('codex-back-to-vm')
    text('codex-back-label', active ? 'К экрану ВМ' : 'К подключению')
    back.title = active ? 'Вернуться к ' + active.session.title : 'Вернуться к выбору файла .vv'
  }
  if (active && !el('connection').hidden) {
    const connecting = state === 'connecting' || connected
    const failed = state === 'error'
    const stateIcon = el('state-icon')
    const iconClass = connecting ? 'connecting' : state
    if (stateIcon.className !== iconClass) {
      stateIcon.className = iconClass
      stateIcon.replaceChildren(icon(connecting ? LoaderCircle : failed ? TriangleAlert : Unplug))
    }
    text(
      'state-title',
      connected
        ? 'Ожидание изображения…'
        : connecting
          ? 'Подключение…'
          : failed
            ? 'Не удалось подключиться'
            : 'Соединение закрыто',
    )
    text('state-detail', connected ? active.session.title : s?.message || active.session.title)
    text('other', active.session.ovirt ? 'Подключения' : 'Другой файл .vv')
    button('retry').hidden = button('other').hidden = connecting
    button('cancel').hidden = !connecting
  }
  if (connected && pendingClipboardPanel && !immersive && !codexMain) {
    pendingClipboardPanel = false
    if (!panel) {
      showPanel('clipboard')
      return
    }
  }
  button('keys').disabled = codexMain || !connected
  renderFileTransfer()
  button('stats').disabled = !active && panel !== 'stats'
  button('sound').disabled = !connected || !s?.audio
  const muted = !!s?.muted
  if (el('sound').dataset.muted !== String(muted)) {
    el('sound').replaceChildren(icon(muted ? VolumeX : Volume2))
    el('sound').dataset.muted = String(muted)
  }
  title('sound', button('sound').disabled ? 'Звук недоступен' : muted ? 'Включить звук' : 'Выключить звук')
  el('spice-led').dataset.state = state
  const status = !active
    ? 'Нет подключения'
    : state === 'error'
      ? 'Ошибка подключения'
      : state === 'disconnected'
        ? 'Соединение закрыто'
        : connected
          ? 'Подключено'
          : 'Подключение…'
  text('session-state', status)
  el('session-state').hidden = connected && !!s?.width
  el('brief').hidden = !el('session-state').hidden
  if (s && connected) {
    text('brief-size', dimensions(s))
    text('brief-fps', metric(s.fps, 'FPS'))
    el('brief-rtt').hidden = s.rtt == null
    if (s.rtt != null) text('brief-rtt', 'RTT ' + metric(s.rtt, 'мс'))
  }
  if (panel === 'stats') {
    text('resolution', s ? dimensions(s) : '—')
    text('fps', connected && s ? metric(s.fps, 'FPS') : '—')
    text('rtt', connected && s ? metric(s.rtt, 'мс') : '—')
    text('cpu', connected && s ? metric(s.cpu, '%') : '—')
    text('memory', connected && s ? metric(s.memory, 'МБ') : '—')
    text('agent', connected ? (s?.agent ? 'Подключён' : 'Недоступен') : '—')
  }
  renderDisplay()
  renderClipboard()
  buffer.setActive(active?.session, s?.state === 'connected', !!s?.agent)
}

const toolbarToggle = button('auto-hide-toolbar')
let hideControls = 0
function cancelHide() {
  window.clearTimeout(hideControls)
  hideControls = 0
}
function syncToolbar() {
  const viewingVm = !!active && !toolPage && !codexMain
  toolbarToggle.hidden = !viewingVm
  const enabled = viewingVm && immersive && autoHideToolbar
  document.body.classList.toggle('auto-hide-toolbar', enabled)
  if (!enabled) {
    cancelHide()
    document.body.classList.remove('reveal')
  }
}
function renderToolbarToggle() {
  pressed('auto-hide-toolbar', autoHideToolbar)
  toolbarToggle.title = autoHideToolbar
    ? 'Закрепить верхнюю панель в полноэкранном режиме'
    : 'Автоматически скрывать верхнюю панель в полноэкранном режиме'
  toolbarToggle.replaceChildren(icon(autoHideToolbar ? PanelTopOpen : PanelTopClose), 'Автоскрытие')
}
renderToolbarToggle()
toolbarToggle.onclick = () => {
  autoHideToolbar = !autoHideToolbar
  renderToolbarToggle()
  syncToolbar()
  if (immersive && autoHideToolbar) {
    document.body.classList.add('reveal')
    scheduleHide()
  }
  savePreferences()
  active?.viewer.focus()
}
function scheduleHide() {
  cancelHide()
  hideControls = window.setTimeout(() => {
    hideControls = 0
    if (!document.querySelector('header:hover, body > nav:hover, .menu:not([hidden])'))
      document.body.classList.remove('reveal')
  }, 650)
}
document.addEventListener('pointermove', (e) => {
  if (!document.body.classList.contains('auto-hide-toolbar')) return
  if (e.clientY <= 5 && !e.buttons) {
    cancelHide()
    document.body.classList.add('reveal')
  } else if (document.body.classList.contains('reveal')) {
    if (e.clientY < 99) cancelHide()
    else if (!hideControls) scheduleHide()
  }
})
bridge.onFullscreen((on, restored) => {
  if (immersive === on) return
  immersive = on
  document.body.classList.toggle('fullscreen', on)
  closeMenus()
  syncToolbar()
  if (on) {
    restorePanel = panel
    restoreDefaults = editDefaults
    if (!restored && !toolPage && !codexMain && panel !== 'codex') showPanel(undefined, false, false)
    title('fullscreen', `Выйти из полноэкранного режима (${fullscreenKey})`)
    button('fullscreen').replaceChildren(icon(Minimize), 'Выйти')
    const hint = autoHideToolbar && !toolbarToggle.hidden ? ' Для показа панели подведите курсор к верхнему краю.' : ''
    notify(`Выход из полноэкранного режима — Esc или ${fullscreenKey}.${hint}`, 4200)
  } else {
    el('notice').hidden = true
    title('fullscreen', `На весь экран (${fullscreenKey})`)
    button('fullscreen').replaceChildren(icon(Maximize))
    if (!codexMain && panel !== 'codex' && restorePanel !== 'codex')
      showPanel(active || restorePanel !== 'stats' ? restorePanel : undefined, restoreDefaults)
  }
  if (!toolPage && !codexMain && panel !== 'codex') active?.viewer.focus()
})
button('fullscreen').onclick = () => bridge.fullscreen()
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) el('drop').hidden = false
})
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) el('drop').hidden = true
})
window.addEventListener(
  'drop',
  () => {
    el('drop').hidden = true
  },
  true,
)

bridge.onOpen(open)
bridge.onInboxOpen((id, uid) => {
  showPage('mail')
  mail.openFolder(id, uid)
})
bridge.onSessionPolicy((id, allowed) => {
  const tab = tabs.find((item) => item.session.id === id)
  if (!tab) return
  tab.session.clipboardAllowed = allowed
  if (!allowed) tab.clipboard = false
  if (tab === active) render()
})
bridge.onError((message) => notify(message))
bridge.onAction((action) => {
  const modal =
    document.activeElement?.closest<HTMLDialogElement>('dialog[open]') ??
    Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1)
  if (modal) {
    if (action === 'close') modal.close()
    return
  }
  if (toolPage === 'terminal' && (action === 'next' || action === 'prev')) return terminal.cycle(action === 'next' ? 1 : -1)
  if (toolPage && ['close', 'next', 'prev'].includes(action)) return showPage()
  if (toolPage && (action.startsWith('zoom-') || action === 'screenshot')) {
    if (toolPage === 'terminal' && action !== 'screenshot') terminal.zoom(action)
    return
  }
  switch (action) {
    case 'tftp':
    case 'validator':
    case 'mail':
    case 'elphgram':
    case 'notes':
    case 'terminal':
      showPage(toolPage === action ? undefined : action)
      break
    case 'connections':
      showConnections()
      break
    case 'codex':
      togglePanel('codex')
      break
    case 'mcp':
      togglePanel('mcp')
      break
    case 'clipboard':
      togglePanel('clipboard')
      break
    case 'settings':
      togglePanel('settings')
      break
    case 'close':
      if (codexMain) returnToViewer()
      else if (active) close(active)
      else bridge.closeWindow()
      break
    case 'next':
      cycle(1)
      break
    case 'prev':
      cycle(-1)
      break
    case 'screenshot':
      void capture()
      break
    case 'zoom-in':
      if (!codexMain) active?.viewer.zoomBy(1.25)
      break
    case 'zoom-out':
      if (!codexMain) active?.viewer.zoomBy(0.8)
      break
    case 'zoom-fit':
      if (!codexMain) active?.viewer.resetView()
      break
  }
})
function restoreLayout() {
  let saved: string | null = null
  try {
    if (location.search !== '?smoke') saved = localStorage.getItem('panelLayout')
  } catch {
    /* Use default layout. */
  }
  const layout = readLayout(saved)
  vmOnly = layout.vmOnly
  previousPanel = layout.previousPanel
  previousDefaults = layout.previousDefaults
  if (layout.codexMain) moveCodex(true)
  showPanel(layout.panel, layout.editDefaults, false)
  if (layout.panel || layout.codexMain || layout.vmOnly) pendingClipboardPanel = false
}
restoreLayout()
bridge.ready()
if (location.search !== '?smoke') {
  void terminal.restore().then(bridge.terminalRestored, () => bridge.terminalRestored('warning'))
}
