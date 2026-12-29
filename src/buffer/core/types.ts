import type { Entry, Profile, TransferState } from '../api.ts'

export interface Board {
  backend: string
  read(limit?: number, signal?: AbortSignal, onDelay?: (op: string) => void, timeout?: number): Promise<string>
  write(text: string, signal?: AbortSignal, onDelay?: (op: string) => void, timeout?: number): Promise<void>
}
export type Store = { load(): Profile | null; save(profile: Profile): void; clear(): void }
export type Activity = {
  finish(status?: Exclude<Entry['status'], 'running'>, message?: string): void
  rename(label: string): void
}
export type Services = ReturnType<typeof import('./storage/services.ts').createServices>
export type Call = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  report: (text: string) => void,
) => Promise<string>
export type SessionClient = {
  (name: string, args?: Record<string, unknown>, signal?: AbortSignal, report?: (text: string) => void): Promise<string>
  active(): boolean
  access(): 'both' | 'both_git' | 'manual' | undefined
  owns(id: string): boolean
  accept(frame: string): boolean
  heartbeat(signal: AbortSignal): Promise<'alive' | 'missed' | 'skipped' | 'unresolved'>
  speedTest(signal: AbortSignal, report: (text: string) => void): Promise<string>
  folders(signal: AbortSignal): Promise<{
    active: string
    folders: Array<{ id: string; path: string; git: boolean }>
  }>
  selectFolder(id: string, signal: AbortSignal): Promise<void>
  revoke(frame: string): boolean
  close(): void
}
export type Transfer = (msg: {
  action: string
  text?: string
}) => Promise<TransferState & { error?: string; text?: string }>
