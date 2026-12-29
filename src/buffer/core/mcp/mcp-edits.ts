// A separate, session-scoped grant for project changes. Each grant pins a
// local root and a fresh public key. Reading a snapshot never creates a grant.
import { randomBytes, generateKeyPairSync, createHash, sign } from 'node:crypto'
import { maxMessageBytes as LIMIT } from '../transfer/text-capacity.ts'
import { setTimeout as pause } from 'node:timers/promises'
import { posix } from 'node:path'
import { hasResult, summaryFor } from '../tools/dev-tools.ts'
import {
  cacheKey,
  makeCache,
  createMeter,
  decodeResult,
  summaryStatus,
  transferStats,
  type EditRequest,
} from './session-transfer.ts'
import { decode, exchange, stop, mcpTimeout, type ExchangeContext, type LinkOptions } from './mcp-link.ts'
import { measureSpeed, type SpeedGrant } from '../transfer/vm-speed.ts'
import { isRecord, type ToolArgs } from '../tools/tool-types.ts'
import type { Board, Activity, Call, Services, SessionClient } from '../types.ts'

type Report = Parameters<Call>[3]
type Monitor = ReturnType<Services['indexMonitor']['open']>
type Grant = SpeedGrant & {
  n: number
  access: NonNullable<ReturnType<SessionClient['access']>>
  cache: ReturnType<typeof makeCache>
  meter: ReturnType<typeof createMeter>
  monitor?: Monitor
  switching?: boolean
  pending?: string
}
type Catalog = Awaited<ReturnType<SessionClient['folders']>>
type EditOptions = LinkOptions & { indexMonitor?: Services['indexMonitor'] }

const nonce = () => randomBytes(12).toString('base64url')
const code = (id: string, key: string) =>
  String(
    createHash('sha256')
      .update('B512 edits 1 ' + id + ' ' + key)
      .digest()
      .readUInt32BE(0) % 100000000,
  ).padStart(8, '0')
const message = (id: string, q: EditRequest) =>
  Buffer.from(JSON.stringify(['B512 edits 1', id, q.n, q.nonce, q.name, q.args, ...(q.base ? [q.base] : [])]))
const invalid = () => Error('Подпись или номер правки не совпадает. Сессия закрыта.')
const startHint =
  'На Ubuntu выбери папку и включи «Автоприём MCP» или нажми «Сессия MCP», затем вызови start_edit_session.'
export class UnknownOutcome extends Error {
  constructor(id: string, cause?: unknown) {
    super('Итог неизвестен. Проверь operation_status с operation_id=' + id + ' без повтора команды.', { cause })
  }
}
// A signed, internal no-op seals an interrupted sequence slot. Never replay
// the original command: Ubuntu may have applied it even if the ACK was lost.
const syncName = '_resume_session'
const folderId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
const unavailable = 'Папки недоступны. Обновите Buffer512 на Ubuntu и включите автоприём MCP.'
function catalog(value: unknown): Catalog {
  const invalid = () => Error('Buffer512 вернул некорректный список папок.')
  if (
    !isRecord(value) ||
    !folderId(value.active) ||
    !Array.isArray(value.folders) ||
    value.folders.length > 100 ||
    Object.keys(value).length !== 2 ||
    Buffer.byteLength(JSON.stringify(value)) > 30000
  )
    throw invalid()
  const ids = new Set<string>(),
    paths = new Set<string>()
  const folders: Catalog['folders'] = []
  for (const entry of value.folders) {
    if (
      !isRecord(entry) ||
      !folderId(entry.id) ||
      typeof entry.git !== 'boolean' ||
      typeof entry.path !== 'string' ||
      Object.keys(entry).length !== 3 ||
      ids.has(entry.id) ||
      paths.has(entry.path) ||
      !posix.isAbsolute(entry.path) ||
      posix.normalize(entry.path) !== entry.path ||
      Buffer.byteLength(entry.path) > 4096 ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(entry.path)
    )
      throw invalid()
    ids.add(entry.id)
    paths.add(entry.path)
    folders.push({ id: entry.id, path: entry.path, git: entry.git })
  }
  if (!ids.has(value.active)) throw invalid()
  return { active: value.active, folders }
}
function signed(session: Grant, q: EditRequest) {
  q.sig = sign(null, message(session.id, q), session.privateKey).toString('base64url')
  return JSON.stringify(q)
}
async function syncPending(s: Grant, ctx: ExchangeContext, recover = false) {
  const q: EditRequest = {
    v: 1, n: s.n, nonce: nonce(), name: syncName, args: { nonce: s.pending, ...(recover && { receipt: true }) },
  }
  await exchange(ctx, 'W512', signed(s, q))
  if (recover) {
    const reply = decode(await exchange(ctx, 'I512'), ['nonce', 'status', 'result'], 32768)
    if (reply.nonce !== q.nonce || reply.status !== 'ready' || !isRecord(reply.result) ||
      reply.result.v !== 1 || reply.result.nonce !== s.pending) throw invalid()
    delete s.pending
    s.monitor?.frame(ctx.idleFrame)
    return reply.result
  }
  const reply = decode(await exchange(ctx, 'R512'), ['nonce', 'status'], 512)
  if (reply.nonce !== q.nonce || reply.status !== 'ready') throw invalid()
  delete s.pending
}

