import type { ErrorEntry, ErrorLog } from '../../diagnostics/api.ts'
import type { Client } from '../../shared/ipc.ts'
import { duration } from '../buffer/buffer-view.ts'

const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })

function errorRow(entry: ErrorEntry) {
  const row = document.createElement('li')
  row.dataset.entry = entry.id
  row.dataset.source = entry.source
  const source = document.createElement('span')
  source.textContent = entry.source === 'mcp' ? 'MCP' : 'Codex'
  const operation = document.createElement('strong')
  operation.textContent = entry.operation
  const time = document.createElement('time')
  time.textContent = date.format(entry.at) + (entry.durationMs == null ? '' : ' · ' + duration(entry.durationMs))
  const message = document.createElement('div')
  message.textContent = entry.message
  row.append(source, operation, time, message)
  return row
}

export function createErrorLog(bridge: Pick<Client, 'errorLog' | 'openErrorFolder'>) {
  const el = (name: string) => document.getElementById('error-' + name)!
  const dialog = el('log') as HTMLDialogElement
  const search = el('search') as HTMLInputElement
  const source = el('source') as HTMLSelectElement
  const refresh = el('refresh') as HTMLButtonElement
  const folder = el('folder') as HTMLButtonElement
  const list = el('entries')
  const empty = el('empty')
  let log: ErrorLog | undefined
  let selected: Pick<ErrorEntry, 'source' | 'id'> | undefined
  let request = 0

  function warn(text = '') {
    el('warning').textContent = text
    el('warning').hidden = !text
  }
  function render() {
    if (!log) return
    const query = search.value.trim().toLowerCase()
    const rows = document.createDocumentFragment()
    let current: HTMLElement | undefined
    for (const entry of log.entries) {
      if (source.value && entry.source !== source.value) continue
      if (query && !(entry.operation + ' ' + entry.message).toLowerCase().includes(query)) continue
      const row = errorRow(entry)
      if (!current && selected?.source === entry.source && selected.id === entry.id) {
        row.setAttribute('aria-current', 'true')
        current = row
      }
      rows.append(row)
    }
    list.replaceChildren(rows)
    list.hidden = !list.childElementCount
    empty.hidden = !list.hidden
    empty.textContent = log.entries.length ? 'По вашему запросу ошибок не найдено' : 'В журнале пока нет ошибок'
    el('count').textContent =
      'Показано ' + list.childElementCount + ' из ' + log.entries.length +
      (log.truncated ? ' последних ошибок. Более ранние записи ищите в папке журнала.' : '')
    warn(log.warning || (selected && !current ? 'В загруженном журнале нет записи об этой операции.' : ''))
    if (current) current.scrollIntoView({ block: 'center' })
    else list.scrollTop = 0
  }
  async function load() {
    const id = ++request
    refresh.disabled = true
    if (!log) {
      list.hidden = true
      empty.hidden = false
      empty.textContent = 'Загрузка журнала…'
    }
    try {
      const result = await bridge.errorLog()
      if (id !== request) return
      log = result
      el('directory').textContent = el('directory').title = result.directory
      render()
    } catch {
      if (id !== request) return
      warn('Не удалось прочитать журнал ошибок. Попробуйте обновить его.')
      if (!log) empty.hidden = true
    } finally {
      if (id === request) refresh.disabled = false
    }
  }
  search.oninput = source.onchange = () => {
    selected = undefined
    render()
  }
  refresh.onclick = load
  folder.onclick = async () => {
    const id = request
    folder.disabled = true
    try {
      const error = await bridge.openErrorFolder()
      if (error && id === request) warn(error)
    } catch {
      if (id === request) warn('Не удалось открыть папку журнала.')
    } finally {
      folder.disabled = false
    }
  }
  el('close').onclick = () => dialog.close()
  dialog.onclose = () => {
    if (dialog.open) return
    request++
    log = undefined
    list.replaceChildren()
    el('count').textContent = ''
    warn()
  }
  // Handle new chat and MCP rows through a single delegated listener.
  document.addEventListener('click', (event) => {
    const trigger = (event.target as Element).closest(
      'button[aria-controls="error-log"], tr[data-status="error"][data-entry]',
    )
    if (!trigger || dialog.open) return
    const selection = document.getSelection()
    if (event.detail && selection && !selection.isCollapsed && trigger.contains(selection.anchorNode)) return
    const row = trigger.closest<HTMLElement>('[data-entry]')
    selected = row ? { id: row.dataset.entry!, source: row.matches('tr') ? 'mcp' : 'codex' } : undefined
    search.value = source.value = ''
    dialog.showModal()
    void load()
  })
}
