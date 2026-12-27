import type { Entry, IndexStatus, Profile, TransferState, UpdateState } from '../../buffer-api.ts'

export interface Board {
  backend: string
  read(limit?: number, signal?: AbortSignal): Promise<string>
  write(text: string, signal?: AbortSignal): Promise<void>
}
export type Store = { load(): Profile | null; save(profile: Profile): void; clear(): void }
export type Activity = { finish(status?: Entry['status']): void; rename(label: string): void }
export type Services = {
  activity: { begin(label: string): Activity }
  entries(): Entry[]
  clearLog(): void
  indexMonitor: { watch(enabled: boolean): IndexStatus | null }
  vault: { exists(): boolean; forget(): Promise<void> }
  hasToken(): boolean
  loadToken(): Promise<string | null>
  saveToken(text: string): Promise<void>
  forgetToken(): Promise<void>
}
export type Call = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  report: (text: string) => void,
) => Promise<string>
export type SessionClient = Call & { active(): boolean; revoke(frame: string): boolean; close(): void }
export type Transfer = (msg: {
  action: string
  text?: string
}) => Promise<TransferState & { error?: string; text?: string }>
export const LIMIT: number
export const allTools: { name: string }[]
export function makeStore(root: string): Store
export function createServices(root: string, storage: unknown): Services
export function createUpdates(
  version: string,
): (msg: { action: string; text?: string }) => Promise<{ update: UpdateState }>
export function createApp(board: Board, options: { platform: 'darwin'; store: Store }): Transfer
export function createSessionClient(
  board: Board,
  options: Services & {
    store: Store
    viewer(): Promise<'detected' | 'not_seen'>
    snapshotOnly: boolean
    sessionEditsOnly: boolean
  },
): SessionClient
export function serveMcp(options: { tools: typeof allTools; call: Call; version: string }): Promise<void>
