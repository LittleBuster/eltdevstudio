import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatProject, ChatState, ChatThread } from '../codex-api.ts'

// Only explicit, local labels and assignments. A record here never grants
// access to a thread, changes Codex's cwd or selects a guest project in MCP.
type Label = { projectId?: string; title?: string }
const maxBytes = 4 * 1024 * 1024
const reserved = /^без\s+проекта$/iu
export function validThreadId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}
function cleanName(value: unknown, limit: number) {
  if (typeof value !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(value)) return
  const name = value.trim().normalize('NFC')
  if (name.length && name.length <= limit) return name
}

export function chatProjects(root?: string, account?: ChatState['account']) {
  let projects: ChatProject[] = []
  let labels = new Map<string, Label>()
  let draftId: string | undefined
  // The CLI can omit the email. Keep unidentified accounts in memory only.
  const email = account?.email?.trim().toLowerCase()
  const key = createHash('sha256')
    .update(JSON.stringify([email, account?.workspace]))
    .digest('hex')
  const path = root && email ? join(root, 'chat-projects-' + key + '.json') : undefined

  function hasProject(id: unknown): id is string {
    return projects.some((project) => project.id === id)
  }
  function checkProject(id: string) {
    if (!hasProject(id)) throw Error('Проект не найден.')
  }
  function checkName(input: string, id?: string) {
    const name = cleanName(input, 80)
    if (!name) throw Error('Введите название проекта от 1 до 80 символов.')
    if (reserved.test(name)) throw Error('Название «Без проекта» зарезервировано.')
    if (projects.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase()))
      throw Error('Проект с таким названием уже есть.')
    return name
  }

  if (path) {
    try {
      const file = lstatSync(path)
      if (file.isFile() && file.size <= maxBytes) {
        const data = JSON.parse(readFileSync(path, 'utf8'))
        const ids = new Set<string>()
        const names = new Set<string>()
        if (Array.isArray(data?.projects)) {
          for (const p of data.projects) {
            const name = cleanName(p?.name, 80)
            if (!name || reserved.test(name) || names.has(name.toLowerCase())) continue
            if (!validThreadId(p.id) || ids.has(p.id)) continue
            projects.push({ id: p.id, name })
            ids.add(p.id)
            names.add(name.toLowerCase())
          }
        }
        if (ids.has(data?.draftId)) draftId = data.draftId
        if (Array.isArray(data?.threads)) {
          for (const row of data.threads) {
            if (!validThreadId(row?.id)) continue
            const projectId = ids.has(row.projectId) ? row.projectId : undefined
            const title = cleanName(row.title, 140)
            if (projectId || title) labels.set(row.id, { projectId, title })
          }
        }
      }
    } catch {
      // A missing or unreadable local index must not block chat history.
    }
  }

  function save(next: ChatProject[], threads: Map<string, Label>, draft: string | undefined) {
    if (path) {
      const data = JSON.stringify({
        projects: next,
        threads: Array.from(threads, ([id, label]) => ({ id, ...label })),
        draftId: draft,
      })
      if (Buffer.byteLength(data) > maxBytes) throw Error('Список проектов слишком большой.')
      const temp = path + '.' + randomUUID()
      try {
        writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
        renameSync(temp, path)
      } catch {
        try {
          unlinkSync(temp)
        } catch {}
        throw Error('Не удалось сохранить список проектов.')
      }
    }
    projects = next
    labels = threads
    draftId = draft
  }

  function update(id: string, change: Label, finishDraft = false) {
    if (!validThreadId(id)) throw Error('Чат не найден.')
    if (change.projectId !== undefined) checkProject(change.projectId)
    const label = { ...labels.get(id), ...change }
    const next = new Map(labels)
    if (label.projectId || label.title) next.set(id, label)
    else next.delete(id)
    save(projects, next, finishDraft ? undefined : draftId)
  }

  return {
    get list() {
      return projects
    },
    selected(threadId?: string) {
      return threadId ? labels.get(threadId)?.projectId : draftId
    },
    decorate({ id, title, updatedAt }: ChatThread): ChatThread {
      const label = labels.get(id)
      const row = { id, title: label?.title ?? title, updatedAt }
      return label?.projectId ? { ...row, projectId: label.projectId } : row
    },
    checkProject,
    draft(projectId?: string) {
      if (projectId !== undefined) checkProject(projectId)
      if (projectId !== draftId) save(projects, labels, projectId)
    },
    started(id: string) {
      if (draftId) update(id, { projectId: draftId }, true)
    },
    create(name: string) {
      const project = { id: randomUUID(), name: checkName(name) }
      save([project, ...projects], labels, draftId)
    },
    rename(id: string, name: string) {
      checkProject(id)
      const next = projects.map((p) => (p.id === id ? { id, name: checkName(name, id) } : p))
      save(next, labels, draftId)
    },
    remove(id: string) {
      checkProject(id)
      const next = new Map(labels)
      for (const [thread, label] of labels) {
        if (label.projectId !== id) continue
        if (label.title) next.set(thread, { title: label.title })
        else next.delete(thread)
      }
      save(
        projects.filter((p) => p.id !== id),
        next,
        draftId === id ? undefined : draftId,
      )
    },
    moveThread(id: string, projectId?: string) {
      update(id, { projectId })
    },
    renameThread(id: string, name: string) {
      const title = cleanName(name, 140)
      if (!title) throw Error('Введите название чата от 1 до 140 символов.')
      update(id, { title })
    },
  }
}
