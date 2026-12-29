import { randomUUID } from 'node:crypto'
import type { ScreenRequest, VmInputRequest } from '../shared/ipc.ts'
import type { VmInput } from '../vm/vm-input.ts'
import { parseScreen } from '../buffer/screen.ts'

type Session = () => string | undefined
type Ticket = { id: string; sessionId: string }

// A reply is valid only for its own request and the same active VM.
// Cancellation events deliberately omit the original payload.
function requests<T>(current: Session, cancel: (ticket: Ticket & { cancel: true }) => void, failure: string) {
  let pending: { id: string; finish: (source?: string, value?: T) => void } | undefined
  return {
    async start(sessionId: string, signal: AbortSignal, timeout: number, send: (ticket: Ticket) => void) {
      if (pending || signal.aborted || !sessionId || current() !== sessionId)
        throw Error('Запрос к ВМ недоступен.')
      const id = randomUUID()
      return new Promise<T>((resolve, reject) => {
        const abort = () => {
          finish()
          cancel({ id, sessionId, cancel: true })
        }
        const timer = setTimeout(abort, timeout)
        function finish(source?: string, value?: T) {
          if (pending?.id !== id) return
          pending = undefined
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          if (signal.aborted || source !== sessionId || current() !== sessionId || value === undefined)
            reject(Error(failure))
          else resolve(value)
        }
        pending = { id, finish }
        signal.addEventListener('abort', abort, { once: true })
        try {
          send({ id, sessionId })
        } catch {
          finish()
        }
      })
    },
    reply(id: string, sessionId: string, value?: T) {
      if (pending?.id === id) pending.finish(sessionId, value)
    },
  }
}

export function createScreenRequests(current: Session, notify: (event: ScreenRequest) => void) {
  const channel = requests<string>(
    current,
    notify,
    'Снимок не передан. Не повторяйте запрос без указания пользователя.',
  )
  return {
    async request(sessionId: string, signal: AbortSignal, automatic = false) {
      const url = await channel.start(sessionId, signal, automatic ? 10000 : 90000, (ticket) =>
        notify(automatic ? { ...ticket, automatic: true } : ticket),
      )
      parseScreen(url)
      return url
    },
    reply: channel.reply,
  }
}

export function createVmInputRequests(current: Session, notify: (event: VmInputRequest) => void) {
  const channel = requests<boolean>(current, notify, 'Ввод в ВМ не выполнен.')
  return {
    async request(sessionId: string, input: VmInput, signal: AbortSignal) {
      await channel.start(sessionId, signal, 10000, (ticket) => notify({ ...ticket, input }))
    },
    reply(id: string, sessionId: string, error?: string) {
      // Renderer errors can contain private text. Return only success/failure.
      channel.reply(id, sessionId, error === undefined ? true : undefined)
    },
  }
}
