import { activityTimeoutMs, type Entry, type IndexStatus, type TransferState } from '../../buffer/api.ts'
import { hostName } from '../shell/platform.ts'

export const el = (name: string) => document.getElementById('mcp-' + name)!
export const button = (name: string) => el(name) as HTMLButtonElement
export const dialog = (name: string) => el(name) as HTMLDialogElement
export function text(name: string, value: string) {
  const node = el(name)
  if (node.textContent !== value) node.textContent = value
}
export const number = (n: number | null) =>
  n == null ? '—' : n.toLocaleString('ru-RU', { maximumFractionDigits: 1 })

const time = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' })
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
const timestamp = (at: number, format = date) =>
  Number.isFinite(new Date(at).getTime()) ? format.format(at) : '—'
const statusNames = { running: 'В работе', done: 'Готово', cancelled: 'Отменено', error: 'Ошибка' }

export function duration(ms: number) {
  if (ms < 1000) return Math.floor(ms) + ' мс'
  if (ms < 60000) return number(ms / 1000) + ' с'
  return Math.floor(ms / 60000) + ' мин ' + (Math.floor(ms / 1000) % 60) + ' с'
}

export function logRows(entries: Entry[], list: HTMLElement, rows: HTMLElement) {
  const first = rows.firstElementChild?.getAttribute('data-entry')
  const sorted = entries
    .slice(-100)
    .reverse()
    .sort((a, b) => b.start - a.start)
  // Both panels tick every second. Leave existing buttons attached so a
  // timer or a new operation cannot interrupt keyboard focus or a click.
  const live = new Set(sorted.map(entry => entry.id))
  const existing = new Map<string, HTMLTableRowElement>()
  for (const row of rows.querySelectorAll('tr')) {
    const id = row.dataset.entry!
    if (live.has(id)) existing.set(id, row)
    else row.remove()
  }
  const now = Date.now()
  for (const [index, entry] of sorted.entries()) {
    let row = existing.get(entry.id)
    if (!row) {
      row = document.createElement('tr')
      row.dataset.entry = entry.id
      const start = row.insertCell()
      start.textContent = timestamp(entry.start, time)
      start.title = timestamp(entry.start)
      row.insertCell()
      row.insertCell()
      row.insertCell()
    }
    const [, action, status, elapsed] = row.cells
    if (action.textContent !== entry.action) action.textContent = entry.action
    const active = entry.status === 'running'
    const stale = active && now - entry.start >= activityTimeoutMs
    const state = stale ? 'error' : entry.status
    if (row.dataset.status !== state) row.dataset.status = state
    if (state === 'error' && !status.firstElementChild) {
      const details = document.createElement('button')
      details.title = 'Показать в журнале ошибок'
      details.setAttribute('aria-haspopup', 'dialog')
      details.setAttribute('aria-controls', 'error-log')
      status.replaceChildren(details)
    }
    const label = state === 'error' ? status.firstElementChild! : status
    const name = stale ? 'Нет ответа' : statusNames[state]
    if (label.textContent !== name) label.textContent = name
    const end = active && !stale ? now : entry.end
    const value = end == null || end < entry.start ? '—' : duration(end - entry.start)
    if (elapsed.textContent !== value) elapsed.textContent = value
    const current = rows.children.item(index)
    if (current !== row) rows.insertBefore(row, current)
  }
  if (sorted[0]?.id !== first && !rows.contains(document.activeElement)) list.scrollTop = 0
}
export function renderLog(entries: Entry[]) {
  const list = el('log-list')
  const count = Math.min(entries.length, 100)
  logRows(entries, list, el('log-rows'))
  text('log-count', count ? number(count) : '')
  el('no-log').hidden = !!count
  list.hidden = !count
  button('clear-log').disabled = !count
}

