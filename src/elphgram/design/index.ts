/**
 * @file index.ts
 * @brief Подключает оформление страницы Nova и её теневых деревьев.
 */
import type { ChatLayout, Settings, Theme } from '../shared/settings.ts'
import chat from './Chat.css'
import { createComposer } from './composer.ts'
import graphite from './Graphite.css'
import { createHistory } from './history.ts'
import { hasModal } from './logout.ts'
import mint from './Mint.css'
import rows from './Rows.css'
import { createRail, isSearchShortcut } from './rail.ts'
import signin from './Signin.css'
import startup from './Startup.css'
import windowStyle from './Window.css'

const palette = [mint, graphite, windowStyle].join('\n')
const conversation = [chat, rows].join('\n')
const containers =
  'el-main, app-sidebar, app-sidebar .sidebar, .sidebar__section-avatar, .sidebar__section-buttons'

/** @param dark Выбранная тема для следующей инициализации веб-клиента Nova. */
function storeTheme(dark: boolean) {
  try {
    localStorage.setItem('local-elph_app.isDarkTheme', String(dark))
  } catch {
    /* The stylesheet also works without storage. */
  }
}

let startupSheet: CSSStyleSheet | undefined

/**
 * @brief Задаёт фон до загрузки разметки и получения настроек по IPC.
 * @param chat Запускается ли модуль чатов, читающий тему из localStorage.
 */
export function prepareAppearance(chat: boolean) {
  if (!startupSheet) {
    startupSheet = new CSSStyleSheet()
    startupSheet.replaceSync(startup)
  }
  if (!document.adoptedStyleSheets.includes(startupSheet)) document.adoptedStyleSheets.push(startupSheet)
  if (chat) storeTheme(matchMedia('(prefers-color-scheme: dark)').matches)
}

/**
 * @param node Добавленная или удалённая ветвь DOM.
 * @returns Обнаружен ли в ней контейнер чатов или бокового меню.
 */
function containsHost(node: Node) {
  return node instanceof Element && (node.matches(containers) || node.querySelector(containers))
}

/**
 * @brief Управляет одной таблицей стилей на дерево, сохраняя собственные стили Nova.
 * @returns Функция установки CSS с резервной таблицей для страниц с CSP.
 * Вызов без текста удаляет оба варианта.
 */
function createStyles() {
  const sheets = new WeakMap<Document | ShadowRoot, { element: HTMLStyleElement; fallback?: CSSStyleSheet }>()
  return (scope: Document | ShadowRoot, text?: string) => {
    let sheet = sheets.get(scope)
    if (text === undefined) {
      if (!sheet) return
      sheet.element.remove()
      if (sheet.fallback) {
        const index = scope.adoptedStyleSheets.indexOf(sheet.fallback)
        if (index >= 0) scope.adoptedStyleSheets.splice(index, 1)
      }
      sheets.delete(scope)
      return
    }
    if (!sheet) {
      sheet = { element: document.createElement('style') }
      sheet.element.setAttribute('data-elph-mac', '')
      sheets.set(scope, sheet)
    }
    const { element } = sheet
    const changed = element.textContent !== text
    if (changed) element.textContent = text
    if (!sheet.fallback) {
      if (!element.isConnected) {
        const parent = scope instanceof Document ? scope.documentElement : scope
        parent.append(element)
      }
      if (element.sheet) return
      element.remove()
      sheet.fallback = new CSSStyleSheet()
      sheet.fallback.replaceSync(text)
    } else if (changed) {
      sheet.fallback.replaceSync(text)
    }
    if (!scope.adoptedStyleSheets.includes(sheet.fallback)) {
      scope.adoptedStyleSheets.push(sheet.fallback)
    }
  }
}

/**
 * @brief Устанавливает тему и обработчики текущего маршрута Nova.
 * @param initial Начальные настройки клиента.
 * @param openSettings Открывает настройки приложения.
 * @param requestLogout Запрашивает показ диалога выхода в Nova.
 * @returns Функция обновления настроек с методом dispose для смены маршрута.
 */
