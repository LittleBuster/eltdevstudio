import { ArrowRight, Bell, LockKeyhole, LogOut, MessagesSquare, Palette } from 'lucide'
import { bridge } from '../vm/viewer.ts'
import { defaults, parseSettings, serverOrigin, type Settings } from '../../elphgram/shared/settings.ts'
import type { ElphgramCommand, ElphgramState } from '../../elphgram/api.ts'

export const elphgramIcons = { ArrowRight, Bell, LockKeyhole, LogOut, MessagesSquare, Palette }

export function createElphgramPage(open: () => void) {
  const el = (id: string) => document.getElementById('elphgram-' + id)!
  const input = (id: string) => el(id) as HTMLInputElement
  const select = (id: string) => el(id) as HTMLSelectElement
  const page = el('page')
  const view = el('view')
  const server = input('server')
  const config = el('config') as HTMLFormElement
  const connect = el('connect') as HTMLButtonElement
  const tab = document.getElementById('elphgram')!
  const title = tab.title
  let state: ElphgramState = { status: 'idle', settings: defaults, chat: false, unread: 0 }
  let editing = false
  let pending = false

  // Native child views are above the DOM, including the dialog top layer.
  // Hide the guest without navigating away, so Nova retains the current draft.
  function syncViewport() {
    if (page.hidden || view.hidden || document.querySelector('dialog[open]')) {
      bridge.elphgramViewport(null)
      return
    }
    const rect = view.getBoundingClientRect()
    bridge.elphgramViewport({
      x: Math.round(rect.left), y: Math.round(rect.top),
      width: Math.round(rect.width), height: Math.round(rect.height),
    })
  }
  new ResizeObserver(syncViewport).observe(view)
  const modals = new MutationObserver(syncViewport)
  modals.observe(document.body, { subtree: true, attributeFilter: ['open'] })

  function error(message = '') {
    el('error').hidden = !message
    el('error').textContent = message
  }
  function controls() {
    const current = state.settings.server && serverOrigin(server.value) === state.settings.server
    connect.querySelector('span')!.textContent = current
      ? state.status === 'ready' ? 'Сохранить' : 'Повторить'
      : 'Подключиться'
    for (const id of ['compact', 'labels', 'pattern']) input(id).disabled = !input('enabled').checked
    select('font').disabled = !input('enabled').checked
    for (const id of ['sound', 'foreground', 'meetings']) input(id).disabled = !input('alerts').checked
    select('preview').disabled = !input('alerts').checked
  }
  function fill(settings: Settings) {
    server.value = settings.server
    select('theme').value = settings.theme
    select('font').value = String(settings.layout.font)
    for (const id of ['enabled', 'compact', 'labels', 'pattern'] as const) input(id).checked = settings.layout[id]
    input('alerts').checked = settings.notifications.enabled
    select('preview').value = String(settings.notifications.preview)
    for (const id of ['sound', 'foreground', 'meetings'] as const) input(id).checked = settings.notifications[id]
    controls()
  }
  function values() {
    return parseSettings({
      server: server.value, theme: select('theme').value,
      layout: {
        enabled: input('enabled').checked, compact: input('compact').checked,
        labels: input('labels').checked, pattern: input('pattern').checked, font: Number(select('font').value),
      },
      notifications: {
        enabled: input('alerts').checked, sound: input('sound').checked, foreground: input('foreground').checked,
        meetings: input('meetings').checked, preview: Number(select('preview').value),
      },
    })
  }
  function render() {
    const ready = state.status === 'ready'
    const loading = state.status === 'loading'
    const configured = !!state.settings.server
    const badge = state.unread === 100 ? '99+' : String(state.unread || '')
    el('badge').textContent = badge
    el('badge').hidden = !badge
    tab.title = badge ? title + (badge === '•' ? ' · Новые сообщения' : ' · Непрочитанных ' + badge) : title
    el('address').textContent = state.settings.server
    el('address').title = state.settings.server
    el('status').dataset.state = state.status
    el('status').textContent = {
      idle: 'Нет подключения', ready: state.chat ? 'Чаты' : 'Вход', loading: 'Подключение', error: 'Ошибка подключения',
    }[state.status]
    el('settings').hidden = !configured
    el('settings').setAttribute('aria-pressed', String(editing))
    el('reload').hidden = !ready || editing
    el('logout').hidden = !ready || !state.chat || editing
    el('setup').hidden = ready && !editing
    view.hidden = !el('setup').hidden
    config.hidden = !view.hidden || (loading && !editing)
    el('loading').hidden = !loading || editing
    el('options').hidden = !editing
    el('cancel').hidden = !editing
    el('disconnect').hidden = !editing || !configured
    el('title').textContent = editing ? 'Настройки Elphgram' : 'Подключение к Elphgram'
    el('help').textContent = editing
      ? 'При смене или отключении сервера сеанс сохраняется. Чтобы завершить его, сначала выйдите из аккаунта в Elph.'
      : 'Укажите адрес сервера Elph Nova вашей организации. Вход откроется в этой вкладке.'
    syncViewport()
  }
  function edit(on: boolean) {
    editing = on
    fill(state.settings)
    render()
    error(state.error)
    if (editing) server.focus()
  }
  async function request(command: ElphgramCommand) {
    if (pending) return
    pending = connect.disabled = true
    try {
      const problem = await bridge.elphgram(command)
      if (problem) error(problem)
      else if (command.action === 'save' || command.action === 'disconnect') edit(false)
    } catch {
      error('Не удалось выполнить команду Elphgram.')
    } finally {
      pending = connect.disabled = false
    }
  }

  config.oninput = () => {
    error()
    controls()
  }
  config.onsubmit = event => {
    event.preventDefault()
    const settings = values()
    if (!settings.server) {
      error('Укажите HTTPS-адрес сервера без пути или с /web/.')
      return server.focus()
    }
    void request({ action: 'save', settings })
  }
  config.onkeydown = event => {
    if (event.key === 'Escape' && editing) edit(false)
  }
  el('cancel').onclick = () => edit(false)
  el('settings').onclick = () => edit(!editing)
  el('disconnect').onclick = () => void request({ action: 'disconnect' })
  el('reload').onclick = () => void request({ action: 'retry' })
  el('logout').onclick = () => void request({ action: 'logout' })
  bridge.onElphgram(event => {
    if (event.type !== 'state') {
      open()
      edit(event.type !== 'open')
      return
    }
    const previous = state
    state = event.state
    if (!editing && (state.status !== previous.status || state.settings.server !== previous.settings.server)) {
      fill(state.settings)
      error(state.error)
    }
    render()
  })
  fill(defaults)
  return {
    show(on: boolean) {
      if (page.hidden === !on) return
      page.hidden = !on
      render()
      if (on && !config.hidden) queueMicrotask(() => server.focus())
    },
  }
}
