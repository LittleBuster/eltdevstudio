import {
  createElement as icon,
  Ellipsis,
  Folder,
  FolderOpen,
  FolderInput,
  FolderSymlink,
  Inbox,
  ChevronRight,
  Plus,
  Pencil,
  Trash2,
  X,
  type IconNode,
} from 'lucide'
import type { ChatState, ChatProject, ChatThread, ChatRequest } from '../../codex/api.ts'
import { node } from './codex-content.ts'
import { clamp } from '../vm/geometry.ts'
import { announceSize, resizeHandle } from '../shell/panel.ts'
import { projectFolders } from './project-folders.ts'

export type OpenChat = { action: 'new'; projectId?: string } | { action: 'resume'; id: string }
const el = (id: string) => document.getElementById('codex-' + id)!
const button = (id: string) => el(id) as HTMLButtonElement
const key = 'spicebridge512.codex.projects'
const loose = { id: '', name: 'Без проекта' }
const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })
const day = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' })
function action(glyph: IconNode, label: string, run: () => void, className = '') {
  const b = node('button', className)
  b.title = label
  b.setAttribute('aria-label', label)
  b.append(icon(glyph))
  b.onclick = run
  return b
}

export function projectSidebar(
  request: (cmd: ChatRequest) => Promise<ChatState | undefined>,
  open: (cmd: OpenChat) => Promise<void>,
  focus: () => void,
) {
  const body = el('body'),
    nav = el('projects'),
    list = el('project-list'),
    shade = el('project-shade'),
    grip = el('project-resizer')
  const toggle = button('project-toggle'),
    add = button('add-project'),
    refresh = button('project-refresh')
  const search = el('project-search') as HTMLInputElement
  const menu = el('project-menu'),
    form = el('project-form') as HTMLFormElement,
    name = el('project-name') as HTMLInputElement
  const breadcrumb = el('breadcrumb')
  const folders = projectFolders(request)
  const pageSize = 50
  const limits = new Map<string, number>()
  let state: ChatState | undefined,
    main = false,
    busy = false,
    shown = true,
    compact = false,
    drawer = false
  let width = 266,
    signature = '',
    active = '',
    collapsed = new Set<string>()
  let contentChanged = true
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}')
    shown = saved.shown !== false
    if (Number.isInteger(saved.width)) width = clamp(saved.width, 216, 420)
    if (Array.isArray(saved.collapsed))
      collapsed = new Set(saved.collapsed.filter((v: unknown) => typeof v === 'string'))
  } catch {
    /* Start with an expanded list. */
  }
  function save() {
    try {
      localStorage.setItem(key, JSON.stringify({ shown, width, collapsed: [...collapsed] }))
    } catch {
      /* Session only. */
    }
  }
  function size(px = width) {
    const max = Math.min(420, Math.max(216, body.clientWidth - (compact ? 42 : 380)))
    const actual = clamp(Math.round(px), 216, max)
    nav.style.width = actual + 'px'
    announceSize(grip, 216, max, actual)
  }
  const cancelDrag = resizeHandle(
    grip,
    nav,
    size,
    (px = 266) => {
      width = px
      size()
      save()
    },
    'trailing',
  )
  function layout() {
    const narrow = body.clientWidth < 610
    if (compact !== narrow) drawer = false
    compact = narrow
    const available = main && state?.status === 'ready'
    const show = available && (compact ? drawer : shown)
    toggle.hidden = !available
    toggle.title = show ? 'Скрыть проекты и чаты' : 'Показать проекты и чаты'
    toggle.setAttribute('aria-label', toggle.title)
    toggle.setAttribute('aria-expanded', String(show))
    shade.hidden = !(compact && show)
    el('conversation').inert = !shade.hidden
    nav.classList.toggle('drawer', compact)
    nav.hidden = !show
    if (show) {
      size()
      render()
    } else {
      cancelDrag()
      closeMenu()
      cancelEdit()
    }
  }
  new ResizeObserver(() => {
    if (main) {
      cancelDrag()
      layout()
    }
  }).observe(body)
  function showPanel(on: boolean) {
    if (compact) drawer = on
    else {
      shown = on
      save()
    }
    layout()
    if (on) search.focus()
    else focus()
  }
  toggle.onclick = () => showPanel(nav.hidden)
  shade.onclick = () => showPanel(false)
  refresh.onclick = () => void request({ action: 'history' })
  search.oninput = () => {
    contentChanged = true
    render()
  }
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.key !== 'Escape' || nav.hidden || document.querySelector('dialog[open]'))
      return
    if (menu.matches(':popover-open')) closeMenu()
    else if (!form.hidden) cancelEdit()
    else if (nav.contains(document.activeElement) && search.value) {
      search.value = ''
      contentChanged = true
      render()
      search.focus()
    } else if (compact) showPanel(false)
    else return
    e.preventDefault()
  })
  function reveal(id: string, threadId?: string) {
    if (collapsed.delete(id)) save()
    search.value = ''
    contentChanged = true
    render()
    const row = threadId
      ? list.querySelector('[data-thread-id="' + CSS.escape(threadId) + '"]')
      : list.querySelector('[data-project-id="' + CSS.escape(id) + '"]')
    row?.querySelector('.cx-folder-row')?.scrollIntoView({ block: 'nearest' })
    if (threadId) row?.scrollIntoView({ block: 'nearest' })
  }
  async function choose(cmd: OpenChat) {
    if (busy) return
    cancelEdit()
    if (compact) showPanel(false)
    await open(cmd)
    if (state && !state.error) reveal(state.projectId ?? '', state.threadId)
  }

  // Keep the editor outside the list so a history refresh cannot discard input.
  type Edit = { action: 'createProject' } | { action: 'renameProject' | 'renameThread'; id: string }
  let editing: Edit | undefined
  function cancelEdit() {
    editing = undefined
    form.hidden = true
    name.value = ''
    form.querySelector('p')!.textContent = ''
  }
  function edit(cmd: Edit, value = '') {
    closeMenu()
    editing = cmd
    form.hidden = false
    name.maxLength = cmd.action === 'renameThread' ? 140 : 80
    form.querySelector('label')!.textContent =
      cmd.action === 'createProject'
        ? 'Новый проект'
        : cmd.action === 'renameThread'
          ? 'Название чата'
          : 'Название проекта'
    name.placeholder = cmd.action === 'renameThread' ? 'Название чата' : 'Название проекта'
    form.querySelector('p')!.textContent = ''
    name.value = value
    name.focus()
    name.select()
  }
  add.onclick = () => edit({ action: 'createProject' })
  name.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      if (!event.repeat) form.requestSubmit()
    }
  }
  form.querySelector<HTMLButtonElement>('[type=button]')!.onclick = () => {
    cancelEdit()
    add.focus()
  }
  form.onsubmit = async (e) => {
    e.preventDefault()
    const cmd = editing,
      value = name.value.trim()
    if (!cmd || busy) return
    if (!value) {
      name.focus()
      return
    }
    const result = await request({ ...cmd, name: value })
    if (cmd !== editing) return
    if (!result || result.error) {
      form.querySelector('p')!.textContent = result?.error || 'Не удалось сохранить название.'
      name.focus()
      return
    }
    cancelEdit()
    if (cmd.action === 'renameThread')
      reveal(result.threads.find((t) => t.id === cmd.id)?.projectId ?? '', cmd.id)
    else
      reveal(
        cmd.action === 'createProject'
          ? (result.projects.find((p) => p.name === value.normalize('NFC'))?.id ?? '')
          : cmd.id,
      )
  }
  async function move(id: string, projectId: string) {
    if (busy) return
    const result = await request({ action: 'moveThread', id, projectId: projectId || undefined })
    if (result && !result.error) reveal(projectId, id)
  }
  function closeMenu() {
    if (menu.matches(':popover-open')) menu.hidePopover()
    menu.replaceChildren()
  }
  function option(glyph: IconNode, label: string, run: () => void) {
    const b = action(glyph, label, () => {
      closeMenu()
      run()
    })
    b.append(node('span', '', label))
    return b
  }
  function popup(anchor: HTMLElement, ...items: HTMLElement[]) {
    menu.replaceChildren(...items)
    menu.showPopover()
    const r = anchor.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.left - 8)) + 'px'
    menu.style.top = clamp(r.bottom + 4, 8, window.innerHeight - menu.offsetHeight - 8) + 'px'
    menu.querySelector('button')?.focus({ preventScroll: true })
  }
  function more(item: ChatProject | ChatThread) {
    const thread = 'title' in item
    const b = action(
      Ellipsis,
      thread ? 'Действия с чатом' : 'Действия с проектом',
      () => {
        if (busy) return
        const rename = option(Pencil, 'Переименовать', () =>
          edit(
            { action: thread ? 'renameThread' : 'renameProject', id: item.id },
            thread ? item.title : item.name,
          ),
        )
        if (thread) {
          const destinations = groups().filter((g) => g.id !== (item.projectId ?? ''))
          const transfer = option(FolderInput, 'Переместить в проект', () =>
            popup(
              b,
              node('strong', '', 'Переместить в проект'),
              ...destinations.map((g) =>
                option(g.id ? Folder : Inbox, g.name, () => void move(item.id, g.id)),
              ),
            ),
          )
          transfer.disabled = !destinations.length
          if (transfer.disabled) transfer.title = 'Сначала создайте проект'
          popup(b, rename, transfer)
        } else {
          const remove = option(Trash2, 'Убрать проект', () =>
            popup(
              b,
              node('p', '', 'Убрать «' + item.name + '»? Чаты останутся в разделе «Без проекта».'),
              option(Trash2, 'Убрать', async () => {
                const result = await request({ action: 'removeProject', id: item.id })
                if (result && !result.error) {
                  collapsed.delete(item.id)
                  save()
                  reveal('')
                }
              }),
              option(X, 'Отмена', () => b.focus()),
            ),
          )
          const enter = option(FolderOpen, 'Открыть проект', () => {
            const last = state?.threads
              .filter((t) => t.projectId === item.id)
              .sort((a, b) => b.updatedAt - a.updatedAt)[0]
            void choose(last ? { action: 'resume', id: last.id } : { action: 'new', projectId: item.id })
          })
          const bind = option(FolderSymlink, 'Папка на ВМ', () => folders.show(item))
          bind.setAttribute('aria-haspopup', 'dialog')
          bind.setAttribute('aria-controls', 'codex-folder-window')
          popup(b, enter, bind, rename, remove)
        }
      },
      'cx-more',
    )
    b.setAttribute('aria-haspopup', 'true')
    b.disabled = busy
    return b
  }
  list.onscroll = closeMenu
  // Only ids originating in this window are accepted. OS file drops continue
  // to be handled by the viewer and the composer.
  let dragging: string | undefined
  function threadRow(t: ChatThread) {
    const row = node('div', 'cx-thread-row')
    const b = node('button', 'cx-thread')
    b.dataset.threadId = t.id
    b.disabled = busy
    b.setAttribute('aria-current', String(t.id === state?.threadId))
    const date = new Date(t.updatedAt)
    const stamp =
      Number.isFinite(date.getTime()) && t.updatedAt > 0
        ? (date.toDateString() === new Date().toDateString() ? time : day).format(date)
        : ''
    b.title = t.title
    b.append(node('span', '', t.title || 'Новый чат'), node('time', '', stamp))
    b.onclick = () => void choose({ action: 'resume', id: t.id })
    b.draggable = !busy
    b.ondragstart = (e) => {
      if (!e.dataTransfer || busy) return e.preventDefault()
      dragging = t.id
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('application/x-spicebridge-thread', t.id)
    }
    b.ondragend = () => {
      dragging = undefined
      list.querySelector('.cx-drop')?.classList.remove('cx-drop')
    }
    row.append(b, more(t))
    return row
  }
  function groups() {
    return [...(state?.projects ?? []), loose]
  }
  function groupRow(p: ChatProject, threads: ChatThread[], filtered: boolean) {
    const group = node('div', 'cx-project')
    group.dataset.projectId = p.id
    const expanded = filtered || !collapsed.has(p.id)
    const header = node('div', 'cx-folder-row')
    const folder = node('button', 'cx-folder-button')
    folder.title = p.vmFolder ? p.name + '\nПапка на ВМ · ' + p.vmFolder.path : p.name
    folder.setAttribute('aria-expanded', String(expanded))
    folder.append(
      icon(ChevronRight),
      icon(!p.id ? Inbox : p.vmFolder ? FolderSymlink : expanded ? FolderOpen : Folder),
      node('span', '', p.name),
    )
    folder.onclick = () => {
      if (expanded) collapsed.add(p.id)
      else collapsed.delete(p.id)
      if (filtered) search.value = ''
      save()
      contentChanged = true
      render()
      list
        .querySelector<HTMLElement>('[data-project-id="' + CSS.escape(p.id) + '"] .cx-folder-button')
        ?.focus({ preventScroll: true })
    }
    const plus = action(
      Plus,
      'Новый чат · ' + p.name,
      () => void choose({ action: 'new', projectId: p.id || undefined }),
      'cx-add-chat',
    )
    plus.disabled = busy
    header.append(folder, plus)
    if (p.id) header.append(more(p))
    group.append(header)
    if (expanded) {
      const chats = node('div', 'cx-group-chats')
      const draft = !filtered && !state?.threadId && (state?.projectId ?? '') === p.id
      if (draft) chats.append(node('div', 'cx-draft', 'Новый чат'))
      // Older accounts may have thousands of threads. Keep search global
      // while bounding the number of DOM nodes needed for the initial view.
      const limit = limits.get(p.id) ?? pageSize
      const visible = threads.slice(0, limit)
      const selected = threads.find((t) => t.id === state?.threadId)
      if (selected && !visible.includes(selected)) visible.unshift(selected)
      for (const thread of visible) chats.append(threadRow(thread))
      if (threads.length > visible.length) {
        const more = node('button', 'cx-empty-project', 'Показать ещё')
        more.onclick = () => {
          limits.set(p.id, limit + pageSize)
          contentChanged = true
          render()
        }
        chats.append(more)
      }
      if (!threads.length && !draft) {
        const start = node('button', 'cx-empty-project', 'Начать чат')
        start.disabled = busy
        start.onclick = () => plus.click()
        chats.append(start)
      }
      group.append(chats)
    }
    group.ondragover = (e) => {
      if (!dragging || busy || !e.dataTransfer) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      group.classList.add('cx-drop')
    }
    group.ondragleave = (e) => {
      if (!group.contains(e.relatedTarget as Node | null)) group.classList.remove('cx-drop')
    }
    group.ondrop = (e) => {
      if (!dragging || busy) return
      e.preventDefault()
      e.stopPropagation()
      group.classList.remove('cx-drop')
      void move(dragging, p.id)
      dragging = undefined
    }
    return group
  }
  function render() {
    if (!state || nav.hidden || !contentChanged) return
    contentChanged = false
    closeMenu()
    const filter = search.value.trim().toLowerCase()
    const byId = new Map<string, ChatThread[]>()
    for (const thread of state.threads) {
      const id = thread.projectId ?? ''
      if (!byId.has(id)) byId.set(id, [])
      byId.get(id)!.push(thread)
    }
    const children = []
    for (const group of groups()) {
      const match = group.name.toLowerCase().includes(filter)
      const threads = byId.get(group.id) ?? []
      const hits = match ? threads : threads.filter((t) => t.title.toLowerCase().includes(filter))
      if (match || hits.length) children.push(groupRow(group, hits, !!filter))
    }
    list.replaceChildren(...children)
    if (!children.length) list.append(node('p', 'cx-no-results', 'Ничего не найдено'))
  }
  return {
    resetLibrary() {
      cancelDrag()
      closeMenu()
      cancelEdit()
      state = undefined
      dragging = undefined
      drawer = false
      active = signature = search.value = ''
      limits.clear()
      // Collapsed groups are keyed by project UUID and survive a round trip.
      list.replaceChildren()
      breadcrumb.replaceChildren()
      breadcrumb.hidden = true
      layout()
    },
    showSidebar() {
      // In a narrow workspace keep the drawer off the conversation until requested.
      drawer = false
      if (!shown) {
        shown = true
        save()
      }
      layout()
    },
    setMain(on: boolean, fromHistory: boolean) {
      main = on
      drawer = false
      if (fromHistory && body.clientWidth >= 610) {
        shown = true
        save()
      }
      layout()
      if (fromHistory && compact) showPanel(true)
    },
    update(next: ChatState, wait: boolean) {
      if (state === next && busy === wait) return
      const ready = next.status === 'ready'
      const wasReady = state?.status === 'ready'
      folders.update(next, wait)
      state = next
      const id = ready ? JSON.stringify([next.projectId, next.threadId]) : ''
      const sig = ready ? JSON.stringify([id, next.projects, next.threads, wait]) : ''
      if (sig === signature && ready === wasReady) return
      signature = sig
      busy = wait
      add.disabled =
        refresh.disabled =
        form.querySelector<HTMLButtonElement>('[type=submit]')!.disabled =
          busy
      if (!ready) {
        limits.clear()
        dragging = undefined
        search.value = ''
        list.replaceChildren()
        breadcrumb.replaceChildren()
        breadcrumb.hidden = true
      } else {
        const project = next.projects?.find((p) => p.id === next.projectId)
        const chat = next.threads.find((t) => t.id === next.threadId)
        const labels = [project?.name, chat?.title || 'Новый чат'].filter(Boolean) as string[]
        breadcrumb.title = labels.join(' / ')
        breadcrumb.replaceChildren(
          ...labels.flatMap((label) => [icon(ChevronRight), node('span', '', label)]),
        )
        breadcrumb.hidden = false
        if (active && id !== active && collapsed.delete(next.projectId ?? '')) save()
      }
      active = id
      contentChanged = true
      if (ready !== wasReady) layout()
      else render()
    },
  }
}
