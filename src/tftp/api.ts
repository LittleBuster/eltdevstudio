export type TftpAddress = { address: string; device: string }
export type TftpEntry = { name: string; size: number; modified: number }
export type TftpBlockReason = 'default' | 'requested' | 'fallback'
export type TftpOperation = {
  id: string
  name: string
  peer: string
  direction: 'read' | 'write'
  status: 'active' | 'done' | 'error' | 'cancelled'
  start: number
  download?: { start: number; blockSize: number; windowSize: number; blockReason?: TftpBlockReason }
  end?: number
  bytes: number
  total?: number
  message?: string
}
export type TftpState = {
  running: boolean
  folder: string
  addresses: TftpAddress[]
  address: string
  port: number
  allowWrite: boolean
  files: TftpEntry[]
  truncated: boolean
  operations: TftpOperation[]
  error?: string
}
export type TftpCommand =
  | { action: 'state' | 'choose' | 'refresh' | 'reveal' | 'clear' | 'stop' }
  | { action: 'start'; address: string; port: number; allowWrite: boolean }
  | { action: 'cancel'; id: string }

// Progress notifications omit an unchanged folder listing.
export type TftpUpdate = Omit<TftpState, 'files'> & { files?: TftpEntry[] }
