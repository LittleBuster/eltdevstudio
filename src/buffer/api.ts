export type BufferRequest = {
  action:
    | 'probe'
    | 'state'
    | 'connect'
    | 'disconnect'
    | 'clearMcpLog'
    | 'forgetProject'
    | 'indexWatch'
    | 'test'
    | 'reset'
    | 'send'
    | 'receive'
    | 'clear'
    | 'cancel'
    | 'result'
    | 'copy'
    | 'authorize'
    | 'signout'
    | 'updates'
    | 'openRelease'
  id?: string
  text?: string
  watch?: boolean
  remember?: boolean
}
export const activityTimeoutMs = 10 * 60 * 1000
export type Entry = {
  id: string
  action: string
  start: number
  end: number | null
  status: 'running' | 'done' | 'cancelled' | 'error'
}
export type IndexStatus = {
  phase: 'counting' | 'indexing' | 'finalizing' | 'ready' | 'error'
  updatedAt: number
  processed: number
  total: number | null
  rate: number | null
  eta: number | null
  elapsed: number
  files: number | null
  functions: number | null
  structs: number | null
  macros: number | null
  skipped: number | null
  revision: number | null
}
type Direction = { atLeast: boolean; bytes: number; packet: number }
export type Profile = {
  up: Direction
  down: Direction
  rtt: number
  p95: number
  interval: number
  retry: number
  rate: number
  samples: number
  measuredAt: number
}
export type TransferState = {
  phase: 'idle' | 'sending' | 'receiving' | 'testing' | 'done' | 'error'
  message: string
  progress: number
  current: number
  total: number
  resultId: number
  profile: Profile | null
  persisted: boolean
}
export type UpdateState = {
  current: string
  status: string
  message: string
  latest?: string
  authorized: boolean
}
export type BufferState = {
  target: { id: string; title: string } | null
  auto?: 'searching' | 'pairing' | 'connected' | 'manual'
  autoCode?: string
  autoGit?: boolean
  invitation?: string
  clients: number
  session: boolean
  busy: boolean
  probing: boolean
  path: string
  args: string[]
  saved: boolean
  entries: Entry[]
  indexStatus: IndexStatus | null
  transfer: TransferState
  update: UpdateState
  remembered: boolean
  error?: string
  text?: string
}
