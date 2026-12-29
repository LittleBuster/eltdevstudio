import {
  createElement as icon,
  File as BinaryFile,
  FileImage,
  FileText,
  LoaderCircle,
  Paperclip,
  X,
} from 'lucide'
import { fileLimits, type ChatFile } from '../../codex/api.ts'
import { node } from './codex-content.ts'
import { bridge } from '../vm/viewer.ts'
import { isMac, commandKey } from '../shell/platform.ts'

const connection = (file: File) => /\.vv\s*$/i.test(file.name)
const displayName = (name: string) => name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')
const kinds = { text: 'Текст', binary: 'Данные', image: 'Изображение', pdf: 'PDF' }

export function fileLabels(names: string[]) {
  const box = node('div', 'cx-file-labels')
  for (const name of names) {
    const chip = node('span', 'cx-file-label')
    chip.title = displayName(name)
    chip.append(icon(Paperclip), node('bdi', '', chip.title))
    box.append(chip)
  }
  return box
}

type Entry = { name: string; bytes: number; file?: ChatFile }

export function chatFiles(
  input: HTMLTextAreaElement,
  bytes: (size: number) => string,
  changed: () => void,
  error: (message: string) => void,
) {
  const panel = document.getElementById('codex-panel')!
  const chat = document.getElementById('codex-chat')!
  const picker = document.getElementById('codex-file-input') as HTMLInputElement
  const attach = document.getElementById('codex-attach') as HTMLButtonElement
  const strip = document.getElementById('codex-files')!
  const overlay = document.getElementById('codex-file-drop')!
  const entries = new Set<Entry>()
  let queue = Promise.resolve()
  let locked = true,
    vision = false
  const incompatible = (entry: Entry) => !vision && entry.file?.kind === 'image'

  function render() {
    strip.hidden = !entries.size
    strip.replaceChildren()
    for (const entry of entries) {
      const file = entry.file
      const chip = node('div', 'cx-file')
      chip.setAttribute('role', 'listitem')
      chip.dataset.kind = file?.kind ?? 'loading'
      const name = displayName(file?.name ?? entry.name)
      const details = node('div')
      const badge = !file
        ? LoaderCircle
        : file.kind === 'image'
          ? FileImage
          : file.kind === 'binary'
            ? BinaryFile
            : FileText
      let info = 'Подготовка…'
      if (file) {
        const pages = file.pages ? ' · ' + file.pages + ' стр.' : ''
        info = kinds[file.kind] + pages + ' · ' + bytes(file.bytes)
      }
      if (incompatible(entry)) {
        chip.classList.add('cx-invalid')
        info = 'Нужна модель с поддержкой изображений'
      }
      chip.title = name + ' · ' + info
      details.append(node('strong', '', name), node('small', '', info))
      const remove = node('button')
      remove.title = 'Убрать «' + name + '»'
      remove.setAttribute('aria-label', remove.title)
      remove.append(icon(X))
      remove.disabled = locked
      remove.onclick = () => {
        if (locked || !entries.delete(entry)) return
        if (file) bridge.discardFile(file.id)
        refresh()
        input.focus()
      }
      chip.append(icon(badge), details, remove)
      strip.append(chip)
    }
  }
  function refresh() {
    render()
    changed()
  }
  async function prepare(entry: Entry, file: File) {
    if (!entries.has(entry)) return
    try {
      const data = new Uint8Array(await file.arrayBuffer())
      if (!entries.has(entry)) return
      const result = await bridge.prepareFile(file.name, data)
      // A PDF may finish processing after the draft or account has changed.
      if (!entries.has(entry)) {
        if ('file' in result) bridge.discardFile(result.file.id)
        return
      }
      if ('error' in result) throw Error(result.error)
      entry.file = result.file
    } catch (e) {
      if (!entries.delete(entry)) return
      const message =
        e instanceof Error && !(e instanceof DOMException) ? e.message : 'Не удалось прочитать файл.'
      error('«' + displayName(file.name) + '» · ' + message)
    }
    refresh()
  }
  function add(files: File[]) {
    if (chat.hidden || panel.hidden || !files.length) return
    if (locked) return error('Дождитесь завершения текущего действия.')
    let total = Array.from(entries).reduce((sum, entry) => sum + entry.bytes, 0)
    for (const file of files) {
      if (connection(file)) {
        error(`Файлы подключения .vv могут содержать пароли. Откройте их через ${commandKey}O.`)
        continue
      }
      if (entries.size >= fileLimits.count) {
        error('За раз можно прикрепить до ' + fileLimits.count + ' файлов.')
        break
      }
      if (file.size > fileLimits.bytes || total + file.size > fileLimits.total) {
        error(
          '«' +
            displayName(file.name) +
            '» не добавлен. До ' +
            bytes(fileLimits.bytes) +
            ' на файл и ' +
            bytes(fileLimits.total) +
            ' на сообщение.',
        )
        continue
      }
      total += file.size
      const entry = { name: file.name, bytes: file.size }
      entries.add(entry)
      // Bound the bytes in flight to one file at a time, keeping picker order.
      queue = queue.then(() => prepare(entry, file))
    }
    refresh()
    strip.scrollTop = strip.scrollHeight
    input.focus({ preventScroll: true })
  }
  attach.onclick = () => picker.click()
  picker.onchange = () => {
    const files = Array.from(picker.files ?? [])
    picker.value = ''
    add(files)
  }
  panel.addEventListener('keydown', (event) => {
    if (
      !chat.hidden &&
      (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.code === 'KeyA'
    ) {
      event.preventDefault()
      if (!event.repeat) attach.click()
    }
  })
  panel.addEventListener('paste', (event) => {
    const files = event.clipboardData?.files
    if (chat.hidden || !files?.length) return
    event.preventDefault()
    add([...files])
  })
  panel.addEventListener('dragover', (event) => {
    if (chat.hidden || !event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    document.getElementById('drop')!.hidden = true
    overlay.hidden = locked
  })
  panel.addEventListener('dragleave', (event) => {
    if (!(event.relatedTarget instanceof Node) || !panel.contains(event.relatedTarget)) overlay.hidden = true
  })
  panel.addEventListener('drop', (event) => {
    overlay.hidden = true
    if (chat.hidden || !event.dataTransfer?.files.length) return
    const files = [...event.dataTransfer.files]
    const attachments = files.filter((file) => !connection(file))
    // Let the viewer handle .vv profiles wherever they are dropped.
    if (!attachments.length) return
    event.preventDefault()
    event.stopPropagation()
    add(attachments)
    if (attachments.length !== files.length) bridge.drop(files.filter(connection))
  })

  return {
    get count() {
      return entries.size
    },
    get ids() {
      return Array.from(entries).flatMap(({ file }) => (file ? [file.id] : []))
    },
    get ready() {
      return Array.from(entries).every((entry) => entry.file && !incompatible(entry))
    },
    clear(sent = false) {
      if (!entries.size) return
      if (!sent) for (const { file } of entries) if (file) bridge.discardFile(file.id)
      entries.clear()
      refresh()
    },
    update(blocked: boolean, supportsImages: boolean) {
      if (blocked === locked && supportsImages === vision) return
      locked = blocked
      vision = supportsImages
      attach.disabled = locked
      if (locked) overlay.hidden = true
      render()
    },
  }
}
