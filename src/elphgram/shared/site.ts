/**
 * @file site.ts
 * @brief Проверки адресов страниц и представление непрочитанных сообщений.
 */
/**
 * @param url Адрес документа или ссылки.
 * @param origin Выбранный сервер Nova.
 * @returns Принадлежит ли адрес серверу без встроенных учётных данных.
 */
export function trusted(url: string, origin: string): boolean {
  try {
    const target = new URL(url)
    return target.protocol === 'https:' && target.origin === origin && !target.username && !target.password
  } catch {
    return false
  }
}

/**
 * @param url Текущий адрес основного фрейма.
 * @param origin Выбранный сервер.
 * @returns Открыт ли раздел чатов.
 */
export function chatPage(url: string, origin: string): boolean {
  return trusted(url, origin) && /^\/web(?:\/|$)/.test(new URL(url).pathname)
}

/**
 * @param url Прямой адрес или blob URL файла.
 * @param origin Выбранный сервер.
 * @returns Разрешена ли загрузка с данного сервера.
 */
export function downloadAllowed(url: string, origin: string): boolean {
  return trusted(url.startsWith('blob:') ? url.slice(5) : url, origin)
}

/**
 * @param url Внешняя ссылка из Nova.
 * @returns Можно ли предложить открыть адрес после подтверждения.
 */
export function externalLink(url: string): boolean {
  try {
    const target = new URL(url)
    return ['https:', 'http:', 'mailto:'].includes(target.protocol) && !target.username && !target.password
  } catch {
    return false
  }
}

/**
 * @param title Заголовок документа.
 * @returns Число непрочитанных, где 100 обозначает любое значение больше 99.
 */
export function unreadCount(title: string): number {
  const match = /^(?:\((\d+)\)|\[(\d+)\])/.exec(title.trimStart())
  return match ? Math.min(Number(match[1] ?? match[2]), 100) : 0
}

/**
 * @param title Заголовок документа.
 * @returns Число, точку для сообщения без счётчика или ноль, чтобы снять метку.
 */
export function unreadBadge(title: string): number | '•' {
  if (/^(?:New message|Новое сообщение)\s*\([^)]+\)/iu.test(title.trimStart())) return '•'
  return unreadCount(title)
}
