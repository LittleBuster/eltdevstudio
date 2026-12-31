import { BrowserWindow, type Display } from 'electron'
import { join } from 'node:path'
import type { StartupView } from './startup.ts'
import { splashBounds } from './window-state.ts'

export function createSplash(display: Display) {
  const window = new BrowserWindow({
    title: 'Eltex Developer Studio',
    ...splashBounds(display),
    frame: false, show: false, resizable: false, fullscreenable: false,
    maximizable: false, minimizable: false, autoHideMenuBar: true,
    backgroundColor: '#0a1519',
    webPreferences: {
      preload: join(__dirname, 'splash-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  })
  const wc = window.webContents
  const reveal = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<'install' | 'dismiss'>()
  let shown = 0, loaded = false, closed = false, deciding = false, installing = false
  let watchdog: NodeJS.Timeout | undefined
  let finish: NodeJS.Timeout | undefined
  let latest: StartupView | undefined

  function skip() {
    if (closed || installing || deciding) return
    closed = true
    clearTimeout(watchdog)
    clearTimeout(finish)
    reveal.resolve()
  }
  function arm() {
    clearTimeout(watchdog)
    // Slow or unavailable services may continue in the main window. An
    // update with active progress has its own network and process limits.
    watchdog = setTimeout(skip, 30_000)
  }
  function render(view: StartupView) {
    if (closed || wc.isDestroyed()) return
    if (latest?.download !== view.download) arm()
    latest = view
    if (loaded) wc.send('startup-progress', view)
  }
  function failed() {
    deciding = false
    answer.resolve('dismiss')
    skip()
  }
  arm()
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', e => e.preventDefault())
  wc.once('preload-error', failed)
  wc.once('render-process-gone', failed)
  window.once('closed', failed)
  wc.once('did-finish-load', () => {
    loaded = true
    if (latest) render(latest)
  })
  window.once('ready-to-show', () => {
    if (closed) return
    shown = Date.now()
    window.show()
  })
  wc.ipc.on('startup-action', (event, action) => {
    if (closed || event.senderFrame !== wc.mainFrame) return
    if (action === 'open') return skip()
    if (!deciding || (action !== 'install' && action !== 'dismiss')) return
    deciding = false
    installing = action === 'install'
    answer.resolve(action)
  })
  void window.loadFile(join(__dirname, 'splash.html')).catch(failed)

  return {
    render,
    reveal: reveal.promise,
    focus() {
      if (!window.isDestroyed() && window.isVisible()) window.focus()
    },
    async confirm() {
      if (closed) return
      deciding = true
      const action = await answer.promise
      return closed ? undefined : action
    },
    startWorkspace() {
      if (closed) return
      // An unsuccessful install must not disable Open Now or the watchdog.
      installing = false
      arm()
    },
    complete() {
      if (closed) return
      installing = false
      // Only the visual handoff is paced. All services start immediately.
      finish = setTimeout(skip, Math.max(300, shown ? shown + 1250 - Date.now() : 1250))
    },
    dispose() {
      deciding = installing = false
      failed()
      if (!window.isDestroyed()) window.destroy()
    },
  }
}
