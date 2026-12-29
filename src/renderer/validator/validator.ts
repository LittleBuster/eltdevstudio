import {
  createElement as icon, ArrowUpRight, Bell, ChevronLeft, ChevronRight, CircleCheck, CircleX, Download, FileBox,
  KeyRound, LockKeyhole, LogIn, Radar, RotateCw, Save, Search, ShieldAlert, ShieldCheck, Trash2,
} from 'lucide'
import type { Firmware, ValidatorCommand, ValidatorFilter, ValidatorRemoval, ValidatorState, ValidatorTransfer } from '../../validator/api.ts'
import { bridge } from '../vm/viewer.ts'
import { listbox } from '../shell/listbox.ts'
import { node } from '../codex/codex-content.ts'
import { shiftCommandKey } from '../shell/platform.ts'

export const validatorIcons = {
  ArrowUpRight, Bell, ChevronLeft, ChevronRight, Download, KeyRound, LockKeyhole, LogIn, Radar, Search,
  ShieldAlert, ShieldCheck, Trash2,
}
const el = (name: string) => document.getElementById('validator-' + name)!
const button = (name: string) => el(name) as HTMLButtonElement
const field = (name: string) => el(name) as HTMLInputElement
const date = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' })
const clock = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' })
const statuses = { done: 'Готово', error: 'Ошибка', cancelled: 'Отменено', queued: 'В очереди', active: 'Загрузка' }
const pending = (op: ValidatorTransfer) => op.status === 'active' || op.status === 'queued'
const transferKey = (id: number, local = false) => (local ? 'disk:' : 'tftp:') + id

function label(b: HTMLButtonElement, title: string) {
  b.title = title
  b.setAttribute('aria-label', title)
}

