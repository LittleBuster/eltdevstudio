/**
 * @file nova.ts
 * @brief Изолированная интеграция вкладки Nova. Системные API Studio веб-клиенту недоступны.
 */
import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron'
import { installDesign, prepareAppearance } from '../design/index.ts'
import { createLogout } from '../design/logout.ts'
import { installSignin } from '../design/signin.ts'
import type { NoticeAction, NoticeBridge } from '../shared/notifications.ts'
import type { Settings } from '../shared/settings.ts'
import { chatPage, trusted } from '../shared/site.ts'
import { installNotifications } from './notification-adapter.ts'

/** @returns Ограниченный интерфейс для уведомлений без доступа страницы к Electron. */
function notificationBridge(): NoticeBridge {
  return {
    options: () => ipcRenderer.invoke('nova:notification-options'),
    onOptions: listener => {
      const notify = (_event: IpcRendererEvent, value: Settings) => listener(value.notifications)
      ipcRenderer.on('nova:update', notify)
      return () => {
        ipcRenderer.off('nova:update', notify)
      }
    },
    show: input => ipcRenderer.invoke('nova:notify', input),
    close: id => ipcRenderer.send('nova:close', id),
    subscribe: listener => {
      const notify = (_event: IpcRendererEvent, id: string, action: NoticeAction) => listener(id, action)
      ipcRenderer.on('nova:action', notify)
      return () => {
        ipcRenderer.off('nova:action', notify)
      }
    }
  }
}

/** @returns Готовность корневого элемента, которого может ещё не быть при запуске preload. */
function documentReady() {
  return new Promise<void>(resolve => {
    if (document.documentElement) return resolve()
    const observer = new MutationObserver(() => {
      if (document.documentElement) {
        observer.disconnect()
        resolve()
      }
    })
    observer.observe(document, { childList: true })
  })
}

/** @brief Устанавливает адаптер до скриптов Nova и пересоздаёт его при смене раздела через History API. */
function start() {
  const prefix = '--elphgram-origin='
  const origin = process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length) ?? ''
  if (!process.isMainFrame || !origin || !trusted(location.href, origin)) return
  const ready = documentReady()
  const logout = createLogout(() => ipcRenderer.send('nova:logout-unavailable'))
  let current = ''
  let generation = 0
  let design: ReturnType<typeof installDesign> | undefined
  let removeSignin: (() => void) | undefined
  let removeNotifications: (() => void) | undefined
  let latest: Settings | undefined

  async function mount() {
    const route = chatPage(location.href, origin)
      ? 'chat'
      : location.pathname.startsWith('/auth/')
        ? 'signin'
        : ''
    if (current === route) return
    const revision = ++generation
    current = route
    removeNotifications?.()
    removeNotifications = undefined
    removeSignin?.()
    removeSignin = undefined
    design?.dispose()
    design = undefined
    if (!route) return
    prepareAppearance(route === 'chat')
    if (route === 'chat') {
      // A server can provide a non-configurable Notification implementation.
      // Keep login, appearance and navigation available when the adapter cannot run.
      try {
        removeNotifications = contextBridge.executeInMainWorld({
          func: installNotifications,
          args: [notificationBridge()],
        }) as () => void
      } catch {
        console.warn('Elphgram Nova notifications are unavailable')
      }
    }
    const settings: Settings | null = await ipcRenderer.invoke('nova:read')
    await ready
    if (!settings || revision !== generation) return
    design = installDesign(latest ?? settings, () => ipcRenderer.send('nova:open-settings'), logout)
    if (route === 'signin') removeSignin = installSignin(() => ipcRenderer.send('nova:connection'))
  }

  function refreshRoute() {
    void mount().catch(() => console.error('Could not initialize the desktop integration'))
  }
  ipcRenderer.on('nova:route', refreshRoute)
  ipcRenderer.on('nova:logout', () => {
    if (current === 'chat') logout()
  })
  ipcRenderer.on('nova:update', (_event, value: Settings) => {
    latest = value
    design?.(value)
  })
  refreshRoute()
}

start()
