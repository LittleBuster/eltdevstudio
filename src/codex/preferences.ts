import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Selection } from './chat.ts'

// Conversation content, account details and access tokens stay with Codex.
export function preferences(root: string) {
  const path = join(root, 'chat-model.json')
  return {
    read(): Selection {
      const empty = { model: '', efforts: Object.create(null) }
      try {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.size > 65536) return empty
        const data = JSON.parse(readFileSync(path, 'utf8'))
        if (typeof data.model !== 'string' || !data.efforts || typeof data.efforts !== 'object') return empty
        const efforts = Object.create(null)
        for (const [name, value] of Object.entries(data.efforts)) {
          if (typeof value === 'string') efforts[name] = value
        }
        const selection: Selection = { model: data.model, efforts }
        if (typeof data.threadId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(data.threadId))
          selection.threadId = data.threadId
        return selection
      } catch {
        return empty
      }
    },
    write(data: Selection) {
      const temp = path + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
        renameSync(temp, path)
      } catch {
        try {
          unlinkSync(temp)
        } catch {}
      }
    },
  }
}
