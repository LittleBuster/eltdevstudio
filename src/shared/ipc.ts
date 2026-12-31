import type { BufferRequest, BufferState } from '../buffer/api.ts'
import type { ErrorLog } from '../diagnostics/api.ts'
import type { Session } from '../vm/vv.ts'
import type { ChatRequest, ChatState, ChatEvent, ChatFile, AppUpdate } from '../codex/api.ts'
import type { VmInput } from '../vm/vm-input.ts'
import type { OvirtRequest, OvirtState } from '../ovirt/api.ts'
import type { TftpCommand, TftpState, TftpUpdate } from '../tftp/api.ts'
import type { StartupResult } from '../app/startup.ts'
import type { SerialCommand, SerialEvent, SerialResult } from '../serial/api.ts'
import type { ValidatorCommand, ValidatorState } from '../validator/api.ts'
import type { MailCommand, MailState, InboxCommand, InboxState } from '../mail/api.ts'
import type { ElphgramCommand, ElphgramEvent, Viewport } from '../elphgram/api.ts'
import type { NotesCommand, NotesResult } from '../notes/api.ts'
export type ScreenRequest = { id: string; sessionId: string; cancel?: boolean; automatic?: boolean }
export type FileProgress = {
  id: string
  phase: 'sending' | 'sent' | 'error' | 'cancelled'
  sent: number
  total: number
  message?: string
}
export type FileTransfer = Omit<FileProgress, 'phase'> & {
  name: string
  phase: FileProgress['phase'] | 'cancelling'
}
export type VmInputRequest = { id: string; sessionId: string } & (
  | { cancel: true }
  | { cancel?: false; input: VmInput }
)
export type Action =
  | 'connections'
  | 'tftp'
  | 'validator'
  | 'mail'
  | 'elphgram'
  | 'notes'
  | 'terminal'
  | 'codex'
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
  errorLog(): Promise<ErrorLog>
  openErrorFolder(): Promise<string>
  inbox(command: InboxCommand): Promise<InboxState>
  onInboxUpdate(cb: (state: InboxState) => void): void
  onInboxOpen(cb: (id: string, uid: number) => void): void
  mail(command: MailCommand): Promise<MailState>
  elphgram(command: ElphgramCommand): Promise<string>
  elphgramViewport(rect: Viewport | null): void
  onElphgram(cb: (event: ElphgramEvent) => void): void
  notes(command: NotesCommand): Promise<NotesResult>
  notePending(pending: boolean): void
  validator(command: ValidatorCommand): Promise<ValidatorState>
  onValidator(cb: (state: ValidatorState) => void): void
  serial(command: SerialCommand): Promise<SerialResult>
  onSerial(cb: (event: SerialEvent) => void): void
  closeWindow(): void
  tftp(command: TftpCommand): Promise<TftpState>
  onTftp(cb: (state: TftpUpdate) => void): void
  ovirt(request: OvirtRequest): Promise<OvirtState>
  onSessionPolicy(cb: (id: string, allowed: boolean) => void): void
  codex(request: ChatRequest): Promise<ChatState>
  onCodex(cb: (event: ChatEvent) => void): void
  prepareFile(name: string, data: Uint8Array): Promise<{ file: ChatFile } | { error: string }>
  discardFile(id: string): void
  onScreenRequest(cb: (request: ScreenRequest) => void): void
  screenReply(id: string, sessionId: string, url?: string): void
  onVmInput(cb: (request: VmInputRequest) => void): void
  vmInputReply(id: string, sessionId: string, error?: string): void
  appUpdate(action: 'state' | 'check' | 'install' | 'dismiss'): Promise<AppUpdate>
  onAppUpdate(cb: (state: AppUpdate) => void): void
  buffer(request: BufferRequest): Promise<BufferState>
  onBuffer(cb: (state: BufferState) => void): void
  ready(): void
  terminalRestored(result: StartupResult): void
  firstFrame(id: string, success: boolean): void
  open(): void
  sendFile(sessionId: string): void
  cancelFile(sessionId: string, id: string): void
  onFileTransfer(cb: (sessionId: string, transfer: FileTransfer) => void): void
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
  onFullscreen(cb: (on: boolean, restored?: boolean) => void): void
  onTransfer(cb: (id: string, received: number, sent: number) => void): void
  smoke(phase: string): void
}
export type Frame = {
  type: 'frame'
  captureId?: number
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
  | { type: 'agent'; connected: boolean; fileTransfer: boolean }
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
  | ['capture' | 'cancelCapture', number]
  | ['mute' | 'visible', boolean]
  | ['ack' | 'refresh']
