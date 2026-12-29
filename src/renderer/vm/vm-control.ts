import type { ChatState, ChatRequest } from '../../codex/api.ts'
import type { Guest } from './guest-image.ts'
import { bridge } from './viewer.ts'
import { isMac, commandKey } from '../shell/platform.ts'

const button = (id: string) => document.getElementById(id) as HTMLButtonElement

export function vmControl(
  guest: () => Guest | undefined,
  request: (cmd: ChatRequest) => Promise<ChatState | undefined>,
  notify: (message: string) => void,
) {
  const toggle = button('codex-vm-use')
  const status = document.getElementById('codex-vm-status')!
  // Both the chat guard and this renderer must have seen the user's grant.
  // Never restore permission from preferences, history, or a stale IPC event.
  let grant: string | undefined
  let state: ChatState | undefined
  let pending: { id: string; controller: AbortController } | undefined
  function allowed(id: string) {
    return (
      !!id &&
      grant === id &&
      state?.vmUse === id &&
      state.running &&
      state.status === 'ready' &&
      guest()?.sessionId === id
    )
  }
  function cancel() {
    grant = undefined
    pending?.controller.abort()
  }
  function revoke() {
    cancel()
    void request({ action: 'vmUse' })
  }
  toggle.onclick = async () => {
    if (state?.vmUse) return revoke()
    const source = guest()
    if (!source || toggle.disabled) return
    const id = source.sessionId
    const reply = await request({ action: 'vmUse', sessionId: id })
    if (reply?.vmUse === id && guest()?.sessionId === id && state?.vmUse === id && !reply.error) {
      grant = id
      document.getElementById('codex-input')?.focus({ preventScroll: true })
    }
  }
  window.addEventListener(
    'keydown',
    (event) => {
      if (!state?.vmUse || !(isMac ? event.metaKey : event.ctrlKey) || event.code !== 'Period') return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) revoke()
    },
    true,
  )
  bridge.onVmInput(async (event) => {
    const { id, sessionId } = event
    if (event.cancel) {
      if (pending?.id === id) pending.controller.abort()
      return
    }
    const source = guest()
    if (pending || !source || !allowed(sessionId)) {
      bridge.vmInputReply(id, sessionId, 'Управление недоступно.')
      return
    }
    const controller = new AbortController()
    pending = { id, controller }
    try {
      await source.input(event.input, controller.signal)
      if (!allowed(sessionId) || controller.signal.aborted) throw Error('Управление остановлено.')
      bridge.vmInputReply(id, sessionId)
    } catch (error) {
      bridge.vmInputReply(id, sessionId, 'Ввод отменён.')
      if (!controller.signal.aborted && error instanceof Error) notify(error.message)
    } finally {
      pending = undefined
    }
  })
  return {
    cancel,
    allowed,
    update(next: ChatState, wait: boolean, reason: string) {
      state = next
      const source = guest()
      const on = !!next.vmUse
      if (!on || grant !== next.vmUse || grant !== source?.sessionId || reason) cancel()
      if (!next.running) pending?.controller.abort()
      toggle.setAttribute('aria-pressed', String(on))
      toggle.disabled = !on && (!source || wait || !!reason)
      toggle.title = on
        ? `Остановить VM Use (${commandKey}.)`
        : !source
          ? 'Для VM Use подключите ВМ'
          : reason ||
            (wait
              ? 'Включите VM Use перед отправкой сообщения'
              : 'Разрешить Codex получать снимки и управлять мышью и клавиатурой «' +
                source.title +
                '» без дополнительных подтверждений')
      toggle.setAttribute('aria-label', on ? 'Остановить VM Use' : 'VM Use · ' + toggle.title)
      if (on) toggle.setAttribute('aria-keyshortcuts', isMac ? 'Meta+.' : 'Control+.')
      else toggle.removeAttribute('aria-keyshortcuts')
      status.hidden = !on
      const title = on ? source?.title || 'Виртуальная машина' : ''
      const label = status.querySelector('strong')!
      if (label.textContent !== title) label.textContent = title
      status.title = title
    },
  }
}
