import { ipcRenderer } from 'electron'
import type { StartupView } from './app/startup.ts'

// This isolated preload has no viewer, chat, clipboard or file APIs.
window.addEventListener('DOMContentLoaded', () => {
  const el = (id: string) => document.getElementById(id)!
  const steps = document.querySelectorAll<HTMLElement>('[data-step]')
  const overall = el('overall') as HTMLProgressElement
  const transfer = el('download') as HTMLProgressElement
  const descriptions = {
    waiting: 'Ожидание', running: 'Загрузка', skipped: 'Не настроено или выключено',
    warning: 'Требует внимания', done: 'Готово',
  }
  const bytes = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
  let slow = false, canSkip = true
  setTimeout(() => {
    slow = true
    el('open').hidden = !canSkip
  }, 5000)
  for (const id of ['open', 'dismiss', 'install'])
    el(id).onclick = () => ipcRenderer.send('startup-action', id)

  ipcRenderer.on('startup-progress', (_, view: StartupView) => {
    const { progress, steps: state, download, offer } = view
    el('stage').textContent = view.label
    el('percent').textContent = progress + '%'
    overall.value = progress
    canSkip = !offer && download?.component !== 'app' && progress !== 100
    el('open').hidden = !slow || !canSkip
    el('services').hidden = !!download || !!offer
    el('offer').hidden = !offer
    el('transfer').hidden = !download
    if (offer) el('release').textContent = 'Установить версию ' + offer + '?'
    for (const item of steps) {
      const key = item.dataset.step as keyof typeof state
      const status = key === 'runtime' && state.local === 'running' ? 'running' : state[key]
      item.dataset.status = status
      item.title = key === 'chat' && status === 'skipped' ? 'Требуется вход в Codex' : descriptions[status]
      if (key === 'terminal' && status === 'skipped') item.title = 'Нет открытых портов'
      if (key === 'terminal' && status === 'warning') item.title = 'Проверьте подключения в терминале'
      if (key === 'elphgram' && status === 'skipped') item.title = 'Сервер не задан'
      if (key === 'elphgram' && status === 'warning') item.title = 'Проверьте подключение и вход в Elphgram'
      if (key === 'buffer' && status === 'skipped')
        item.title = state.vm === 'skipped' ? 'Нет подключённой ВМ' : 'Сеанс Buffer512 пока не установлен'
      item.setAttribute('aria-label', item.textContent + ' · ' + item.title)
    }
    if (download) {
      const { phase, component, version, received, total } = download
      const action = { downloading: 'Загрузка', verifying: 'Проверка', installing: 'Установка' }[phase]
      const name = component === 'app' ? 'приложения' : 'Codex CLI + Code Mode Host'
      el('component').textContent = action + ' ' + name + (version ? ' · ' + version : '')
      el('size').textContent = received != null && total
        ? bytes.format(received / 1048576) + ' из ' + bytes.format(total / 1048576) + ' МиБ' : ''
      // The updater's own progress also budgets time for signature checks.
      // This meter represents just the bytes received and stays full afterwards.
      const percent = phase === 'downloading' ? Math.floor(100 * (received ?? 0) / (total || 1)) : 100
      el('amount').textContent = percent + '%'
      transfer.value = percent
    }
  })
})
