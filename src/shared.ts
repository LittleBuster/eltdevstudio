import type { BufferRequest, BufferState } from './buffer-api'
import type { Session } from './vv'
export type Action =
  | 'mcp'
  | 'clipboard'
  | 'close'
  | 'screenshot'
  | 'settings'
  | 'next'
  | 'prev'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-fit'
export interface Client {
  buffer(request: BufferRequest): Promise<BufferState>
  onBuffer(cb: (state: BufferState) => void): void
  ready(): void
  open(): void
  drop(files: File[]): void
  connect(id: string): void
  abort(id: string): void
  close(id: string): void
  active(id: string, on: boolean): void
  clipboard(id: string, on: boolean): void
  fullscreen(): void
  screenshot(bytes: ArrayBuffer): Promise<boolean>
  onOpen(cb: (session: Session) => void): void
  onError(cb: (msg: string) => void): void
  onEnd(cb: (id: string, message: string) => void): void
  onAction(cb: (a: Action) => void): void
  onFullscreen(cb: (on: boolean) => void): void
  onTransfer(cb: (id: string, received: number, sent: number) => void): void
  smoke(phase: string): void
}
export type Frame = {
  type: 'frame'
  width: number
  height: number
  x: number
  y: number
  w: number
  h: number
  data: Uint8Array
}
export type ServerEvent =
  | Frame
  | { type: 'connected' }
  | { type: 'error' | 'disconnected'; message?: string }
  | { type: 'stats'; rtt: number }
  | { type: 'agent'; connected: boolean }
  | { type: 'usage'; cpu: number; memory: number }
  | {
      type: 'cursor'
      width?: number
      height?: number
      hotX?: number
      hotY?: number
      data?: Uint8Array
      hidden?: boolean
    }
  | { type: 'cursorMove'; x: number; y: number }
  | { type: 'mouseMode'; relative: boolean }
  | { type: 'audio'; available: boolean }
export type Input =
  | ['mouse' | 'motion', number, number, number]
  | ['button', number, boolean, number]
  | ['key', number, boolean]
  | ['resize', number, number]
  | ['mute' | 'visible', boolean]
  | ['ack' | 'refresh']
