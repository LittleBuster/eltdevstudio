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
export type ChatItem = {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'error' | 'info'
  text: string
  image?: boolean
  status?: 'running' | 'done' | 'error' | 'stopped'
}
export type ChatThread = { id: string; title: string; updatedAt: number }
export type ChatState = {
  runtime: RuntimeState
  status: 'idle' | 'starting' | 'signedOut' | 'signingIn' | 'ready' | 'error'
  account?: { email?: string; plan?: string; workspace?: string }
  loginCode?: string
  models: { id: string; name: string; efforts: string[]; defaultEffort: string; vision: boolean }[]
  model: string
  effort: string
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
        | 'new'
        | 'stop'
        | 'history'
        | 'checkUpdate'
    }
  | { action: 'send'; text: string; image?: ChatImage }
  | { action: 'resume' | 'model' | 'effort'; id: string }
  | { action: 'approval'; id: string; allow: boolean }
