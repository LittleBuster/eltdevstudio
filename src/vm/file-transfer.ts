import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { FileProgress, FileTransfer } from '../shared/ipc.ts'

type Channel = {
  postMessage(
    message: { kind: 'send-file'; id: string; path: string } | { kind: 'cancel-file'; id: string },
  ): void
}
type Options = {
  current: (sessionId: string) => Channel | undefined
  choose: (sessionId: string) => Promise<string | undefined>
  notify: (sessionId: string, transfer: FileTransfer) => void
  problem: (message: string) => void
}

// A reconnect can reuse the tab ID, but never its utility process. Keep a
// transfer on the original connection even when its tab goes into the background.
export function createFileTransfers(options: Options) {
  const jobs = new Map<Channel, { sessionId: string; transfer: FileTransfer }>()
  let picker: Channel | undefined

  async function send(sessionId: string) {
    const channel = options.current(sessionId)
    if (!channel) return options.problem('Передача файлов на эту ВМ недоступна.')
    if (picker || jobs.has(channel)) return
    picker = channel
    try {
      const path = await options.choose(sessionId)
      if (!path) return
      const info = isAbsolute(path) && (await lstat(path))
      if (!info || !info.isFile() || !Number.isSafeInteger(info.size))
        return options.problem('Для отправки выберите обычный файл.')
      if (picker !== channel || options.current(sessionId) !== channel)
        return options.problem('Подключение изменилось. Файл не отправлен. Выберите ВМ и повторите отправку.')
      const name = basename(path)
      if (/[\r\n]/.test(name)) return options.problem('Уберите переносы строк из имени файла.')
      const transfer: FileTransfer = { id: randomUUID(), name, phase: 'sending', sent: 0, total: info.size }
      channel.postMessage({ kind: 'send-file', id: transfer.id, path })
      jobs.set(channel, { sessionId, transfer })
      options.notify(sessionId, transfer)
    } catch {
      options.problem('Не удалось открыть файл для отправки. Проверьте права доступа.')
    } finally {
      if (picker === channel) picker = undefined
    }
  }

  function progress(channel: Channel, event: FileProgress) {
    const job = jobs.get(channel)
    if (!job || event.id !== job.transfer.id) return
    const { transfer, sessionId } = job
    if (event.phase === 'sending' && transfer.phase === 'cancelling') return
    const total = event.total > 0 ? event.total : transfer.total
    const sent = event.phase === 'sent' ? total : Math.min(total, Math.max(event.sent, transfer.sent))
    job.transfer = { ...transfer, phase: event.phase, sent, total, message: event.message }
    if (event.phase !== 'sending') jobs.delete(channel)
    options.notify(sessionId, job.transfer)
  }

  function lost(channel: Channel) {
    if (picker === channel) picker = undefined
    const job = jobs.get(channel)
    if (job)
      progress(channel, {
        ...job.transfer,
        phase: 'error',
        message: 'Связь с ВМ прервана. Получение файла не подтверждено.',
      })
  }

  function cancel(sessionId: string, id: string) {
    const channel = options.current(sessionId)
    if (!channel) return
    const job = jobs.get(channel)
    if (!job || job.transfer.id !== id || job.transfer.phase !== 'sending') return
    try {
      channel.postMessage({ kind: 'cancel-file', id })
      job.transfer = { ...job.transfer, phase: 'cancelling' }
      options.notify(sessionId, job.transfer)
    } catch {
      lost(channel)
    }
  }

  return {
    send,
    cancel,
    progress,
    lost,
    get busy() {
      return !!picker || jobs.size > 0
    },
  }
}
