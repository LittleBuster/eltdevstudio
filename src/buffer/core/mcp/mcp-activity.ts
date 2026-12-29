import fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { privateDirectory, privateFile, readPrivate } from '../../../shared/profile-files.ts'
import type { ErrorLogger } from '../../../diagnostics/api.ts'
import { activityTimeoutMs, type Entry } from '../../api.ts'
import type { Activity } from '../types.ts'

// Only unfinished rows need an owner and a path-free diagnostic name on disk.
type StoredEntry = Entry & { pid?: number; operation?: string }
type Change = (entries: StoredEntry[]) => void
const staleLockMs = 30_000

function publicEntry({ id, action, start, end, status }: Entry): Entry {
  return { id, action, start, end, status }
}

function toolName(value: unknown) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(value) ? value : undefined
}

function interrupted({ status, pid }: StoredEntry) {
  if (status !== 'running') return false
  // Rows written by older Studio versions predate ownership metadata. The
  // desktop host has already acquired the single-instance lock at startup.
  if (!pid) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    // Lack of permission to query a process does not mean it exited.
    return e instanceof Error && 'code' in e && e.code === 'ESRCH'
  }
}

const labels: Record<string, string> = {
  __studio_folders: 'Список папок Buffer512',
  __studio_select: 'Смена папки Buffer512',
  vm_speed_test: 'Тест скорости с ВМ',
  start_edit_session: 'Открытие сессии MCP',
  end_edit_session: 'Завершение сессии MCP',
  project_status: 'Статус проекта',
  open_project: 'Приём проекта',
  close_project: 'Закрытие проекта',
  check_connection: 'Проверка связи с Ubuntu',
  list_files: 'Список файлов',
  read_file: 'Чтение файла',
  grep: 'Поиск текста',
  find_symbol: 'Поиск символа',
}
// Only use validated paths. Never put search terms, arbitrary errors, file
// contents, clipboard frames, absolute paths or protocol arguments in the log.
function describe(name: string, args: Record<string, unknown> = {}) {
  const label = Object.hasOwn(labels, name) ? labels[name] : 'Запрос MCP'
  const file = args.path && args.path !== '.' ? ' · ' + args.path : ''
  const first = typeof args.start_line === 'number' ? args.start_line : 1
  return label + file + (name === 'read_file' ? ' · строки ' + first + '–' + (args.end_line ?? first + 99) : '')
}

function sessionDirectory(parent: string, create: true): string
function sessionDirectory(parent: string, create?: boolean): string | null
function sessionDirectory(parent: string, create = false) {
  return privateDirectory(parent, 'Buffer512', create)
}

function readLog(file: string): StoredEntry[] {
  try {
    const bytes = readPrivate(file, 524288)
    if (!bytes) return []
    const data = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(data)) return []
    return data
      .slice(-100)
      .filter(
        (x) =>
          x &&
          typeof x.id === 'string' &&
          typeof x.action === 'string' &&
          x.action.length <= 320 &&
          Number.isSafeInteger(x.start) &&
          (x.end === null || Number.isSafeInteger(x.end)) &&
          ['running', 'done', 'cancelled', 'error'].includes(x.status),
      )
      .map((row) => {
        const entry: StoredEntry = publicEntry(row)
        if (row.status === 'running') {
          if (Number.isInteger(row.pid) && row.pid > 0 && row.pid <= 0x7fffffff) entry.pid = row.pid
          entry.operation = toolName(row.operation)
        }
        return entry
      })
  } catch (e) {
    if (e instanceof SyntaxError || (e instanceof Error && 'code' in e && e.code === 'ENOENT')) return []
    throw e
  }
}

