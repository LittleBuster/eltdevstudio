import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { fileLimits, type ChatFile } from './api.ts'
import { validAttachmentArgs } from '../buffer/screen.ts'
import { pdfPage, pdfText } from './pdf.ts'

type Stored = { file: ChatFile; data: Buffer; pages?: string[]; mime?: string }
// Persisted in Codex rollouts. Keep the wire marker stable across rebranding.
const marker = '\n\n[SpiceBridge512 attachments]\n'
const maxText = 12000
const maxMatches = 20

// No path, URL, shell or filesystem handle is accepted. A file is an immutable
// snapshot of bytes the user explicitly picked or dropped into the composer.
function decodeText(data: Buffer, name: string) {
  const magic = data.subarray(0, 2).toString('hex')
  if (magic === 'fffe' || magic === 'feff')
    return new TextDecoder(magic === 'fffe' ? 'utf-16be' : 'utf-16le').decode(data)
  if (/[\x00-\x07\x0e-\x1a\x1c-\x1f]/.test(data.subarray(0, 8192).toString('latin1'))) return
  if (isUtf8(data)) return new TextDecoder().decode(data)
  if (/\.(log|txt|csv|ini)$/i.test(name)) return new TextDecoder('windows-1251').decode(data)
}

async function parseFile(file: ChatFile, data: Buffer): Promise<Stored> {
  const header = data.subarray(0, 1024).toString('latin1')
  if (header.startsWith('%PDF-') || /\.pdf$/i.test(file.name)) {
    const pages = await pdfText(data)
    return { file: { ...file, kind: 'pdf', pages: pages.length }, data, pages }
  }
  const mime = header.startsWith('\x89PNG\r\n\x1a\n')
    ? 'image/png'
    : header.startsWith('\xff\xd8\xff')
      ? 'image/jpeg'
      : header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'
        ? 'image/webp'
        : undefined
  if (mime) return { file: { ...file, kind: 'image' }, data, mime }
  const text = decodeText(data, file.name)
  if (text === undefined) return { file, data }
  if (/^\s*\[virt-viewer\]/i.test(text))
    throw Error('Профиль подключения может содержать пароль. Откройте его как ВМ.')
  return { file: { ...file, kind: 'text' }, data, pages: [text] }
}

function linesBefore(text: string, end: number, start = 0) {
  let n = 0
  for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) n++
  return n
}
function search(pages: string[], query: string, offset: number) {
  const matches: { page: number; line: number; offset: number; context: string }[] = []
  let skip = offset
  for (const [index, text] of pages.entries()) {
    let line = 1,
      start = 0
    for (let i = text.indexOf(query); i !== -1; i = text.indexOf(query, i + query.length)) {
      if (skip > 0) {
        skip--
        continue
      }
      if (matches.length === maxMatches) return { matches, nextOffset: offset + matches.length }
      line += linesBefore(text, i, start)
      start = i
      matches.push({
        page: index + 1,
        line,
        offset: i,
        context: text.slice(Math.max(0, i - 160), i + query.length + 160),
      })
    }
  }
  return { matches }
}

// Keep the wire payload separate from the user's visible question. The CLI
// persists text inputs on resume, but the renderer only needs file names.
export function visibleMessage(input: string) {
  const index = input.lastIndexOf(marker)
  if (index >= 0) {
    try {
      const { files, screenshot } = JSON.parse(input.slice(index + marker.length))
      if (
        Array.isArray(files) &&
        files.length <= fileLimits.count &&
        files.every((item) => typeof item?.name === 'string')
      )
        return {
          text: input.slice(0, index),
          files: files.map((item) => item.name as string),
          screenshot: screenshot === true,
        }
    } catch {
      /* Treat ordinary message text literally. */
    }
  }
  return { text: input }
}
export function questionPreview(text: string) {
  return text.split('[SpiceBridge512 attachments]', 1)[0].trim()
}

