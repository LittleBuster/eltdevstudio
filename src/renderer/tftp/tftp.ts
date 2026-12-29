import { ArrowDownLeft, ArrowUpRight, CircleX, File, Play, Square, createElement as icon } from 'lucide'
import type { TftpCommand, TftpEntry, TftpOperation, TftpState, TftpUpdate } from '../../tftp/api.ts'
import { bridge } from '../vm/viewer.ts'
import { listbox } from '../shell/listbox.ts'
import { copyButton, node } from '../codex/codex-content.ts'
import { compactFolder, isMac, hostName, shiftCommandKey } from '../shell/platform.ts'

const el = (name: string) => document.getElementById('tftp-' + name)!
const button = (name: string) => el(name) as HTMLButtonElement
const field = (name: string) => el(name) as HTMLInputElement
const date = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})
const time = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' })
const results = { done: 'Готово', error: 'Ошибка', cancelled: 'Отменено', active: 'В работе' }
const label = (op: TftpOperation) => (op.direction === 'read' ? 'Отправка на ' : 'Приём от ') + op.peer
const blockReasons = {
  default: 'Клиент не указал размер блока',
  requested: 'Размер задал клиент',
  fallback: 'Нет подтверждения параметров',
}
function transferDetails(op: TftpOperation) {
  if (!op.download) return op.message
  const { blockSize, windowSize, blockReason } = op.download
  const details = op.message || 'Блок ' + blockSize + ' Б' + (windowSize > 1 ? ' · окно ' + windowSize : '')
  return blockReason ? details + ' · ' + blockReasons[blockReason] : details
}
const arrow = (op: TftpOperation) => icon(op.direction === 'read' ? ArrowUpRight : ArrowDownLeft)

