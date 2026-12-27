import { randomUUID } from 'node:crypto'
import type { ScreenRequest } from '../shared.ts'
import { parseScreen } from '../buffer/screen.cjs'

// Only the current request can consume a reply. Ending the turn or changing
// sessions aborts its signal, including while the renderer encodes the crop.
export function createScreenRequests(
  current: () => string | undefined,
  notify: (event: ScreenRequest) => void,
) {
  let pending: { id: string; finish: (sessionId?: string, url?: string) => void } | undefined
  return {
    async request(sessionId: string, signal: AbortSignal) {
      if (pending || signal.aborted || !sessionId || current() !== sessionId)
        throw Error('Запрос снимка недоступен.')
      const id = randomUUID()
      return new Promise<string>((resolve, reject) => {
        const cancel = () => {
          finish()
          notify({ id, sessionId, cancel: true })
        }
        const timeout = setTimeout(cancel, 90000)
        function finish(source?: string, url?: string) {
          if (pending?.id !== id) return
          pending = undefined
          clearTimeout(timeout)
          signal.removeEventListener('abort', cancel)
          if (signal.aborted || source !== sessionId || current() !== sessionId || !url) {
            reject(Error('Снимок не передан. Не повторяйте запрос без указания пользователя.'))
            return
          }
          try {
            parseScreen(url)
            resolve(url)
          } catch (error) {
            reject(error)
          }
        }
        pending = { id, finish }
        signal.addEventListener('abort', cancel, { once: true })
        notify({ id, sessionId })
      })
    },
    reply(id: string, sessionId: string, url?: string) {
      if (pending?.id === id) pending.finish(sessionId, url)
    },
  }
}
