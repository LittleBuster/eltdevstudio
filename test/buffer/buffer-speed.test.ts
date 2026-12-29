import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { patterned } from '../../src/buffer/core/transfer/calibrate.ts'
import { createIndexMonitor } from '../../src/buffer/core/mcp/index-monitor.ts'
import { measureSpeed, type SpeedGrant } from '../../src/buffer/core/transfer/vm-speed.ts'

const fast = { poll: 1, speedTimeout: 10 }
function channel(reply: (request: number, size: number, answer: string) => string | undefined) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const grant: SpeedGrant & { n: number } = { id: 'abcdefghijklmnop', privateKey, n: 37, meter: { write() {} } }
  const sent: number[] = []
  let value = ''
  const board = {
    backend: 'spice',
    async read(max = 512) {
      return value.length <= max ? value : ''
    },
    async write(line: string) {
      const [tag, op, id, seq, token, length, , sig] = line.split(' ')
      assert.equal(tag, 'B512')
      assert.equal(op, 'SPEED?')
      assert.equal(id, grant.id)
      assert.equal(+seq, sent.length + 1)
      assert.ok(verify(null, Buffer.from(line.slice(0, -87)), publicKey, Buffer.from(sig, 'base64url')))
      sent.push(line.length)
      const header = 'B512 SPEED ' + token
      const answer = +length ? patterned(header + ' ', +length) : header
      value = reply(line.length, +length, answer) ?? line
    },
  }
  return { grant, board, sent }
}

test('signed speed probes find asymmetric frame limits and count only verified traffic', async () => {
  let corrupt = true
  const { grant, board, sent } = channel((request, size, answer) => {
    if (request > 1023) return
    if (size === 256 && corrupt) {
      corrupt = false
      return answer.slice(0, -1) + '!'
    }
    return answer.slice(0, 512)
  })
  const progress: string[] = []
  const result = await measureSpeed(board, grant, AbortSignal.timeout(5000), (s) => progress.push(s), fast)
  assert.equal(grant.n, 37)
  assert.equal(result.toVm.maxVerifiedBytes, 1023)
  assert.equal(result.toVm.atLeast, false)
  assert.ok(result.toVm.mcpSized)
  assert.equal(result.toVm.mcpSized.frameBytes, 512)
  assert.equal(result.fromVm.maxVerifiedBytes, 512)
  assert.equal(result.rttMs.samples, 7)
  assert.ok(result.probes.invalid > 0 && result.probes.timeouts > 0 && result.probes.retries > 0)
  assert.equal(result.probes.attempts, sent.length)
  assert.equal(sent.length, result.probes.confirmed + result.probes.invalid + result.probes.timeouts)
  for (const stats of [result.fromVm, result.toVm, result.toVm.mcpSized]) {
    assert.equal(stats.bytes, stats.frameBytes * stats.frames)
    assert.equal(stats.ackMs.samples, stats.frames)
    assert.ok(stats.ackMs.min <= stats.ackMs.median && stats.ackMs.median <= stats.ackMs.p95)
    assert.ok(stats.bytesPerSecond > 0 && stats.durationMs > 0)
    assert.ok(Math.abs(stats.mbitPerSecond - (stats.bytesPerSecond * 8) / 1e6) < 0.000001)
  }
  for (const label of ['задержку', 'ВМ → Studio', 'Studio → ВМ']) assert.ok(progress.some((s) => s.includes(label)))
})

test('a silent peer, stale acknowledgements and disconnects cannot produce a speed result', async () => {
  for (const [reply, message] of [
    [() => 'B512 SPEED abcdefghijklmnop', /обновите Buffer512/],
    [(n: number, _: number, answer: string) => (n > 512 ? 'B512 STOP abcdefghijklmnop' : answer), /перестал отвечать/],
  ] as const) {
    const { board, grant } = channel(reply)
    await assert.rejects(
      measureSpeed(board, grant, AbortSignal.timeout(2000), () => {}, fast),
      message,
    )
  }
})

test('cancel during a large response leaves the heartbeat usable and preserves unrelated text', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'speed-cancel-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const control = new AbortController()
  const { board, grant } = channel((_, size, answer) => {
    if (size === 2048) control.abort()
    return answer
  })
  const timing = { ...fast, probeWait: 10 }
  const monitor = createIndexMonitor(root).open(board, grant, timing)
  assert.ok(monitor)
  grant.monitor = monitor
  t.after(() => monitor.close())
  await assert.rejects(
    measureSpeed(board, grant, control.signal, () => {}, timing),
    /отменён/,
  )
  const late = await board.read(65536)
  assert.equal(late.length, 2048)
  let writes = 0
  board.write = async (line) => {
    assert.match(line, /^B512 INDEX\? /)
    writes++
  }
  monitor.resume()
  board.read = async () => 'unrelated'
  await monitor.heartbeat(AbortSignal.timeout(500))
  assert.equal(writes, 0)
  board.read = async (max = 512) => (late.length <= max ? late : '')
  await monitor.heartbeat(AbortSignal.timeout(500))
  assert.equal(writes, 1)
})
