import {
  createElement as icon, ChevronDown, ChevronRight, Eye, FilePenLine, Files, FileText,
  Folder, FolderInput, FolderOpen, FolderPlus, Inbox, NotebookPen, Pencil, Save, Search, Trash2,
} from 'lucide'
import type { NoteDocument, NoteLibrary, NotesCommand } from '../../notes/api.ts'
import { markdown, node } from '../codex/codex-content.ts'
import { bridge } from '../vm/viewer.ts'
import { isMac } from '../shell/platform.ts'

export const notesIcons = { Eye, FilePenLine, Files, Folder, FolderInput, FolderPlus, Inbox, NotebookPen, Pencil, Save, Search, Trash2 }
const el = (id: string) => document.getElementById('notes-' + id)!
const button = (id: string) => el(id) as HTMLButtonElement
const field = (id: string) => el(id) as HTMLInputElement
const label = (path: string) => path.split('/').at(-1)!
const title = (path: string) => label(path).replace(/\.(md|txt)$/i, '')
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const display = (path: string) => path.replaceAll('/', '  /  ') || 'Без папки'
const pressed = (element: HTMLElement, on: boolean) => element.setAttribute('aria-pressed', String(on))
const stamp = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const compare = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' }).compare
const storageKey = 'notesSelection'

async function request(command: NotesCommand) {
  const result = await bridge.notes(command)
  if (result.error) throw Error(result.error)
  return result
}

