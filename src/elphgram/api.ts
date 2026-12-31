import type { Settings } from './shared/settings.ts'

export type ElphgramCommand =
  | { action: 'save'; settings: Settings }
  | { action: 'retry' | 'disconnect' | 'logout' }

export type ElphgramState = {
  settings: Settings
  status: 'idle' | 'loading' | 'ready' | 'error'
  chat: boolean
  unread: number | '•'
  error?: string
}
export type ElphgramEvent =
  | { type: 'state'; state: ElphgramState }
  | { type: 'open' | 'settings' | 'connection' }

export type Viewport = { x: number; y: number; width: number; height: number }
