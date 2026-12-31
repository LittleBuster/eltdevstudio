/** Only the server origin and user interface preferences belong to Studio.
 * Login and session state stay in the server's isolated Chromium profile. */
export type Theme = 'dark' | 'mint' | 'light' | 'system'

export interface ChatLayout {
  enabled: boolean
  compact: boolean
  pattern: boolean
  labels: boolean
  font: number
}

export interface NotificationOptions {
  enabled: boolean
  sound: boolean
  foreground: boolean
  meetings: boolean
  /** 0 — name and text, 1 — name only, 2 — app name only. */
  preview: 0 | 1 | 2
}

export interface Settings {
  server: string
  theme: Theme
  layout: ChatLayout
  notifications: NotificationOptions
}

export const defaults: Settings = {
  server: '',
  theme: 'mint',
  layout: { enabled: true, compact: false, pattern: true, labels: true, font: 14 },
  notifications: { enabled: true, sound: true, foreground: false, meetings: true, preview: 1 },
}

/** Accept an HTTPS origin or a link to the web client, never a link to a specific chat. */
export function serverOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) return ''
  const input = value.trim()
  if (!/^https:\/\/[^/?#\\@\s]+(?:\/(?:web\/?)?)?$/i.test(input)) return ''
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return ''
    return url.origin
  } catch {
    return ''
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function parseSettings(raw: unknown): Settings {
  const { server, theme, layout, notifications } = object(raw)
  const chat = object(layout)
  const alerts = object(notifications)
  const { font } = chat
  const { preview } = alerts
  return {
    server: serverOrigin(server),
    theme: theme === 'mint' || theme === 'system' || theme === 'light' || theme === 'dark' ? theme : defaults.theme,
    layout: {
      enabled: boolean(chat.enabled, defaults.layout.enabled),
      compact: boolean(chat.compact, defaults.layout.compact),
      pattern: boolean(chat.pattern, defaults.layout.pattern),
      labels: boolean(chat.labels, defaults.layout.labels),
      font: typeof font === 'number' && Number.isInteger(font) && font >= 13 && font <= 18 ? font : defaults.layout.font,
    },
    notifications: {
      enabled: boolean(alerts.enabled, defaults.notifications.enabled),
      sound: boolean(alerts.sound, defaults.notifications.sound),
      foreground: boolean(alerts.foreground, defaults.notifications.foreground),
      meetings: boolean(alerts.meetings, defaults.notifications.meetings),
      preview: preview === 0 || preview === 1 || preview === 2 ? preview : defaults.notifications.preview,
    },
  }
}