export function createNotesPage(reveal: () => void) {
  const page = el('page'), search = field('search'), editor = el('editor') as HTMLTextAreaElement
  const dialog = el('dialog') as HTMLDialogElement
  let library: NoteLibrary = { root: '', entries: [] }
  let folder: string | null = null // null = all notes, '' = directly in the library
  const collapsed = new Set<string>()
  let current: NoteDocument | undefined
  let locked = false, preview = false, dirty = false
  let timer = 0, writing: Promise<void> | undefined

  function remember() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ root: library.root, folder, path: current?.path }))
    } catch { /* Saving files does not depend on session preferences. */ }
  }

  function report(error?: unknown) {
    const box = el('problem')
    box.hidden = !error
    box.querySelector('span')!.textContent = error instanceof Error ? error.message : 'Не удалось сохранить изменения.'
    button('copy').hidden = button('discard').hidden = !error || !dirty
    button('dismiss').hidden = dirty
    el('indicator').classList.toggle('failed', dirty && !!error)
  }

  function pending(value: boolean) {
    if (dirty !== value) bridge.notePending(value)
    dirty = value
    el('indicator').hidden = !value
    button('save').disabled = !value
    el('status').textContent = value ? 'Есть изменения' : 'Сохранено'
  }

  // While a save is in flight, keep later keystrokes in the editor. Each
  // subsequent write must use the version returned by the previous one.
  async function write() {
    try {
      while (current && dirty) {
        el('status').textContent = 'Сохранение…'
        const text = editor.value
        const result = await request({ action: 'save', root: library.root, path: current.path, version: current.version, text })
        current = result.document!
        const entry = library.entries.find(e => e.path === current!.path)
        if (entry) entry.modified = Date.now()
        pending(text !== editor.value)
      }
      report()
      // Avoid rebuilding a large list and dropping focus on every autosave.
      const active = el('list').querySelector<HTMLElement>('[aria-pressed=true]')
      if (active) {
        active.querySelector('time')!.textContent = stamp.format(Date.now())
        el('list').prepend(active)
      }
    } catch (error) {
      el('status').textContent = 'Не сохранено'
      report(error)
      throw error
    } finally {
      writing = undefined
    }
  }

  function flush() {
    clearTimeout(timer)
    if (dirty && !writing) writing = write()
    return writing ?? Promise.resolve()
  }

  const save = () => { void flush().catch(() => { /* The draft and recovery actions remain visible. */ }) }
  editor.oninput = () => {
    pending(true)
    count()
    clearTimeout(timer)
    timer = window.setTimeout(save, 450)
  }
  button('save').onclick = save
  button('dismiss').onclick = () => report()
  document.addEventListener('keydown', event => {
    if (page.hidden || dialog.open || !(isMac ? event.metaKey : event.ctrlKey) || event.altKey || event.shiftKey) return
    if (event.code === 'KeyS') {
      event.preventDefault()
      save()
    } else if (event.code === 'KeyF' && library.root) {
      event.preventDefault()
      search.focus()
      search.select()
    }
  })
  window.addEventListener('beforeunload', event => {
    if (!dirty) return
    event.preventDefault()
    event.returnValue = false
    editor.readOnly = true
    void flush().then(() => window.close(), () => {
      editor.readOnly = false
      reveal()
    })
  })

  async function perform(task: () => Promise<void>, recover = false) {
    if (locked) return
    locked = true
    page.setAttribute('aria-busy', 'true')
    editor.readOnly = true
    button('confirm').disabled = true
    try {
      if (!recover) {
        await flush()
        report()
      }
      await task()
    } catch (error) {
      if (dialog.open) {
        el('error').textContent = (error as Error).message
        el('error').hidden = false
        if (dirty && !recover) dialog.close()
      } else report(error)
    } finally {
      locked = false
      editor.readOnly = false
      button('confirm').disabled = false
      page.removeAttribute('aria-busy')
    }
  }

  function renderTree() {
    const counts = new Map<string, number>(), branches = new Set<string>()
    let total = 0
    for (const entry of library.entries) {
      const dir = parent(entry.path)
      if (entry.kind === 'folder') branches.add(dir)
      else {
        total++
        counts.set(dir, (counts.get(dir) ?? 0) + 1)
      }
    }
    button('all').querySelector('small')!.textContent = String(total)
    button('root').querySelector('small')!.textContent = String(counts.get('') ?? 0)
    pressed(button('all'), folder === null)
    pressed(button('root'), folder === '')
    button('edit-folder').hidden = button('delete-folder').hidden = !folder
    const hint = folder ? 'Создать подпапку в «' + label(folder) + '»' : 'Создать папку'
    button('new-folder').title = hint
    button('new-folder').setAttribute('aria-label', hint)
    const tree = document.createDocumentFragment(), hidden = new Set<string>()
    for (const { path, kind } of library.entries) {
      if (kind !== 'folder') continue
      const dir = parent(path)
      if (collapsed.has(dir) || hidden.has(dir)) {
        hidden.add(path)
        continue
      }
      const row = node('div', 'notes-branch')
      row.style.paddingLeft = Math.min(5, path.split('/').length - 1) * 13 + 'px'
      const active = folder === path
      row.classList.toggle('active', active)
      if (branches.has(path)) {
        const toggle = node('button', 'notes-toggle')
        const closed = collapsed.has(path)
        toggle.title = (closed ? 'Развернуть ' : 'Свернуть ') + label(path)
        toggle.setAttribute('aria-label', toggle.title)
        toggle.setAttribute('aria-expanded', String(!closed))
        toggle.append(icon(closed ? ChevronRight : ChevronDown))
        toggle.onclick = () => {
          if (closed) collapsed.delete(path)
          else collapsed.add(path)
          renderTree()
        }
        row.append(toggle)
      }
      const pick = node('button', 'notes-group')
      pick.dataset.path = pick.title = path
      pressed(pick, active)
      pick.append(icon(active ? FolderOpen : Folder), node('span', '', label(path)), node('small', '', String(counts.get(path) ?? 0)))
      pick.onclick = () => selectFolder(path)
      row.append(pick)
      tree.append(row)
    }
    el('folders').replaceChildren(tree)
    el('folders').querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  }

  function matching() {
    const query = search.value.normalize().toLowerCase().trim()
    return library.entries.filter(e => e.kind === 'note' && (folder === null || parent(e.path) === folder)
      && title(e.path).normalize().toLowerCase().includes(query)).sort((a, b) => b.modified - a.modified)
  }

  function renderList() {
    const rows = document.createDocumentFragment()
    for (const { path, modified } of matching()) {
      const pick = node('button', 'notes-entry')
      pick.dataset.path = pick.title = path
      pressed(pick, current?.path === path)
      const details = node('span', 'notes-details')
      details.append(node('time', '', stamp.format(modified)))
      if (path.toLowerCase().endsWith('.txt')) details.append(node('span', '', 'TXT'))
      if (folder === null) details.append(node('span', '', label(parent(path)) || 'Без папки'))
      pick.append(icon(FileText), node('strong', '', title(path)), details)
      pick.onclick = () => {
        if (path !== current?.path) void perform(() => open(path))
      }
      rows.append(pick)
    }
    if (!rows.childElementCount) rows.append(node('p', '', search.value.trim() ? 'Ничего не найдено' : 'Заметок пока нет'))
    el('list').replaceChildren(rows)
  }

  function count() {
    el('size').textContent = 'Знаков · ' + editor.value.length.toLocaleString('ru-RU')
  }

  function setPreview(on: boolean) {
    preview = on
    const rendered = el('rendered')
    pressed(button('preview'), on)
    button('preview').querySelector('span')!.textContent = on ? 'Редактор' : 'Просмотр'
    button('preview').querySelector('svg')!.replaceWith(icon(on ? Pencil : Eye))
    rendered.hidden = !on
    editor.hidden = on
    rendered.replaceChildren()
    if (on) {
      if (current?.path.toLowerCase().endsWith('.md')) rendered.append(markdown(editor.value))
      else rendered.append(node('div', 'cx-raw', editor.value))
      rendered.scrollTop = 0
    }
  }
  button('preview').onclick = () => {
    setPreview(!preview)
    if (!preview) editor.focus()
  }
  search.oninput = renderList

  async function open(path?: string) {
    current = undefined
    editor.value = ''
    setPreview(false)
    try {
      if (path) current = (await request({ action: 'read', root: library.root, path })).document
    } finally {
      el('document').hidden = !current
      el('blank').hidden = !!current
      if (current) {
        const { path, text } = current
        editor.value = text
        editor.scrollTop = 0
        el('title').textContent = el('title').title = title(path)
        el('path').textContent = el('path').title = display(parent(path))
        el('format').textContent = path.toLowerCase().endsWith('.md') ? 'Markdown' : 'TXT'
        pending(false)
        count()
      } else {
        el('blank').querySelector('h2')!.textContent = path ? 'Не удалось открыть заметку' : 'Новая заметка'
        el('blank').querySelector('p')!.textContent = path ? 'Выберите другой файл в списке.' : 'Нажмите «Новая заметка», чтобы начать писать.'
      }
      renderList()
      el('list').querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
      remember()
    }
  }

  function selectFolder(next: string | null) {
    void perform(async () => {
      folder = next
      search.value = ''
      if (folder) collapsed.delete(folder)
      renderTree()
      await open(matching()[0]?.path)
    })
  }
  button('all').onclick = () => selectFolder(null)
  button('root').onclick = () => selectFolder('')

  function update(data: NoteLibrary) {
    library = data
    library.entries.sort((a, b) => compare(a.path, b.path))
    el('location').append(button('choose'))
    el('setup').hidden = true
    button('choose').className = 'secondary'
    button('choose').querySelector('span')!.textContent = library.root.split(/[\\/]/).at(-1) || library.root
    button('choose').title = 'Сменить папку · ' + library.root
    el('work').hidden = button('new').hidden = button('refresh').hidden = false
  }

  function load(action: 'choose' | 'state') {
    void perform(async () => {
      const { library: next } = await request({ action })
      if (!next) return
      update(next)
      collapsed.clear()
      search.value = ''
      folder = null
      let path: string | undefined
      try {
        const last = JSON.parse(localStorage.getItem(storageKey) || '{}')
        if (last.root === next.root) {
          if (last.folder === '' || next.entries.some(e => e.kind === 'folder' && e.path === last.folder)) folder = last.folder
          if (next.entries.some(e => e.kind === 'note' && e.path === last.path)) path = last.path
        }
      } catch { /* Ignore stale selection data. */ }
      renderTree()
      await open(path ?? matching()[0]?.path)
    })
  }
  button('choose').onclick = () => load('choose')
  button('refresh').onclick = () => load('state')

  type Operation = 'new' | 'new-folder' | 'rename' | 'edit-folder' | 'move' | 'delete' | 'delete-folder' | 'copy' | 'discard'
  const operations: Record<Operation, [string, string]> = {
    new: ['Новая заметка', 'Создать'],
    'new-folder': ['Новая папка', 'Создать'],
    rename: ['Переименовать заметку', 'Сохранить'],
    'edit-folder': ['Переименовать папку', 'Сохранить'],
    move: ['Переместить заметку', 'Переместить'],
    delete: ['Удалить заметку?', 'В корзину'],
    'delete-folder': ['Удалить пустую папку?', 'В корзину'],
    copy: ['Сохранить копию', 'Сохранить'],
    discard: ['Отменить несохранённые правки?', 'Отменить правки'],
  }
  let operation: Operation, destination: string
  const name = field('name')
  const confirm = button('confirm')
  function prompt(op: Operation) {
    if (locked || dialog.open || !library.root) return
    operation = op
    const deleting = op === 'delete' || op === 'delete-folder'
    const named = !deleting && op !== 'move' && op !== 'discard'
    const path = op.endsWith('-folder') ? folder || '' : current?.path || ''
    const dir = folder || ''
    el('heading').textContent = operations[op][0]
    confirm.textContent = operations[op][1]
    confirm.disabled = false
    confirm.classList.toggle('danger', deleting || op === 'discard')
    el('error').hidden = true
    name.hidden = !named
    name.required = named
    name.value = op === 'edit-folder' ? label(path) : op === 'rename' ? title(path) : op === 'copy' ? title(path) + ' — копия' : ''
    const hint = el('hint')
    if (op === 'discard') hint.textContent = 'Правки в редакторе будут потеряны. Файл на диске останется без изменений.'
    else if (deleting) hint.textContent = 'В корзину отправится «' + path + '».'
    else if (op === 'move') hint.textContent = 'Выберите папку для «' + label(path) + '».'
    else {
      const location = op === 'copy' ? '' : op.startsWith('new') ? dir : parent(path)
      hint.textContent = 'В папке «' + (location || button('choose').textContent!.trim()) + '»'
    }
    const choices = el('destinations')
    choices.hidden = op !== 'move'
    if (op === 'move') {
      choices.replaceChildren()
      destination = parent(path)
      confirm.disabled = true
      for (const dir of ['', ...library.entries.filter(e => e.kind === 'folder').map(e => e.path)]) {
        const option = node('button')
        option.type = 'button'
        option.dataset.path = dir
        option.append(icon(dir ? Folder : Inbox), node('span', '', display(dir)))
        pressed(option, dir === destination)
        option.onclick = () => {
          destination = dir
          for (const b of choices.children) pressed(b as HTMLElement, b === option)
          confirm.disabled = destination === parent(path)
        }
        choices.append(option)
      }
    }
    dialog.showModal()
    if (named) name.select()
    else if (deleting || op === 'discard') button('cancel').focus()
  }

  for (const key of Object.keys(operations) as Operation[]) button(key).onclick = () => prompt(key)
  button('cancel').onclick = () => dialog.close()
  dialog.querySelector('form')!.onsubmit = event => {
    event.preventDefault()
    const op = operation, root = library.root
    void perform(async () => {
      const dir = folder || '', path = current?.path || ''
      const value = name.value.trim()
      if (op === 'discard') {
        pending(false)
        report()
        dialog.close()
        await open(path)
        return
      }
      let command: NotesCommand
      switch (op) {
        case 'new':
        case 'new-folder':
          command = { action: 'create', root, parent: dir, name: value, kind: op === 'new' ? 'note' : 'folder' }
          break
        case 'copy':
          command = { action: 'create', root, parent: '', name: value, kind: 'note', text: editor.value }
          break
        case 'rename':
        case 'edit-folder':
          command = { action: 'rename', root, path: op === 'rename' ? path : dir, name: value }
          break
        case 'move':
          command = { action: 'move', root, path, parent: destination }
          break
        case 'delete':
        case 'delete-folder':
          command = { action: 'remove', root, path: op === 'delete' ? path : dir }
      }
      const result = await request(command)
      pending(false)
      report()
      dialog.close()
      update(result.library!)
      search.value = ''
      const next = result.path
      let selection = next
      if (op === 'new-folder' || op === 'edit-folder') {
        folder = next!
        selection = op === 'edit-folder' && path ? folder + '/' + label(path) : undefined
      } else if (op === 'delete-folder') folder = parent(dir) || null
      else if (op === 'move' || op === 'copy') folder = parent(next!)
      for (let dir = folder; dir; dir = parent(dir)) collapsed.delete(dir)
      renderTree()
      await open(selection ?? matching()[0]?.path)
      if (op === 'new') editor.focus()
    }, op === 'discard' || op === 'copy')
  }

  return {
    show(visible: boolean) {
      if (visible === !page.hidden) return
      page.hidden = !visible
      if (!visible) save()
      else if (!library.root) load('state')
    },
  }
}
