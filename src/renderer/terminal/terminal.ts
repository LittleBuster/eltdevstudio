import {
  createElement as icon, Bluetooth, Cable, ChevronDown, Columns2, Eraser, Maximize, Minimize,
  Plug, Plus, Square, Terminal as TerminalIcon, Type, Unplug, Usb,
} from 'lucide'
import { maxSerialPorts, serialDeviceKey, type SerialDevice, type SerialEvent, type SerialOptions } from '../../serial/api.ts'
import type { StartupResult } from '../../app/startup.ts'
import { bridge } from '../vm/viewer.ts'
import { listbox } from '../shell/listbox.ts'
import { node } from '../codex/codex-content.ts'
import { commandKey, fullscreenKey, isMac, shiftCommandKey } from '../shell/platform.ts'
import { request, SerialPane, standard, validRate } from './serial-pane.ts'

export const terminalIcons = { Cable, Columns2, Eraser, Plug, Square, Terminal: TerminalIcon, Type }
const el = (name: string) => document.getElementById('terminal-' + name)!
const button = (name: string) => el(name) as HTMLButtonElement
const field = (name: string) => el(name) as HTMLInputElement
const rates = [300, 600, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400,
  460800, 500000, 576000, 921600, 1000000, 1500000, 2000000, 3000000, 4000000]
const storageKey = 'serialTerminal'
const defaultSize = 14
const layouts = [1, 2, 4] as const
type Layout = typeof layouts[number]

function preferences(): Record<string, unknown> {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (saved && typeof saved === 'object') return saved
  } catch { /* The terminal also works without persistent storage. */ }
  return {}
}

