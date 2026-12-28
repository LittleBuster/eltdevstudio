export type AppUpdate = {
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'current' | 'error'
  version: string
  latest?: string
  notes?: string
  message?: string
  progress?: number
  received?: number
  total?: number
}
export type RuntimeState = {
  phase: 'idle' | 'checking' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  version: string
  latest?: string
  progress?: number
  received?: number
  total?: number
  message?: string
}
export type ChatImage = { sessionId: string; url: string }
export const fileLimits = { count: 8, bytes: 32 * 1024 * 1024, total: 64 * 1024 * 1024 }
export type ChatFile = {
  id: string
  name: string
  bytes: number
  kind: 'pdf' | 'image' | 'text' | 'binary'
  pages?: number
}
export type ChatItem = {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'error' | 'info'
  text: string
  image?: boolean
  files?: string[]
  status?: 'running' | 'done' | 'error' | 'stopped'
}
export type VmFolder = { id: string; path: string; git: boolean }
export type VmFolders = { active: string; folders: VmFolder[] }
export type VmProjectState = { status: 'waiting' | 'switching' | 'ready' | 'error'; message?: string }
export type ChatProject = { id: string; name: string; vmFolder?: VmFolder }
export type ChatThread = { id: string; title: string; updatedAt: number; projectId?: string }
export type ChatLibrary = { path: string; custom: boolean; unavailable?: boolean }
export type ChatState = {
  runtime: RuntimeState
  library?: ChatLibrary
  status: 'idle' | 'starting' | 'signedOut' | 'signingIn' | 'ready' | 'error'
  account?: { email?: string; plan?: string; workspace?: string }
  weekly?: { remaining: number; resetsAt?: number }
  loginCode?: string
  pairingCode?: string
  models: { id: string; name: string; efforts: string[]; defaultEffort: string; vision: boolean }[]
  model: string
  effort: string
  vmUse?: string
  projectId?: string
  vmFolders?: VmFolders
  vmProject?: VmProjectState
  projects: ChatProject[]
  threadId?: string
  threads: ChatThread[]
  items: ChatItem[]
  running: boolean
  loading: boolean
  error?: string
  approval?: { id: string; title: string; message: string; details?: string }
  target?: { id: string; title: string }
}
export type ChatEvent = { type: 'state'; state: ChatState } | { type: 'delta'; id: string; text: string }
export type ChatRequest =
  | {
      action:
        | 'state'
        | 'start'
        | 'login'
        | 'deviceLogin'
        | 'reopenLogin'
        | 'cancelLogin'
        | 'logout'
        | 'stop'
        | 'history'
        | 'vmFolders'
        | 'retryProject'
        | 'chooseLibrary'
        | 'defaultLibrary'
        | 'usage'
        | 'checkUpdate'
        | 'hidePairing'
    }
  | { action: 'pairMcp'; sessionId: string; invitation: string }
  | { action: 'vmUse'; sessionId?: string }
  | { action: 'new'; projectId?: string }
  | { action: 'createProject'; name: string }
  | { action: 'bindProject'; id: string; folderId?: string }
  | { action: 'renameProject' | 'renameThread'; id: string; name: string }
  | { action: 'removeProject'; id: string }
  | { action: 'moveThread'; id: string; projectId?: string }
  | { action: 'send'; text: string; image?: ChatImage; files?: string[] }
  | { action: 'resume' | 'model' | 'effort'; id: string }
  | { action: 'approval'; id: string; allow: boolean }
