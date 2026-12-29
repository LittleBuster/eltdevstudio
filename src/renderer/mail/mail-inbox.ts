import { createElement, Bell, Download, File, FileText, Folder, Inbox, Pencil } from 'lucide'
import { fold } from '../../mail/api.ts'
import type { InboxBody, InboxCommand, InboxState, MailFolder, InboxItem } from '../../mail/api.ts'
import { node } from '../codex/codex-content.ts'

const el = (id: string) => document.getElementById('mail-' + id)!
const field = (id: string) => el(id) as HTMLInputElement
const button = (id: string) => el(id) as HTMLButtonElement
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })
const day = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' })
const full = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })

export function inboxView(request: (cmd: InboxCommand) => Promise<void>, bytes: (n: number) => string) {
  const dialog = el('folder-dialog') as HTMLDialogElement
  const query = field('query')
  const name = field('folder-name')
  const contains = field('contains')
  const notify = field('folder-notify')
  const messages = el('messages')
  let state: InboxState
  let folder = ''
  let editing: MailFolder | undefined
  let selected: number | undefined
  let removing = false

  function preview() {
    const term = fold(contains.value.trim())
    const matches = term && state.items.filter(m => fold(m.subject).includes(term)).length
    el('match-count').textContent = term ? 'Совпадений среди загруженных писем — ' + matches : 'Укажите часть темы письма.'
    button('folder-save').disabled = !name.value.trim() || !term
    el('folder-error').hidden = true
    removing = false
    button('folder-delete').textContent = 'Удалить папку'
  }

  function edit(rule?: MailFolder) {
    editing = rule
    name.value = rule?.name ?? ''
    contains.value = rule?.contains ?? ''
    notify.checked = rule?.notify === true
    el('folder-title').textContent = rule ? 'Настроить папку' : 'Новая папка'
    button('folder-save').textContent = rule ? 'Сохранить' : 'Создать'
    button('folder-delete').hidden = !rule
    preview()
    dialog.showModal()
    name.focus()
  }
  name.oninput = contains.oninput = notify.onchange = preview
  button('folder-add').onclick = () => edit()
  button('folder-cancel').onclick = () => dialog.close()
  button('folder-delete').onclick = () => {
    if (removing && editing) return void request({ action: 'deleteFolder', id: editing.id })
    removing = true
    button('folder-delete').textContent = 'Подтвердить удаление'
  }
  el('rule').onsubmit = e => {
    e.preventDefault()
    void request({
      action: 'folder', id: editing?.id, name: name.value.trim(), contains: contains.value.trim(), notify: notify.checked,
    })
  }

  async function openFolder(id: string, uid?: number) {
    if (!state?.account || (id && id !== 'other' && !state.folders.some(rule => rule.id === id))) return
    folder = id
    query.value = ''
    selected = uid
    drawFolders()
    messages.scrollTop = 0
    const item = drawMessages()
    if (!item) {
      selected = undefined
      return
    }
    if (item.uid !== state.body?.uid) await request({ action: 'read', uid: item.uid })
    messages.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }

  function drawFolders() {
    const folders = el('folders')
    folders.replaceChildren()
    const subjects = state.items.map(m => fold(m.subject))
    const matched = new Set<number>()
    function row(id: string, title: string, count: number, rule?: MailFolder) {
      const line = node('div', 'mail-folder')
      const choose = node('button')
      choose.setAttribute('aria-pressed', String(folder === id))
      choose.title = rule ? title + ' · Тема содержит «' + rule.contains + '»' : title
      const icon = createElement(rule?.notify ? Bell : id ? Folder : Inbox)
      if (rule?.notify) {
        icon.classList.add('mail-bell')
        choose.title += ' · Системные уведомления включены'
        choose.setAttribute('aria-description', 'Системные уведомления включены')
      }
      choose.append(icon, node('span', '', title), node('small', '', String(count)))
      choose.onclick = () => void openFolder(id)
      line.append(choose)
      if (rule) {
        const settings = node('button')
        settings.setAttribute('aria-label', 'Настроить папку «' + title + '»')
        settings.title = 'Настроить фильтр, уведомления или удалить папку'
        settings.append(createElement(Pencil))
        settings.onclick = () => edit(rule)
        line.append(settings)
      }
      folders.append(line)
    }
    row('', 'Все входящие', subjects.length)
    for (const rule of state.folders) {
      const term = fold(rule.contains)
      let count = 0
      subjects.forEach((s, i) => {
        if (s.includes(term)) {
          count++
          matched.add(i)
        }
      })
      row(rule.id, rule.name, count, rule)
    }
    if (state.folders.length) row('other', 'Без папки', subjects.length - matched.size)
    else folders.append(node('p', '', 'Создайте папку для писем с похожей темой.'))
  }

  function drawFiles({ uid, files }: InboxBody) {
    const list = el('read-files')
    list.hidden = !files.length
    list.replaceChildren(...files.map(({ id, name, size, canOpen }) => {
      const row = node('div', 'mail-attachment')
      const main = node('button', 'mail-attachment-file')
      const info = node('span')
      const filename = node('bdi')
      // Ellipsize only the stem so the file type remains visible on narrow cards.
      const suffix = name.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? ''
      filename.append(node('span', '', name.slice(0, name.length - suffix.length)), suffix)
      const length = bytes(size)
      const label = canOpen ? 'Открыть' : 'Сохранить'
      const save = () => void request({ action: 'saveAttachment', uid, id })
      info.append(filename, node('small', '', length + ' · ' + label))
      main.append(createElement(canOpen ? FileText : File), info)
      main.title = label + ' «' + name + '»'
      main.setAttribute('aria-label', main.title + ', ' + length)
      main.onclick = canOpen ? () => void request({ action: 'openAttachment', uid, id }) : save
      row.append(main)
      if (canOpen) {
        const download = node('button', 'mail-attachment-save')
        download.append(createElement(Download))
        download.title = 'Сохранить «' + name + '»'
        download.setAttribute('aria-label', download.title)
        download.onclick = save
        row.append(download)
      } else main.append(createElement(Download))
      return row
    }))
  }

  function drawBody(item?: InboxItem) {
    const body = state.body
    const show = !!item && !!body && item.uid === body.uid
    el('placeholder').hidden = show
    el('message').hidden = !show
    if (!show) return
    el('read-subject').textContent = item.subject || 'Без темы'
    el('author').textContent = item.from || item.address || 'Отправитель не указан'
    el('read-address').textContent = item.from !== item.address ? item.address : ''
    el('date').textContent = item.date ? full.format(item.date) : ''
    drawFiles(body)
    if (el('body').textContent !== body.text) {
      el('body').textContent = body.text || 'Нет текста письма.'
      el('reader').scrollTop = 0
    }
  }

  function drawMessages() {
    const term = fold(query.value.trim())
    const filters = state.folders.filter(f => folder === 'other' || f.id === folder).map(f => fold(f.contains))
    const result = state.items.filter(item => {
      const subject = fold(item.subject)
      if (folder) {
        const matched = filters.some(value => subject.includes(value))
        if (folder === 'other' ? matched : !matched) return false
      }
      return !term || subject.includes(term) || fold(item.from + ' ' + item.address).includes(term)
    })
    const today = new Date().toDateString()
    const list = document.createDocumentFragment()
    for (const item of result) {
      const b = node('button', 'mail-summary')
      b.dataset.uid = String(item.uid)
      b.classList.toggle('unread', item.unread)
      b.setAttribute('aria-pressed', String(item.uid === selected))
      const time = new Date(item.date).toDateString() === today ? clock : day
      const from = node('strong', '', item.from || item.address || 'Без отправителя')
      const subject = node('span', '', item.subject || 'Без темы')
      b.title = from.textContent + '\n' + subject.textContent
      b.append(from, node('time', '', item.date ? time.format(item.date) : ''), subject)
      b.onclick = () => {
        selected = item.uid
        if (selected === state.body?.uid) drawMessages()
        else void request({ action: 'read', uid: item.uid })
      }
      list.append(b)
    }
    if (!result.length) list.append(node('p', '', term ? 'Нет совпадений' : 'В этой папке пока нет писем'))
    messages.replaceChildren(list)
    const item = result.find(m => m.uid === selected)
    drawBody(item)
    return item
  }

  query.oninput = () => { drawMessages(); messages.scrollTop = 0 }
  el('refresh').onclick = () => void request({ action: 'refresh' })
  el('more').onclick = () => void request({ action: 'more' })

  return {
    openFolder,
    render(next: InboxState, action?: string) {
      state = next
      if (action === 'folder' || action === 'deleteFolder') {
        if (state.error) {
          el('folder-error').textContent = state.error
          el('folder-error').hidden = false
          return
        }
        folder = action === 'folder'
          ? editing?.id ?? state.folders.find(f => f.name === name.value.trim())?.id ?? ''
          : ''
        selected = undefined
        query.value = ''
        dialog.close()
      }
      if (!state.account || action === 'configure') {
        query.value = ''
        folder = ''
        selected = undefined
        for (const id of ['body', 'read-files', 'read-subject', 'date', 'author', 'read-address']) el(id).textContent = ''
      }
      if (folder === 'other' ? !state.folders.length : !state.folders.some(f => f.id === folder)) folder = ''
      if (state.body && (action === 'trust' || action === 'read')) selected = state.body.uid
      if (!state.body) selected = undefined
      el('more').hidden = !state.more
      el('source').textContent = state.account ? state.account.host + ' · TLS' : ''
      el('sync-status').textContent = (state.updated ? 'Обновлено в ' + clock.format(state.updated) : '') +
        (!state.saved ? ' · Только сеанс' : '')
      drawFolders()
      drawMessages()
    },
  }
}