export function installDesign(initial: Settings, openSettings: () => void, requestLogout: () => void) {
  const root = document.documentElement
  const lifetime = new AbortController()
  const { signal } = lifetime
  const originalScheme = root.style.getPropertyValue('color-scheme')
  const originalPriority = root.style.getPropertyPriority('color-scheme')
  const originalThemes = new Map<HTMLElement, string | null>()
  const chatPage = /^\/web(?:\/|$)/.test(location.pathname)
  const navigation = chatPage ? createRail(root, openSettings, requestLogout, signal) : null
  const composer = chatPage ? createComposer(root) : null
  const historyScroll = chatPage ? createHistory(root) : null
  const system = matchMedia('(prefers-color-scheme: dark)')
  const style = createStyles()
  let appearance: Theme = initial.theme
  let preferences: ChatLayout = initial.layout
  let dark = false
  let retry: number | undefined
  let queued = false

  function setAppearance(node: HTMLElement) {
    const requested = dark ? 'dark' : 'light'
    if (node.getAttribute('puitheme') !== requested) node.setAttribute('puitheme', requested)
    if (node.dataset.macTheme !== appearance) node.dataset.macTheme = appearance
  }

  const attributes = new MutationObserver(records => {
    for (const { target } of records) {
      if (target instanceof HTMLElement && target.isConnected) setAppearance(target)
    }
  })

  function track(node: HTMLElement) {
    if (!originalThemes.has(node)) originalThemes.set(node, node.getAttribute('puitheme'))
    setAppearance(node)
    attributes.observe(node, { attributes: true, attributeFilter: ['puitheme', 'data-mac-theme'] })
  }

  /** @brief Возвращает исходную тему и убирает элементы оболочки из узла.
   * @param node Корень документа или отключённый модуль чатов.
   */
  function untrack(node: HTMLElement) {
    const original = originalThemes.get(node)
    if (original == null) node.removeAttribute('puitheme')
    else node.setAttribute('puitheme', original)
    originalThemes.delete(node)
    node.removeAttribute('data-mac-theme')
    if (node === root) return
    node.removeAttribute('data-mac-compact')
    node.removeAttribute('data-mac-plain')
    node.style.removeProperty('--mac-message-size')
    if (node.shadowRoot) {
      composer?.(node.shadowRoot, false)
      style(node.shadowRoot)
    }
  }

  /**
   * @brief Ожидает attachShadow, который не порождает мутаций во внешнем дереве.
   * @param pending Подключённые модули без теневого дерева.
   * @param delay Интервал до следующей проверки в миллисекундах.
   */
  function waitForShadow(pending: HTMLElement[], delay = 20) {
    retry = window.setTimeout(() => {
      if (pending.some(host => host.isConnected && host.shadowRoot)) mount()
      else if (pending.some(host => host.isConnected)) waitForShadow(pending, Math.min(1000, delay * 2))
    }, delay)
  }

  /** @brief Синхронизирует оформление после добавления или замены модуля чатов. */
  function mount() {
    if (signal.aborted) return
    queued = false
    clearTimeout(retry)
    attributes.disconnect()
    for (const host of originalThemes.keys()) {
      if (!host.isConnected) untrack(host)
    }
    track(root)
    const pending: HTMLElement[] = []
    for (const host of document.querySelectorAll<HTMLElement>('el-main')) {
      track(host)
      host.toggleAttribute('data-mac-compact', preferences.compact)
      host.toggleAttribute('data-mac-plain', !preferences.pattern)
      host.style.setProperty('--mac-message-size', `${preferences.font}px`)
      if (host.shadowRoot) {
        style(host.shadowRoot, preferences.enabled ? conversation : '')
        composer?.(host.shadowRoot, preferences.enabled)
      } else if (preferences.enabled) {
        pending.push(host)
      }
    }
    navigation?.(preferences)
    if (pending.length) waitForShadow(pending)
  }

  /** @brief Применяет выбранную тему к документу и текущим чатам. */
  function apply() {
    dark = appearance === 'system' ? system.matches : appearance !== 'light'
    root.toggleAttribute('data-mac-signin', location.pathname.startsWith('/auth/'))
    root.toggleAttribute('data-mac-design', chatPage && preferences.enabled)
    root.style.setProperty('color-scheme', dark ? 'dark' : 'light', 'important')
    style(document, root.hasAttribute('data-mac-signin') ? `${palette}\n${signin}` : palette)
    if (!chatPage) return track(root)
    historyScroll?.(preferences.enabled)
    storeTheme(dark)
    mount()
  }

  /** @brief Обновляет оформление без повторной регистрации обработчиков.
   * @param next Актуальные настройки клиента.
   */
  function refresh(next: Settings) {
    if (signal.aborted) return
    appearance = next.theme
    preferences = next.layout
    apply()
  }

  const modules = new MutationObserver(changes => {
    if (queued) return
    if (
      changes.some(
        record =>
          Array.from(record.addedNodes).some(containsHost) ||
          Array.from(record.removedNodes).some(containsHost)
      )
    ) {
      queued = true
      queueMicrotask(mount)
    }
  })

  /** @brief Снимает обработчики, наблюдатели и стили перед сменой маршрута. */
  function dispose() {
    if (signal.aborted) return
    lifetime.abort()
    clearTimeout(retry)
    modules.disconnect()
    attributes.disconnect()
    historyScroll?.(false)
    for (const node of originalThemes.keys()) untrack(node)
    root.removeAttribute('data-mac-design')
    root.removeAttribute('data-mac-signin')
    root.style.setProperty('color-scheme', originalScheme, originalPriority)
    style(document)
  }

  const controller = Object.assign(refresh, { dispose })
  apply()
  system.addEventListener(
    'change',
    () => {
      if (appearance === 'system') apply()
    },
    { signal }
  )
  if (!chatPage) return controller
  document.addEventListener('DOMContentLoaded', mount, { once: true, signal })
  modules.observe(root, { childList: true, subtree: true })

  document.addEventListener(
    'keydown',
    event => {
      if (!preferences.enabled || event.defaultPrevented || !isSearchShortcut(event) || hasModal()) return
      for (const host of document.querySelectorAll('el-main')) {
        const scope = host.shadowRoot
        if (!scope || hasModal(scope)) continue
        const compactSearch = scope.querySelector<HTMLButtonElement>(
          'el-navigation-panel el-header .compact-exit button:not(:disabled)'
        )
        if (compactSearch) {
          event.preventDefault()
          compactSearch.click()
          return
        }
        const search = scope.querySelector<HTMLInputElement>(
          'el-navigation-panel el-header el-simple-filter input:not(:disabled)'
        )
        if (search?.getClientRects().length) {
          event.preventDefault()
          search.focus()
          return
        }
      }
    },
    { signal }
  )
  return controller
}
