import type { Board, Store, Call } from '../types.ts'
import { isRecord } from '../tools/tool-types.ts'
import { setTimeout as pause } from 'node:timers/promises'
import { createApp, transferTimeout, LIMIT } from '../transfer/protocol.ts'
import { validate } from '../tools/mcp-tools.ts'

export type LinkOptions = { store?: Pick<Store, 'load'>; timing?: Record<string, number> }
type Tag = 'Q512' | 'P512' | 'H512' | 'J512' | 'K512' | 'W512' | 'I512' | 'R512' | 'E512'
export type ExchangeContext = LinkOptions & {
  board: Board
  platform: string
  signal: AbortSignal
  id?: string
  op?: 'check' | 'share' | 'change'
  connected?: boolean
  studio?: boolean
  catalog?: boolean
  idleFrame?: string
  invitation?: string
  probeFrame?: string
  meter?: { write(line: string): void }
  onDelay?(tag: Tag, op: string): void
  progress?(percent: number, current: number, total: number): void
}

const ready = /^B512 READY ([-_A-Za-z0-9]{16})$/
const maxText = 32768
const maxRequest = 4096
// Both peers must allow the clipboard time to recover before abandoning a frame.
const mcpTimeout = 20_000
const invalid = () => Error('Некорректное сообщение MCP. Начни новый запрос.')
function decode(text: string, fields: string[], max: number, optional: string[] = []) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > max) throw invalid()
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch {
    throw invalid()
  }
  if (
    !isRecord(obj) ||
    obj.v !== 1 ||
    Object.keys(obj).some((k) => k !== 'v' && !fields.includes(k) && !optional.includes(k)) ||
    !fields.every((f) => Object.hasOwn(obj, f))
  )
    throw invalid()
  return obj
}

// Q512 and P512 have the same header width as C512. Only the short start
// frame carries the invitation ID. This is correlation, not authentication.
function channel(ctx: ExchangeContext, tag: Tag): Board {
  const { board, id, signal } = ctx
  const prefix = tag + ' '
  const onDelay = (op: string) => ctx.onDelay?.(tag, op)
  return {
    backend: board.backend,
    async read() {
      const line = (await board.read(512, signal, onDelay, mcpTimeout)).trim()
      signal.throwIfAborted()
      if (line === 'B512 STOP ' + id) throw Error('Запрос отменён на другом компьютере.')
      // Do not overwrite the next invitation with an old recovery request.
      if ((tag === 'R512' || tag === 'I512') && line !== 'B512 EDIT ' + id && /^B512 EDIT [-_A-Za-z0-9]{16}$/.test(line))
        throw Error('Сессия на Ubuntu сменилась до получения ответа.')
      if (!line.startsWith(prefix) || Buffer.byteLength(line) > 512) return ''
      let frame = 'C512 ' + line.slice(5)
      if (frame.startsWith('C512 S ')) {
        if (!frame.endsWith(' ' + id)) return ''
        frame = frame.slice(0, -17)
      }
      return frame
    },
    async write(frame) {
      signal.throwIfAborted()
      const line = prefix + frame.slice(5) + (frame.startsWith('C512 S ') ? ' ' + id : '')
      if (Buffer.byteLength(line) > 512) throw invalid()
      if (frame.startsWith('C512 F ')) ctx.idleFrame = line
      if (frame.startsWith('C512 A ')) ctx.idleFrame = prefix + 'F ' + frame.split(' ')[2]
      await board.write(line, signal, onDelay, mcpTimeout)
      ctx.meter?.write(line)
    },
  }
}

