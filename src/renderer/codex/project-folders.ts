import { createElement as icon, Folder, FolderOpen } from 'lucide'
import type { ChatProject, ChatRequest, ChatState, VmFolder } from '../../codex/api.ts'
import { node } from './codex-content.ts'

const el = (id: string) => document.getElementById('codex-' + id)!
const button = (id: string) => el(id) as HTMLButtonElement
const set = (id: string, value: string) => {
  if (el(id).textContent !== value) el(id).textContent = value
}
const status = { waiting: 'Ожидание ВМ', switching: 'Подключение…', ready: 'Подключена', error: 'Ошибка' }
const visiblePath = (path: string) => path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')

export function projectFolders(request: (cmd: ChatRequest) => Promise<ChatState | undefined>) {
  const dialog = el('folder-window') as HTMLDialogElement
  const close = button('folder-close'),
    refresh = button('folder-refresh'),
    unbind = button('folder-unbind')
  const list = el('folder-list'),
    note = el('folder-info')
  const bar = el('vm-project'),
    change = button('vm-folder'),
    retry = button('vm-project-retry')
  let state: ChatState | undefined
  let editing: ChatProject | undefined
  let busy = false
  let saving = false

  function info(message: string, error = false) {
    note.textContent = message
    note.hidden = !message
    note.classList.toggle('error', error)
  }

  async function bind(folder?: VmFolder) {
    const project = editing
    if (!project || busy || saving) return
    saving = true
    close.disabled = true
    info(folder ? 'Привязываем папку…' : 'Снимаем привязку…')
    const result = await request({
      action: 'bindProject',
      id: project.id,
      ...(folder && { folderId: folder.id }),
    })
    saving = false
    close.disabled = false
    if (editing !== project || !dialog.open) return
    if (result && !result.error) dialog.close()
    else {
      list.replaceChildren()
      info(result?.error || 'Не удалось сохранить привязку. Обновите список папок.', true)
    }
  }

  function row(folder: VmFolder, active: boolean, bound?: VmFolder) {
    const item = node('button')
    const linked = folder.id === bound?.id && bound.path === folder.path && bound.git === folder.git
    item.dataset.bound = String(linked)
    item.disabled = busy || linked
    const details = node('span')
    details.append(
      node('bdi', '', visiblePath(folder.path)),
      node('small', '', (active ? 'Текущая на ВМ · ' : '') + (folder.git ? 'Git включён' : 'Без Git')),
    )
    const label = linked ? 'Привязана' : bound ? 'Заменить' : 'Привязать'
    item.append(icon(active ? FolderOpen : Folder), details, node('strong', '', label))
    item.onclick = () => void bind(folder)
    return item
  }

  async function load() {
    const project = editing
    if (!project || busy) return
    const target = state?.target?.id
    list.replaceChildren()
    if (!target) {
      info('Для выбора папки подключите ВМ с Buffer512.')
      return
    }
    info('Получаем список из Buffer512…')
    const result = await request({ action: 'vmFolders' })
    if (editing !== project || !dialog.open || target !== state?.target?.id) return
    if (!result?.vmFolders || result.error) {
      info(result?.error || 'Не удалось получить список папок. Проверьте подключение к Buffer512.', true)
      return
    }
    const { folders, active } = result.vmFolders
    info(folders.length ? '' : 'В Buffer512 пока нет разрешённых папок.')
    const sorted = [...folders].sort((a, b) => Number(b.id === active) - Number(a.id === active))
    list.replaceChildren(...sorted.map((folder) => row(folder, folder.id === active, project.vmFolder)))
  }

  function show(project: ChatProject) {
    if (busy || dialog.open) return
    editing = project
    set('folder-project', project.name)
    set('folder-path', project.vmFolder ? visiblePath(project.vmFolder.path) : 'Папка не привязана')
    set('folder-target', state?.target?.title || '')
    unbind.hidden = !project.vmFolder
    dialog.showModal()
    void load()
  }
  unbind.onclick = () => void bind()
  refresh.onclick = () => void load()
  close.onclick = () => dialog.close()
  dialog.oncancel = (e) => {
    if (saving) e.preventDefault()
  }
  dialog.onclose = () => {
    if (dialog.open) return
    editing = undefined
    set('folder-project', '')
    set('folder-path', '')
    set('folder-target', '')
    list.replaceChildren()
    info('')
  }
  retry.onclick = () => void request({ action: 'retryProject' })

  function update(next: ChatState, wait: boolean) {
    const changed = state?.target?.id !== next.target?.id
    state = next
    busy = wait
    refresh.disabled = unbind.disabled = retry.disabled = change.disabled = busy
    if (dialog.open) {
      if (next.status !== 'ready' || !next.projects.some((p) => p.id === editing?.id)) dialog.close()
      else if (changed) {
        set('folder-target', next.target?.title || '')
        list.replaceChildren()
        info('Подключение к ВМ изменилось. Обновите список папок.')
      } else {
        for (const item of list.querySelectorAll('button'))
          item.disabled = busy || item.dataset.bound === 'true'
      }
    }
    const project = next.status === 'ready' ? next.projects.find((p) => p.id === next.projectId) : undefined
    bar.hidden = !project?.vmFolder
    if (!project?.vmFolder) {
      change.onclick = null
      change.title = ''
      set('vm-folder-name', '')
      set('vm-project-message', '')
      return
    }
    const { path, git } = project.vmFolder
    const phase = next.vmProject?.status ?? 'waiting'
    bar.dataset.status = phase
    const folder = visiblePath(path)
    change.title = [project.name, folder, git ? 'Git включён' : 'Без Git', 'Изменить привязку'].join('\n')
    set('vm-folder-name', folder.split('/').at(-1) || folder)
    change.onclick = () => show(project)
    set('vm-project-status', status[phase])
    retry.hidden = phase !== 'error'
    const message = next.vmProject?.message || (phase === 'error' ? 'Папка на ВМ недоступна.' : '')
    el('vm-project-message').hidden = !message
    set('vm-project-message', message)
  }
  return { show, update }
}
