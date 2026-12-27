import type { ChatState } from '../codex-api.ts'
import type { Json, Server } from './server.ts'

type Weekly = NonNullable<ChatState['weekly']>
const minute = 60_000
const week = 7 * 24 * 60

// Bucket order and the primary/secondary window order depend on the plan.
// Never substitute a model-specific quota, credits, or the five-hour window.
function weeklyLimit(payload: Json): Weekly | undefined {
  const limits = payload?.rateLimitsByLimitId?.codex ?? payload?.rateLimits
  if (!limits || (limits.limitId != null && limits.limitId !== 'codex')) return
  for (const window of [limits.primary, limits.secondary]) {
    if (window?.windowDurationMins !== week) continue
    const { usedPercent, resetsAt } = window
    if (!Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100) continue
    const remaining = 100 - usedPercent
    if (resetsAt == null) return { remaining }
    // App Server sends Unix seconds. Do not display an expired window.
    if (!Number.isSafeInteger(resetsAt) || resetsAt > 253402300799 || resetsAt * 1000 <= Date.now()) continue
    return { remaining, resetsAt: resetsAt * 1000 }
  }
}

// A monitor belongs to one signed-in session. Its timers and in-flight reads
// must never write to the next account, even when the CLI process is reused.
export function watchUsage(server: Server, report: (weekly?: Weekly) => void) {
  let weekly: Weekly | undefined
  let pending: Promise<void> | undefined
  let refreshTimer: NodeJS.Timeout | undefined
  let resetTimer: NodeJS.Timeout | undefined
  let lastRead = 0
  let revision = 0
  let closed = false
  let liveDuringTurn = false

  function deferRead() {
    if (closed || refreshTimer) return
    const delay = Math.max(0, lastRead + minute - Date.now())
    refreshTimer = setTimeout(refresh, delay)
    refreshTimer.unref()
  }
  function scheduleReset() {
    clearTimeout(resetTimer)
    if (!weekly?.resetsAt || closed) return
    const delay = weekly.resetsAt - Date.now()
    if (delay > 0) {
      resetTimer = setTimeout(scheduleReset, Math.min(delay, 2_147_483_647))
      resetTimer.unref()
      return
    }
    // A read started before reset can still carry the previous window.
    revision++
    pending = undefined
    weekly = undefined
    report()
    void refresh()
    // One retry if the provider is still reporting the expired period.
    deferRead()
  }
  function accept(next: Weekly, live: boolean) {
    if (closed) return
    if (weekly?.resetsAt && next.resetsAt && next.resetsAt < weekly.resetsAt) return
    if (live) {
      revision++
      liveDuringTurn = true
      if (!next.resetsAt && weekly?.resetsAt && weekly.resetsAt > Date.now()) next.resetsAt = weekly.resetsAt
    }
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    if (weekly?.remaining === next.remaining && weekly?.resetsAt === next.resetsAt) return
    weekly = next
    scheduleReset()
    report(weekly)
  }
  async function read(started: number) {
    try {
      const response = await server.rpc('account/rateLimits/read', { excludeResetCreditDetails: true })
      if (closed) return
      const next = weeklyLimit(response)
      if (!next) return
      if (revision === started) accept(next, false)
      // A newer sparse event wins on percentage but can omit the reset date.
      else if (weekly && !weekly.resetsAt && next.resetsAt)
        accept({ remaining: weekly.remaining, resetsAt: next.resetsAt }, false)
    } catch {
      // Usage is optional. Do not overwrite a chat error or interrupt the turn.
    }
  }
  function refresh() {
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    if (closed || pending) return pending
    lastRead = Date.now()
    const job = read(revision).finally(() => {
      if (pending === job) pending = undefined
    })
    pending = job
    return job
  }
  return {
    refresh,
    updated(event: Json) {
      const next = weeklyLimit(event)
      if (next) accept(next, true)
    },
    beginTurn() {
      liveDuringTurn = false
    },
    endTurn() {
      if (!liveDuringTurn) deferRead()
    },
    close() {
      closed = true
      clearTimeout(refreshTimer)
      clearTimeout(resetTimer)
    },
  }
}
