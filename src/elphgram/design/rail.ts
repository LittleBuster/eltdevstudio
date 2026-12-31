/**
 * @file rail.ts
 * @brief Управляет выдвижным меню, папками и переходами к функциям Nova.
 */
import type { ChatLayout } from '../shared/settings.ts'
import { hasModal } from './logout.ts'

/**
 * @brief Распознаёт команду поиска независимо от раскладки клавиатуры.
 * @param event Нажатие клавиши в окне приложения.
 * @returns true для Ctrl+K или ⌘K без дополнительных модификаторов.
 */
export function isSearchShortcut(event: KeyboardEvent) {
  return event.code === 'KeyK' && event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey
}

/** @brief Элементы, созданные клиентом поверх навигации Nova. */
type Controls = {
  /** Открывает меню из заголовка списка чатов. */
  menu: HTMLButtonElement
  /** Закрывает меню при щелчке за его пределами. */
  backdrop: HTMLDivElement
  /** Содержит кнопки папок в порядке Nova. */
  shortcuts: HTMLElement
  /** Открывает штатное меню профиля. */
  profile: HTMLButtonElement
  /** Закрывает панель и возвращает фокус. */
  dismiss: HTMLButtonElement
  /** Открывает настройки приложения. */
  settings: HTMLButtonElement
  /** Запрашивает подтверждение выхода в Nova. */
  logout: HTMLButtonElement
}

/**
 * @brief Связывает кнопку в теневом дереве чата с меню во внешнем документе.
 * @param root Корень документа клиента.
 * @param openSettings Вызывает окно параметров приложения.
 * @param requestLogout Запрашивает подтверждение выхода через Nova.
 * @param signal Завершает наблюдение при смене маршрута.
 * @returns Функция обновления меню при изменении настроек или разметки.
 */
