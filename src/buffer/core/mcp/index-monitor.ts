// The GUI renews a lease for progress updates. Automatic session checks use
// the same signed probe stream even with the index panel closed or complete.
import fs from 'node:fs'
import { join } from 'node:path'
import { randomUUID, randomBytes, sign } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { sessionDirectory, readPrivate, privateFile } from './mcp-activity.ts'
import type { Board } from '../types.ts'
import type { IndexStatus } from '../../api.ts'
import type { KeyObject } from 'node:crypto'

type Status = Omit<IndexStatus, 'updatedAt'>
type Grant = { id: string; privateKey: KeyObject; meter: { write(line: string): void } }
type Timing = { probeWait?: number; poll?: number; probeInterval?: number }
type Probe = 'missed' | 'skipped' | 'alive'

const fields = [
  'processed',
  'total',
  'rate',
  'eta',
  'elapsed',
  'files',
  'functions',
  'structs',
  'macros',
  'skipped',
  'revision',
] as const
const phases = ['counting', 'indexing', 'finalizing', 'ready', 'error'] as const
const maxLease = 7000
export function parseIndexStatus(value: unknown): Status | null {
  if (!value || typeof value !== 'object' || !('phase' in value)) return null
  const phase = phases.find((item) => item === value.phase)
  if (!phase) return null
  const result: Partial<Record<(typeof fields)[number], number | null>> = {}
  const source: Record<string, unknown> = value
  for (const key of fields) {
    const n = source[key]
    if (
      n !== null &&
      (typeof n !== 'number' ||
        !(key === 'rate' ? Number.isFinite(n) : Number.isSafeInteger(n)) ||
        n < 0 ||
        n > Number.MAX_SAFE_INTEGER)
    )
      return null
    result[key] = n
  }
  // All counters are present and validated above. Only these two are non-nullable.
  return result.processed === null || result.elapsed === null ? null : ({ phase, ...result } as Status)
}
function createIndexMonitor(parent: string) {
  function read(name: 'index.json' | 'watch.json'): Record<string, unknown> | null {
    try {
      const dir = sessionDirectory(parent)
      if (dir) {
        const record: unknown = JSON.parse(readPrivate(join(dir, name), 2048)?.toString() || 'null')
        if (record && typeof record === 'object') return record as Record<string, unknown>
      }
    } catch {}
    return null
  }
  function save(name: 'index.json' | 'watch.json', value: unknown) {
    let tmp
    try {
      const dir = sessionDirectory(parent, true),
        file = join(dir, name)
      privateFile(file, 2048)
      tmp = join(dir, '.index-' + randomUUID())
      fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, file)
      return true
    } catch {
      if (tmp)
        try {
          fs.unlinkSync(tmp)
        } catch {}
      return false
    }
  }
  function watch(enabled: boolean): IndexStatus | null {
    const record = read('index.json')
    if (
      typeof record?.owner !== 'string' ||
      typeof record.pid !== 'number' ||
      !Number.isSafeInteger(record.pid) ||
      record.pid < 1
    )
      return null
    try {
      process.kill(record.pid, 0)
    } catch {
      return null
    }
    save('watch.json', { owner: record.owner, until: enabled ? Date.now() + maxLease : 0 })
    const status = parseIndexStatus(record.status)
    return status && typeof record.updatedAt === 'number' && Number.isSafeInteger(record.updatedAt)
      ? { ...status, updatedAt: record.updatedAt }
      : null
  }
  function open(board: Board, grant: Grant, timing: Timing = {}) {
    // Use an unrelated local owner ID. Session IDs, signatures and keys stay in memory.
    const owner = randomUUID(),
      pid = process.pid
    if (!save('index.json', { owner, pid, status: null })) return
    const lifetime = new AbortController(),
      signal = lifetime.signal
    let timer: NodeJS.Timeout | undefined, pending: Promise<Probe> | undefined
    let last = '',
      lateReply = '',
      sequence = 0,
      done = false,
      paused = true,
      replyPrefix = ''
    const current = () => !signal.aborted && read('index.json')?.owner === owner
    function publish(value: unknown) {
      const status = parseIndexStatus(value)
      if (!status || !current()) return
      done = status.phase === 'ready' || status.phase === 'error'
      save('index.json', { owner, pid, status, updatedAt: Date.now() })
    }
    function consume(line: string): Probe {
      if (line === 'B512 STOP ' + grant.id) {
        done = true
        if (current()) save('index.json', null)
        return 'missed'
      }
      if (!replyPrefix || !line.startsWith(replyPrefix)) return 'skipped'
      const status = parseIndexStatus(JSON.parse(line.slice(replyPrefix.length)))
      if (!status) return 'skipped'
      last = line
      replyPrefix = ''
      publish(status)
      return 'alive'
    }
    async function probe(abort?: AbortSignal): Promise<Probe> {
      const lease = abort ? null : read('watch.json'),
        now = Date.now()
      const until = lease?.until
      if (
        !abort &&
        (lease?.owner !== owner ||
          typeof until !== 'number' ||
          !Number.isSafeInteger(until) ||
          until <= now ||
          until > now + maxLease)
      )
        return 'skipped'
      if (!current()) return 'skipped'
      // Do not overwrite text copied by the user or another client's frames.
      const cancel = abort ? AbortSignal.any([signal, abort]) : signal
      // An interrupted speed probe can still be on the register, or its
      // exact, precomputed reply may arrive just after cancellation.
      const line = (await board.read(Math.max(512, last.length, lateReply.length), cancel)).trim()
      if (cancel.aborted || paused || (typeof until === 'number' && until <= Date.now())) return 'skipped'
      if (!last || (line !== last && (!lateReply || line !== lateReply))) return consume(line)
      lateReply = ''
      const nonce = randomBytes(12).toString('base64url')
      const request = 'B512 INDEX? ' + grant.id + ' ' + ++sequence + ' ' + nonce
      const signed = request + ' ' + sign(null, Buffer.from(request), grant.privateKey).toString('base64url')
      replyPrefix = 'B512 INDEX ' + nonce + ' '
      await board.write(signed, cancel)
      if (signal.aborted) return 'skipped'
      grant.meter.write(signed)
      last = signed
      const end = Date.now() + (timing.probeWait ?? 850)
      do {
        await pause(timing.poll ?? 60, undefined, { signal: cancel })
        const answer = (await board.read(512, cancel)).trim()
        if (cancel.aborted) return 'skipped'
        if (answer !== last) return consume(answer)
      } while (Date.now() < end)
      return 'missed'
    }
    function run(abort?: AbortSignal) {
      pending = probe(abort)
        .catch(() => 'skipped' as const)
        .finally(() => {
          pending = undefined
          schedule()
        })
      return pending
    }
    function schedule() {
      if (signal.aborted || paused || done || timer || pending) return
      timer = setTimeout(() => {
        timer = undefined
        run()
      }, timing.probeInterval ?? 2000)
      timer.unref()
    }
    function suspend() {
      paused = true
      clearTimeout(timer)
      timer = undefined
      return pending
    }
    function heartbeat(abort: AbortSignal): Probe | Promise<Probe> {
      if (paused || signal.aborted || abort.aborted) return 'skipped'
      if (pending) return pending
      clearTimeout(timer)
      timer = undefined
      return run(abort)
    }
    return {
      publish,
      suspend,
      heartbeat,
      resume() {
        paused = false
        schedule()
      },
      frame(line?: string, expected = '') {
        last = line ?? ''
        lateReply = expected
        replyPrefix = ''
        done = false
      },
      close() {
        clearTimeout(timer)
        if (current()) save('index.json', null)
        lifetime.abort()
      },
    }
  }
  return { open, watch }
}
export { createIndexMonitor }
