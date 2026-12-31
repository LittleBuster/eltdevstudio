import { WebContentsView, dialog, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import type { StartupResult } from '../app/startup.ts'
import { profile, restrictNavigation } from './navigation.ts'
import { Notices } from './notices.ts'
import { readSettings, saveSettings, viewBounds } from './profile.ts'
import { defaults, parseSettings } from './shared/settings.ts'
import { chatPage, trusted, unreadBadge } from './shared/site.ts'
import type { ElphgramCommand, ElphgramState, ElphgramEvent, Viewport } from './api.ts'

/** One guest for the lifetime of the selected server, independent of Studio's active tab. */
export function createElphgram(win: BrowserWindow, path: string, send: (event: ElphgramEvent) => void) {
  let state: ElphgramState = { settings: defaults, status: 'idle', chat: false, unread: 0 }
  let view: WebContentsView | undefined
  let notices: Notices | undefined
  let timeout: NodeJS.Timeout | undefined
  let visible = false
  let warming: {
    promise: Promise<StartupResult>
    finish: (result: StartupResult) => void
    route: () => void
  } | undefined

  // Only bound the splash wait. The original guest keeps loading on a slow network.
  function warmup(): Promise<StartupResult> {
    if (warming) return warming.promise
    if (state.status === 'idle') return Promise.resolve('skipped')
    if (!view || win.isDestroyed() || view.webContents.isDestroyed()) return Promise.resolve('warning')
    const guest = view.webContents
    const { promise, resolve } = Promise.withResolvers<StartupResult>()
    const deadline = setTimeout(() => finish('warning'), 5000)
    let settle: NodeJS.Timeout | undefined
    function finish(result: StartupResult) {
      clearTimeout(deadline)
      clearTimeout(settle)
      warming = undefined
      resolve(result)
    }
    function route() {
      // Nova can replace /web/ with /auth/login through History after DOM ready.
      clearTimeout(settle)
      if (state.status !== 'ready') return
      settle = setTimeout(() => {
        if (guest.isDestroyed() || win.isDestroyed()) return finish('warning')
        if (guest.isLoadingMainFrame()) return
        finish(state.chat && chatPage(guest.getURL(), state.settings.server) ? 'done' : 'warning')
      }, 150)
    }
    warming = { promise, finish, route }
    route()
    return promise
  }

  function update(patch: Partial<ElphgramState>) {
    state = { ...state, ...patch }
    send({ type: 'state', state })
  }

  function viewport(rect: Viewport | null) {
    if (!view || win.isDestroyed() || view.webContents.isDestroyed()) return
    const [width, height] = win.getContentSize()
    const bounds = state.status === 'ready' && viewBounds(rect, width, height)
    if (bounds) view.setBounds(bounds)
    if (visible === !!bounds) return
    visible = !!bounds
    view.setVisible(visible)
    if (visible && win.isFocused()) view.webContents.focus()
    else if (!visible && view.webContents.isFocused()) win.webContents.focus()
  }

  function close() {
    warming?.finish('warning')
    clearTimeout(timeout)
    notices?.clear()
    notices = undefined
    const previous = view
    view = undefined
    visible = false
    if (!previous) return
    if (!win.isDestroyed()) win.contentView.removeChildView(previous)
    if (!previous.webContents.isDestroyed()) previous.webContents.close()
  }

  function fail(error: string) {
    close()
    update({ status: 'error', chat: false, unread: 0, error })
  }

  function start() {
    close()
    const { server: origin, notifications } = state.settings
    if (!origin) return update({ status: 'idle', chat: false, unread: 0, error: undefined })
    update({ status: 'loading', chat: false, unread: 0, error: undefined })
    try {
      const client = new WebContentsView({
        webPreferences: {
          session: profile(origin),
          preload: join(__dirname, 'nova-preload.cjs'),
          additionalArguments: ['--elphgram-origin=' + origin],
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
          navigateOnDragDrop: false, backgroundThrottling: !notifications.enabled,
        },
      })
      view = client
      client.setVisible(false)
      client.setBackgroundColor('#10171e')
      win.contentView.addChildView(client)
      const guest = client.webContents
      const current = () => client === view && !win.isDestroyed() && !guest.isDestroyed()
      restrictNavigation(win, guest, origin, current, () => visible, () =>
        fail('Сервер перенаправил вход на другой сайт. Проверьте адрес сервера Elph Nova.'))
      const alerts = new Notices(guest, origin,
        () => visible && win.isFocused() && win.isVisible() && !win.isMinimized(),
        () => {
          if (!current()) return
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
          send({ type: 'open' })
        })
      notices = alerts

      // Only this guest's top-level document can access the Nova-specific bridge.
      function allowed(event: IpcMainEvent | IpcMainInvokeEvent, chatOnly = true) {
        const frame = event.senderFrame
        return current() && frame === guest.mainFrame && (chatOnly ? chatPage : trusted)(frame.url, origin)
      }
      guest.ipc.handle('nova:read', e => allowed(e, false) ? state.settings : null)
      guest.ipc.handle('nova:notification-options', e => allowed(e) ? state.settings.notifications : null)
      guest.ipc.handle('nova:notify', (e, input) => allowed(e) && alerts.show(input, state.settings.notifications))
      guest.ipc.on('nova:close', (e, id) => {
        if (allowed(e) && typeof id === 'string') alerts.close(id)
      })
      guest.ipc.on('nova:open-settings', e => {
        if (visible && allowed(e)) send({ type: 'settings' })
      })
      guest.ipc.on('nova:connection', e => {
        if (visible && allowed(e, false)) send({ type: 'connection' })
      })
      guest.ipc.on('nova:logout-unavailable', e => {
        if (visible && allowed(e)) void dialog.showMessageBox(win, {
          message: 'Откройте «Мой профиль» в Elph и выберите «Выйти».', buttons: ['Хорошо'],
        })
      })

      guest.on('page-title-updated', (_event, title) => {
        if (!current() || !chatPage(guest.getURL(), origin)) return
        const unread = unreadBadge(title)
        if (unread !== state.unread) update({ unread })
      })
      guest.on('did-navigate-in-page', (_event, url, main) => {
        if (!main || !current() || !trusted(url, origin)) return
        guest.send('nova:route')
        const chat = chatPage(url, origin)
        if (!chat) alerts.clear()
        update({ chat, unread: chat ? unreadBadge(guest.getTitle()) : 0 })
        warming?.route()
      })
      guest.on('did-navigate', (_event, url, code) => {
        if (!current()) return
        alerts.clear()
        if (!trusted(url, origin) || code >= 400) {
          return fail('Не удалось открыть Elph Nova. Проверьте адрес и доступность /web/ на сервере.')
        }
        update({ chat: chatPage(url, origin), unread: 0 })
      })
      guest.on('dom-ready', () => {
        if (!current() || !trusted(guest.getURL(), origin)) return
        clearTimeout(timeout)
        const chat = chatPage(guest.getURL(), origin)
        update({ status: 'ready', chat, unread: chat ? unreadBadge(guest.getTitle()) : 0 })
        warming?.route()
      })
      guest.on('did-finish-load', () => {
        if (current()) warming?.route()
      })
      guest.on('did-fail-load', (_event, code, _desc, _url, main) => {
        if (!main || !current() || code === -3) return
        fail(code <= -200 && code >= -299
          ? 'Не удалось проверить сертификат сервера. Проверьте адрес и доверие к сертификату в системе.'
          : 'Сервер Elph Nova недоступен. Проверьте адрес и подключение к сети организации.')
      })
      guest.on('render-process-gone', () => {
        if (current()) fail('Вкладка Elphgram завершила работу. Подключитесь снова.')
      })
      guest.once('destroyed', () => {
        if (client !== view) return
        if (win.isDestroyed()) close()
        else fail('Соединение с Elph Nova закрыто.')
      })
      timeout = setTimeout(() => {
        if (current()) fail('Сервер Elph Nova не ответил за 30 секунд.')
      }, 30_000)
      // A redirect or a new main-frame navigation can cancel the first load.
      // did-fail-load handles network errors, including untrusted certificates.
      void guest.loadURL(origin + '/web/').catch(() => {})
    } catch {
      fail('Не удалось создать вкладку Elphgram. Повторите подключение.')
    }
  }

  function request(command: ElphgramCommand): string {
    if (command.action === 'retry') start()
    else if (command.action === 'logout') {
      if (visible && state.chat) view?.webContents.send('nova:logout')
    } else if (command.action === 'save' || command.action === 'disconnect') {
      const old = state.settings
      const settings = command.action === 'save' ? parseSettings(command.settings) : { ...old, server: '' }
      if (!settings.server && command.action === 'save') return 'Укажите HTTPS-адрес сервера без пути или с /web/.'
      try {
        saveSettings(path, settings)
      } catch {
        return 'Не удалось сохранить настройки Elphgram.'
      }
      state.settings = settings
      if (settings.server !== old.server || !view) start()
      else {
        notices?.update(old.notifications, settings.notifications)
        view.webContents.setBackgroundThrottling(!settings.notifications.enabled)
        view.webContents.send('nova:update', settings)
        update({ settings })
      }
    }
    return ''
  }

  try {
    state.settings = readSettings(path)
    start()
  } catch {
    fail('Не удалось прочитать настройки Elphgram. Проверьте адрес сервера.')
  }
  return { request, viewport, close, warmup }
}