export function createTftpPage(bytes: (n: number) => string, closeMenus: () => void) {
  const page = el('page')
  const tab = document.getElementById('tftp')!
  const ip = button('address')
  const addresses = listbox(ip, closeMenus)
  const port = field('port')
  const write = field('write')
  const filter = field('filter')
  let state: TftpState | undefined
  let busy = false
  let renderedFiles: TftpEntry[] | undefined
  let renderedHistory = ''
  let optionsKey = ''
  let currentAddress = ''
  const rows = new Map<string, HTMLElement>()

  function access() {
    const local = ip.value === '127.0.0.1'
    el('access').textContent =
      (local ? `Только этот ${hostName}. ` : 'Доступ из сети без пароля. ') +
      (write.checked
        ? 'Можно скачивать файлы и загружать новые до 4 ГиБ. Перезапись запрещена.'
        : 'Разрешено только скачивание файлов.')
  }
  function updateAddress() {
    if (ip.value !== currentAddress) {
      currentAddress = ip.value
      el('copy').replaceChildren(copyButton(currentAddress, `Копировать IP-адрес ${hostName}`))
    }
    access()
  }
  ip.onchange = updateAddress
  write.onchange = access
  function controls() {
    const running = !!state?.running
    ip.disabled = port.disabled = write.disabled = button('choose').disabled = busy || running
    button('refresh').disabled = busy
    button('path').disabled = busy || !state?.folder
    button('toggle').disabled = busy || (!running && !state?.folder)
    button('clear').disabled = busy || !state?.operations.some((op) => op.status !== 'active')
  }
  function error(message?: string) {
    el('error').textContent = message || ''
    el('error').hidden = !message
  }
  async function send(command: TftpCommand) {
    if (busy) return
    busy = true
    controls()
    try {
      apply(await bridge.tftp(command))
    } catch {
      error('Нет ответа от сервера TFTP. Обновите список.')
    } finally {
      busy = false
      controls()
    }
  }
  button('choose').onclick = () => void send({ action: 'choose' })
  button('path').onclick = () => void send({ action: 'reveal' })
  button('refresh').onclick = () => void send({ action: 'refresh' })
  button('clear').onclick = () => void send({ action: 'clear' })
  button('toggle').onclick = () => {
    if (state?.running) return void send({ action: 'stop' })
    if (!port.reportValidity()) return
    void send({ action: 'start', address: ip.value, port: port.valueAsNumber, allowWrite: write.checked })
  }
  function renderFiles() {
    if (!state) return
    renderedFiles = state.files
    const query = filter.value.trim().toLowerCase()
    const matches = state.files.filter((file) => file.name.toLowerCase().includes(query))
    const fragment = document.createDocumentFragment()
    for (const file of matches) {
      const row = node('tr')
      const cell = node('td')
      const name = node('div', 'tf-file')
      name.title = file.name
      name.append(icon(File), node('span', '', file.name))
      cell.append(name)
      const copy = node('td')
      copy.append(copyButton(file.name, 'Копировать имя файла'))
      const size = node('td', '', bytes(file.size))
      size.title = file.size.toLocaleString('ru-RU') + ' Б'
      row.append(cell, size, node('td', '', date.format(file.modified)), copy)
      fragment.append(row)
    }
    el('files').replaceChildren(fragment)
    el('count').textContent =
      (query ? matches.length + ' / ' : '') + state.files.length + (state.truncated ? '+' : '')
    el('list').hidden = !matches.length
    const empty = el('files-empty')
    empty.hidden = !!matches.length
    empty.querySelector('strong')!.textContent = query
      ? 'Нет совпадений'
      : state.folder
        ? 'Нет доступных файлов'
        : 'Выберите папку с прошивками'
    empty.querySelector('p')!.textContent = query
      ? 'Попробуйте другое имя файла.'
      : state.folder
        ? `Добавьте файл в папку${isMac ? ' через Finder' : ''} или примите его по TFTP.`
        : 'Здесь появятся файлы из выбранной папки. Вложенные папки и скрытые файлы недоступны.'
  }
  filter.oninput = renderFiles
  function renderActive(active: TftpOperation[]) {
    el('active-count').textContent = String(active.length)
    el('idle').hidden = !!active.length
    el('active').hidden = !active.length
    el('idle').querySelector('p')!.textContent = state?.running
      ? `Укажите на устройстве IP-адрес ${hostName}, порт и точное имя файла. Используйте двоичный режим.`
      : 'После запуска здесь будут видны скорость и ход каждой передачи.'
    for (const [id, row] of rows) {
      if (active.some((op) => op.id === id)) continue
      row.remove()
      rows.delete(id)
    }
    let speed = 0
    for (const op of active) {
      let row = rows.get(op.id)
      if (!row) {
        row = node('div', 'tf-transfer')
        row.dataset.direction = op.direction
        const head = node('div', 'tf-transfer-top')
        const name = node('strong', '', op.name)
        name.title = op.name
        const cancel = node('button')
        cancel.title = 'Отменить передачу «' + op.name + '»'
        cancel.setAttribute('aria-label', cancel.title)
        cancel.append(icon(CircleX))
        cancel.onclick = () => void send({ action: 'cancel', id: op.id })
        head.append(arrow(op), name, node('b'), cancel)
        const progress = node('progress')
        progress.setAttribute('aria-label', op.name)
        const bottom = node('div', 'tf-transfer-bottom')
        bottom.append(node('span', '', label(op)), node('span'))
        row.append(head, progress, bottom)
        el('active').append(row)
        rows.set(op.id, row)
      }
      const rate = (op.bytes * 1000) / Math.max(100, Date.now() - (op.download?.start ?? op.start))
      speed += rate
      const description = row.querySelector('.tf-transfer-bottom span:first-child')!
      description.textContent = [label(op), transferDetails(op)].filter(Boolean).join(' · ')
      description.setAttribute('title', description.textContent)
      const bar = row.querySelector('progress')!
      if (op.total != null) bar.value = op.total ? Math.min(op.bytes / op.total, 1) : 0
      row.querySelector('b')!.textContent = bar.position < 0 ? 'Приём' : Math.floor(100 * bar.position) + ' %'
      row.querySelector('.tf-transfer-bottom span:last-child')!.textContent =
        bytes(op.bytes) + (op.total == null ? '' : ' из ' + bytes(op.total)) + '  ·  ' + bytes(rate) + '/с'
    }
    el('speed').textContent = active.length ? bytes(speed) + '/с' : ''
  }
  function renderLog(history: TftpOperation[]) {
    const key = history[0]?.id ?? ''
    if (renderedHistory === key && key) return
    renderedHistory = key
    el('history-count').textContent = String(history.length)
    el('log-empty').hidden = !!history.length
    el('log').hidden = !history.length
    const fragment = document.createDocumentFragment()
    for (const op of history) {
      const row = node('tr')
      row.dataset.direction = op.direction
      row.dataset.status = op.status
      const cell = node('td')
      const name = node('div', 'tf-file')
      name.append(arrow(op), node('span', '', op.name))
      cell.append(name)
      const details = transferDetails(op)
      if (details && (op.message || op.download?.blockReason) && (op.status === 'error' || op.status === 'done'))
        cell.append(node('div', 'tf-log-message', details))
      const status = node('td', '', results[op.status])
      row.title = [op.name, label(op), bytes(op.bytes), details].filter(Boolean).join(' · ')
      row.append(
        node('td', '', time.format(op.start)),
        cell,
        node('td', '', op.peer),
        node('td', '', bytes(op.bytes)),
        status,
      )
      fragment.append(row)
    }
    el('history').replaceChildren(fragment)
  }
  function render() {
    if (!state || page.hidden) return
    const { addresses: items, address, running, folder, files, operations } = state
    const key = JSON.stringify(items)
    if (optionsKey !== key) {
      addresses.close()
      el('address-menu').replaceChildren(
        ...items.map((item) => {
          const option = node('div', '', item.address + ' · ' + item.device)
          option.setAttribute('role', 'option')
          option.dataset.value = item.address
          return option
        }),
      )
      addresses.refresh()
      optionsKey = key
    }
    if (!currentAddress || running || !items.some((item) => item.address === ip.value)) addresses.set(address)
    updateAddress()
    if (page.classList.contains('tf-running') !== running) {
      page.classList.toggle('tf-running', running)
      button('toggle').replaceChildren(icon(running ? Square : Play), running ? 'Остановить' : 'Запустить')
      el('status').textContent = running ? 'Работает' : 'Остановлен'
    }
    button('path').textContent =
      folder.length > 58 ? compactFolder(folder) : folder || 'Папка не выбрана'
    button('path').title = folder
      ? (isMac ? 'Показать в Finder · ' : 'Открыть папку · ') + folder
      : 'Папка не выбрана'
    button('choose').textContent = folder ? 'Сменить папку' : 'Выбрать папку'
    controls()
    error(state.error)
    if (renderedFiles !== files) renderFiles()
    renderActive(operations.filter((op) => op.status === 'active'))
    renderLog(operations.filter((op) => op.status !== 'active'))
  }
  function apply(update: TftpUpdate) {
    if (!state || update.running) {
      port.value = String(update.port)
      write.checked = update.allowWrite
    }
    if (state?.folder !== update.folder) filter.value = ''
    state = { ...update, files: update.files ?? state?.files ?? [] }
    const count = update.operations.filter((op) => op.status === 'active').length
    const indicator = el('indicator')
    indicator.hidden = !update.running && !update.error
    indicator.textContent = count ? String(count) : ''
    indicator.classList.toggle('tf-alert', !update.running && !!update.error)
    tab.title = update.running
      ? 'TFTP · ' + update.address + ' · UDP ' + update.port + ' · Передачи ' + count
      : update.error || `Сервер TFTP (${shiftCommandKey}T)`
    render()
  }
  bridge.onTftp(apply)
  return {
    closeMenu: addresses.close,
    show(on: boolean) {
      page.hidden = !on
      if (!on) return addresses.close()
      render()
      void send({ action: 'state' })
    },
  }
}