function createEditClient(board: Board, { store, indexMonitor, timing = {} }: EditOptions) {
  let grant: Grant | undefined
  const automatic = () => grant && grant.access !== 'manual'
  const autoStatus = () =>
    'Сессия MCP открыта автоматически. Доступны ' +
    (grant?.access === 'both_git' ? 'индекс, правки и Git.' : 'индекс и правки без Git.')
  // Only Ubuntu can opt a project into automatic acceptance. EDIT itself
  // carries no permissions. A delayed receipt can complete this same grant.
  function accept(frame: string) {
    if (!grant || grant.access !== 'manual') return false
    const prefix = 'B512 ACTIVE ' + grant.id + ' '
    if (frame === prefix + 'BOTH') grant.access = 'both'
    else if (frame === prefix + 'BOTH_GIT') grant.access = 'both_git'
    else return false
    grant.monitor?.frame(frame)
    return true
  }
  function clear() {
    grant?.monitor?.close()
    grant = undefined
  }
  async function start(abort: AbortSignal, report: Report) {
    report('Ищу сессию MCP на Ubuntu…')
    const signal = AbortSignal.any([abort, AbortSignal.timeout(timing.total ?? 75000)])
    const deadline = Date.now() + (timing.invite ?? 45000)
    const poll = timing.invitePoll ?? 180
    let id
    do {
      signal.throwIfAborted()
      const m = /^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec((await board.read(512, signal)).trim())
      if (m && m[1] !== grant?.id) {
        id = m[1]
        break
      }
      if (automatic()) return autoStatus()
      await pause(poll, undefined, { signal })
    } while (Date.now() < deadline)
    if (!id) throw Error(grant ? 'Сессия уже открыта. Заверши её через end_edit_session.' : startHint)
    clear()
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
    const ctx: ExchangeContext = { id, board, signal, timing, store, platform: 'darwin' }
    await exchange(ctx, 'E512', JSON.stringify({ v: 1, key }))
    signal.throwIfAborted()
    const pairing: Grant = { id, privateKey, n: 0, access: 'manual', cache: makeCache(), meter: createMeter() }
    grant = pairing
    try {
      const until = Date.now() + (timing.acceptWait ?? Math.min(1500, poll * 10))
      do {
        const line = (await board.read(512, signal)).trim()
        signal.throwIfAborted()
        if (grant !== pairing || line === 'B512 STOP ' + id) throw Error('Сессия закрыта на Ubuntu.')
        accept(line)
        if (automatic() || Date.now() >= until) break
        await pause(Math.min(poll, 50), undefined, { signal })
      } while (true)
      grant.monitor = indexMonitor?.open(board, grant, timing)
      grant.monitor?.frame(automatic() ? 'B512 ACTIVE ' + id + ' ' + grant.access.toUpperCase() : ctx.idleFrame)
      if (automatic()) return autoStatus()
    } catch (error) {
      if (grant === pairing) clear()
      throw error
    }
    return (
      'Код сверки ' +
      code(id, key) +
      '. Сравни его с Ubuntu, проверь папку, выбери режим и нажми «Разрешить». ' +
      'Операции выбранного режима разрешены до завершения сессии. С индексом вызови project_context для чтения памяти проекта.'
    )
  }
  async function call(name: string, args: ToolArgs, abort: AbortSignal, report: Report, event: Activity) {
    const ending = name === 'end_edit_session',
      reading = hasResult(name)
    const listing = name === '__studio_folders',
      selecting = name === '__studio_select',
      studio = listing || selecting
    let summary
    if (grant?.switching) throw Error('Дождитесь подключения к выбранной папке.')
    if (ending || name === 'start_edit_session') {
      if (!args || Object.getPrototypeOf(args) !== Object.prototype || Object.keys(args).length)
        throw Error('Команда не принимает параметры.')
      if (!ending) return start(abort, report)
      summary = 'завершение сессии'
    } else {
      if (studio && !automatic()) throw Error('Для выбора папки включите автоприём MCP на Ubuntu.')
      if (selecting && !folderId(args.id)) throw Error('Некорректный идентификатор папки.')
      summary = listing ? 'Список папок Buffer512' : selecting ? 'Смена папки Buffer512' : summaryFor(name, args)
      event.rename('Сессия · ' + summary)
    }
    const s = grant
    if (!s) throw Error(startHint)
    const key = cacheKey(name, args),
      previous = s.cache.get(key)
    const before = name === 'transfer_stats' ? s.meter.snapshot() : null
    const q: EditRequest = { v: 1, n: s.n + 1, nonce: nonce(), name, args }
    if (previous) q.base = previous.digest
    const data = signed(s, q)
    if (Buffer.byteLength(data) > LIMIT)
      throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.')
    const signal = timing.total === undefined ? abort : AbortSignal.any([abort, AbortSignal.timeout(timing.total)])
    const ctx: ExchangeContext = {
      id: s.id,
      board,
      signal,
      timing: { wait: mcpTimeout, ...timing },
      store,
      platform: 'darwin',
      op: 'change',
      connected: true,
      meter: s.meter,
    }
    let sending = false
    let sent = false
    let receipt: Record<string, unknown> | undefined
    const statuses = ending ? ['ended'] : reading || listing ? ['ok', 'failed', 'denied'] : ['applied', 'failed', 'denied']
    try {
      if ((await board.read(512)).trim() === 'B512 STOP ' + s.id) throw Error('Сессия закрыта на Ubuntu.')
      if (s.pending) {
        report('Восстанавливаю сессию MCP…')
        await syncPending(s, ctx)
      }
      report(
        ending
          ? 'Завершаю сессию…'
          : reading
            ? 'Ожидаю результат запроса на Ubuntu…'
            : 'Ожидаю результат изменения на Ubuntu…',
      )
      let progressAt = -Infinity
      ctx.progress = (fraction, current, total) => {
        if (total < 2 || current < 1 || performance.now() - progressAt < 200) return
        progressAt = performance.now()
        report((sent ? 'Получение ответа' : 'Отправка запроса') + ' · ' + Math.floor(fraction * 100) + '% · ' + current + '/' + total)
      }
      sending = true
      await exchange(ctx, 'W512', data)
      sent = true
      progressAt = -Infinity
      report('Ожидаю ответ Buffer512…')
      s.n = q.n
      ctx.studio = studio
      ctx.catalog = listing
      if (reading) ctx.timing = { ...timing, wait: timing.wait ?? 190000 }
      receipt = reading
        ? decode(await exchange(ctx, 'I512'), ['nonce', 'status', 'result'], 32768)
        : listing
          ? decode(await exchange(ctx, 'R512'), ['nonce', 'status'], 32768, ['result'])
          : decode(await exchange(ctx, 'R512'), ['nonce', 'status'], 512, ['result'])
      if (receipt.nonce !== q.nonce || typeof receipt.status !== 'string' || !statuses.includes(receipt.status))
        throw invalid()
      s.monitor?.frame(ctx.idleFrame)
    } catch (error) {
      if (
        !ending &&
        !abort.aborted &&
        ((error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT') || signal.aborted)
      ) {
        const syncing = !!s.pending
        if (!syncing) {
          s.n = q.n
          s.pending = q.nonce
        }
        event.rename('Сессия · обрыв связи · ' + summary)
        if (syncing) throw Error('Связь ещё не восстановлена. Команда не отправлена.')
        if (studio) throw Error(unavailable)
        // Request the last receipt, never retransmit the original W512 operation.
        report('Проверяю результат после обрыва связи…')
        const recovery = AbortSignal.any([abort, AbortSignal.timeout(Math.min(timing.total ?? 10000, 10000))])
        try {
          receipt = await syncPending(s, { ...ctx, signal: recovery, progress: undefined }, true)
        } catch (cause) {
          // A caller deadline can expire while fetching the receipt. Keep the
          // operation ID, not the nonce of the internal recovery request.
          if (abort.aborted && abort.reason?.name !== 'TimeoutError') abort.throwIfAborted()
          throw new UnknownOutcome(q.nonce, cause)
        }
        if (receipt?.status === 'not_received') throw Error('Buffer512 не получил команду. Изменения не применены.')
        if (!receipt || typeof receipt.status !== 'string' || !statuses.includes(receipt.status))
          throw new UnknownOutcome(q.nonce)
        event.rename('Ответ восстановлен · ' + summary)
      } else {
        clear()
        if (!signal.aborted) {
          const phase = sent ? 'получение ответа' : 'отправка запроса'
          event.rename('Сессия · сбой · ' + phase + ' · ' + summary)
        }
        if (signal.aborted) await stop(ctx)
        if (studio) throw Error(unavailable)
        // The guest may already have the last DATA packet even when writing
        // the final acknowledgement failed on our side.
        if (sending && !ending) throw new UnknownOutcome(q.nonce, error)
        throw Error(
          'Сессия MCP недоступна. Проверь её на Ubuntu. ' + (error instanceof Error ? error.message : String(error)),
        )
      }
    }
    if (ending) {
      clear()
      return 'Сессия MCP завершена.'
    }
    if (studio) {
      if (receipt.status === 'denied') throw Error(unavailable)
      if (receipt.status === 'failed') throw Error('Проверьте доступность папок и настройки автоприёма на Ubuntu.')
      if (listing) return catalog(receipt.result)
      // The next EDIT gets a fresh grant. Leave teardown to the host but
      // never issue another operation or heartbeat against the old folder.
      s.switching = true
      return
    }
    if (receipt.status === 'denied')
      throw Error('Режим на Ubuntu не разрешает эту операцию. Проверь настройки сессии MCP.')
    const payload = isRecord(receipt.result) ? receipt.result : undefined
    if (receipt.status === 'failed') {
      const code = typeof payload?.code === 'string' && /^[a-z_]{1,48}$/.test(payload.code) ? payload.code + ' · ' : ''
      const reason = typeof payload?.error === 'string' && payload.error || 'Ошибка запроса. Проверь журнал Ubuntu.'
      throw Error(code + reason + ' (operation_id=' + q.nonce + ')')
    }
    if (reading) {
      if (before) {
        const fromUbuntu = transferStats(receipt.result)
        const { frames, bytes, ...counts } = before
        event.rename(
          'Статистика MCP · ↑ ' +
            bytes +
            ' Б · ↓ ' +
            fromUbuntu.bytes +
            ' Б · кэш ' +
            counts.cacheHits +
            ' · дельты ' +
            counts.deltas,
        )
        return JSON.stringify({ toUbuntu: { frames, bytes }, fromUbuntu, ...counts, ...s.cache.info() })
      }
      const result = decodeResult(previous, receipt.result)
      if (payload?._b512)
        event.rename((payload._b512 === 'same' ? 'Из кэша · ' : 'Только изменения · ') + summaryFor(name, args))
      if (name === 'project_summary') {
        const status = summaryStatus(result)
        if (status) s.monitor?.publish(status)
      }
      s.meter.record(q, receipt, result)
      s.cache.put(key, result)
      return JSON.stringify(result)
    }
    s.meter.record(q, receipt)
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.'
  }
  // The direct SPICE channel also delivers STOP while no tool is running.
  function revoke(frame: string) {
    if (!grant || frame !== 'B512 STOP ' + grant.id) return false
    clear()
    return true
  }
  async function heartbeat(signal: AbortSignal): ReturnType<SessionClient['heartbeat']> {
    if (!automatic() || !grant?.monitor || grant.switching || signal.aborted) return 'skipped'
    // Never start an index probe in an unresolved W512 exchange. Give the
    // next command a chance to sync, then let discovery find a fresh grant.
    if (grant.pending) return 'unresolved'
    return grant.monitor.heartbeat(signal)
  }
  async function speedTest(signal: AbortSignal, report: Report) {
    if (!grant) throw Error('Для теста скорости нужна активная сессия Buffer512 на ВМ.')
    if (grant.pending || grant.switching) throw Error('Дождитесь восстановления сессии Buffer512.')
    return JSON.stringify(await measureSpeed(board, grant, signal, report, timing))
  }
  return {
    call,
    close: clear,
    revoke,
    accept,
    heartbeat,
    speedTest,
    access: () => grant?.access,
    owns: (id: string) => !!grant && grant.id === id,
    suspend: () => grant?.monitor?.suspend(),
    resume: () => {
      if (!grant?.switching) grant?.monitor?.resume()
    },
    active: () => !!grant,
    status: () =>
      automatic()
        ? autoStatus()
        : grant
          ? 'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.'
          : 'Ключа MCP нет.',
  }
}

export { createEditClient }
