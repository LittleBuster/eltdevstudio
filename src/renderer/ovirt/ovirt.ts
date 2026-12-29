import { createElement as icon, Monitor, Server } from 'lucide'
import type { CertificatePrompt, OvirtProfile, OvirtRequest, OvirtState, OvirtVm } from '../../ovirt/api.ts'
import { bridge } from '../vm/viewer.ts'
import { isMac, hostName } from '../shell/platform.ts'

const el = (id: string) => document.getElementById('ovirt-' + id)!
const field = (id: string) => el(id) as HTMLInputElement
const button = (id: string) => el(id) as HTMLButtonElement
const statuses = new Map([
  ['up', 'Работает'],
  ['down', 'Выключена'],
  ['paused', 'На паузе'],
  ['suspended', 'Приостановлена'],
  ['powering_up', 'Включается'],
  ['powering_down', 'Выключается'],
  ['wait_for_launch', 'В очереди'],
  ['reboot_in_progress', 'Перезапускается'],
  ['migrating', 'Миграция'],
  ['not_responding', 'Нет ответа'],
  ['unknown', 'Неизвестно'],
  ['unavailable', 'Недоступна'],
])

export function createConnections(closeMenus: () => void) {
  const trigger = document.getElementById('connections')!
  const dialog = el('window') as HTMLDialogElement
  const form = el('form') as HTMLFormElement
  const remember = field('remember')
  const username = field('username')
  const authProfile = field('profile')
  const password = field('password')
  const search = field('search')
  let data: OvirtState = { profiles: [], signedIn: [] }
  let selected: OvirtProfile | undefined
  let generation = 0
  let promptId: string | undefined
  let fromList = false

  function message(value = '', error = false) {
    el('message').hidden = !value
    el('message').classList.toggle('error', error)
    el('message').textContent = value
    if (error) el('message').scrollIntoView({ block: 'nearest' })
  }

  function display(page: 'form' | 'list' | 'removing' | 'trust') {
    for (const id of ['form', 'list', 'removing', 'trust']) el(id).hidden = page !== id
    dialog.querySelector<HTMLElement>('.ov-side')!.inert = page === 'trust'
    el('file').hidden = page === 'trust'
    message()
    password.value = ''
    const servers = el('servers')
    servers.replaceChildren()
    for (const p of data.profiles) {
      const row = document.createElement('button')
      const detail = document.createElement('span')
      const name = document.createElement('strong')
      const host = document.createElement('small')
      name.textContent = p.name
      host.textContent = new URL(p.address).host
      if (host.textContent === p.name) host.textContent = p.username
      detail.append(name, host)
      row.append(icon(Server), detail)
      row.title = [p.address, p.username].join(' · ')
      row.setAttribute('aria-pressed', String(p.id === selected?.id))
      row.onclick = () => select(p)
      servers.append(row)
    }
    button('add').setAttribute('aria-pressed', String(!selected))
  }

  // The Engine and encrypted profiles still use the same single account string.
  // Split on the final @ so an account such as user@realm@profile round-trips.
  function setLogin(login: string) {
    const at = login.lastIndexOf('@')
    const split = at > 0 && at < login.length - 1
    username.value = split ? login.slice(0, at) : login
    authProfile.value = split ? login.slice(at + 1) : ''
  }

  function apiLogin() {
    const user = username.value.trim()
    const profile = authProfile.value.trim().replace(/^@/, '')
    return user && profile ? user + '@' + profile : user
  }

  function hint() {
    const login = apiLogin()
    el('login-preview').textContent = login
    el('login-preview').title = login
    el('login-line').hidden = !login
    const changed =
      selected && (login !== selected.username || field('address').value.trim() !== selected.address)
    const reuse = !!selected && !changed && (selected.saved || data.signedIn.includes(selected.id))
    password.required = !reuse
    el('saved-cert').hidden = !selected?.fingerprint || field('address').value.trim() !== selected.address
    el('saved-fingerprint').textContent = selected?.fingerprint ?? ''
    password.placeholder = reuse ? 'Оставить текущий' : 'Введите пароль'
    el('hint').textContent =
      selected?.autoConnect.length && (changed || !remember.checked)
        ? 'Смена адреса, логина или отключение сохранения пароля сбросит выбор машин для автоподключения.'
        : remember.checked
          ? isMac
            ? 'Пароль защищён связкой ключей macOS. При запуске приложение войдёт на сервер и загрузит список ВМ.'
            : 'Пароль хранится в системном хранилище. При запуске приложение войдёт на сервер и загрузит список ВМ.'
          : 'Без сохранения пароля при следующем запуске потребуется войти заново.'
  }

  function confirmCertificate(cert: CertificatePrompt) {
    promptId = cert.id
    fromList = !el('list').hidden
    display('trust')
    el('trust-title').textContent = cert.previous
      ? 'Сертификат сервера изменился'
      : 'Доверять сертификату сервера?'
    el('trust-reason').textContent = cert.previous
      ? 'Сервер предъявил другой сертификат. Проверьте его, прежде чем отправлять пароль.'
      : `${isMac ? 'macOS' : 'Система'} не доверяет издателю сертификата. Имя сервера и срок действия проверены.`
    el('trust-address').textContent = cert.address
    el('issuer').textContent = cert.issuer
    el('expires').textContent = new Date(cert.expires).toLocaleDateString('ru-RU', { dateStyle: 'long' })
    el('fingerprint').textContent = cert.fingerprint
    el('previous').hidden = !cert.previous
    el('previous-fingerprint').textContent = cert.previous ?? ''
    button('reject').focus()
  }

  function backToLogin() {
    if (fromList) edit(selected)
    else {
      display('form')
      password.focus()
    }
  }

  button('reject').onclick = () => {
    promptId = undefined
    void bridge.ovirt({ type: 'cancel' }).catch(() => {})
    backToLogin()
  }
  button('accept').onclick = async () => {
    if (!promptId) return
    const id = promptId
    promptId = undefined
    const response = await send({ type: 'accept', id }, 'Проверяем сертификат и выполняем вход…')
    if (response) {
      search.value = ''
      list(response)
    } else if (dialog.open) {
      const error = el('message').textContent
      backToLogin()
      message(error || 'Повторите вход.', true)
    }
  }

  function edit(profile?: OvirtProfile) {
    selected = profile
    display('form')
    el('heading').textContent = !profile
      ? 'Добавить сервер oVirt'
      : profile.saved || data.signedIn.includes(profile.id)
        ? 'Настройки сервера'
        : 'Вход в oVirt'
    field('address').value = profile?.address ?? ''
    field('name').value = profile?.name ?? ''
    setLogin(profile?.username ?? '')
    remember.checked = !!profile?.saved
    button('delete').hidden = !profile
    button('back').hidden = !data.profiles.length
    hint()
    if (profile && password.required) password.focus()
    else field(profile ? 'name' : 'address').focus()
  }

  function renderMachines() {
    const p = selected!
    const filter = search.value.trim().toLocaleLowerCase()
    const rows = document.createDocumentFragment()
    const machines = data.id === p.id ? [...(data.machines ?? [])] : []
    // A VM can be removed or become invisible to the account. Keep its saved
    // checkbox accessible until the user clears it.
    for (const id of p.autoConnect) {
      if (!machines.some((vm) => vm.id === id)) machines.push({ id, name: id, status: 'unavailable' })
    }
    machines.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }))
    for (const vm of machines) {
      if (filter && !vm.name.toLocaleLowerCase().includes(filter)) continue
      rows.append(machineRow(p, vm))
    }
    if (!rows.childElementCount) {
      const empty = document.createElement('p')
      empty.textContent = filter ? 'Таких машин нет.' : 'У этой учётной записи нет доступных машин.'
      rows.append(empty)
    }
    el('vms').replaceChildren(rows)
    el('auto-note').textContent = p.saved
      ? 'При запуске Eltex Developer Studio подключится только к отмеченным работающим ВМ. Выключенные машины останутся выключенными.'
      : `Для автоподключения нажмите «Настроить» и сохраните пароль на этом ${hostName}.`
  }

  function machineRow(p: OvirtProfile, vm: OvirtVm) {
    const row = document.createElement('div')
    row.dataset.vm = vm.id
    row.dataset.status = vm.status
    const name = document.createElement('div')
    const label = document.createElement('span')
    label.textContent = label.title = vm.name
    name.append(icon(Monitor), label)
    const state = document.createElement('span')
    state.textContent = statuses.get(vm.status) ?? 'Не готова'
    state.title = vm.status
    const toggle = document.createElement('label')
    const auto = document.createElement('input')
    auto.type = 'checkbox'
    auto.checked = p.autoConnect.includes(vm.id)
    auto.disabled = !p.saved
    auto.setAttribute('aria-label', 'Подключаться при запуске · ' + vm.name)
    toggle.title = p.saved ? 'Подключаться при запуске Eltex Developer Studio' : 'Сначала сохраните пароль сервера'
    auto.onchange = async () => {
      const enabled = auto.checked
      const result = await send({ type: 'auto', id: p.id, vmId: vm.id, enabled })
      if (!result) {
        auto.checked = !enabled
        return
      }
      selected = result.profiles.find((item) => item.id === p.id)
      if (vm.status === 'unavailable' && !enabled) renderMachines()
    }
    toggle.append(auto)
    const connect = document.createElement('button')
    connect.textContent = 'Подключить'
    connect.disabled = vm.status !== 'up'
    connect.setAttribute('aria-label', 'Подключить · ' + vm.name)
    connect.onclick = async () => {
      if (await send({ type: 'connect', id: p.id, vmId: vm.id })) dialog.close()
    }
    row.append(name, state, toggle, connect)
    return row
  }

  function busy(value: boolean) {
    dialog.setAttribute('aria-busy', String(value))
    for (const element of dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      '.ov-layout button, .ov-layout input',
    )) {
      if (value && !element.disabled) {
        element.dataset.wait = ''
        element.disabled = true
      } else if (!value && 'wait' in element.dataset) {
        delete element.dataset.wait
        element.disabled = false
      }
    }
  }

  async function send(req: OvirtRequest, progress = '') {
    const current = ++generation
    busy(true)
    message(progress)
    const result = await bridge.ovirt(req).catch(
      (): OvirtState => ({
        ...data,
        error: 'Не удалось получить ответ от приложения.',
      }),
    )
    if (current !== generation || !dialog.open) return
    busy(false)
    if (result.error) {
      message(result.error, true)
      return
    }
    if (result.certificate) {
      confirmCertificate(result.certificate)
      return
    }
    message()
    data = result
    return result
  }

  function list(result: OvirtState) {
    selected = result.profiles.find((p) => p.id === result.id)!
    display('list')
    el('account').textContent = selected.username + ' · ' + new URL(selected.address).host
    el('account').title = el('account').textContent
    renderMachines()
  }

  async function select(p?: OvirtProfile, refresh = false) {
    if (!p || (!p.saved && !data.signedIn.includes(p.id))) return edit(p)
    selected = p
    display('list')
    el('account').textContent = p.username + ' · ' + new URL(p.address).host
    data.machines = undefined
    el('vms').replaceChildren()
    el('auto-note').textContent = ''
    search.value = ''
    const response = await send({ type: 'list', id: p.id, refresh }, 'Получаем список виртуальных машин…')
    if (response) list(response)
    else if (dialog.open && !promptId && selected?.id === p.id && p.autoConnect.length) renderMachines()
  }

  form.oninput = hint
  form.onsubmit = async (event) => {
    event.preventDefault()
    if (!username.value.trim() || /(^@|@$)/.test(username.value.trim())) {
      message('Укажите логин без лишнего знака @.', true)
      username.focus()
      return
    }
    if (authProfile.value.trim() && !/^@?[^@]+$/.test(authProfile.value.trim())) {
      message('Укажите один профиль oVirt из поля Profile на портале.', true)
      authProfile.focus()
      return
    }
    const draft = {
      id: selected?.id,
      address: field('address').value,
      name: field('name').value,
      username: apiLogin(),
      password: password.value,
      remember: remember.checked,
    }
    password.value = ''
    const saving = send({ type: 'save', draft }, 'Проверяем вход в oVirt…')
    draft.password = ''
    const response = await saving
    if (response) {
      search.value = ''
      list(response)
    } else if (dialog.open && !promptId) password.focus()
  }
  search.oninput = renderMachines
  button('add').onclick = () => edit()
  button('edit').onclick = () => edit(selected)
  button('refresh').onclick = () => select(selected, true)
  button('back').onclick = () => select(selected ?? data.profiles[0])
  button('delete').onclick = () => {
    display('removing')
    el('removing-text').textContent =
      'Профиль «' +
      selected!.name +
      `», пароль и настройки автоподключения будут удалены с этого ${hostName}. Открытые сеансы продолжат работу.`
    button('keep').focus()
  }
  button('keep').onclick = () => edit(selected)
  button('confirm').onclick = async () => {
    const response = await send({ type: 'remove', id: selected!.id })
    if (response) void select(response.profiles[0])
  }
  button('file').onclick = () => {
    dialog.close()
    bridge.open()
  }
  button('close').onclick = () => dialog.close()
  dialog.onclose = () => {
    generation++
    if (promptId || dialog.getAttribute('aria-busy') === 'true')
      void bridge.ovirt({ type: 'cancel' }).catch(() => {})
    promptId = undefined
    el('trust').hidden = true
    dialog.querySelector<HTMLElement>('.ov-side')!.inert = false
    el('file').hidden = false
    busy(false)
    password.value = ''
    trigger.setAttribute('aria-expanded', 'false')
  }
  return async function show() {
    if (dialog.open) return
    closeMenus()
    if (document.pointerLockElement) document.exitPointerLock()
    const previous = selected?.id
    form.hidden = el('list').hidden = el('removing').hidden = true
    dialog.showModal()
    trigger.setAttribute('aria-expanded', 'true')
    const response = await send({ type: 'state' })
    if (response)
      await select(
        response.profiles.find((p) => p.id === previous) ??
          response.profiles.find((p) => response.signedIn.includes(p.id)) ??
          response.profiles[0],
      )
  }
}