export function createValidatorPage(bytes: (n: number) => string, closeMenus: () => void, openTftp: () => void) {
  const page = el('page')
  const tab = document.getElementById('validator')!
  const origin = field('origin')
  const key = field('key')
  const query = field('search')
  const department = listbox(button('department'), closeMenus)
  const monitor = button('monitor')
  const notifications = button('notifications')
  const dialog = el('delete-dialog') as HTMLDialogElement
  const deletionStatus = el('delete-status')
  const dismiss = button('delete-dismiss')
  const confirm = button('delete-confirm')
  const stop = button('delete-stop')
  const pendingRequests = new Set<ValidatorCommand['action']>()
  let state: ValidatorState | undefined
  const removing = () => !!state?.removal && state.removal.phase !== 'done'
  let previewToken: string | undefined
  let editing = false
  let confirmingProfile = false
  let saving = false
  let searching = false
  let watching = false
  let initialSearch = true
  let renderedFiles = ''
  let renderedTransfers = ''
  const progress = new Map<string, (op: ValidatorTransfer) => void>()

  function filter(): ValidatorFilter {
    return {
      search: query.value.trim(),
      validator: button('department').value,
      all: field('all').checked,
      latest: field('latest').checked,
    }
  }

  function loadFilter(value: ValidatorFilter) {
    query.value = value.search
    department.set(value.validator)
    field('all').checked = value.all
    field('latest').checked = value.latest
  }

  function error(message?: string) {
    el('error').hidden = !message
    el('error').textContent = message || ''
    el('delete-warning').hidden = !message
    el('delete-warning').textContent = message || ''
  }

  function controls() {
    const loading = searching || !!state?.loading || removing()
    const blocked = !!state?.monitor || state?.transfers.some(pending)
    origin.disabled = key.disabled = button('cancel').disabled = saving
    button('forget').disabled = saving || loading
    button('save').disabled = saving || loading || !!blocked || !origin.value.trim() || !key.value.trim()
    button('save').querySelector('span')!.textContent = saving ? 'Проверка…' : state?.configured ? 'Сохранить' : 'Сохранить и войти'
    button('trust').disabled = button('reject').disabled = button('settings').disabled = saving || loading
    button('find').disabled = loading
    button('find').textContent = searching ? 'Поиск…' : 'Найти'
    button('prev').disabled = loading || !state || state.page <= 1
    button('next').disabled = loading || !state?.more
    monitor.disabled = watching || (!state?.monitor && (!state?.folder || loading))
    notifications.disabled = pendingRequests.has('notifications') || loading
    query.disabled = button('department').disabled = field('all').disabled = field('latest').disabled = removing()
    button('delete-all').disabled = loading
    dismiss.disabled = pendingRequests.has('dismissDelete') || pendingRequests.has('confirmDelete')
    confirm.disabled = dismiss.disabled || state?.removal?.phase !== 'confirm' || !state.removal.total || !state.removal.preview.length
    stop.disabled = pendingRequests.has('stopDelete') || !!state?.removal?.stopped
  }

  async function send(command: ValidatorCommand) {
    const prepare = command.action === 'delete' || command.action === 'deleteAll'
    if (removing() && !('token' in command) && !['state', 'cancel', 'stop'].includes(command.action)) return
    if (prepare && (pendingRequests.has('delete') || pendingRequests.has('deleteAll'))) return
    if (pendingRequests.has(command.action)) return
    if (prepare || 'token' in command || command.action === 'notifications') pendingRequests.add(command.action)
    const credentials = ['configure', 'forget', 'trust', 'reject'].includes(command.action)
    const search = command.action === 'search'
    const watch = command.action === 'monitor' || command.action === 'stop'
    if ((credentials && saving) || (search && searching) || (watch && watching)) return
    if (credentials) saving = true
    if (search) searching = true
    if (watch) watching = true
    controls()
    try {
      const result = await bridge.validator(command)
      if (command.action === 'configure') confirmingProfile = !!result.certificate
      const profile = command.action === 'configure' || command.action === 'forget' ||
        (command.action === 'trust' && confirmingProfile)
      if (!result.certificate) confirmingProfile = false
      if (profile && !result.certificate && !result.error) {
        editing = false
        origin.value = result.origin
        initialSearch = !result.configured
        loadFilter(result.filter)
      }
      apply(result)
      if ((command.action === 'state' || command.action === 'trust') &&
        initialSearch && state?.configured && !state.certificate && !state.loading) {
        initialSearch = false
        if (!state.files.length && !state.error) void send({ action: 'search', filter: state.filter, page: 1 })
      }
    } catch {
      error('Нет ответа от службы Валидатора. Откройте вкладку ещё раз.')
    } finally {
      pendingRequests.delete(command.action)
      if (credentials) saving = false
      if (search) searching = false
      if (watch) watching = false
      controls()
    }
  }

  origin.oninput = key.oninput = controls
  el('form').onsubmit = (e) => {
    e.preventDefault()
    if (button('save').disabled) return
    const value = key.value.trim()
    key.value = ''
    void send({ action: 'configure', origin: origin.value.trim(), key: value })
  }
  button('forget').onclick = () => {
    key.value = ''
    void send({ action: 'forget' })
  }
  button('trust').onclick = () => {
    if (state?.certificate) void send({ action: 'trust', ...state.certificate })
  }
  button('reject').onclick = () => void send({ action: 'reject' })
  button('settings').onclick = button('cancel').onclick = () => {
    editing = !editing
    key.value = ''
    origin.value = state?.origin ?? ''
    render()
    if (editing) key.focus()
    else query.focus()
  }
  el('filters').onsubmit = (e) => {
    e.preventDefault()
    if (!button('find').disabled) void send({ action: 'search', filter: filter(), page: 1 })
  }
  for (const [name, step] of [['prev', -1], ['next', 1]] as const) {
    button(name).onclick = () => {
      if (state) void send({ action: 'search', filter: state.filter, page: state.page + step })
    }
  }
  button('tftp').onclick = openTftp
  button('clear').onclick = () => void send({ action: 'clear' })
  monitor.onclick = () => void send(state?.monitor ? { action: 'stop' } : { action: 'monitor', filter: filter() })
  notifications.onclick = () => void send({ action: 'notifications', enabled: !state?.notifications })

  button('delete-all').onclick = () => void send({ action: 'deleteAll' })
  confirm.onclick = () => {
    const r = state?.removal
    if (dialog.open && r?.phase === 'confirm' && previewToken === r.token) void send({ action: 'confirmDelete', token: r.token })
  }
  stop.onclick = () => {
    const r = state?.removal
    if (r?.phase === 'running' && r.all) void send({ action: 'stopDelete', token: r.token })
  }
  function dismissRemoval() {
    const r = state?.removal
    if (r && r.phase !== 'running' && !dismiss.disabled) void send({ action: 'dismissDelete', token: r.token })
  }
  dismiss.onclick = dismissRemoval
  dialog.oncancel = (e) => {
    e.preventDefault()
    dismissRemoval()
  }
  // The application's Close Tab shortcut closes the active native dialog.
  dialog.onclose = () => {
    if (!page.hidden && !dialog.open && state?.removal?.phase === 'confirm') dismissRemoval()
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !deletionStatus.checkVisibility() ||
      document.querySelector('dialog[open], .menu:not([hidden])')) return
    e.preventDefault()
    if (!e.repeat) dismissRemoval()
  })

  function showConfirmation(r: ValidatorRemoval) {
    if (dialog.open && previewToken === r.token) return
    previewToken = r.token
    closeMenus()
    el('delete-title').textContent = r.all ? 'Удалить все мои прошивки?' : 'Удалить прошивку с сервера?'
    el('delete-host').textContent = state?.origin || ''
    el('delete-scope').textContent = r.all
      ? 'С сервера будут удалены все одобренные версии ваших прошивок со всех страниц. Поиск и фильтры не учитываются. Файлы других пользователей останутся.'
      : 'Будет удалена только эта версия прошивки.'
    el('delete-count').textContent = (r.all ? 'Всего файлов ' + r.total + ' · ' : '') + bytes(r.size)
    el('delete-examples').textContent = r.total > r.preview.length ? 'Показано ' + r.preview.length + ' из ' + r.total : ''
    el('delete-preview').replaceChildren(...r.preview.map((file) => {
      const item = node('li')
      const info = ['ID ' + file.id, file.user && 'Владелец ' + file.user, file.version && 'Версия ' + file.version]
      item.append(node('strong', '', file.filename), node('small', '', info.filter(Boolean).join(' · ')))
      return item
    }))
    confirm.querySelector('span')!.textContent = r.all ? 'Удалить все мои файлы' : 'Удалить с сервера'
    dismiss.hidden = false
    dismiss.textContent = 'Отмена'
    el('delete-actions').prepend(dismiss)
    if (!dialog.open) dialog.showModal()
    dismiss.focus()
  }

  function renderRemoval(r?: ValidatorRemoval) {
    deletionStatus.hidden = !r || r.phase === 'confirm'
    if (r?.phase === 'confirm') return showConfirmation(r)
    if (dialog.open) dialog.close()
    previewToken = undefined
    if (!r) return
    const { phase, total, removed, failed, uncertain, stopped } = r
    const completed = removed + failed + uncertain
    deletionStatus.dataset.phase = phase
    deletionStatus.classList.toggle('val-delete-partial', !!(failed || uncertain || stopped))
    const bar = el('delete-progress') as HTMLProgressElement
    bar.hidden = phase === 'done' && (!total || removed !== total || !!stopped)
    if (phase === 'preparing' || (phase === 'running' && !completed)) bar.removeAttribute('value')
    else {
      bar.max = total || 1
      bar.value = completed
    }
    const summary = el('delete-summary')
    if (phase === 'preparing') summary.textContent = 'Подготовка списка файлов…' + (total ? ' · Найдено ' + total : '')
    if (phase === 'running') summary.textContent = (stopped ? 'Остановка' : 'Удаление с сервера') + ' · ' + completed + ' из ' + total
    if (phase === 'done') {
      const result = stopped ? 'Удаление остановлено' : failed ? 'Удаление завершено с ошибками' :
        uncertain ? 'Требуется проверка' : 'Удаление завершено'
      summary.textContent = total ? result + ' · Удалено ' + removed + ' из ' + total : 'Удаление с сервера'
    }
    const details = [failed && 'Ошибок ' + failed, uncertain && 'Без подтверждения ' + uncertain, r.message].filter(Boolean).join(' · ')
    el('delete-message').textContent = details
    el('delete-message').hidden = !details
    stop.hidden = phase !== 'running' || !r.all
    dismiss.hidden = phase === 'running'
    dismiss.textContent = phase === 'done' ? 'Закрыть' : 'Отмена'
    if (dismiss.parentElement !== deletionStatus) deletionStatus.append(dismiss)
  }

  function renderWatch() {
    if (!state) return
    const { monitor: watch, folder } = state
    monitor.setAttribute('aria-pressed', String(!!watch))
    notifications.setAttribute('aria-pressed', String(!!state.notifications))
    monitor.title = watch ? 'Остановить мониторинг' : 'Скачивать новые и обновлённые прошивки по текущим фильтрам'
    const selected = watch?.filter ?? filter()
    const scope = [
      selected.all ? 'Все пользователи' : 'Мои файлы', selected.validator || 'все отделы',
      selected.search ? '«' + selected.search + '»' : '',
    ].filter(Boolean).join(' · ')
    const info = el('monitor-info')
    info.textContent = !folder && !watch ? 'Для мониторинга выберите папку на вкладке TFTP.' :
      watch ? scope + ' · Автозамена в TFTP' :
        'Проверять раз в 10 с. Новые и обновлённые прошивки заменят одноимённые файлы в TFTP.'
    info.title = scope
    el('check').hidden = !watch
    el('check').textContent = watch?.lastCheck ? 'Проверено в ' + clock.format(watch.lastCheck) + ' · каждые 10 с' : 'Первая проверка…'
    el('monitor-error').hidden = !watch?.error
    el('monitor-error').textContent = watch?.error || ''
  }
  query.oninput = field('all').onchange = button('department').onchange = renderWatch

  function fileRow(file: Firmware, busy: Set<string>) {
    const row = node('tr')
    const name = node('td')
    const title = node('div', 'val-file')
    const split = file.filename.lastIndexOf('/') + 1
    const leaf = file.filename.slice(split)
    const text = node('div')
    text.append(node('strong', '', leaf), node('small', '', file.filename.slice(0, split) || file.user))
    title.append(icon(FileBox), text)
    title.title = [file.filename, 'ID ' + file.id, file.version, file.comment].filter(Boolean).join('\n')
    name.append(title)
    const group = node('td')
    group.append(node('span', 'val-group', file.validator || '—'))
    const size = node('td', '', bytes(file.size))
    size.title = file.size.toLocaleString('ru-RU') + ' Б'
    const stamp = Date.parse(file.created_at)
    const created = node('td', '', Number.isFinite(stamp) ? date.format(stamp) : '—')
    if (Number.isFinite(stamp)) created.append(node('small', '', clock.format(stamp)))
    const comment = node('td', 'val-comment', file.comment || '—')
    comment.title = file.comment
    const action = node('td')
    const buttons = node('div', 'val-actions')
    const toTftp = busy.has(transferKey(file.id))
    const toDisk = busy.has(transferKey(file.id, true))
    const download = node('button', 'val-download')
    download.dataset.id = String(file.id)
    download.disabled = toTftp || !state?.folder || !!state.loading || removing()
    label(download, toTftp ? 'Загрузка в TFTP уже запущена' : !state?.folder ? 'Выберите папку TFTP' : 'Скачать «' + leaf + '» в папку TFTP')
    download.append(icon(Download), node('span', '', 'В TFTP'))
    download.onclick = () => void send({ action: 'download', id: file.id })
    const save = node('button', 'val-save')
    save.dataset.id = String(file.id)
    save.disabled = toDisk || !!state?.loading || removing()
    label(save, toDisk ? 'Сохранение на диск уже запущено' : 'Сохранить «' + leaf + '» на диск в выбранную папку')
    save.append(icon(Save), node('span', '', 'Сохранить'))
    save.onclick = () => void send({ action: 'save', id: file.id })
    const remove = node('button', 'val-delete')
    remove.dataset.id = String(file.id)
    remove.disabled = toDisk || toTftp || !!state?.loading || removing()
    remove.setAttribute('aria-haspopup', 'dialog')
    label(remove, toDisk || toTftp ? 'Удалить можно после завершения загрузки' : 'Удалить «' + leaf + '» с сервера')
    remove.append(icon(Trash2))
    remove.onclick = () => void send({ action: 'delete', id: file.id })
    buttons.append(download, save, remove)
    action.append(buttons)
    row.append(name, group, size, created, comment, action)
    return row
  }

  function renderFiles() {
    if (!state) return
    const { files, page, loading, folder, transfers } = state
    el('count').textContent = String(files.length)
    el('number').textContent = 'Стр. ' + page
    el('list').hidden = !files.length
    const empty = el('empty')
    empty.hidden = !!files.length
    empty.querySelector('strong')!.textContent = loading ? 'Поиск прошивок…' : 'Прошивки не найдены'
    empty.querySelector('p')!.textContent = loading ? 'Ожидаем ответ Валидатора.' : 'Измените запрос или выберите другой отдел.'
    const busy = new Set(transfers.filter(pending).map((op) => transferKey(op.id, op.local)))
    const signature = JSON.stringify([files, !!folder, loading, removing(), ...busy])
    if (renderedFiles === signature) return
    renderedFiles = signature
    el('files').replaceChildren(...files.map((file) => fileRow(file, busy)))
  }

  function transferRow(op: ValidatorTransfer) {
    const row = node('div', 'val-transfer')
    row.dataset.status = op.status
    const top = node('div', 'val-inline')
    const name = node('strong', '', op.name)
    name.title = op.path
    top.append(icon(op.local ? Save : op.auto ? Radar : Download), name)
    const action = pending(op) ? 'cancel' : 'retry'
    if (op.status !== 'done') {
      const b = node('button', 'val-' + action)
      if (action === 'retry') b.disabled = !!state?.loading || removing() || (!op.local && !state?.folder)
      b.dataset.id = String(op.id)
      if (op.local) b.dataset.local = 'true'
      b.append(icon(action === 'cancel' ? CircleX : RotateCw))
      label(b, (action === 'cancel' ? 'Отменить ' : 'Повторить ') + (op.local ? 'сохранение на диск ' : 'загрузку в TFTP ') + op.name)
      b.onclick = () => void send(op.local ? { action, id: op.id, local: true } : { action, id: op.id })
      top.append(b)
    } else top.append(icon(CircleCheck))
    row.append(top)
    const description = node('div', 'val-inline val-meta')
    const value = node('span', '', statuses[op.status])
    const detail = node('span', '', bytes(op.total))
    description.append(node('span', '', op.local ? 'На диск' : op.auto ? 'Мониторинг' : 'В TFTP'), value, detail)
    if (op.status === 'active') {
      const bar = node('progress')
      bar.setAttribute('aria-label', op.name + (op.local ? ' на диск' : ' в TFTP'))
      row.append(bar)
      progress.set(transferKey(op.id, op.local), (current) => {
        bar.value = current.total ? Math.min(1, current.bytes / current.total) : 0
        value.textContent = Math.floor(bar.value * 100) + ' %'
        detail.textContent = bytes(current.bytes) + ' из ' + bytes(current.total)
      })
    }
    row.append(description)
    if (op.error) row.append(node('p', 'val-failure', op.error))
    return row
  }

  function renderTransfers() {
    if (!state) return
    const { transfers } = state
    const signature = JSON.stringify([state.loading, state.folder, removing(), transfers.map(({ id, local, auto, status, name, path, total, error }) =>
      [id, local, auto, status, name, path, total, error])])
    if (signature !== renderedTransfers) {
      renderedTransfers = signature
      progress.clear()
      el('transfers').replaceChildren(...transfers.map(transferRow))
      el('transfers').hidden = !transfers.length
      el('idle').hidden = !!transfers.length
      el('transfer-count').textContent = String(transfers.length)
      button('clear').disabled = state.loading || removing() || !transfers.some((op) => !pending(op))
    }
    for (const op of transfers) if (op.status === 'active') progress.get(transferKey(op.id, op.local))?.(op)
  }

  function render() {
    if (!state || page.hidden) return
    const { configured, saved, certificate, folder } = state
    const setup = !configured || editing
    el('config').hidden = !setup || !!certificate
    el('workspace').hidden = setup || !!certificate
    el('certificate').hidden = !certificate
    el('host').textContent = configured ? state.origin + (saved ? '' : ' · Ключ на один сеанс') : ''
    el('host').title = saved ? state.origin : 'Системное хранилище недоступно. После перезапуска введите ключ заново.'
    button('settings').hidden = !configured || !!certificate
    button('settings').setAttribute('aria-expanded', String(editing))
    button('cancel').hidden = button('forget').hidden = !configured
    el('hint').textContent = !configured
      ? 'Укажите адрес сайта и ключ из настроек Валидатора, чтобы искать прошивки и сохранять их на диск или в папку TFTP.'
      : state.monitor || state.transfers.some(pending)
        ? 'Для замены ключа остановите мониторинг и дождитесь завершения загрузок.'
        : 'Здесь можно изменить адрес сайта и заменить API-ключ.'
    key.placeholder = configured ? 'Введите новый ключ' : 'Введите API-ключ'
    el('key-status').textContent = !configured ? 'После проверки приложение сохранит ключ в зашифрованном виде.' :
      saved ? 'Ключ сохранён на этом устройстве.' : 'Ключ действует только до закрытия приложения.'
    if (certificate) {
      key.value = ''
      el('cert-host').textContent = certificate.origin
      el('fingerprint').textContent = certificate.fingerprint
    }
    error(state.error)
    controls()
    renderRemoval(state.removal)
    if (setup || certificate) return
    el('folder').textContent = folder || 'Папка не выбрана'
    el('folder').title = folder
    button('tftp').querySelector('span')!.textContent = folder ? 'К TFTP' : 'Выбрать папку'
    renderWatch()
    renderFiles()
    renderTransfers()
  }

  function apply(next: ValidatorState) {
    if (state && next.revision < state.revision) return
    if (!state || state.origin !== next.origin) {
      origin.value = next.origin
      loadFilter(next.filter)
    }
    if (!state || state.page !== next.page || JSON.stringify(state.filter) !== JSON.stringify(next.filter))
      el('list').scrollTop = 0
    state = next
    const count = next.transfers.filter(pending).length
    const activeRemoval = next.removal?.phase === 'running'
    const alarm = next.certificate || next.monitor?.error || next.removal?.failed || next.removal?.uncertain ||
      next.transfers.some((op) => op.status === 'error')
    const indicator = el('indicator')
    indicator.hidden = !count && !next.monitor && !alarm && !activeRemoval
    indicator.classList.toggle('val-alert', !!alarm)
    indicator.textContent = count ? String(count) : ''
    tab.title = next.certificate ? 'Проверьте сертификат Валидатора' : next.monitor?.error ||
      (activeRemoval ? 'Удаление прошивок с сервера' : next.monitor ? 'Мониторинг включён' : 'Валидатор прошивок (' + shiftCommandKey + 'L)')
    if (page.hidden && (next.removal?.phase === 'preparing' || next.removal?.phase === 'confirm')) dismissRemoval()
    render()
  }

  bridge.onValidator(apply)
  return {
    closeMenu: department.close,
    show(on: boolean) {
      page.hidden = !on
      if (!on) {
        key.value = ''
        department.close()
        if (dialog.open) dialog.close()
        if (state?.removal?.phase === 'preparing' || state?.removal?.phase === 'confirm') dismissRemoval()
        return
      }
      render()
      void send({ action: 'state' })
    },
  }
}
