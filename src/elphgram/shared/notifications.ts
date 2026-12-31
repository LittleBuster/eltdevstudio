/**
 * @file notifications.ts
 * @brief Формат уведомлений Nova и правила показа в системном центре уведомлений.
 */
import type { NotificationOptions } from './settings.ts'

/** @brief События веб-клиента, для которых предусмотрены системные уведомления. */
export type NoticeKind = 'MESSAGE' | 'MEETING' | 'RECORDING'
/** @brief Действие, которое нужно передать исходному объекту Notification. */
export type NoticeAction = 'click' | 'close'

/** @brief Запрос на показ одного баннера с уникальным идентификатором в пределах страницы. */
export interface Notice {
  /** UUID для сопоставления клика с объектом Notification в Nova. */
  id: string
  /** Событие, определяющее правила звука и показа. */
  kind: NoticeKind
  /** Заголовок после применения режима приватности. */
  title: string
  /** Текст сообщения или нейтральная подпись. */
  body: string
  /** Подавляет системный звук баннера. */
  silent: boolean
  /** Запрос длительного показа, принимаемый только для приглашений. */
  requireInteraction: boolean
}

/** @brief Доступные странице операции для работы с системными уведомлениями. */
export interface NoticeBridge {
  /** @returns Текущие параметры или null при уходе из чата. */
  options(): Promise<NotificationOptions | null>
  /**
   * @param listener Обработчик изменений настроек.
   * @returns Функцию отмены подписки.
   */
  onOptions(listener: (options: NotificationOptions) => void): () => void
  /**
   * @param input Данные баннера после применения настроек предпросмотра.
   * @returns Принял ли основной процесс запрос на показ.
   */
  show(input: Notice): Promise<boolean>
  /** @param id Идентификатор уведомления, которое нужно снять. */
  close(id: string): void
  /**
   * @param listener Обработчик кликов и закрытия баннеров.
   * @returns Функцию отмены подписки.
   */
  subscribe(listener: (id: string, action: NoticeAction) => void): () => void
}

const summaries: Record<NoticeKind, string> = {
  MESSAGE: 'Новое сообщение',
  MEETING: 'Входящий звонок или встреча',
  RECORDING: 'Запись встречи'
}

/**
 * @param input Исходный заголовок или текст от веб-клиента.
 * @param length Максимальное число символов для системного баннера.
 * @returns Строку без управляющих символов или пустую строку.
 */
function clean(input: unknown, length: number): string {
  if (typeof input !== 'string') return ''
  return Array.from(input.slice(0, length * 2))
    .slice(0, length)
    .join('')
    .replace(/[\p{Cc}]/gu, ' ')
    .trim()
}

/**
 * @brief Повторно применяет актуальные ограничения в основном процессе.
 * @param input Запрос со страницы Nova.
 * @param options Настройки пользователя на момент показа.
 * @param active Видно ли окно чата и находится ли оно в фокусе.
 * @returns Проверенные данные или null, если показ запрещён.
 */
export function validateNotice(input: unknown, options: NotificationOptions, active: boolean): Notice | null {
  if (!input || typeof input !== 'object' || !options.enabled || (active && !options.foreground)) return null
  const { id, kind, title, body, silent, requireInteraction } = input as Partial<Notice>
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return null
  if (kind !== 'MESSAGE' && kind !== 'MEETING' && kind !== 'RECORDING') return null
  if (kind !== 'MESSAGE' && !options.meetings) return null
  return {
    id,
    kind,
    title: (options.preview < 2 && clean(title, 120)) || 'Elphgram Nova',
    body: (options.preview === 0 && clean(body, 400)) || summaries[kind],
    silent: silent === true || !options.sound || kind !== 'MESSAGE',
    requireInteraction: kind === 'MEETING' && requireInteraction === true
  }
}
