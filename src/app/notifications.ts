import type { Notification } from 'electron'
import type { InboxItem, MailFolder } from '../mail/api.ts'

// Keep native objects alive for clicks in Notification Center. Bound their
// lifetime even when a platform doesn't deliver the close event.
export function desktopAlerts(Desktop: typeof Notification, failed: () => void) {
  const active = new Map<Notification, string>()
  function remove(alert: Notification) {
    active.delete(alert)
    try { alert.close() } catch {}
  }

  function show(id: string, title: string, body: string, click: () => void) {
    let alert: Notification | undefined
    try {
      if (!Desktop.isSupported()) return failed()
      const entry = new Desktop({ title, body, groupId: id })
      alert = entry
      entry.once('click', () => {
        if (active.delete(entry)) click()
      })
      entry.once('failed', () => {
        if (active.delete(entry)) failed()
      })
      entry.once('close', details => {
        // Windows keeps timed-out toasts clickable in the notification center.
        if (details?.reason !== 'timedOut') active.delete(entry)
      })
      const oldest = active.keys().next().value
      if (oldest && active.size >= 32) remove(oldest)
      active.set(entry, id)
      entry.show()
    } catch {
      if (alert) active.delete(alert)
      failed()
    }
  }

  function dismiss(id?: string) {
    for (const [alert, folder] of active) if (!id || id === folder) remove(alert)
  }
  return { show, dismiss }
}

export function inboxAlerts(
  Desktop: typeof Notification,
  open: (id: string, uid: number) => void,
  failed: () => void,
) {
  const { show, dismiss } = desktopAlerts(Desktop, failed)
  function notify({ id, name }: MailFolder, { uid, from, address, subject }: InboxItem, count: number) {
    const text = [from || address, subject || 'Без темы'].filter(Boolean).join(' · ')
    show(id, 'Почта · ' + name + (count > 1 ? ' (+' + count + ')' : ''),
      text.length > 150 ? text.slice(0, 149) + '…' : text, () => open(id, uid))
  }
  return { notify, dismiss }
}
