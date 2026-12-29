import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { checkFile, privateDirectory, privateFile, readPrivate } from '../shared/profile-files.ts'
import type { ErrorEntry, ErrorLog, ErrorLogger } from './api.ts'
import { errorReason } from './error-reason.ts'

const fileLimit = 512 * 1024
const viewLimit = 500
const names = ['exchange.jsonl', 'exchange.1.jsonl', 'exchange.2.jsonl', 'exchange.3.jsonl']
const identifier = /^[a-zA-Z0-9._:-]{1,160}$/

// Keep only the diagnostic headline. Later lines may contain a command,
// a patch, source text or an entire response from a remote service.
function headline(value: string, limit: number) {
  const text = value.slice(0, 4096).trim().split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/\p{C}/gu, ' ')
    .replace(/(?:[a-z][\w+.-]{0,20}:\/\/|data:)[^\s"']+/gi, '[ссылка]')
    .replace(/\b(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_)[\w.+/=-]+/gi, '[скрыто]')
    .replace(/(?:authorization|cookie|password|passwd|secret|token|api[_ -]?key|пароль|код подтверждения)["']?\s*[:=].*/i, '[скрыто]')
    .replace(/--(?:password|token|api-key)\s+.*/i, '[скрыто]')
    .replace(/(?:-----BEGIN |[a-z0-9+/_=-]{80,}).*/i, '[скрыто]')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text
}

function parse(line: string): ErrorEntry {
  const { id, at, source, operation, message, durationMs } = JSON.parse(line)
  if (
    typeof id !== 'string' || !identifier.test(id) ||
    !Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime()) ||
    (source !== 'codex' && source !== 'mcp') ||
    typeof operation !== 'string' || operation.length > 160 ||
    typeof message !== 'string' || message.length > 600 ||
    (durationMs !== undefined && (!Number.isSafeInteger(durationMs) || durationMs < 0))
  ) throw Error('Некорректная запись журнала.')
  return { id, at, source, operation, message, ...(durationMs !== undefined && { durationMs }) }
}

// Both embedded and external MCP clients go through the same desktop host.
// Only this process appends and rotates files, including on the way out.
function append(directory: string, entry: ErrorEntry) {
  const file = join(directory, names[0])
  const line = Buffer.from(JSON.stringify(entry) + '\n')
  let before = privateFile(file, fileLimit)
  if (before && before.size + line.length + 1 > fileLimit) {
    const files = names.map(name => join(directory, name))
    const existing = files.map(path => privateFile(path, fileLimit))
    for (let i = files.length - 1; i > 0; --i) {
      if (existing[i - 1]) fs.renameSync(files[i - 1], files[i])
    }
    before = undefined
  }
  const { O_RDWR, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
  const flags = O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK | (before ? 0 : O_CREAT | O_EXCL)
  const fd = fs.openSync(file, flags, 0o600)
  try {
    const stat = fs.fstatSync(fd)
    checkFile(stat, fileLimit)
    if (before && (before.dev !== stat.dev || before.ino !== stat.ino)) throw Error('Файл журнала изменился.')
    // Keep an incomplete last record from swallowing the next one after a crash.
    if (stat.size) {
      const last = Buffer.alloc(1)
      fs.readSync(fd, last, 0, 1, stat.size - 1)
      if (last[0] !== 10) fs.writeSync(fd, '\n')
    }
    fs.writeFileSync(fd, line)
  } finally {
    fs.closeSync(fd)
  }
}

export function createErrorJournal(root: string, openPath: (directory: string) => Promise<string>) {
  const directory = join(root, 'Logs')
  const unsaved: ErrorEntry[] = []
  const record: ErrorLogger = ({ source, id, operation, message, durationMs }) => {
    const entry: ErrorEntry = {
      id: id && identifier.test(id) ? id : randomUUID(),
      at: Date.now(),
      source,
      operation: headline(operation, 160) || 'Обмен',
      message: headline(errorReason(message), 600) || 'Причина ошибки не указана.',
    }
    if (durationMs !== undefined && Number.isSafeInteger(durationMs) && durationMs >= 0)
      entry.durationMs = durationMs
    try {
      append(privateDirectory(root, 'Logs', true), entry)
    } catch {
      // Logging must not interrupt a transfer, even on a full disk.
      unsaved.unshift(entry)
      if (unsaved.length > viewLimit) unsaved.pop()
    }
  }

  function readFiles(warnings: Set<string>) {
    const entries: ErrorEntry[] = []
    try {
      if (!privateDirectory(root, 'Logs')) return entries
    } catch {
      warnings.add('Папка журнала недоступна.')
      return entries
    }
    for (const name of names) {
      let data
      try {
        data = readPrivate(join(directory, name), fileLimit)
      } catch {
        warnings.add('Не удалось прочитать файл ' + name + '.')
        continue
      }
      if (!data) continue
      for (const line of data.toString('utf8').split('\n').reverse()) {
        if (!line) continue
        try {
          entries.push(parse(line))
        } catch {
          warnings.add('Повреждённые записи пропущены.')
        }
        if (entries.length > viewLimit) return entries
      }
    }
    return entries
  }

  function read(): ErrorLog {
    const warnings = new Set<string>()
    if (unsaved.length) warnings.add('Часть записей не удалось сохранить. Они доступны до закрытия приложения.')
    const entries = readFiles(warnings)
    entries.push(...unsaved)
    entries.sort((a, b) => b.at - a.at)
    return {
      directory,
      entries: entries.slice(0, viewLimit),
      truncated: entries.length > viewLimit,
      warning: [...warnings].join(' ') || undefined,
    }
  }

  async function openFolder() {
    try {
      if (!(await openPath(privateDirectory(root, 'Logs', true)))) return ''
    } catch {}
    return 'Не удалось открыть папку журнала.'
  }
  return { record, read, openFolder }
}
