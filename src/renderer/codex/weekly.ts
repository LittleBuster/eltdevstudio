import type { ChatState } from '../../codex/api.ts'

const el = (id: string) => document.getElementById('codex-' + id)!

export function timeToReset(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const minutes = Math.floor(ms / 60000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const pair = (first: string, amount: number, unit: string) =>
    first + (amount ? ' ' + amount + ' ' + unit : '')
  if (days) return pair(days + ' д', hours % 24, 'ч')
  if (hours) return pair(hours + ' ч', minutes % 60, 'м')
  return minutes ? minutes + ' мин' : '< 1 мин'
}

export function weeklyIndicator(read: () => Promise<unknown>) {
  const button = el('usage')
  const refreshButton = el('usage-refresh') as HTMLButtonElement
  const remaining = el('remaining'),
    countdown = el('reset')
  const detail = el('weekly-detail'),
    track = el('weekly-track'),
    date = el('weekly-date')
  let weekly: ChatState['weekly']
  let signature = ''
  function render() {
    // When the previous window expires wait for the CLI. A reset is never
    // inferred from the local clock or the start of a calendar week.
    const ms = weekly?.resetsAt ? weekly.resetsAt - Date.now() : undefined
    const left = ms === undefined || ms > 0 ? weekly?.remaining : undefined
    const until = left !== undefined && ms !== undefined ? timeToReset(ms) : ''
    const key = [left, until, weekly?.resetsAt, refreshButton.disabled].join('/')
    if (signature === key) return
    signature = key
    const label = left === undefined ? '—' : left + '%'
    remaining.textContent = label
    countdown.textContent = until
    countdown.hidden = !until
    track.hidden = left === undefined
    const tone = left === undefined ? 'unknown' : left <= 10 ? 'low' : left <= 25 ? 'warning' : 'normal'
    for (const element of [button, el('weekly')]) {
      element.style.setProperty('--remaining', (left ?? 0) + '%')
      element.dataset.tone = tone
    }
    const amount =
      left === undefined
        ? refreshButton.disabled
          ? 'Обновляем данные…'
          : 'Codex не передал недельный лимит.'
        : 'Осталось ' + label + (until ? ' · до сброса ' + until : '')
    const reset =
      until && weekly?.resetsAt
        ? 'Сброс ' +
          new Intl.DateTimeFormat('ru-RU', {
            day: 'numeric',
            month: 'long',
            hour: '2-digit',
            minute: '2-digit',
            timeZoneName: 'short',
          }).format(weekly.resetsAt)
        : left !== undefined
          ? 'Время сброса неизвестно.'
          : ''
    detail.textContent = amount
    date.textContent = reset
    button.title = ['Недельный лимит Codex', amount, reset].filter(Boolean).join('\n')
    button.setAttribute('aria-label', button.title.replaceAll('\n', '. '))
  }
  async function refresh() {
    if (refreshButton.disabled) return
    refreshButton.disabled = true
    render()
    try {
      await read()
    } finally {
      refreshButton.disabled = false
      render()
    }
  }
  refreshButton.onclick = refresh
  window.setInterval(render, 30000)
  window.addEventListener('focus', render)
  return {
    refresh,
    update(value: ChatState['weekly']) {
      weekly = value
      render()
    },
  }
}