export function createAttachments() {
  const draft = new Map<string, Stored>()
  const sent = new Map<string, Stored>()
  const preparing = new Set<ChatFile>()
  const total = (files: Iterable<Stored>) => Array.from(files).reduce((n, item) => n + item.file.bytes, 0)
  async function prepare(name: string, bytes: Uint8Array) {
    if (typeof name !== 'string' || name.length > 255 || !name.trim() || /[/\\\p{Cc}\p{Cf}]/u.test(name))
      throw Error('Некорректное имя файла.')
    if (/\.vv$/i.test(name.trim())) throw Error('Файл .vv предназначен для подключения к ВМ.')
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > fileLimits.bytes)
      throw Error('Размер файла не должен превышать 32 МиБ.')
    if (draft.size + preparing.size >= fileLimits.count) throw Error('Можно прикрепить до 8 файлов.')
    const inFlight = [...preparing].reduce((n, f) => n + f.bytes, 0)
    if (total(draft.values()) + inFlight + bytes.byteLength > fileLimits.total)
      throw Error('Суммарный размер вложений не должен превышать 64 МиБ.')
    const file: ChatFile = { id: randomUUID(), name, bytes: bytes.byteLength, kind: 'binary' }
    preparing.add(file)
    try {
      const item = await parseFile(file, Buffer.from(bytes))
      if (!preparing.has(file)) throw Error('Чат изменился. Прикрепите файл ещё раз.')
      draft.set(file.id, item)
      return { ...item.file }
    } finally {
      preparing.delete(file)
    }
  }

  function select(ids: string[] = [], vision: boolean, screenshot: boolean) {
    if (!Array.isArray(ids) || ids.length > fileLimits.count || new Set(ids).size !== ids.length)
      throw Error('Проверьте список вложений.')
    const items = ids.map((id) => {
      const entry = draft.get(id)
      if (!entry) throw Error('Вложение недоступно. Добавьте файл ещё раз.')
      return entry
    })
    if (!vision && items.some((item) => item.mime)) throw Error('Выберите модель с поддержкой изображений.')
    const images = items
      .filter((item) => item.mime)
      .map(({ data, mime }) => ({
        type: 'image',
        url: 'data:' + mime + ';base64,' + data.toString('base64'),
      }))
    // Inline short logs/specifications for immediate answers. For larger
    // documents, expose an explicit excerpt and let the model fetch ranges.
    const budget = Math.floor(16000 / Math.max(1, items.length))
    const files = items.map(({ file, pages }) => {
      if (!pages) return file
      if (file.kind === 'pdf') {
        const sample: string[] = []
        let left = budget
        for (const page of pages) {
          if (left <= 0 || sample.length >= 12) break
          sample.push(page.slice(0, left))
          left -= page.length
        }
        return { ...file, pageTextFrom1: sample, partial: left < 0 || sample.length < pages.length }
      }
      const text = pages[0]
      return text.length <= budget
        ? { ...file, text }
        : {
            ...file,
            partial: true,
            length: text.length,
            start: text.slice(0, budget / 2),
            end: text.slice(-budget / 2),
          }
    })
    return {
      names: files.map((f) => f.name),
      suffix: files.length ? marker + JSON.stringify({ files, screenshot }) : '',
      images,
      accept() {
        for (const item of items) {
          if (!draft.delete(item.file.id)) continue
          sent.set(item.file.id, item)
        }
        // Keep only recent attachments in memory for follow-up questions.
        while (sent.size > 32 || total(sent.values()) > fileLimits.total)
          sent.delete(sent.keys().next().value!)
      },
    }
  }

  async function read(args: unknown, vision: boolean) {
    if (!validAttachmentArgs(args)) throw Error('Неверные параметры чтения вложения.')
    const { id, mode, page, query, offset = 0 } = args
    const entry = sent.get(id)
    if (!entry) throw Error('Вложение недоступно в этой беседе. Попросите прикрепить файл заново.')
    const { data, pages, file } = entry
    if (mode === 'hex') {
      if (offset > data.length) throw Error('Смещение выходит за границы файла.')
      const block = data.subarray(offset, offset + 4096)
      const next = offset + block.length
      return JSON.stringify({
        offset,
        hex: block.toString('hex'),
        nextOffset: next < data.length ? next : null,
      })
    }
    if (!pages) throw Error('Для этого файла доступен режим hex.')
    if (page && (file.kind !== 'pdf' || page > pages.length)) throw Error('Такой страницы PDF нет.')
    if (mode === 'page') {
      if (!vision) throw Error('Для просмотра схем и сканов нужна модель с поддержкой изображений.')
      return pdfPage(data, page!)
    }
    if (mode === 'search') return JSON.stringify(search(pages, query!, offset))
    const text = pages[(page ?? 1) - 1]
    if (offset > text.length) throw Error('Смещение выходит за границы текста.')
    const chunk = text.slice(offset, offset + maxText)
    const next = offset + chunk.length
    return JSON.stringify({
      page: file.kind === 'pdf' ? (page ?? 1) : undefined,
      line: 1 + linesBefore(text, offset),
      text: chunk,
      nextOffset: next < text.length ? next : null,
    })
  }
  return {
    prepare,
    select,
    read,
    discard(id: string) {
      draft.delete(id)
    },
    clear() {
      preparing.clear()
      draft.clear()
      sent.clear()
    },
  }
}
