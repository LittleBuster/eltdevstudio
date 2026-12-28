export type Firmware = {
  id: number
  filename: string
  user: string
  size: number
  validator: string
  created_at: string
  version: string
  comment: string
  etag: string
}

export type ValidatorFilter = {
  search: string
  validator: string
  all: boolean
  latest: boolean
}

export type ValidatorTransfer = {
  id: number
  name: string
  path: string
  auto: boolean
  local?: boolean
  total: number
  bytes: number
  status: 'queued' | 'active' | 'done' | 'error' | 'cancelled'
  error?: string
}

export type ValidatorRemoval = {
  phase: 'preparing' | 'confirm' | 'running' | 'done'
  all: boolean
  token: string
  total: number
  size: number
  preview: Firmware[]
  removed: number
  failed: number
  uncertain: number
  stopped?: boolean
  message?: string
}

export type ValidatorState = {
  revision: number
  origin: string
  configured: boolean
  saved: boolean
  notifications: boolean
  folder: string
  filter: ValidatorFilter
  page: number
  more: boolean
  files: Firmware[]
  loading: boolean
  transfers: ValidatorTransfer[]
  removal?: ValidatorRemoval
  monitor?: { filter: ValidatorFilter; lastCheck?: number; error?: string }
  certificate?: { origin: string; fingerprint: string }
  error?: string
}

export type ValidatorCommand =
  | { action: 'state' | 'forget' | 'clear' | 'stop' | 'reject' }
  | { action: 'configure'; origin: string; key: string }
  | { action: 'trust'; origin: string; fingerprint: string }
  | { action: 'search'; filter: ValidatorFilter; page: number }
  | { action: 'monitor'; filter: ValidatorFilter }
  | { action: 'notifications'; enabled: boolean }
  | { action: 'download' | 'save'; id: number }
  | { action: 'delete'; id: number }
  | { action: 'deleteAll' }
  | { action: 'confirmDelete' | 'dismissDelete' | 'stopDelete'; token: string }
  | { action: 'cancel' | 'retry'; id: number; local?: boolean }
