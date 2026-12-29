import { maxSnapshotBytes as maxSnapshot } from '../transfer/text-capacity.ts'
import type { ToolArgs } from './tool-types.ts'
type SnapshotRow = [string, string]
export type SnapshotFiles = SnapshotRow[]
const maxOutput = 32 * 1024
const invalid = 'Некорректная подборка исходников.'
const shortened = '… Вывод сокращён. Уточни путь, запрос или диапазон строк.'
const unavailable = 'Путь недоступен. Выбери обычный файл исходников или папку внутри проекта.'
const badArgs = 'Проверь параметры запроса к проекту.'
const source =
  /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inl|inc|ipp|s|asm|ld|dts|dtsi|m|mm|swift|go|rs|java|kt|cs|py|rb|sh|bash|js|mjs|cjs|jsx|ts|cts|mts|tsx|vue|css|scss|html|sql|lua|mk|cmake|md|rst|txt)$/i
const special = /^(?:Makefile|GNUmakefile|Kbuild|Kconfig|CMakeLists\.txt|README|LICENSE|COPYING)$/i
const ignored =
  /^(?:build|dist|out|target|node_modules|coverage|vendor|__pycache__|CMakeFiles|cmake-build-.*|logs?|cache|generated|artifacts|bin|obj)$/i
const sensitive =
  /(?:^|[-_. ])(?:secrets?|credentials?|passwords?|passwd|tokens?|private[-_]?key|keys?|id_rsa|id_ed25519|env|config|settings|auth[-_]?data|logs?)(?:[-_. ]|$)/i
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const integer = (n: unknown, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= max
const allowed = (s: string) =>
  s &&
  !s.startsWith('.') &&
  !/[\\:]/.test(s) &&
  !unsafe.test(s) &&
  !ignored.test(s) &&
  !sensitive.test(s) &&
  Buffer.byteLength(s) <= 255
const isSource = (s: string | undefined) => s !== undefined && (source.test(s) || special.test(s))
const sourceText = (text: unknown) =>
  typeof text === 'string' &&
  !/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) &&
  !/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text)

function relativeParts(rel: unknown) {
  if (typeof rel !== 'string' || Buffer.byteLength(rel) > 1024) throw Error(unavailable)
  const parts = rel === '.' ? [] : rel.split('/')
  if (parts.length > 32 || !parts.every(allowed)) throw Error(unavailable)
  return parts
}

function validate(name: string, args: ToolArgs) {
  const fields: Record<string, string[]> = {
    list_files: ['path', 'limit'],
    read_file: ['path', 'start_line', 'end_line'],
    grep: ['path', 'limit', 'query'],
    find_symbol: ['path', 'limit', 'symbol'],
  }
  if (
    typeof name !== 'string' ||
    !Object.hasOwn(fields, name) ||
    !args ||
    Object.getPrototypeOf(args) !== Object.prototype ||
    Object.keys(args).some((k) => !fields[name].includes(k))
  )
    throw Error(badArgs)
  const { path: rel = '.', start_line: start = 1, limit = name === 'list_files' ? 100 : 30, query, symbol } = args
  if (!integer(start, 10_000_000)) throw Error(badArgs)
  const end = args.end_line === undefined ? start + 99 : args.end_line
  const parts = relativeParts(rel)
  if (
    !integer(limit, name === 'list_files' ? 200 : 100) ||
    typeof end !== 'number' ||
    (args.end_line !== undefined && !integer(end, 10_000_000)) ||
    end < start ||
    end - start >= 300 ||
    (name === 'read_file' && !parts.length) ||
    (name === 'grep' &&
      (typeof query !== 'string' || !query.length || [...query].length > 256 || unsafe.test(query))) ||
    (name === 'find_symbol' && (typeof symbol !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(symbol)))
  ) {
    throw Error(badArgs)
  }
  return {
    parts,
    start,
    end,
    limit,
    symbol: typeof symbol === 'string' ? symbol : undefined,
    query: typeof query === 'string' ? query : '',
  }
}