export function createRail(
  root: HTMLElement,
  openSettings: () => void,
  requestLogout: () => void,
  signal: AbortSignal
) {
  let host: HTMLElement | null = null
  let sidebar: HTMLElement | null = null
  let folders: Element | null = null
  let controls: Controls | undefined
  let labels = true
  const folderButtons = new WeakMap<HTMLElement, HTMLButtonElement>()
  const captions = new Map([
    ['Messages', 'Сообщения'],
    ['Calls', 'Звонки'],
    ['Mini apps', 'Мини-приложения'],
    ['Settings', 'Настройки Nova'],
    ['Support', 'Поддержка']
  ])
  const paths = {
    exit: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M9 12h12m-5-5 5 5-5 5',
    display: 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 18v3M8 21h8',
    all: 'M13 14H7l-4 3V5a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v6a3 3 0 0 1-3 3Z M9 17v1a1 1 0 0 0 1 1h7l4 3V10a1 1 0 0 0-1-1h-1',
    person: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z M5 20a7 6 0 0 1 14 0',
    group: 'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z M3 20a7 6 0 0 1 14 0 M17 5a4 4 0 0 1 0 7 M18 14a6 6 0 0 1 3 6',
    new: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3 7l9 6 9-6',
    saved: 'M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z',
    meeting: 'M3 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM16 10l5-3v10l-5-3',
    folder: 'M3 6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    settings:
      'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z'
  }
  const types = new Map<string, keyof typeof paths>([
    ['Все чаты', 'all'],
    ['All chats', 'all'],
    ['Группы', 'group'],
    ['Groups', 'group'],
    ['Личные чаты', 'person'],
    ['Личные', 'person'],
    ['Personal chats', 'person'],
    ['Избранное', 'saved'],
    ['Favorites', 'saved'],
    ['Новые', 'new'],
    ['Unread', 'new'],
    ['Встречи', 'meeting'],
    ['Meetings', 'meeting']
  ])

  function button(className: string, title: string, action: (event: MouseEvent) => void) {
    const element = document.createElement('button')
    element.type = 'button'
    element.className = className
    element.title = title
    element.setAttribute('aria-label', title)
    element.addEventListener('click', action)
    return element
  }

  function icon(key: keyof typeof paths) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('viewBox', '0 0 24 24')
    const line = document.createElementNS(ns, 'path')
    line.setAttribute('d', paths[key])
    svg.append(line)
    return svg
  }

  /**
   * @brief Использует исходный узел папки как постоянный ключ кнопки.
   * @param item Элемент Nova, которому передаётся выбор папки.
   * @param title Подпись или всплывающая подсказка значка.
   * @param key Вид значка папки.
   * @returns Кнопка меню, сохраняющая фокус при изменении счётчика.
   */
  function folderButton(item: HTMLElement, title: string, key: keyof typeof paths) {
    let row = folderButtons.get(item)
    if (!row) {
      row = button('mac-folder', title, () => {
        if (!item.isConnected) return fillFolders()
        close(false)
        item.click()
      })
      row.append(icon(key), document.createElement('span'))
      folderButtons.set(item, row)
    } else if (row.title !== title) {
      row.title = title
      row.querySelector('svg')?.replaceWith(icon(key))
    }
    const label = row.querySelector('span')
    if (label && label.textContent !== title) label.textContent = title
    if (item.classList.contains('active')) row.setAttribute('aria-current', 'true')
    else row.removeAttribute('aria-current')
    const counter = item.querySelector('el-unread-counter-badge')?.textContent.trim()
    const badge = row.querySelector('small')
    if (!counter) badge?.remove()
    else if (badge?.textContent !== counter) {
      const value = badge ?? document.createElement('small')
      value.textContent = counter
      if (!badge) row.append(value)
    }
    row.setAttribute('aria-label', counter ? `${title} (${counter})` : title)
    return row
  }

  /** @brief Синхронизирует порядок и счётчики папок без пересоздания меню. */
  function fillFolders() {
    if (!controls) return
    const { shortcuts } = controls
    let index = 0
    for (const item of folders?.querySelectorAll<HTMLElement>('.folder-element:not(.cdk-drag-placeholder)') ||
      []) {
      const settings = !!item.closest('.folder-element_settings-container')
      const title = settings
        ? 'Настроить папки'
        : item.querySelector('.folder-element__name')?.textContent.trim()
      if (!title) continue
      const key = settings ? 'settings' : types.get(title) || 'folder'
      const row = folderButton(item, title, key)
      const current = shortcuts.children.item(index++)
      if (current !== row) shortcuts.insertBefore(row, current)
    }
    while (shortcuts.children.length > index) shortcuts.lastElementChild?.remove()
    shortcuts.toggleAttribute('data-mac-icons', !labels)
  }

  function isOpen() {
    return !!sidebar?.hasAttribute('data-mac-open')
  }

  /**
   * @brief Закрывает выдвижное меню.
   * @param restore Возвращать ли фокус на кнопку открытия.
   */
  function close(restore = true) {
    sidebar?.removeAttribute('data-mac-open')
    if (!controls) return
    controls.backdrop.hidden = true
    controls.menu.setAttribute('aria-expanded', 'false')
    if (restore) controls.menu.focus({ preventScroll: true })
  }

  /**
   * @brief Показывает или скрывает актуальные разделы Nova.
   * @param event Активация кнопки меню мышью или клавиатурой.
   */
  function toggle(event: MouseEvent) {
    if (!sidebar || !controls) return
    if (isOpen()) return close()
    const { backdrop, menu, dismiss } = controls
    for (const control of sidebar.querySelectorAll<HTMLButtonElement>('.sidebar__section-buttons button')) {
      const text = control.closest('app-sidebar-button')?.getAttribute('text')
      const title = captions.get(text ?? '') || (control.matches('[icon="persons"]') ? 'Контакты' : null)
      if (title) control.dataset.macCaption = title
    }
    fillFolders()
    backdrop.hidden = false
    sidebar.setAttribute('data-mac-open', '')
    menu.setAttribute('aria-expanded', 'true')
    sidebar.scrollTop = 0
    if (event.detail === 0) dismiss.focus({ preventScroll: true })
  }

  /** @brief Восстанавливает штатную навигацию при отключении оформления. */
  function remove() {
    close(false)
    if (controls) {
      for (const item of Object.values(controls)) item.remove()
      controls = undefined
    }
    for (const item of sidebar?.querySelectorAll('[data-mac-caption]') ?? []) {
      item.removeAttribute('data-mac-caption')
    }
    root.removeAttribute('data-mac-drawer')
    host?.removeAttribute('data-mac-drawer')
    folderChanges.disconnect()
    folders = null
  }

  /** @brief Монтирует меню только при наличии всех штатных узлов навигации. */
  function mount() {
    const panel = host?.shadowRoot?.querySelector('el-navigation-panel')
    const header = panel?.querySelector('.navigation-right-side .rooms el-header')
    const avatar = sidebar?.querySelector('.sidebar__section-avatar')
    const services = sidebar?.querySelector('.sidebar__section-buttons')
    if (!panel || !header || !avatar || !services || !host?.isConnected || !sidebar?.isConnected) {
      remove()
      return
    }
    if (
      !controls ||
      controls.menu.parentElement !== header ||
      Object.values(controls).some(item => !item.isConnected)
    ) {
      remove()
      const menu = button('mac-menu', 'Главное меню', toggle)
      menu.setAttribute('aria-expanded', 'false')
      header.prepend(menu)
      const backdrop = document.createElement('div')
      backdrop.className = 'mac-scrim'
      backdrop.hidden = true
      backdrop.addEventListener('click', () => close())
      sidebar.before(backdrop)
      const profile = button('mac-profile', 'Мой профиль', () => {
        avatar.querySelector<HTMLElement>('app-contact-avatar')?.click()
      })
      profile.textContent = 'Мой профиль'
      const dismiss = button('mac-dismiss', 'Закрыть меню', () => close())
      avatar.append(profile, dismiss)
      const shortcuts = document.createElement('nav')
      shortcuts.className = 'mac-folders'
      shortcuts.setAttribute('aria-label', 'Папки чатов')
      services.after(shortcuts)
      const settings = button('mac-folder mac-preferences', 'Настройки', event => {
        if (!event.isTrusted) return
        close(false)
        openSettings()
      })
      settings.append(icon('display'), 'Настройки')
      const groups = sidebar.querySelectorAll('.sidebar__section-buttons')
      groups[groups.length - 1].prepend(settings)
      const logout = button('mac-folder mac-logout', 'Выйти из аккаунта', event => {
        if (event.isTrusted) requestLogout()
      })
      logout.append(icon('exit'), 'Выйти из аккаунта')
      groups[groups.length - 1].append(logout)
      controls = { menu, backdrop, shortcuts, profile, dismiss, settings, logout }
      root.setAttribute('data-mac-drawer', '')
      host.setAttribute('data-mac-drawer', '')
    }
    const next = panel.querySelector('.navigation-left-side el-folders-list')
    if (next !== folders) {
      folderChanges.disconnect()
      folders = next
      if (folders) {
        folderChanges.observe(folders, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class']
        })
      }
    }
    if (isOpen()) fillFolders()
  }

  const folderChanges = new MutationObserver(() => {
    if (isOpen()) fillFolders()
  })
  const panelChanges = new MutationObserver(records => {
    if (!controls?.menu.isConnected || (folders && !folders.isConnected)) return mount()
    if (
      !folders &&
      records.some(record =>
        Array.from(record.addedNodes).some(
          node =>
            node instanceof Element &&
            (node.matches('el-folders-list') || node.querySelector('el-folders-list'))
        )
      )
    ) {
      mount()
    }
  })
  document.addEventListener(
    'click',
    event => {
      if (
        isOpen() &&
        event.target instanceof Element &&
        sidebar?.contains(event.target) &&
        event.target.closest('.sidebar__section-buttons button:not(.mac-preferences, .mac-logout)')
      ) {
        queueMicrotask(() => close(false))
      }
    },
    { capture: true, signal }
  )
  document.addEventListener(
    'keydown',
    event => {
      if (!sidebar || !isOpen() || hasModal() || (host?.shadowRoot && hasModal(host.shadowRoot))) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (isSearchShortcut(event)) {
        close(false)
      } else if (event.key === 'Tab') {
        const focusable = Array.from(
          sidebar.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]')
        ).filter(item => item.getClientRects().length)
        if (!focusable.length) return
        const active = document.activeElement
        const index = active instanceof HTMLElement ? focusable.indexOf(active) : -1
        if (index < 0 || (event.shiftKey ? index === 0 : index === focusable.length - 1)) {
          event.preventDefault()
          focusable[event.shiftKey ? focusable.length - 1 : 0].focus()
        }
      }
    },
    { capture: true, signal }
  )
  signal.addEventListener(
    'abort',
    () => {
      panelChanges.disconnect()
      remove()
      host = null
      sidebar = null
    },
    { once: true }
  )

  return (preferences: ChatLayout) => {
    const { enabled } = preferences
    labels = preferences.labels
    const nextSidebar = enabled
      ? document.querySelector<HTMLElement>('.main__sidebar app-sidebar .sidebar')
      : null
    const nextHost = enabled ? document.querySelector<HTMLElement>('app-chat-container el-main') : null
    if (nextHost !== host || nextSidebar !== sidebar) {
      remove()
      panelChanges.disconnect()
      host = nextHost
      sidebar = nextSidebar
    }
    if (host?.shadowRoot) panelChanges.observe(host.shadowRoot, { subtree: true, childList: true })
    mount()
  }
}
