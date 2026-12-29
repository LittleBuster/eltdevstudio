// The Ubuntu side runs the test. The Mac only responds while its test view is armed.
// A session is fresh even when a previous run left a message on either clipboard.
import { randomBytes, createHash } from 'node:crypto'
// Electron's BoringSSL omits SHAKE256. Match the bytes of Buffer512's
// Node/OpenSSL test frames, including a partial base64url group at the end.
import { shake256 } from '@noble/hashes/sha3'
import { performance } from 'node:perf_hooks'
import { validate } from '../storage/profile.ts'
import type { Profile } from '../../api.ts'

export type CalibrationIO = {
  read(): Promise<string>
  write(text: string): Promise<void>
  signalCancel?(text: string): void
}
export type CalibrationTiming = { idle?: number; finish?: number; poll?: number }
type Progress = (message: string, current: number, total: number) => void

const MIN = 128,
  MAX = 65536,
  now = () => performance.now()
const token = () => randomBytes(8).toString('hex')
const hash = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 12)
const direction = (bytes: number) => ({ bytes, atLeast: bytes === MAX, packet: Math.min(4096, bytes - 12) })
const disconnected = 'Связь прервалась. Проверь автоматический обмен коротким текстом в обе стороны и повтори тест.'
function patterned(header: string, n: number) {
  if (n < 112 || n > MAX || !Number.isInteger(n)) throw Error('Размер пробы вне диапазона.')
  const data = Buffer.from(shake256(header, { dkLen: Math.ceil(((n - header.length) * 3) / 4) })).toString('base64url')
  return header + data.slice(0, n - header.length)
}
function report(p: Profile) {
  return [p.up.bytes, p.down.bytes, p.rtt, p.p95, p.interval, p.retry, p.rate, p.samples, p.measuredAt].join(' ')
}
function unpack(s: string): Profile | undefined {
  if (!/^\d{1,16}( \d{1,16}){8}$/.test(s)) return
  const [a, b, rtt, p95, interval, retry, rate, samples, measuredAt] = s.split(' ').map(Number)
  const p = { up: direction(a), down: direction(b), rtt, p95, interval, retry, rate, samples, measuredAt }
  if (validate(p) && report(p) === s && p95 >= rtt) return p
}
async function calibrate(
  io: CalibrationIO,
  platform: string,
  progress: Progress,
  options: CalibrationTiming = {},
): Promise<Profile> {
  const { idle = 120000, finish = 3000 } = options
  const update = (s: string, n: number) => progress(s, n, 100)
  if (platform === 'darwin') {
    update('Жду запуска теста на Ubuntu…', 0)
    let deadline = now() + idle,
      client = '',
      sid = '',
      result: Profile | null = null,
      verified = ''
    while (now() < deadline) {
      const line = await io.read()
      if (!line.startsWith('T51 ')) continue
      if (/^T51 H [a-f0-9]{16}$/.test(line)) {
        if (client !== line.slice(6)) {
          client = line.slice(6)
          sid = token()
          result = null
          verified = ''
          io.signalCancel?.('T51 ' + sid + ' X')
          update('Проверяю связь с Ubuntu…', 4)
        }
        await io.write('T51 R ' + client + ' ' + sid)
        deadline = now() + idle
        continue
      }
      if (!sid || !line.startsWith('T51 ' + sid + ' ')) continue
      const body = line.slice(5 + sid.length)
      if (body === 'X') throw Error('Тест остановлен на Ubuntu.')
      if (result && body === 'F ' + verified) {
        update('Измерения завершены', 100)
        return result
      }
      if (body.startsWith('Z ') && line.length <= MIN) {
        const val = body.slice(2, -13),
          p = unpack(val)
        if (!p || body.slice(-12) !== hash(sid + val)) continue
        result = p
        verified = hash(sid + val)
        await io.write('T51 ' + sid + ' V ' + verified)
        update('Подтверждаю результаты…', 99)
        deadline = now() + Math.max(finish, 4 * result.retry)
        continue
      }
      if (result) continue
      const m = /^([UPQ]) (\d{1,5}) (\d{3,5}) (\d{1,2}) /.exec(body)
      if (!m) continue
      const [, kind, id, sn, step] = m,
        n = Number(sn)
      if (n < (kind === 'P' ? 112 : MIN) || n > MAX) continue
      const name = 'T51 ' + sid + ' ',
        head = name + m[0]
      if (kind === 'Q') {
        if (line !== head + '?') continue
        update('Mac → Ubuntu · проверяю ' + n + ' Б', +step)
        await io.write(patterned(name + 'D ' + id + ' ' + sn + ' ', n))
      } else {
        const expected = patterned(head, n)
        const ok = line === expected
        const got = expected.startsWith(line) ? line.length : 0
        update(kind === 'P' ? 'Измеряю время подтверждения…' : 'Ubuntu → Mac · проверяю ' + n + ' Б', +step)
        await io.write(name + (ok ? 'A ' : 'N ') + id + ' ' + got + ' ' + hash(line))
      }
      deadline = now() + idle
    }
    // The full result was validated before V. A missing final F only costs a grace period.
    if (result) {
      update('Измерения завершены', 100)
      return result
    }
    throw Error(client ? disconnected : 'Ubuntu не ответила. Включи ожидание на Mac и начни тест на Ubuntu.')
  }

  throw Error('Калибровку запускает Buffer512 на Ubuntu.')
}
export { calibrate, MAX, patterned }