export function createTerminalPage(bytes: (n: number) => string, closeMenus: () => void) {
  const page = el('page')
  const tab = document.getElementById('terminal')!
  const config = el('config')
  const screen = el('screen')
  const baud = field('baud')
  const echo = field('echo')
  const query = field('query')
  const filter = field('filter')
  const saved = preferences()
  const menus: ReturnType<typeof listbox>[] = []
  const tabs: SerialPane[] = []
  let active: SerialPane
  let layout: Layout = saved.layout === 2 || saved.layout === 4 ? saved.layout : 1
  let slots: SerialPane[] = []
  let ports: SerialDevice[] = []
  let fontSize = typeof saved.fontSize === 'number' && Number.isInteger(saved.fontSize) &&
    saved.fontSize >= 10 && saved.fontSize <= 28 ? saved.fontSize : defaultSize
  let timer: number | undefined
  let scanning = false
  let restored = false
  let counterFrame = 0

  function setting(key: string, label: string, options: Record<string, string>) {
    const id = 'terminal-' + key
    const row = node('div', 'term-field')
    const title = node('label', '', label)
    title.htmlFor = id
    const dropdown = node('div', 'dropdown')
    const select = node('button')
    select.id = id
    select.setAttribute('role', 'combobox')
    select.setAttribute('aria-expanded', 'false')
    select.setAttribute('aria-controls', id + '-menu')
    select.append(node('span'), icon(ChevronDown))
    const menu = node('div', 'menu')
    menu.id = id + '-menu'
    menu.hidden = true
    menu.setAttribute('role', 'listbox')
    menu.setAttribute('aria-label', label)
    dropdown.style.setProperty('--anchor', '--' + id)
    for (const [value, name] of Object.entries(options)) {
      const option = node('div', '', name)
      option.dataset.value = value
      option.setAttribute('role', 'option')
      menu.append(option)
    }
    dropdown.append(select, menu)
    row.append(title, dropdown)
    el('fields').append(row)
    const control = listbox(select, closeMenus)
    menus.push(control)
    select.onchange = change
    return control
  }

  const data = setting('dataBits', 'Биты данных', { 5: '5', 6: '6', 7: '7', 8: '8' })
  const parity = setting('parity', 'Чётность', { none: 'Нет', even: 'Чётная', odd: 'Нечётная' })
  const stop = setting('stopBits', 'Стоп-биты', { 1: '1', 2: '2' })
  const flow = setting('flow', 'Контроль потока', { none: 'Нет', hardware: 'RTS/CTS', software: 'XON/XOFF' })
  const ending = setting('ending', 'Клавиша Enter', { CR: 'CR', LF: 'LF', 'CR+LF': 'CR+LF' })

  function numbers(key: string, values: number[]) {
    for (const value of values) {
      const option = node('div', '', String(value))
      option.setAttribute('role', 'option')
      option.dataset.value = String(value)
      el(key + '-menu').append(option)
    }
    const control = listbox(button(key), closeMenus)
    menus.push(control)
    return control
  }
  const presets = numbers('presets', rates)
  const font = numbers('font', Array.from({ length: 19 }, (_, i) => i + 10))
  font.set(String(fontSize))
  function setFont(size: number) {
    fontSize = Math.min(28, Math.max(10, size))
    font.set(String(fontSize))
    for (const pane of tabs) if (pane.term) pane.term.options.fontSize = fontSize
    resize()
    save()
    focus()
  }
  button('font').onchange = () => setFont(Number(button('font').value))
  baud.oninput = change
  baud.onkeydown = (e) => {
    if (e.key === 'Enter') button('toggle').click()
    if (e.key === 'ArrowDown') button('presets').click()
  }
  button('presets').onchange = () => {
    baud.value = button('presets').value
    change()
  }
  echo.onchange = change
  el('error').querySelector('button')!.onclick = () => {
    active.error = ''
    controls()
  }

  function save() {
    if (!restored) return
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        layout, fontSize, collapsed: config.hidden, active: tabs.indexOf(active),
        slots: slots.map((pane) => tabs.indexOf(pane)),
        tabs: tabs.map(({ options, ending, echo, resume }) => ({ ...options, ending, echo, resume })),
      }))
    } catch { /* Keep the current in-memory settings. */ }
  }
  function change() {
    if (!active.locked) active.resume = undefined
    active.rate = baud.value
    if (validRate(baud.value)) active.options.baudRate = Number(baud.value)
    active.options.dataBits = Number(button('dataBits').value) as SerialOptions['dataBits']
    active.options.stopBits = Number(button('stopBits').value) as SerialOptions['stopBits']
    active.options.parity = button('parity').value as SerialOptions['parity']
    active.options.flow = button('flow').value as SerialOptions['flow']
    active.ending = button('ending').value as SerialPane['ending']
    active.echo = echo.checked
    active.error = ''
    save()
    controls()
  }
  function loadFields() {
    const options = active.options
    baud.value = active.rate
    data.set(String(options.dataBits))
    stop.set(String(options.stopBits))
    parity.set(options.parity)
    flow.set(options.flow)
    ending.set(active.ending)
    echo.checked = active.echo
  }

  function occupied(path: string) {
    return tabs.find((pane) => pane !== active && pane.locked && serialDeviceKey(pane.path) === serialDeviceKey(path))
  }

  function controls() {
    const { connected, locked, busy, path, term } = active
    const available = ports.some((port) => port.path === path)
    const portRows = el('ports').querySelectorAll('button')
    const shown = Array.from(portRows).some((row) => row.dataset.path === path)
    for (const input of [baud, ...['presets', 'dataBits', 'parity', 'stopBits', 'flow'].map(button)]) input.disabled = locked
    baud.setAttribute('aria-invalid', String(!validRate(baud.value)))
    baud.title = validRate(baud.value) ? 'Введите скорость или выберите из списка' : 'Введите целое число от 1 до 4 000 000'
    presets.set(baud.value)
    const toggle = button('toggle')
    const taken = occupied(path)
    toggle.disabled = busy || (!connected && (!shown || !validRate(baud.value) || !!taken))
    toggle.replaceChildren(icon(connected ? Unplug : Plug),
      node('span', '', busy ? (connected ? 'Отключение…' : 'Подключение…') :
        connected ? 'Отключить' : taken ? 'Порт занят в другой вкладке' : 'Подключить'))
    button('break').disabled = !connected || busy || active.breaking
    button('search').disabled = button('clear').disabled = !term
    page.classList.toggle('term-online', connected)
    el('error').querySelector('span')!.textContent = active.error
    el('error').hidden = !active.error
    const online = tabs.filter((pane) => pane.connected)
    el('indicator').hidden = !online.length
    tab.title = online.length ? online.map((pane) => pane.path + ' · ' + pane.rate + ' бод').join('\n') :
      'Последовательный терминал (' + shiftCommandKey + 'U)'
    el('status').textContent = connected ? 'Подключено' : busy ? 'Подключение…' : 'Нет подключения'
    el('path').textContent = available || connected ? path : path ? path + ' · недоступен' : 'Порт не выбран'
    el('path').title = el('path').textContent!
    el('format').textContent = [validRate(baud.value) ? baud.value + ' бод' : '—', standard(active.options),
      active.options.flow === 'none' ? '' : button('flow').textContent, active.ending].filter(Boolean).join(' · ')
    for (const row of portRows) {
      const other = occupied(row.dataset.path!)
      row.disabled = locked || !!other
      row.classList.toggle('in-use', !!other)
      row.setAttribute('aria-pressed', String(row.dataset.path === path))
    }
    tabs.forEach((pane, index) => pane.render(index, pane === active, slots.indexOf(pane)))
    button('add').disabled = tabs.length >= maxSerialPorts
    el('welcome').hidden = !!term || layout !== 1
    for (const n of layouts) button('layout-' + n).setAttribute('aria-pressed', String(layout === n))
    screen.dataset.layout = String(layout)
    emptySlot.hidden = slots.length === layout
    counters()
  }

  function devices() {
    const term = filter.value.trim().toLowerCase()
    const rows = document.createDocumentFragment()
    for (const port of ports) {
      const { path, manufacturer, vendorId, productId, serialNumber } = port
      const ids = [vendorId, productId].filter(Boolean).join(':')
      const bluetooth = /bluetooth/i.test(path)
      const usb = !!vendorId || /usb|acm/i.test(path)
      const detail = [manufacturer, ids].filter(Boolean).join(' · ') ||
        (bluetooth ? 'Bluetooth' : usb ? 'USB' : 'Последовательный порт')
      const row = node('button')
      row.dataset.path = path
      row.title = [path, detail, serialNumber].filter(Boolean).join('\n')
      if (!row.title.toLowerCase().includes(term)) continue
      const text = node('span')
      text.append(node('strong', '', path), node('small', '', detail))
      row.append(icon(bluetooth ? Bluetooth : usb ? Usb : Cable), text)
      row.onclick = () => {
        active.options.path = path
        change()
      }
      row.ondblclick = () => button('toggle').click()
      rows.append(row)
    }
    el('count').textContent = String(ports.length)
    el('no-ports').hidden = !!rows.childElementCount
    el('no-ports').textContent = ports.length ? 'Совпадений нет' : 'Порты не найдены. Подключите устройство по USB.'
    el('ports').replaceChildren(rows)
    controls()
  }
  filter.oninput = devices

  function suggestPort(pane: SerialPane) {
    if (pane.path || pane.locked) return
    const port = ports.find((port) => (port.vendorId || /usb|acm/i.test(port.path) || ports.length === 1) &&
      !tabs.some((other) => serialDeviceKey(other.path) === serialDeviceKey(port.path)))
    if (port) pane.options.path = port.path
  }

  async function scan(manual = false) {
    if (scanning) return
    scanning = true
    const refresh = button('refresh')
    refresh.disabled = true
    if (manual) {
      refresh.classList.add('scanning')
      active.error = ''
    }
    const result = await request({ type: 'list' })
    refresh.classList.remove('scanning')
    refresh.disabled = scanning = false
    if (result.error) {
      active.error = result.error
      return controls()
    }
    const next = result.ports ?? []
    if (!manual && JSON.stringify(next) === JSON.stringify(ports)) return
    ports = next
    tabs.forEach(suggestPort)
    devices()
  }
  button('refresh').onclick = () => void scan(true)

  function setConfig(show: boolean) {
    config.hidden = !show
    button('settings').setAttribute('aria-expanded', String(show))
    button('reveal').hidden = show
    save()
    focus()
  }
  button('settings').onclick = () => setConfig(config.hidden)
  button('reveal').onclick = () => setConfig(true)
  function resize() {
    if (page.hidden) return
    for (const pane of slots) pane.resize()
    el('size').textContent = active.term ? active.term.cols + ' × ' + active.term.rows : ''
  }
  const observer = new ResizeObserver(resize)
  observer.observe(screen)
  function focus() {
    if (page.hidden || document.querySelector('dialog[open]')) return
    if (!el('find').hidden) query.focus()
    else if (active.connected) active.term?.focus()
    else if (!config.hidden) filter.focus({ preventScroll: true })
    else button('settings').focus()
  }

  const searchOptions = { decorations: {
    matchBackground: '#324553', matchOverviewRuler: '#61cafa',
    activeMatchBackground: '#17705e', activeMatchColorOverviewRuler: '#58efbd',
  } }
  function find(previous = false, incremental = false) {
    if (!query.value) {
      el('matches').textContent = ''
      return active.search?.clearDecorations()
    }
    if (previous) active.search?.findPrevious(query.value, searchOptions)
    else active.search?.findNext(query.value, { ...searchOptions, incremental })
  }
  function showSearch(on: boolean) {
    el('find').hidden = !on
    button('search').setAttribute('aria-expanded', String(on))
    if (on) {
      query.select()
      find(false, true)
    } else active.search?.clearDecorations()
    focus()
  }
  button('search').title = 'Найти в терминале (' + commandKey + 'F)'
  button('search').onclick = () => showSearch(el('find').hidden)
  button('prev').onclick = () => find(true)
  button('next').onclick = () => find()
  button('dismiss').onclick = () => showSearch(false)
  query.oninput = () => find(false, true)
  page.addEventListener('keydown', (event) => {
    if (active.term && (isMac ? event.metaKey : event.ctrlKey) && event.code === 'KeyF') {
      event.preventDefault()
      showSearch(true)
    } else if (event.key === 'Escape' && !el('find').hidden) {
      event.preventDefault()
      showSearch(false)
    } else if (event.target === query && event.key === 'Enter') {
      event.preventDefault()
      find(event.shiftKey)
    }
  }, true)
  button('clear').onclick = () => {
    active.term?.reset()
    active.search?.clearDecorations()
    focus()
  }
  function fullscreen(on: boolean) {
    const full = button('fullscreen')
    full.title = (on ? 'Выйти из полноэкранного режима' : 'На весь экран') + ' (' + fullscreenKey + ')'
    full.setAttribute('aria-label', full.title)
    full.replaceChildren(icon(on ? Minimize : Maximize))
  }
  fullscreen(false)
  bridge.onFullscreen(fullscreen)
  button('fullscreen').onclick = () => bridge.fullscreen()

  function counters() {
    if (counterFrame || page.hidden) return
    counterFrame = requestAnimationFrame(() => {
      counterFrame = 0
      el('rx').textContent = bytes(active.rx)
      el('tx').textContent = bytes(active.tx)
    })
  }
  button('break').onclick = async () => {
    const pane = active
    await pane.sendBreak()
    if (active === pane) focus()
  }

  // Serial data can arrive before IPC resolves open(). Buffer only unknown
  // sessions during that interval, leaving existing ports fully interactive.
  const early = new Map<number, SerialEvent[]>()
  let opening = 0
  bridge.onSerial((event) => {
    const pane = tabs.find((p) => p.id === event.id)
    if (pane) {
      pane.receive(event)
      if (event.type === 'closed') {
        save()
        if (!page.hidden) void scan()
      }
    } else if (opening) {
      const events = early.get(event.id) ?? []
      events.push(event)
      early.set(event.id, events)
    }
  })

  async function connect(pane: SerialPane, resume?: string) {
    if (pane.locked || !validRate(pane.rate) || !pane.path) return
    pane.busy = true
    pane.error = ''
    opening++
    controls()
    try {
      const result = await request({ type: 'open', options: pane.options, ...(resume && { resume }) })
      if (result.id === undefined) {
        pane.error = result.error || 'Не удалось открыть порт.'
        if (!page.hidden) void scan()
        return
      }
      if (pane === active) showSearch(false)
      pane.start(result.id, fontSize)
      pane.resume = result.identity
      pane.search?.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (pane === active) el('matches').textContent = !query.value ? '' :
          resultCount ? (resultIndex + 1) + ' / ' + resultCount : 'Нет'
      })
      for (const event of early.get(result.id) ?? []) pane.receive(event)
      early.delete(result.id)
      save()
    } finally {
      opening--
      if (!opening) early.clear()
      pane.busy = false
      controls()
      resize()
      if (pane === active) focus()
    }
  }

  async function disconnect(pane: SerialPane) {
    if (pane.id === undefined || pane.busy) return
    pane.busy = true
    pane.error = ''
    controls()
    // Persist the user's intent even if Studio quits while the driver is closing.
    const resume = pane.resume
    pane.resume = undefined
    save()
    const result = await request({ type: 'close', id: pane.id })
    pane.busy = false
    if (result.error) {
      pane.error = result.error
      if (pane.connected) pane.resume = resume
      controls()
      save()
    } else pane.disconnected()
  }
  button('toggle').onclick = () => active.connected ? disconnect(active) : connect(active)

  // Keep the tab strip independent of the grid. A hidden tab replaces only
  // the selected cell. Clicking a visible cell changes focus without moving it.
  function activate(pane: SerialPane) {
    if (pane !== active && !el('find').hidden) showSearch(false)
    if (!slots.includes(pane)) {
      if (slots.length < layout) slots.push(pane)
      else slots[Math.max(0, slots.indexOf(active))] = pane
    }
    active = pane
    loadFields()
    if (filter.value) {
      filter.value = ''
      devices()
    } else controls()
    resize()
    active.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    save()
    focus()
  }

  function createPane(settings: Record<string, unknown> = {}) {
    const pane = new SerialPane(settings, controls, counters)
    tabs.push(pane)
    suggestPort(pane)
    pane.select.onclick = () => activate(pane)
    pane.close.onclick = () => void remove(pane)
    const select = () => {
      if (pane !== active) activate(pane)
    }
    pane.pane.onpointerdown = select
    pane.pane.addEventListener('focusin', select)
    pane.pane.onclick = () => {
      if (pane !== active) activate(pane)
      else if (pane.connected) pane.term?.focus()
    }
    pane.empty.onclick = () => {
      if (pane !== active) activate(pane)
      setConfig(true)
    }
    el('tabs').append(pane.tab)
    screen.append(pane.pane)
    observer.observe(pane.caption)
    return pane
  }
  function add() {
    if (tabs.length >= maxSerialPorts) return
    activate(createPane())
    if (config.hidden) setConfig(true)
  }
  button('add').onclick = add
  const emptySlot = node('button', 'term-new', 'Новый терминал')
  emptySlot.prepend(icon(Plus))
  emptySlot.onclick = add
  screen.append(emptySlot)

  async function remove(pane: SerialPane) {
    if (pane.busy) return
    if (pane.connected) await disconnect(pane)
    if (pane.connected || !tabs.includes(pane)) return
    if (pane === active && !el('find').hidden) showSearch(false)
    const index = tabs.indexOf(pane)
    tabs.splice(index, 1)
    observer.unobserve(pane.caption)
    pane.dispose()
    if (!tabs.length) createPane()
    const slot = slots.indexOf(pane)
    const replacement = tabs.find((p) => !slots.includes(p))
    if (slot >= 0) slots.splice(slot, 1, ...(replacement ? [replacement] : []))
    if (tabs.length <= 2 && layout > tabs.length) layout = tabs.length === 2 ? 2 : 1
    activate(pane === active ? slots[slot] ?? slots.at(-1) ?? tabs[0] : active)
  }

  function split(count: Layout) {
    layout = count
    while (tabs.length < count) createPane()
    slots = tabs.filter((pane) => slots.includes(pane) || pane === active)
    if (slots.length > count) slots = [active]
    for (const pane of tabs) {
      if (slots.length === count) break
      if (!slots.includes(pane)) slots.push(pane)
    }
    slots.sort((a, b) => tabs.indexOf(a) - tabs.indexOf(b))
    activate(active)
  }
  for (const count of layouts) button('layout-' + count).onclick = () => split(count)

  if (Array.isArray(saved.tabs)) {
    for (const entry of saved.tabs.slice(0, maxSerialPorts)) {
      if (entry && typeof entry === 'object') createPane(entry)
    }
  }
  if (!tabs.length) createPane()
  active = tabs[Number(saved.active)] ?? tabs[0]
  if (Array.isArray(saved.slots)) {
    for (const index of saved.slots.slice(0, layout)) {
      if (Number.isInteger(index) && tabs[index] && !slots.includes(tabs[index])) slots.push(tabs[index])
    }
  }
  if (!slots.includes(active) || slots.length < Math.min(tabs.length, layout) || layout > tabs.length + 1) split(layout)
  else activate(active)
  setConfig(saved.collapsed !== true)
  restored = true
  devices()
  return {
    async restore(): Promise<StartupResult> {
      // Only a successful open saves a device identity. Suggested and legacy
      // tabs can contain valid paths even though the user never opened them.
      const pending = tabs.filter(pane => pane.resume)
      if (!pending.length) return 'skipped'
      await Promise.all(pending.map(pane => connect(pane, pane.resume)))
      return pending.every(pane => pane.connected) ? 'done' : 'warning'
    },
    focus,
    closeMenu: () => menus.forEach((menu) => menu.close()),
    cycle(direction: number) {
      activate(tabs[(tabs.indexOf(active) + direction + tabs.length) % tabs.length])
    },
    zoom(action: string) {
      setFont(action === 'zoom-fit' ? defaultSize : fontSize + (action === 'zoom-in' ? 1 : -1))
    },
    show(on: boolean) {
      page.hidden = !on
      window.clearInterval(timer)
      if (!on) return active.term?.blur()
      resize()
      counters()
      active.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      void scan()
      timer = window.setInterval(() => void scan(), 2500)
    },
  }
}