function metrics(id: string, values: Record<string, string>) {
  const list = Object.entries(values).map(([label, value]) => {
    const div = document.createElement('div')
    const term = document.createElement('dt')
    const content = document.createElement('dd')
    term.textContent = label
    content.textContent = value
    div.append(term, content)
    return div
  })
  el(id).replaceChildren(...list)
}

const phases = {
  counting: 'Подсчёт файлов',
  indexing: 'Обработка файлов',
  finalizing: 'Сохранение индекса',
  ready: 'Индекс готов',
  error: 'Ошибка индексации',
}

export function renderIndex(status: IndexStatus | null, saved: boolean) {
  text('snapshot', saved ? `Зашифрованный снимок сохранён на ${hostName}.` : 'Сохранённых на диске снимков нет.')
  button('forget').hidden = !saved
  el('index-info').hidden = !status
  el('index-hint').hidden = !!status && status.phase !== 'error'
  text('index-phase', status ? phases[status.phase] : 'Данных пока нет')
  text('index-percent', '')
  if (!status) return
  const { phase, processed, total, rate, updatedAt } = status
  const progress = el('index-progress') as HTMLProgressElement
  const ready = phase === 'ready'
  progress.hidden = phase === 'error'
  if (ready || (phase === 'indexing' && total && processed < total)) {
    progress.value = ready ? 1 : processed / total!
    text('index-percent', Math.floor(progress.value * 100) + ' %')
  } else progress.removeAttribute('value')
  text(
    'index-count',
    (phase === 'counting' ? 'Найдено ' : 'Обработано ') +
      number(processed) +
      (total == null ? '' : ' из ' + number(total)),
  )
  text('skipped', 'Пропущено ' + number(status.skipped))
  metrics('index-stats', {
    'Время работы': duration(status.elapsed * 1000),
    Осталось: status.eta == null || ready ? '—' : duration(status.eta * 1000),
    Скорость: rate == null || rate <= 0 ? '—' : (rate < 0.1 ? '< 0,1' : number(rate)) + ' файл/с',
    Версия: number(status.revision),
    Файлы: number(status.files),
    Функции: number(status.functions),
    Структуры: number(status.structs),
    Макросы: number(status.macros),
  })
  const stale = !ready && phase !== 'error' && Date.now() - updatedAt > 12000
  text(
    'index-date',
    'Обновлено ' +
      timestamp(updatedAt) +
      (!ready && status.files != null ? '. Счётчики относятся к предыдущей версии индекса.' : '') +
      (stale ? ' Для обновления вызовите project_summary в Codex.' : ''),
  )
}

export function renderProfile({ profile: p, persisted }: TransferState) {
  text('profile-date', p ? timestamp(p.measuredAt) : '')
  el('reset').hidden = !p && persisted
  for (const dir of ['up', 'down'] as const) {
    text(dir + '-max', p ? (p[dir].atLeast ? '≥ ' : '') + number(p[dir].bytes) + ' Б' : '—')
    text(dir + '-size', p ? number(p[dir].packet) + ' Б' : '—')
  }
  metrics('profile', {
    'Скорость приёма': p
      ? p.rate >= 1024
        ? number(p.rate / 1024) + ' КиБ/с'
        : number(p.rate) + ' Б/с'
      : '—',
    'RTT · медиана / p95': p ? number(p.rtt) + ' / ' + number(p.p95) + ' мс' : '—',
    'Мин. интервал': p ? number(p.interval) + ' мс' : '—',
    'Повтор без ответа': p ? number(p.retry) + ' мс' : '—',
  })
  text(
    'profile-note',
    p
      ? 'Замеров — ' +
          number(p.samples) +
          '. ' +
          (persisted
            ? 'Настройки сохранены и применены.'
            : 'Сохранить настройки не удалось. Они действуют до выхода из приложения.')
      : persisted
        ? `Тест проверит блоки до 65 536 Б. Результаты сохранятся на ${hostName}. Для MCP действует предел 512 Б на пакет.`
        : `Не удалось прочитать профиль на ${hostName}. Сбросьте параметры или повторите тест.`,
  )
}
