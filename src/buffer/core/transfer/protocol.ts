// Interactive text transfer. No file input, network services or background clipboard monitoring.
import { calibrate, type CalibrationTiming, type CalibrationIO } from './calibrate.ts'
import { randomBytes, createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { maxMessageBytes as LIMIT } from './text-capacity.ts'
import type { Board, Store } from '../types.ts'
import type { TransferState } from '../../api.ts'

type Options = {
  platform?: string
  store?: Pick<Store, 'load'> & Partial<Pick<Store, 'save' | 'clear'>>
  testTiming?: CalibrationTiming
  poll?: number
  retry?: number
  handshake?: number
  watchdog?: number
  wait?: number
  finish?: number
  receiveLimit?: number
}
type IO = CalibrationIO & { packet?: number; retry?: number; interval?: number }
type State = TransferState & { platform: string; backend: string; timedOut?: boolean }
type Job = { cancelled: boolean; abortFrame?: string; promise?: Promise<void> }
type Request = { seq?: number; action?: string; text?: string }
type Reply = State & { seq?: number; error?: string; text?: string }
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('base64url')
const token = () => randomBytes(9).toString('base64url')
const transferTimeout = (message: string) => Object.assign(Error(message), { code: 'ETIMEDOUT' })
const SIZE = 432
const payloadSize = (packet: number, digits = 4) => 4 * Math.floor((packet - 34 - digits) / 4)
const MIN_SIZE = payloadSize(112, 8),
  MAX_SIZE = payloadSize(4096)
// Leave space for raw deflate overhead, even on incompressible input.
const encodedBound = (bytes: number) => Math.ceil(((bytes + 64 + Math.ceil(bytes / 256)) * 4) / 3)
const maxPackets = (bytes: number) => Math.ceil(encodedBound(bytes) / MIN_SIZE)
const hello = /^C512 S ([-_A-Za-z0-9]{12}) ([1-9]\d{0,7}) ([1-9]\d{0,8}) ([-_A-Za-z0-9]{43})$/
const dataFrame = new RegExp(
  '^C512 D ([-_A-Za-z0-9]{12}) ([1-9]\\d{0,7}) ([-_A-Za-z0-9]{1,' + MAX_SIZE + '}) ([-_A-Za-z0-9]{12})$',
)
function validPart(size: number, i: number, count: number, width: number, bytes: number) {
  if (size < 1 || size > MAX_SIZE || i < 1 || i > count) return false
  if (count > 1 && (width < (count > 9999 ? MIN_SIZE : payloadSize(112)) || width > MAX_SIZE || width % 4)) return false
  const beforeLast = (count - 1) * width
  if (i < count) return size === width && beforeLast + 2 <= encodedBound(bytes)
  return size <= width && size % 4 !== 1 && beforeLast + size <= encodedBound(bytes)
}
function checkText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text || text.includes('\0') || !text.isWellFormed())
    throw Error('Нужен непустой текст в UTF-8 без нулевых символов.')
  if (Buffer.byteLength(text) > LIMIT)
    throw Error('Недостаточно памяти для передачи одним сообщением. Раздели текст на части.')
}
function encode(text: string, maxPacket = 512) {
  checkText(text)
  if (!Number.isInteger(maxPacket) || maxPacket < 112 || maxPacket > 4096)
    throw Error('Размер пакета должен быть от 112 до 4096 байт.')
  let size = arguments[1] === undefined ? SIZE : payloadSize(maxPacket)
  const bytes = Buffer.from(text)
  const encoded = deflateRawSync(bytes).toString('base64url')
  // Keep the original framing for small transfers. Reserve up to eight
  // sequence digits when a large message needs more than 9999 packets.
  if (encoded.length > 9999 * size) size = Math.min(size, payloadSize(maxPacket, 8))
  const chunks: string[] = []
  for (let offset = 0; offset < encoded.length; offset += size) chunks.push(encoded.slice(offset, offset + size))
  const id = token()
  return { id, chunks, start: ['C512 S', id, chunks.length, bytes.length, digest(bytes)].join(' ') }
}
function decode(chunks: string[], bytes: number, sha: string) {
  let out: Buffer
  try {
    if (
      !Number.isInteger(bytes) ||
      bytes < 1 ||
      bytes > LIMIT ||
      !Array.isArray(chunks) ||
      !chunks.length ||
      chunks.length > maxPackets(bytes)
    )
      throw Error()
    for (let i = 0; i < chunks.length; i++) {
      if (typeof chunks[i] !== 'string' || !validPart(chunks[i].length, i + 1, chunks.length, chunks[0].length, bytes))
        throw Error()
    }
    const encoded = chunks.join(''),
      compressed = Buffer.from(encoded, 'base64url')
    if (compressed.toString('base64url') !== encoded) throw Error()
    // @types/node declares only the default Buffer result without info:true.
    const result: unknown = inflateRawSync(compressed, { maxOutputLength: bytes, info: true })
    if (
      !result ||
      typeof result !== 'object' ||
      !('buffer' in result) ||
      !Buffer.isBuffer(result.buffer) ||
      !('engine' in result) ||
      !result.engine ||
      typeof result.engine !== 'object' ||
      !('bytesWritten' in result.engine) ||
      result.engine.bytesWritten !== compressed.length
    )
      throw Error()
    out = result.buffer
    if (out.length !== bytes || digest(out) !== sha) throw Error()
  } catch {
    throw Error('Текст не прошёл проверку SHA-256. Повтори отправку.')
  }
  const text = out.toString('utf8')
  checkText(text)
  if (!Buffer.from(text).equals(out)) throw Error('Получены данные в неизвестной кодировке.')
  return text
}
function createApp(clipboard: Board, options: Options = {}) {
  const { poll = 45, retry = 950, handshake = 30000, watchdog = 13500, wait = 120000, finish = 3000 } = options
  const missing = clipboard.backend === 'missing'
  const base = missing ? 'Подключи гостевую систему с агентом SPICE.' : 'Готов к обмену'
  const { platform = 'darwin', store = null, testTiming = {} } = options
  const state: State = {
    platform,
    backend: clipboard.backend,
    phase: 'idle',
    message: base,
    progress: 0,
    current: 0,
    total: 0,
    resultId: 0,
    profile: null,
    persisted: true,
  }
  if (store) {
    try {
      state.profile = store.load()
    } catch {
      state.persisted = false
      state.message = 'Не удалось прочитать профиль. Запусти тест заново.'
    }
  }
  let active: Job | null = null,
    output = '',
    copying = false
  const setProgress = (message: string, current = 0, total = 0) =>
    Object.assign(state, { message, current, total, progress: total ? current / total : 0 })
  async function send(io: IO, text: string) {
    const { id, chunks, start } = encode(text, io.packet ?? undefined)
    const n = chunks.length
    const resend = io.retry ?? retry,
      interval = io.interval ?? 0
    let nextData = 0
    async function exchange(
      line: string,
      accept: (reply: string) => boolean,
      timeout: number,
      err: string,
      data = false,
    ) {
      // Start-to-start spacing. ACK latency already counts towards this time.
      while (data && performance.now() < nextData) await delay(Math.ceil(nextData - performance.now()))
      const till = performance.now() + timeout
      let next = 0
      while (performance.now() < till) {
        if (performance.now() >= next) {
          if (data) nextData = performance.now() + interval
          await io.write(line)
          next = Math.max(performance.now() + resend, data ? nextData : 0)
        }
        const response = await io.read()
        if (accept(response)) return response
      }
      throw transferTimeout(err)
    }
    setProgress('Ожидаю подтверждения со второго компьютера…', 0, n)
    const ready = await exchange(
      start,
      (s) => s.startsWith('C512 R ' + id + ' ') && /^[-_A-Za-z0-9]{12}$/.test(s.slice(20)),
      handshake,
      'Нет ответа. Нажми «Принимать» на втором компьютере и проверь обмен коротким текстом в обе стороны.',
    )
    const sid = ready.split(' ')[3]
    for (let i = 1; i <= n; i++) {
      const prefix = ['C512 D', sid, i, chunks[i - 1]].join(' ')
      const tag = digest(prefix).slice(0, 12)
      setProgress('Передаю код…', i - 1, n)
      await exchange(
        prefix + ' ' + tag,
        (s) => s === 'C512 A ' + sid + ' ' + i + ' ' + tag,
        watchdog,
        'Нет подтверждения части ' + i + '. Повтори передачу на обоих компьютерах.',
        true,
      )
      setProgress('Передаю код…', i, n)
    }
    await io.write('C512 F ' + sid)
    setProgress('Получатель проверил код по SHA-256', n, n)
  }
  async function receive(io: IO) {
    setProgress('Ожидаю отправку со второго компьютера…')
    let deadline = Date.now() + wait,
      start = '',
      sid = '',
      n = 0,
      length = 0,
      sha = '',
      ready = '',
      last = '',
      ack = '',
      complete: string | null = null
    let parts: string[] = []
    while (Date.now() < deadline) {
      const line = await io.read()
      if (!line) continue
      if (complete !== null && line === 'C512 F ' + sid) break
      if (line === last && ack) {
        await io.write(ack)
        continue
      }
      if (complete !== null) continue
      const meta = hello.exec(line)
      if (
        meta &&
        !parts.length &&
        +meta[3] <= Math.min(LIMIT, options.receiveLimit ?? LIMIT) &&
        +meta[2] <= maxPackets(+meta[3])
      ) {
        if (line !== start) {
          start = line
          sid = token()
          n = +meta[2]
          length = +meta[3]
          sha = meta[4]
          parts = []
          last = ''
          ack = ''
          ready = 'C512 R ' + meta[1] + ' ' + sid
          setProgress('Соединение установлено. Принимаю код…', 0, n)
          deadline = Date.now() + handshake
        }
        if (!parts.length) await io.write(ready)
        continue
      }
      if (!sid) continue
      const m = dataFrame.exec(line)
      if (!m || m[1] !== sid || +m[2] !== parts.length + 1 || digest(line.slice(0, -13)).slice(0, 12) !== m[4]) continue
      if (!validPart(m[3].length, +m[2], n, parts.length ? parts[0].length : m[3].length, length)) continue
      parts.push(m[3])
      last = line
      const i = parts.length
      if (i === n) complete = decode(parts, length, sha)
      ack = 'C512 A ' + sid + ' ' + i + ' ' + m[4]
      await io.write(ack)
      deadline =
        Date.now() + (i === n ? Math.max(finish, (io.retry ?? 0) * 2) : watchdog + Math.max(retry, io.retry ?? 0) * 2)
      setProgress(i === n ? 'Код проверен. Завершаю обмен…' : 'Принимаю код…', i, n)
    }
    if (complete === null)
      throw transferTimeout(
        start
          ? 'Передача прервалась. Неполный текст не использован.'
          : 'Время ожидания истекло. Включи приём и повтори отправку.',
      )
    setProgress('Принято ' + length.toLocaleString('ru-RU') + ' Б · SHA-256 совпадает', n, n)
    return complete
  }
  function begin(action: 'test' | 'send' | 'receive', text = '') {
    delete state.timedOut
    if (action === 'send') checkText(text)
    const job: Job = { cancelled: false }
    active = job
    const testing = action === 'test',
      profile = state.profile
    state.phase = testing ? 'testing' : action === 'send' ? 'sending' : 'receiving'
    const guard = () => {
      if (job.cancelled) throw Error('Отменено')
    }
    const packet = profile?.[platform === 'darwin' ? 'down' : 'up'].packet
    const readLimit = testing ? 65536 : 4096
    const writeLimit = testing ? 65536 : (packet ?? 512)
    const period = testing ? (testTiming.poll ?? 20) : profile ? (options.poll ?? 20) : poll
    const io: IO = {
      signalCancel: (s) => {
        job.abortFrame = s
      },
      packet,
      retry: profile?.retry,
      interval: profile?.interval,
      read: async () => {
        await delay(period)
        guard()
        const s = await clipboard.read(readLimit)
        guard()
        if (Buffer.byteLength(s) > readLimit) return ''
        return testing ? s : s.trim()
      },
      write: async (s) => {
        guard()
        if (Buffer.byteLength(s) > writeLimit) throw Error('Слишком большая часть.')
        await clipboard.write(s)
        guard()
      },
    }
    job.promise = (async () => {
      try {
        if (testing) {
          const next = await calibrate(io, platform, setProgress, testTiming)
          guard()
          state.profile = next
          state.persisted = false
          if (store?.save)
            try {
              store.save(next)
              state.persisted = true
            } catch {
              /* profile stays active for this run */
            }
          setProgress('Тест завершён. Параметры применены', 100, 100)
        } else {
          const result = await (action === 'send' ? send(io, text) : receive(io))
          guard()
          if (typeof result === 'string') {
            output = result
            state.resultId++
          }
        }
        state.phase = 'done'
      } catch (e) {
        state.phase = job.cancelled ? 'idle' : 'error'
        if (job.cancelled) {
          if (testing && job.abortFrame)
            try {
              await clipboard.write(job.abortFrame)
            } catch {}
          setProgress(testing ? 'Тест остановлен' : 'Передача остановлена')
        } else {
          if (e instanceof Error && 'code' in e && e.code === 'ETIMEDOUT') state.timedOut = true
          state.message = messageOf(e)
        }
      } finally {
        active = null
      }
    })()
  }
  return async function api({ seq, action, text }: Request = {}): Promise<Reply> {
    try {
      if (action === 'result') return { seq, ...state, text: output }
      if (action === 'cancel') {
        if (active) {
          active.cancelled = true
          await active.promise
        }
      } else if (action !== 'state') {
        if (active || copying) throw Error('Дождись завершения текущей операции.')
        if (action === 'clear') {
          output = ''
          state.phase = 'idle'
          setProgress(base)
        } else if (action === 'reset') {
          try {
            store?.clear?.()
          } catch {
            throw Error('Не удалось удалить настройки теста.')
          }
          state.profile = null
          state.persisted = true
          state.phase = 'idle'
          setProgress('Возвращены исходные настройки')
        } else if (missing) throw Error(base)
        else if (action === 'copy') {
          checkText(text)
          copying = true
          try {
            await clipboard.write(text)
          } finally {
            copying = false
          }
        } else if (action === 'test' || action === 'receive' || action === 'send') begin(action, text)
        else throw Error('Неизвестная команда.')
      }
      return { seq, ...state }
    } catch (e) {
      return { seq, ...state, error: messageOf(e) }
    }
  }
}
export { createApp, encode, decode, LIMIT, transferTimeout }
