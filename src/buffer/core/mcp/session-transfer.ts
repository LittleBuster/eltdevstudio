import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { isRecord, type ToolArgs } from '../tools/tool-types.ts'
import { parseIndexStatus } from './index-monitor.ts'

type CacheEntry = { raw: Buffer; digest: string }
export type EditRequest = {
  v: 1
  n: number
  nonce: string
  name: string
  args: ToolArgs
  base?: string
  sig?: string
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('base64url')
const packed = (value: unknown) => deflateRawSync(JSON.stringify(value)).toString('base64url').length
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const limit = 32000
const sourceNames = new Set(['get_function', 'get_struct', 'read_source', 'read_ranges'])
const invalid = () => Error('Не совпала версия кэша. Запроси код заново.')
const order = (_: string, value: unknown) =>
  isRecord(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      )
    : value
// Keys are scoped to a single pairing. A cached reply is never shown without
// a fresh, authorized query on the guest, including an on-disk source check.
function cacheKey(name: string, args: ToolArgs) {
  if (
    sourceNames.has(name) ||
    (name === 'batch_query' &&
      Array.isArray(args.requests) &&
      args.requests.every((r) => isRecord(r) && typeof r.name === 'string' && sourceNames.has(r.name)))
  )
    return hash(JSON.stringify([name, args], order))
}
function source(value: unknown) {
  if (!isRecord(value) || value.building || value.error) return false
  return typeof value.text === 'string' || (Array.isArray(value.ranges) && value.ranges.length > 0 &&
    value.ranges.every(r => isRecord(r) && typeof r.text === 'string'))
}
function cacheable(value: unknown) {
  return source(value) || (isRecord(value) && !value.building && !value.error && Array.isArray(value.results) &&
    value.results.every(r => isRecord(r) && r.ok && source(r.result)))
}
function makeCache() {
  const entries = new Map<string, CacheEntry>()
  let used = 0
  function put(key: string | undefined, value: unknown) {
    if (!key || !cacheable(value)) return
    const raw = Buffer.from(JSON.stringify(value))
    if (raw.length > limit) return
    const prev = entries.get(key)
    if (prev) used -= prev.raw.length
    entries.delete(key)
    entries.set(key, { raw, digest: hash(raw) })
    used += raw.length
    while (used > 1024 * 1024 || entries.size > 96) {
      const oldest = entries.entries().next()
      if (oldest.done) break
      used -= oldest.value[1].raw.length
      entries.delete(oldest.value[0])
    }
  }
  return {
    put,
    get: (key: string | undefined) => (key === undefined ? undefined : entries.get(key)),
    info: () => ({ cacheEntries: entries.size, cacheBytes: used }),
  }
}
// A preset DEFLATE dictionary can reference multiple unchanged byte ranges,
// including after insertions. The final JSON is bounded and checked before use.
function decodeResult(previous: CacheEntry | undefined, result: unknown): unknown {
  if (!isRecord(result) || !Object.hasOwn(result, '_b512')) return result
  if (!previous) throw invalid()
  if (result._b512 === 'same') return JSON.parse(previous.raw.toString('utf8'))
  if (result._b512 !== 'delta' || typeof result.data !== 'string') throw invalid()
  try {
    const raw = inflateRawSync(Buffer.from(result.data, 'base64url'), {
      dictionary: previous.raw,
      maxOutputLength: limit,
    })
    if (hash(raw) !== result.digest) throw invalid()
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    if (!cacheable(value)) throw invalid()
    return value
  } catch {
    throw invalid()
  }
}
const invalidReply = (name: string) => Error('Buffer512 вернул некорректный ответ на ' + name + '.')
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function transferStats(value: unknown) {
  if (!isRecord(value) || !count(value.frames) || !count(value.bytes)) throw invalidReply('transfer_stats')
  return { frames: value.frames, bytes: value.bytes }
}

export function summaryStatus(value: unknown) {
  if (!isRecord(value)) throw invalidReply('project_summary')
  const status = parseIndexStatus(value.indexStatus)
  // During indexing the guest may only have progress. A completed summary can
  // also be delivered without a live monitor.
  if (
    ('indexStatus' in value && !status) ||
    ('files' in value && !count(value.files)) ||
    (!status && !count(value.files) && !(value.building === true && count(value.processed)))
  )
    throw invalidReply('project_summary')
  return status
}

function batchDeliveries(requests: unknown, result: unknown) {
  const bad = () => invalidReply('batch_query')
  if (!Array.isArray(requests) || !isRecord(result) || !Array.isArray(result.results)) throw bad()
  if (result.results.length !== requests.length) throw bad()
  let delivered = 0
  for (const [i, row] of result.results.entries()) {
    if (!isRecord(row) || row.name !== requests[i].name || typeof row.ok !== 'boolean') throw bad()
    if ('retrySeparately' in row && typeof row.retrySeparately !== 'boolean') throw bad()
    if (row.ok) {
      if (row.retrySeparately || row.result == null) throw bad()
      if (row.name === 'project_summary') summaryStatus(row.result)
    } else if (typeof row.error !== 'string' || !row.error) throw bad()
    if (!row.retrySeparately) delivered++
  }
  return delivered
}

function createMeter() {
  const stats = {
    frames: 0,
    bytes: 0,
    queries: 0,
    batches: 0,
    roundTripsSaved: 0,
    cacheHits: 0,
    deltas: 0,
    jsonBytesSaved: 0,
    estimatedPayloadBytesSaved: 0,
  }
  return {
    write(line: string) {
      stats.frames++
      stats.bytes += Buffer.byteLength(line)
    },
    snapshot() {
      return { ...stats }
    },
    record(q: EditRequest, receipt: Record<string, unknown>, result?: unknown) {
      if (q.name === 'transfer_stats') return
      if (q.name === 'batch_query' && receipt.status === 'ok') {
        const delivered = batchDeliveries(q.args.requests, result)
        stats.batches++
        stats.roundTripsSaved += Math.max(0, delivered - 1)
      }
      stats.queries++
      if (!q.base) return
      const { base, ...plain } = q
      const encoded = isRecord(receipt.result) && receipt.result._b512
      if (encoded === 'same') stats.cacheHits++
      if (encoded === 'delta') stats.deltas++
      const full = encoded ? { ...receipt, result } : receipt
      stats.jsonBytesSaved += bytes(full) - bytes(receipt)
      stats.estimatedPayloadBytesSaved += packed(full) - packed(receipt) - (packed(q) - packed(plain))
    },
  }
}
export { cacheKey, makeCache, decodeResult, createMeter }
