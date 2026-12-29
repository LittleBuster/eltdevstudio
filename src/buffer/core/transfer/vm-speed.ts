import type { Board, Call } from '../types.ts'
import { randomBytes, sign, type KeyObject } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as pause } from 'node:timers/promises'
import { MAX, patterned } from './calibrate.ts'

export type SpeedGrant = {
  id: string
  privateKey: KeyObject
  speedNumber?: number
  meter: { write(line: string): void }
  monitor?: { frame(line: string, expected?: string): void }
}

const MIN = 192,
  MCP = 512
const now = () => performance.now()
const round = (n: number) => Math.round(n * 100) / 100
const lost = () => Error('Buffer512 перестал отвечать во время теста. Проверьте канал SPICE и повторите тест.')
function latency(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b)
  const mean = times.reduce((a, b) => a + b, 0) / times.length
  const jitter = times.slice(1).reduce((sum, t, i) => sum + Math.abs(t - times[i]), 0) / Math.max(1, times.length - 1)
  return {
    samples: times.length,
    min: round(sorted[0]),
    mean: round(mean),
    median: round((sorted[Math.floor((times.length - 1) / 2)] + sorted[Math.floor(times.length / 2)]) / 2),
    p95: round(sorted[Math.ceil(times.length * 0.95) - 1]),
    max: round(sorted[sorted.length - 1]),
    jitter: round(jitter),
  }
}

// Each request stands alone. The peer verifies the whole outgoing frame
// before acknowledging it. In the reverse direction it expands a tiny
// signed request into a fresh pattern which Studio checks byte for byte.
// Neither side consumes a W512 sequence number or enters calibration mode.
async function measureSpeed(
  board: Pick<Board, 'read' | 'write'>,
  grant: SpeedGrant,
  abort: AbortSignal,
  report: Parameters<Call>[3],
  timing: Record<string, number> = {},
) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timing.speedTotal ?? 50000)])
  const start = now(),
    counts = { attempts: 0, confirmed: 0, timeouts: 0, invalid: 0, retries: 0 }
  let timeout = timing.speedTimeout ?? 1500
  async function probe(fromVm: boolean, bytes: number) {
    signal.throwIfAborted()
    const token = randomBytes(12).toString('base64url')
    const seq = (grant.speedNumber = (grant.speedNumber ?? 0) + 1)
    const prefix = 'B512 SPEED? ' + grant.id + ' ' + seq + ' ' + token + ' ' + (fromVm ? bytes : 0) + ' '
    // Reserve the separator and 86 base64url characters of the signature.
    const len = bytes - prefix.length - 87
    const body =
      prefix +
      (fromVm
        ? '-'
        : randomBytes(Math.ceil((len * 3) / 4))
            .toString('base64url')
            .slice(0, len))
    const line = body + ' ' + sign(null, Buffer.from(body), grant.privateKey).toString('base64url')
    const ack = 'B512 SPEED ' + token
    const expected = fromVm ? patterned(ack + ' ', bytes) : ack
    const sent = now()
    counts.attempts++
    await board.write(line, signal)
    grant.meter.write(line)
    grant.monitor?.frame(line, expected)
    do {
      await pause(timing.poll ?? 8, undefined, { signal })
      const reply = await board.read(MAX, signal)
      if (reply === 'B512 STOP ' + grant.id || reply.startsWith('B512 EDIT ')) throw lost()
      if (!reply.startsWith(ack)) continue
      if (reply !== expected) {
        counts.invalid++
        return null
      }
      grant.monitor?.frame(reply)
      counts.confirmed++
      return now() - sent
    } while (now() - sent < timeout)
    counts.timeouts++
    return null
  }
  async function reliable(fromVm: boolean, bytes: number) {
    const ms = await probe(fromVm, bytes)
    if (ms !== null) return ms
    counts.retries++
    return probe(fromVm, bytes)
  }
  async function boundary(fromVm: boolean) {
    let low = MIN,
      high = MAX + 1
    if (fromVm && (await reliable(true, MIN)) === null) throw lost()
    while (low + 1 < high) {
      const n = high === MAX + 1 ? (low === MIN ? 256 : low * 2) : Math.floor((low + high) / 2)
      report((fromVm ? 'ВМ → Studio' : 'Studio → ВМ') + ' · проверяю пакет ' + n + ' Б')
      if ((await reliable(fromVm, n)) !== null) low = n
      else {
        // A dropped connection must never be reported as a smaller buffer.
        if ((await reliable(false, MIN)) === null) throw lost()
        high = n
      }
    }
    return low
  }
  async function rate(fromVm: boolean, frameBytes: number, rounds: number) {
    const times: number[] = [],
      begin = now(),
      previous = counts.attempts
    for (let i = 1; i <= rounds; i++) {
      report((fromVm ? 'ВМ → Studio' : 'Studio → ВМ') + ' · скорость · ' + frameBytes + ' Б · ' + i + ' из ' + rounds)
      const ms = await reliable(fromVm, frameBytes)
      if (ms === null) throw lost()
      times.push(ms)
    }
    // Count only verified test frames, excluding reverse control traffic.
    // Wall time includes acknowledgements, computation and any retries.
    const elapsed = now() - begin,
      bytes = frameBytes * rounds,
      rate = (bytes * 1000) / elapsed
    return {
      frameBytes,
      frames: rounds,
      retries: counts.attempts - previous - rounds,
      bytes,
      durationMs: round(elapsed),
      bytesPerSecond: round(rate),
      kiBPerSecond: round(rate / 1024),
      mbitPerSecond: Math.round(rate * 8) / 1e6,
      ackMs: latency(times),
    }
  }
  async function direction(fromVm: boolean) {
    const maxVerifiedBytes = await boundary(fromVm)
    const mcpSized = maxVerifiedBytes > MCP ? await rate(fromVm, MCP, 5) : undefined
    const measured = await rate(fromVm, maxVerifiedBytes, 8)
    return { maxVerifiedBytes, atLeast: maxVerifiedBytes === MAX, ...measured, mcpSized }
  }
  try {
    const times: number[] = []
    for (let i = 1; i <= 7; i++) {
      report('Измеряю задержку канала SPICE · ' + i + ' из 7')
      const ms = await reliable(false, MIN)
      if (ms === null) {
        if (i > 1) throw lost()
        throw Error('Нет ответа на тест скорости. Проверьте сессию и обновите Buffer512 на ВМ.')
      }
      times.push(ms)
    }
    const rttMs = latency(times)
    timeout = timing.speedTimeout ?? Math.max(250, Math.min(3000, Math.ceil(rttMs.p95 * 4 + 80)))
    const toVm = await direction(false)
    const fromVm = await direction(true)
    signal.throwIfAborted()
    return {
      channel: 'Studio ↔ Buffer512 · буфер SPICE',
      mode: 'Подтверждение каждого тестового кадра',
      measuredAt: new Date().toISOString(),
      durationMs: round(now() - start),
      probeLimitBytes: MAX,
      mcpFrameLimitBytes: MCP,
      rttFrameBytes: MIN,
      rttMs,
      toVm,
      fromVm,
      probes: counts,
      note:
        'При atLeast=true достигнут предел теста. Скорость учитывает время подтверждений. ' +
        'mcpSized — пробы размером с кадр MCP. При поиске границы возможны тайм-ауты крупных проб.',
    }
  } catch (error) {
    if (abort.aborted) throw Error('Тест скорости с ВМ отменён.')
    if (signal.aborted) throw Error('Истекло время теста скорости с ВМ. Проверьте стабильность канала SPICE.')
    throw error
  }
}
export { measureSpeed }
