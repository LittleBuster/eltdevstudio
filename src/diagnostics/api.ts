export type ErrorEntry = {
  id: string
  at: number
  source: 'codex' | 'mcp'
  operation: string
  message: string
  durationMs?: number
}

export type ErrorLogger = (event: Omit<ErrorEntry, 'id' | 'at'> & { id?: string }) => void

export type ErrorLog = {
  directory: string
  entries: ErrorEntry[]
  truncated: boolean
  warning?: string
}
