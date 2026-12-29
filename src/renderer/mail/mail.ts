import { createElement, Folder, FolderPlus, Inbox, Mail, MailOpen, Paperclip, RadioTower, Send, X } from 'lucide'
import type { InboxCommand, InboxState, MailAccount, MailCertificate, MailCommand, MailReceipt, MailState } from '../../mail/api.ts'
import { node } from '../codex/codex-content.ts'
import { inboxView } from './mail-inbox.ts'
import { listbox } from '../shell/listbox.ts'
import { bridge } from '../vm/viewer.ts'

export const mailIcons = { Mail, MailOpen, RadioTower, Send, Folder, FolderPlus, Inbox }
const el = (id: string) => document.getElementById('mail-' + id)!
const field = (id: string) => el(id) as HTMLInputElement
const button = (id: string) => el(id) as HTMLButtonElement
const clock = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'short' })
const addresses = ['to', 'cc', 'bcc']
const draftFields = [...addresses, 'subject', 'text']

export function createMailPage(bytes: (n: number) => string, closeMenus: () => void) {
  const page = el('page')
  const security = listbox(button('security'), closeMenus)
  const password = field('password')
  const folderView = inboxView(run, bytes)
  const confirm = el('confirm') as HTMLDialogElement
  const form = el('config') as HTMLFormElement
  let incoming = true
  let editing = false
  let busy = false
  let inbox: InboxState | undefined
  let smtp: MailState | undefined
  let pendingAction: string | undefined
  let autoFrom = true
  let timer: number | undefined
  let destination: { id: string; uid: number } | undefined
  const state = () => incoming ? inbox : smtp
  const protocol = () => incoming ? 'IMAP' : 'SMTP'
  const method = () => button('security').value as MailAccount['security']

  function notice(value = '', error = false) {
    const n = el('notice')
    n.hidden = !value
    n.textContent = value
    n.classList.toggle('mail-error', error)
  }

  function account() {
    return {
      host: field('host').value.trim(), port: Number(field('port').value), login: field('login').value.trim(),
    }
  }

  function validation() {
    const { host, port, login } = account()
    const old = state()?.account
    const reuse = !!old && host === old.host && port === old.port && login === old.login &&
      (incoming || smtp?.account?.security === method())
    password.placeholder = reuse ? 'Пароль не изменён' : 'Введите пароль'
    button('save').disabled = !host || !login || (!reuse && !password.value) || !Number.isInteger(port) ||
      port <= 0 || port > 65535 || (!incoming && !field('from').value.trim())
  }

  function setup() {
    const a = state()?.account
    field('host').placeholder = incoming ? 'imap.example.org' : 'smtp.example.org'
    field('host').value = a?.host ?? ''
    field('port').value = String(a?.port ?? (incoming ? 993 : 587))
    security.set(incoming ? 'tls' : smtp?.account?.security ?? 'starttls')
    button('security').disabled = incoming
    field('login').value = a?.login ?? ''
    password.value = ''
    field('name').value = smtp?.account?.name ?? ''
    field('from').value = smtp?.account?.from ?? ''
    autoFrom = !field('from').value || field('from').value === field('login').value
    field('remember').checked = !a || !!state()?.saved
    form.querySelectorAll<HTMLElement>('.mail-out-field').forEach(label => { label.hidden = incoming })
    el('config-title').textContent = incoming ? 'Входящая почта' : 'Исходящая почта'
    el('host-label').textContent = 'Сервер ' + protocol()
    el('config-hint').textContent = incoming ? 'Подключите IMAP для чтения писем и сортировки по теме.' :
      'Подключите SMTP для отправки писем и файлов.'
    validation()
  }

  function certificate(cert: MailCertificate) {
    el('cert-title').textContent = cert.changed ? 'Сертификат сервера изменился' : 'Проверка сертификата'
    el('cert-host').textContent = protocol() + ' · ' + cert.host + ':' + cert.port
    el('subject-name').textContent = cert.subject || '—'
    el('issuer').textContent = cert.issuer || '—'
    el('expires').textContent = new Date(cert.expires).toLocaleString('ru-RU')
    el('fingerprint').textContent = cert.fingerprint
    const sending = !incoming && smtp?.pendingSend
    el('trust-info').textContent = 'Сверьте отпечаток с администратором перед входом. ' +
      (sending ? 'При подтверждении письмо будет отправлено.' : 'Доверие действует только для этого сервера и порта.')
    el('trust').querySelector('span')!.textContent = sending ? 'Доверять и отправить' : 'Доверять и продолжить'
  }

  function draftButtons() {
    button('clear').disabled = !draftFields.some(key => field(key).value) && !smtp?.attachments.length
    button('send').disabled = !smtp?.account || !addresses.some(key => field(key).value.trim())
  }

  function compose() {
    if (!smtp) return
    const a = smtp.account
    el('endpoint').textContent = a ? a.host + ':' + a.port : ''
    el('protection').querySelector('span')!.textContent = (a?.security === 'tls' ? 'SSL/TLS' : 'STARTTLS') +
      (smtp.fingerprint ? ' · Сертификат подтверждён' : '')
    el('protection').title = smtp.fingerprint ?? ''
    el('persistence').textContent = smtp.saved ? 'Данные входа сохранены' : 'Данные входа только на этот сеанс'
    el('files').hidden = !smtp.attachments.length
    el('files').replaceChildren(...smtp.attachments.map(file => {
      const row = node('span', 'mail-file')
      const remove = node('button')
      remove.setAttribute('aria-label', 'Убрать ' + file.name)
      remove.onclick = () => void run({ action: 'remove', id: file.id })
      remove.append(createElement(X))
      row.title = file.name
      row.append(createElement(Paperclip), node('bdi', '', file.name), node('small', '', bytes(file.size)), remove)
      return row
    }))
    const total = smtp.attachments.reduce((n, file) => n + file.size, 0)
    el('size').textContent = total ? bytes(total) + ' из 20 МиБ' : 'До 20 МиБ'
    el('empty').hidden = !!smtp.history.length
    el('history').replaceChildren(...smtp.history.map(receipt => {
      const row = node('div', 'mail-receipt')
      row.append(node('time', '', clock.format(receipt.date)), node('strong', '', receipt.subject || 'Без темы'),
        node('p', '', receipt.accepted.join(', ')))
      if (receipt.rejected.length) row.append(node('p', 'mail-error', 'Отклонены · ' + receipt.rejected.join(', ')))
      return row
    }))
    draftButtons()
  }

  function display(action?: string) {
    const data = state()
    const a = data?.account
    const cert = data?.certificate
    const formOpen = editing || !a
    const workspace = !formOpen && !cert
    el('setup').hidden = workspace
    el('inbox').hidden = !workspace || !incoming
    el('workspace').hidden = !workspace || incoming
    form.hidden = !!cert || !formOpen
    el('certificate').hidden = !cert
    el('forget').hidden = el('cancel').hidden = !a
    el('sender').textContent = incoming ? inbox?.account?.login || '' : smtp?.account?.from || ''
    el('settings').hidden = !a || !!cert
    el('settings').setAttribute('aria-expanded', String(editing))
    el('settings').querySelector('span')!.textContent = 'Настройки ' + protocol()
    button('incoming').setAttribute('aria-pressed', String(incoming))
    button('outgoing').setAttribute('aria-pressed', String(!incoming))
    if (cert) certificate(cert)
    if (formOpen && !cert) validation()
    if (incoming && inbox) folderView.render(inbox, action)
    if (!incoming) compose()
  }

  function resetDraft(remaining?: MailReceipt) {
    for (const key of draftFields) {
      if (!remaining) field(key).value = ''
      else if (addresses.includes(key)) {
        const rejected = new Set(remaining.rejected)
        field(key).value = field(key).value.split(/[,;]/).map(v => v.trim()).filter(v => {
          const [user, domain] = v.split('@')
          if (!domain) return false
          return rejected.has(user + '@' + URL.parse('https://' + domain)?.hostname)
        }).join(', ')
      }
    }
    copies(!!field('cc').value || !!field('bcc').value)
    draftButtons()
  }

  function working(active: boolean) {
    busy = active
    for (const id of ['config', 'workspace', 'certificate', 'inbox', 'rule']) el(id).inert = active
    for (const id of ['incoming', 'outgoing', 'settings']) button(id).disabled = active || !!state()?.certificate
    el('indicator').hidden = !active
    page.setAttribute('aria-busy', String(active))
  }

  function visit() {
    if (!destination || page.hidden || busy || editing || state()?.certificate) return
    const dialog = document.querySelector('dialog[open]')
    if (dialog) {
      dialog.addEventListener('close', visit, { once: true })
      return
    }
    if (!incoming || !inbox) select(true)
    if (!inbox || busy || inbox.certificate) return
    const { id, uid } = destination
    destination = undefined
    void folderView.openFolder(id, uid)
  }

  bridge.onInboxUpdate(next => {
    // Keep an unopened mailbox lazy, and don't disturb SMTP or a pending form.
    if (!inbox || (incoming && busy)) return
    inbox = next
    if (incoming && !editing) {
      notice(next.error, !!next.error)
      display()
      working(false)
    }
  })

  async function run(cmd: InboxCommand | MailCommand) {
    if (busy) return
    const action = cmd.action === 'trust' ? pendingAction : cmd.action
    if (cmd.action === 'configure') password.value = ''
    working(true)
    const progress = action === 'send' ? 'Отправляем письмо…' :
      action === 'openAttachment' ? 'Открываем вложение…' :
      action === 'saveAttachment' ? 'Сохраняем вложение…' :
      action === 'configure' || action === 'verify' ? 'Проверяем сертификат и данные входа…' :
      action === 'refresh' || action === 'more' || action === 'read' ? 'Получаем почту…' : ''
    notice(progress)
    try {
      if (incoming) inbox = await bridge.inbox(cmd as InboxCommand)
      else smtp = await bridge.mail(cmd as MailCommand)
      const data = state()!
      pendingAction = data.certificate ? (!incoming && smtp?.pendingSend ? 'send' : action) : undefined
      if (data.certificate) notice()
      else if (!incoming && smtp?.sent) {
        const { sent } = smtp
        resetDraft(sent.rejected.length ? sent : undefined)
        notice(sent.rejected.length ? 'Письмо принято для ' + sent.accepted.length +
          ' адресатов. В черновике остались отклонённые адреса — ' + sent.rejected.join(', ') :
          'SMTP-сервер принял письмо.' + (data.error ? ' ' + data.error : ''), !!sent.rejected.length || !!data.error)
      } else {
        notice(data.error || (incoming ? inbox?.notice : action === 'verify' ? 'Вход на SMTP-сервер выполнен.' : ''), !!data.error)
        if (!data.error) {
          if (action === 'configure' || action === 'forget') {
            editing = false
            if (action === 'forget' && !incoming) resetDraft()
            if (action === 'configure' && !data.saved && field('remember').checked)
              notice('Хранилище недоступно. Данные входа действуют только до закрытия приложения.', true)
          }
          if (action === 'clear') resetDraft()
        }
      }
      if (action === 'state' || action === 'forget') setup()
      display(action)
    } catch {
      notice(action === 'send' ? 'Нет подтверждения отправки. Проверьте доставку перед повтором.' :
        'Не удалось получить ответ от почтового клиента.', true)
      validation()
    } finally {
      working(false)
      if (state()) visit()
    }
    if (action === 'state' && incoming && inbox?.account && !inbox.updated && !inbox.error && !inbox.certificate && !page.hidden)
      await run({ action: 'refresh' })
  }

  function select(receive: boolean) {
    if (busy || state()?.certificate) return
    incoming = receive
    editing = false
    notice(incoming ? inbox?.error : '', incoming && !!inbox?.error)
    setup()
    display()
    working(false)
    if (!state()) void run({ action: 'state' })
    else if (incoming && inbox?.account && !inbox.certificate && !inbox.folders.some(f => f.notify) &&
      Date.now() - (inbox.updated ?? 0) > 60_000) void run({ action: 'refresh' })
  }
  el('incoming').onclick = () => { if (!incoming) select(true) }
  el('outgoing').onclick = () => { if (incoming) select(false) }
  el('settings').onclick = el('cancel').onclick = () => {
    editing = !editing
    notice()
    setup()
    display()
    working(false)
    visit()
  }
  button('security').onchange = () => {
    if (['', '465', '587'].includes(field('port').value)) field('port').value = method() === 'tls' ? '465' : '587'
    validation()
  }
  form.oninput = e => {
    if (e.target === field('from')) autoFrom = !field('from').value
    if (!incoming && autoFrom && e.target === field('login')) {
      const login = field('login').value
      field('from').value = login.includes('@') ? login : ''
    }
    validation()
  }
  form.onsubmit = e => {
    e.preventDefault()
    if (button('save').disabled) return
    const auth = { action: 'configure' as const, password: password.value, remember: field('remember').checked }
    void run(incoming ? { ...auth, account: account() } :
      { ...auth, account: { ...account(), name: field('name').value, from: field('from').value, security: method() } })
  }
  el('trust').onclick = () => {
    const cert = state()?.certificate
    if (cert) void run({ action: 'trust', host: cert.host, port: cert.port, fingerprint: cert.fingerprint })
  }
  el('reject').onclick = () => void run({ action: 'reject' })
  function ask(forget: boolean) {
    el('question').textContent = forget ? 'Забыть аккаунт ' + protocol() + '?' : 'Очистить черновик?'
    el('consequence').textContent = forget && incoming ?
      'Локальные папки и настройки IMAP будут удалены. Письма на сервере сохранятся.' :
      forget ? 'Настройки SMTP, журнал отправок и текущий черновик будут удалены.' : 'Текст и вложения будут убраны из письма.'
    el('yes').textContent = forget ? 'Забыть' : 'Очистить'
    el('yes').onclick = () => {
      confirm.close()
      void run({ action: forget ? 'forget' : 'clear' })
    }
    confirm.showModal()
  }
  el('forget').onclick = () => ask(true)
  el('clear').onclick = () => ask(false)
  el('no').onclick = () => confirm.close()
  el('verify').onclick = () => void run({ action: 'verify' })
  el('attach').onclick = () => void run({ action: 'attach' })
  function copies(show: boolean) {
    el('extra').hidden = !show
    el('copies').setAttribute('aria-expanded', String(show))
  }
  el('copies').onclick = () => {
    if (!field('cc').value && !field('bcc').value) copies(el('extra').hidden)
    else field('cc').focus()
  }
  el('workspace').oninput = draftButtons
  el('send').onclick = () => void run({ action: 'send', draft: {
    to: field('to').value, cc: field('cc').value, bcc: field('bcc').value,
    subject: field('subject').value, text: field('text').value,
  } })

  return {
    closeMenu: security.close,
    openFolder(id: string, uid: number) {
      destination = { id, uid }
      visit()
    },
    show(on: boolean) {
      page.hidden = !on
      window.clearInterval(timer)
      if (!on) {
        password.value = ''
        validation()
        return
      }
      if (!state() && !busy) select(incoming)
      const refresh = () => {
        if (incoming && !busy && !editing && inbox?.account && !inbox.certificate && !inbox.folders.some(f => f.notify) &&
          !document.querySelector('dialog[open]') && Date.now() - (inbox.updated ?? 0) > 60_000)
          void run({ action: 'refresh' })
      }
      refresh()
      timer = window.setInterval(refresh, 60_000)
    },
  }
}