const waits: Partial<Record<Tag, number>> = { Q512: 120000, H512: 120000, J512: mcpTimeout, K512: 60000, W512: 120000 }
function exchange(ctx: ExchangeContext, tag: Tag): Promise<string>
function exchange(ctx: ExchangeContext, tag: Tag, sendText: string): Promise<void>
async function exchange(ctx: ExchangeContext, tag: Tag, sendText?: string): Promise<string | void> {
  const { platform, signal, store, timing = {}, progress } = ctx
  const sending = sendText !== undefined
  const transfer = createApp(channel(ctx, tag), {
    wait: waits[tag] ?? 150000,
    handshake: mcpTimeout,
    watchdog: mcpTimeout,
    ...timing,
    platform,
    store: store && {
      load() {
        const profile = structuredClone(store.load())
        if (profile) for (const d of [profile.up, profile.down]) d.packet = Math.min(512, d.packet)
        return profile
      },
    },
    receiveLimit:
      tag === 'Q512'
        ? maxRequest
        : tag === 'W512' || (tag === 'J512' && ctx.op === 'share')
          ? LIMIT
          : tag === 'I512' || (tag === 'R512' && ctx.catalog)
            ? 32768
            : ['E512', 'R512'].includes(tag)
              ? 512
              : tag === 'H512' || tag === 'K512' || (tag === 'J512' && ctx.op === 'check')
                ? 512
                : 200000,
  })
  signal.throwIfAborted()
  try {
    let s = await transfer({ action: sending ? 'send' : 'receive', text: sendText })
    while (!s.error && ['sending', 'receiving'].includes(s.phase)) {
      progress?.(s.progress, s.current, s.total)
      await pause(timing.tick ?? 40, undefined, { signal })
      s = await transfer({ action: 'state' })
    }
    signal.throwIfAborted()
    if (s.timedOut) throw transferTimeout(s.message)
    if (s.error || s.phase !== 'done') throw Error(s.error || s.message)
    if (!sending) {
      const { text } = await transfer({ action: 'result' })
      if (typeof text !== 'string') throw invalid()
      return text
    }
  } finally {
    await transfer({ action: 'cancel' })
  }
}

// Never restore unrelated or old clipboard data. Only stop a live exchange.
async function stop(ctx: ExchangeContext) {
  if (ctx?.id && ctx.connected) {
    try {
      const current = await ctx.board.read(512)
      if (
        (ctx.probeFrame && current === ctx.probeFrame) ||
        current === 'B512 READY ' + ctx.id ||
        (ctx.invitation && current === ctx.invitation) ||
        (ctx.connected && (ctx.op === 'change' ? /^[WRI]512 / : ctx.op ? /^[HJK]512 / : /^[QP]512 /).test(current))
      )
        await ctx.board.write('B512 STOP ' + ctx.id)
    } catch {}
  }
}

function createClient(board: Board, { store, timing = {} }: LinkOptions = {}): Call {
  return async function call(name, args, abort, report = () => {}) {
    validate(name, args)
    if (board.backend === 'missing') throw Error('Нет связи с гостевым агентом SPICE.')
    const signal = AbortSignal.any([abort, AbortSignal.timeout(timing.total ?? 230000)])
    const ctx: ExchangeContext = { board, store, timing, signal, platform: 'darwin' }
    report('В Ubuntu открой MCP, выбери проект и нажми «Принять запрос».')
    const until = Date.now() + (timing.invite ?? 45000)
    try {
      do {
        signal.throwIfAborted()
        const match = ready.exec(await board.read(512))
        if (match) {
          ctx.id = match[1]
          break
        }
        await pause(timing.invitePoll ?? 200, undefined, { signal })
      } while (Date.now() < until)
      if (!ctx.id)
        throw Error(
          'На Ubuntu нажми «MCP → Принять запрос» и повтори вызов. Проверь канал SPICE в Eltex Developer Studio.',
        )
      report('Передаю запрос в Ubuntu…')
      await exchange(ctx, 'Q512', JSON.stringify({ v: 1, name, args }))
      ctx.connected = true
      report('Подтверди предпросмотр и отправку в Ubuntu.')
      ctx.progress = (_, i, n) => {
        if (n) report('Получаю результат · ' + i + ' из ' + n)
      }
      const data = await exchange(ctx, 'P512')
      const result = decode(data, ['status', 'text'], 200000)
      if (result.status === 'declined' && result.text === '') throw Error('Пользователь отклонил запрос на Ubuntu.')
      if (
        (result.status !== 'ok' && result.status !== 'error') ||
        typeof result.text !== 'string' ||
        !result.text.isWellFormed() ||
        !result.text ||
        result.text.includes('\0') ||
        Buffer.byteLength(result.text) > maxText
      )
        throw invalid()
      if (result.status === 'error') throw Error(result.text)
      return result.text
    } catch (e) {
      if (signal.aborted) {
        await stop(ctx)
        throw Error(abort.aborted ? 'Запрос отменён.' : 'Время запроса MCP истекло.')
      }
      throw e
    }
  }
}

export { createClient, exchange, stop, decode, mcpTimeout }