// Several Codex windows may share a log. The lock only covers the bounded
// read/rename, never a request, a Keychain prompt or a clipboard transfer.
function updateLog(parent: string, change: Change) {
  const dir = sessionDirectory(parent, true),
    file = join(dir, 'activity.json'),
    lock = file + '.lock'
  const until = performance.now() + 150
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 })
      break
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST') || performance.now() >= until) throw e
      try {
        const st = fs.lstatSync(lock)
        if (st.isDirectory() && !st.isSymbolicLink() && Date.now() - st.mtimeMs > staleLockMs) fs.rmdirSync(lock)
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4)
    }
  }
  const tmp = join(dir, '.log-' + randomUUID())
  try {
    const entries = readLog(file)
    change(entries)
    fs.writeFileSync(tmp, JSON.stringify(entries.slice(-100)), { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {}
    fs.rmdirSync(lock)
  }
}

function createActivity(parent?: string, logError?: ErrorLogger) {
  const entries: StoredEntry[] = []
  function report(event: Parameters<ErrorLogger>[0]) {
    try {
      logError?.(event)
    } catch {
      /* A diagnostic failure must not change the result of the exchange. */
    }
  }
  function recover(folder: string, retry: boolean) {
    try {
      const dir = sessionDirectory(folder)
      if (!dir || !readLog(join(dir, 'activity.json')).some(interrupted)) return
      // Recheck ownership under the same lock as finish(). Never count
      // downtime as part of the transfer or assume it failed on the VM.
      const recovered: StoredEntry[] = []
      updateLog(folder, (rows) => {
        for (const [i, row] of rows.entries()) {
          if (!interrupted(row)) continue
          recovered.push(row)
          rows[i] = { ...publicEntry(row), status: 'error', end: null }
        }
      })
      for (const { id, operation } of recovered) {
        report({
          source: 'mcp',
          id,
          operation: operation ?? 'Обмен с Buffer512',
          message: 'Studio завершилась во время обмена с Buffer512. Итог операции неизвестен.',
        })
      }
    } catch (e) {
      // A process terminated mid-write can leave a fresh lock behind.
      if (retry && e instanceof Error && 'code' in e && e.code === 'EEXIST')
        setTimeout(() => recover(folder, false), staleLockMs).unref()
    }
  }
  if (parent && logError) recover(parent, true)
  function change(fn: Change) {
    fn(entries)
    if (entries.length > 100) entries.shift()
    if (parent)
      try {
        updateLog(parent, fn)
      } catch {
        /* A broken log must not interrupt an approved operation. */
      }
  }
  function begin(action: string, operation = action): Activity {
    const id = randomUUID(),
      start = Date.now()
    const clean = (text: string) => [...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')].slice(0, 160).join('')
    const row: Entry = { id, start, end: null, action: clean(action), status: 'running' }
    change((rows) => rows.push({ ...row, pid: process.pid, operation: toolName(operation) }))
    let closed = false
    // Keep diagnostics separate from activity.json. The display label can
    // change to include paths, but the operation name never includes arguments.
    function failure(message: string, end: number) {
      report({ source: 'mcp', id, operation, message, durationMs: Math.max(0, end - start) })
    }
    const timer = logError && setTimeout(() => {
      failure('Нет ответа 10 минут. Итог операции ещё неизвестен.', Date.now())
    }, activityTimeoutMs).unref()
    function update(status: Entry['status'], description?: string) {
      if (closed) return
      const end = status === 'running' ? null : Math.max(start, Date.now())
      if (end !== null) {
        closed = true
        clearTimeout(timer)
      }
      change((rows) => {
        const row = rows.find((x) => x.id === id)
        if (!row || row.status !== 'running') return
        if (description) row.action = clean(description)
        Object.assign(row, { status, end })
        if (end !== null) {
          delete row.pid
          delete row.operation
        }
      })
      return end
    }
    return {
      rename: (text) => update('running', text),
      finish(status = 'done', message) {
        // change() runs twice for persistent activity. Report once, even
        // when the user has cleared the activity list during the exchange.
        const end = update(status)
        if (status === 'error' && end != null) failure(message || 'Ошибка обмена с Buffer512.', end)
      },
    }
  }
  function history() {
    const dir = parent && sessionDirectory(parent)
    return dir ? readLog(join(dir, 'activity.json')).map(publicEntry) : []
  }
  return { begin, history, list: () => entries.map(publicEntry), clear: () => change((rows) => rows.splice(0)) }
}
export { describe, createActivity, sessionDirectory, privateFile, readPrivate }
