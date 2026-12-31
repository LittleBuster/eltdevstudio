/**
 * @file notification-adapter.ts
 * @brief Адаптер браузерных уведомлений для страницы чатов Nova.
 */
import type { NoticeBridge } from '../shared/notifications.ts'

/**
 * @brief Устанавливает Notification на время работы чатов в текущем документе.
 * Electron переносит функцию в контекст страницы без внешних замыканий.
 * @param bridge Ограниченный набор операций с уведомлениями из preload.
 * @returns Функцию снятия подписок и восстановления прежнего Notification.
 */
export function installNotifications(bridge: NoticeBridge): () => void {
  const original = Object.getOwnPropertyDescriptor(window, 'Notification')
  if (original && !original.configurable) return () => {}
  const active = new Map<string, DesktopNotice>()
  let permission: NotificationPermission = 'default'
  let preview = 2
  let disposed = false
  let revision = 0

  /** @brief Объект, который Nova связывает с конкретным сообщением или звонком. */
  class DesktopNotice extends EventTarget {
    readonly id = crypto.randomUUID()
    readonly tag: string
    onclick: ((e: Event) => void) | null = null
    onclose: ((e: Event) => void) | null = null
    onshow: ((e: Event) => void) | null = null

    /** @returns Состояние разрешения в настройках клиента. */
    static get permission() {
      return permission
    }

    /**
     * @param callback Необязательный обработчик для старой формы браузерного API.
     * @returns Действующее разрешение с учётом изменений за время запроса.
     */
    static async requestPermission(callback?: (value: NotificationPermission) => void) {
      const requested = revision
      const current = disposed ? null : await bridge.options().catch(() => null)
      if (!disposed && requested === revision) {
        permission = current?.enabled ? 'granted' : 'denied'
        preview = current?.preview ?? 2
      }
      callback?.(permission)
      return permission
    }

    /**
     * @param title Заголовок от Nova.
     * @param options Параметры Web Notifications API.
     */
    constructor(title: string, options: NotificationOptions = {}) {
      super()
      const kind = options.tag
      // Nova использует один тег MESSAGE для всех чатов. Разделяем обработчики кликов.
      this.tag = kind === 'MESSAGE' ? `${kind}.${this.id}` : (kind ?? '')
      if (permission !== 'granted' || (kind !== 'MESSAGE' && kind !== 'MEETING' && kind !== 'RECORDING'))
        return
      active.set(this.id, this)
      void bridge
        .show({
          id: this.id,
          kind,
          silent: options.silent === true,
          requireInteraction: kind === 'MEETING' && options.requireInteraction === true,
          title: preview < 2 ? String(title ?? '').slice(0, 240) : '',
          body: preview === 0 ? String(options.body ?? '').slice(0, 800) : ''
        })
        .catch(() => false)
        .then(shown => {
          if (!active.has(this.id)) return
          if (shown) this.emit('show')
          else this.finish(false)
        })
    }

    /** @param type Событие для подписчиков и обработчиков вида onclick. */
    emit(type: 'show' | 'close' | 'click') {
      const event = new Event(type)
      this.dispatchEvent(event)
      this[`on${type}` as const]?.(event)
    }

    /** @param notify Нужно ли также снять системный баннер. */
    finish(notify: boolean) {
      if (!active.delete(this.id)) return
      if (notify) bridge.close(this.id)
      this.emit('close')
    }

    /** @brief Закрывает баннер по запросу Nova, например после ответа на звонок. */
    close() {
      this.finish(true)
    }
  }

  const unsubscribeOptions = bridge.onOptions(current => {
    if (disposed) return
    revision++
    preview = current.preview
    permission = current.enabled ? 'granted' : 'denied'
  })
  const unsubscribeActions = bridge.subscribe((id, action) => {
    const item = active.get(id)
    if (!item) return
    try {
      if (action === 'click') item.emit('click')
    } finally {
      item.finish(false)
    }
  })
  Object.defineProperty(window, 'Notification', { value: DesktopNotice, configurable: true })
  /** @brief Закрывает баннеры при переходе со страницы чатов. */
  function closeAll() {
    for (const item of active.values()) item.close()
  }
  window.addEventListener('pagehide', closeAll)
  void DesktopNotice.requestPermission()

  return () => {
    if (disposed) return
    disposed = true
    permission = 'denied'
    unsubscribeOptions()
    unsubscribeActions()
    window.removeEventListener('pagehide', closeAll)
    if (Object.getOwnPropertyDescriptor(window, 'Notification')?.value === DesktopNotice) {
      if (original) Object.defineProperty(window, 'Notification', original)
      else Reflect.deleteProperty(window, 'Notification')
    }
    closeAll()
  }
}
