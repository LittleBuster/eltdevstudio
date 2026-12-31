import { Notification, type WebContents } from 'electron'
import { type NoticeAction, type NoticeKind, validateNotice } from './shared/notifications.ts'
import type { NotificationOptions } from './shared/settings.ts'
import { chatPage } from './shared/site.ts'

/** One instance per embedded Nova view. Only the originating chat receives its OS events. */
export class Notices {
  private readonly guest: WebContents
  private readonly origin: string
  private readonly active: () => boolean
  private readonly focus: () => void
  private readonly live = new Map<string, { kind: NoticeKind; close: () => void }>()

  constructor(guest: WebContents, origin: string, active: () => boolean, focus: () => void) {
    this.guest = guest
    this.origin = origin
    this.active = active
    this.focus = focus
    guest.once('destroyed', () => this.clear())
  }

  private inChat() {
    return !this.guest.isDestroyed() && chatPage(this.guest.getURL(), this.origin)
  }

  private dispatch(id: string, action: NoticeAction) {
    if (!this.inChat()) return
    if (action === 'click') this.focus()
    this.guest.send('nova:action', id, action)
  }

  show(input: unknown, options: NotificationOptions): boolean {
    if (!this.inChat() || !Notification.isSupported()) return false
    const value = validateNotice(input, options, this.active())
    if (!value || this.live.has(value.id)) return false
    // A timed-out notification can still be clicked in the Windows notification center.
    if (this.live.size >= 64) {
      const oldest = this.live.keys().next().value
      if (oldest) this.dismiss(oldest)
    }
    const { id, kind, title, body, silent, requireInteraction } = value
    let notice: Notification
    try {
      notice = new Notification({
        id,
        title,
        body,
        silent,
        timeoutType: requireInteraction ? 'never' : 'default',
      })
    } catch {
      return false
    }
    const forget = () => {
      this.live.delete(id)
      notice.off('click', clicked)
      notice.off('close', closed)
      notice.off('failed', failed)
    }
    const finish = (action: NoticeAction) => {
      forget()
      this.dispatch(id, action)
    }
    const clicked = () => finish('click')
    const closed = (event: Electron.NotificationCloseEventParams) => {
      if (event?.reason !== 'timedOut') finish('close')
    }
    const failed = () => finish('close')
    this.live.set(id, {
      kind,
      close: () => {
        forget()
        notice.close()
      },
    })
    notice.once('click', clicked)
    notice.on('close', closed)
    notice.once('failed', failed)
    try {
      notice.show()
      return true
    } catch {
      forget()
      return false
    }
  }

  close(id: string) {
    this.live.get(id)?.close()
  }

  clear() {
    for (const id of this.live.keys()) this.close(id)
  }

  private dismiss(id: string) {
    this.close(id)
    this.dispatch(id, 'close')
  }

  /** Revoke earlier banners immediately after the user tightens notification privacy. */
  update(old: NotificationOptions, next: NotificationOptions) {
    for (const [id, item] of this.live) {
      if (!next.enabled || next.preview > old.preview || (!next.meetings && item.kind !== 'MESSAGE')) {
        this.dismiss(id)
      }
    }
  }
}