function makeQuery(name: string, args: ToolArgs) {
  const { parts, start, end, limit, symbol: identifier, query } = validate(name, args)
  const listing = name === 'list_files',
    reading = name === 'read_file'
  const symbol =
    identifier && new RegExp('(?<![A-Za-z0-9_$])' + identifier.replaceAll('$', '\\$') + '(?![A-Za-z0-9_$])')
  let remaining = maxOutput - Buffer.byteLength(shortened) - 1
  let stopped = false,
    partial = false
  const lines: string[] = []
  function append(line: string) {
    if (!reading && lines.length === limit) {
      stopped = true
      return
    }
    const size = Buffer.byteLength(line)
    if (size > remaining) {
      // Only split a row when it is too large to return even by itself.
      if (!lines.length)
        lines.push(
          Buffer.from(line.slice(0, remaining))
            .subarray(0, remaining)
            .toString()
            .replace(/\uFFFD$/, ''),
        )
      stopped = true
      return
    }
    lines.push(line)
    remaining -= size + 1
  }
  function inspect(text: string, rel: string) {
    let pos = 0
    for (let i = 1; pos < text.length && !stopped; i++) {
      if (reading && i > end) {
        if (args.end_line === undefined) partial = true
        break
      }
      const next = text.indexOf('\n', pos)
      const line = text.slice(pos, next < 0 ? text.length : next)
      pos = next < 0 ? text.length : next + 1
      if (reading) {
        if (i >= start) append(i + ': ' + line)
      } else if (symbol ? symbol.test(line) : line.includes(query)) {
        append(rel + ':' + i + ': ' + line)
      }
    }
  }

  return {
    parts,
    listing,
    reading,
    add(rel: string, text: string) {
      if (listing) append(rel)
      else inspect(text, rel)
      return !stopped
    },
    finish(truncated = false) {
      if (truncated || partial || stopped) lines.push(shortened)
      if (lines.length) return lines.join('\n')
      if (reading) return 'Нет строк в указанном диапазоне.'
      return listing ? 'Нет доступных файлов исходников.' : 'Совпадений нет.'
    },
  }
}

function snapshotBudget() {
  let bytes = 2,
    count = 0
  return (row: unknown[], text: string) => {
    if (text.length > maxSnapshot) return false
    bytes += Buffer.byteLength(JSON.stringify(row)) + (count++ ? 1 : 0)
    return bytes <= maxSnapshot
  }
}
const byPath = ([a]: SnapshotRow, [b]: SnapshotRow) => (a < b ? -1 : a > b ? 1 : 0)

function arrayData(a: unknown, max: number): asserts a is unknown[] {
  if (
    !Array.isArray(a) ||
    Object.getPrototypeOf(a) !== Array.prototype ||
    !integer(a.length, max) ||
    Reflect.ownKeys(a).length !== a.length + 1
  )
    throw Error(invalid)
  for (let i = 0; i < a.length; i++) {
    const d = Object.getOwnPropertyDescriptor(a, i)
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw Error(invalid)
  }
}

function validateSnapshot(files: unknown): files is SnapshotFiles {
  // Every row occupies at least the bytes in ["a.c",""] plus a separator.
  arrayData(files, Math.floor(maxSnapshot / 10))
  const paths = new Set<string>(),
    folders = new Set<string>(),
    fits = snapshotBudget()
  for (const row of files) {
    arrayData(row, 2)
    const [rel, text] = row
    const parts = relativeParts(rel)
    if (
      typeof rel !== 'string' ||
      !parts.length ||
      !isSource(parts.at(-1)) ||
      typeof text !== 'string' ||
      !fits(row, text) ||
      !sourceText(text) ||
      paths.has(rel) ||
      folders.has(rel)
    )
      throw Error(invalid)
    paths.add(rel)
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      if (paths.has(parent)) throw Error(invalid)
      folders.add(parent)
    }
  }
  return true
}

// Never resolve missing paths against a real filesystem.
function querySnapshot(files: unknown, name: string, args: ToolArgs = {}) {
  if (!validateSnapshot(files)) throw Error(invalid)
  const query = makeQuery(name, args)
  const prefix = query.parts.join('/')
  let found = false
  for (const [rel, text] of [...files].sort(byPath)) {
    if (prefix && rel !== prefix && (query.reading || !rel.startsWith(prefix + '/'))) continue
    found = true
    if (!query.add(rel, text)) break
  }
  if (!found) throw Error('Путь отсутствует в подборке.')
  return query.finish()
}
export { validateSnapshot, querySnapshot, relativeParts, isSource, sourceText }
