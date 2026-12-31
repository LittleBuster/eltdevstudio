import { createHash } from 'node:crypto'
import { dialog, session, shell, type BrowserWindow, type Session, type WebContents } from 'electron'
import { chatPage, downloadAllowed, externalLink, trusted } from './shared/site.ts'

// Keep Nova's cookies, storage and service workers separate from Studio and other servers.
export function profile(origin: string): Session {
  const key = createHash('sha256').update(origin).digest('hex')
  return session.fromPartition('persist:nova-' + key)
}

// A replacement view can take ownership of the same partition before the old one closes.
const owners = new WeakMap<Session, WebContents>()

export function restrictNavigation(
  win: BrowserWindow,
  view: WebContents,
  origin: string,
  active: () => boolean,
  visible: () => boolean,
  blocked: () => void,
): void {
  const site = view.session
  owners.set(site, view)
  const local = (url: string) => trusted(url, origin)
  const current = () => owners.get(site) === view && active() && !view.isDestroyed() && !win.isDestroyed()
  const foreground = () => current() && visible() && win.isVisible() && !win.isMinimized() && local(view.getURL())
  let documentId = 0
  let asking = false

  async function confirm(message: string, detail: string, action: string) {
    if (asking || !foreground()) return false
    const id = documentId
    const page = view.getURL()
    asking = true
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message, detail, buttons: ['Отмена', action], defaultId: 0, cancelId: 0,
      })
      return response === 1 && foreground() && id === documentId && view.getURL() === page
    } catch {
      return false
    } finally {
      asking = false
    }
  }

  async function openLink(url: string) {
    if (!foreground()) return
    if (url.startsWith('blob:') && downloadAllowed(url, origin)) {
      view.downloadURL(url)
      return
    }
    if (!externalLink(url)) return
    const address = new URL(url)
    const target = address.protocol === 'mailto:' ? 'Почтовое приложение' : address.origin
    if (!await confirm('Открыть ссылку во внешнем приложении?', target, 'Открыть')) return
    try {
      await shell.openExternal(address.href)
    } catch {
      if (foreground()) dialog.showErrorBox('Elphgram Nova', 'Не удалось открыть ссылку.')
    }
  }

  view.on('did-navigate', () => { documentId++ })
  view.on('will-navigate', event => {
    if (local(event.url)) return
    event.preventDefault()
    void openLink(event.url)
  })
  view.on('will-redirect', event => {
    if (!event.isMainFrame || local(event.url)) return
    event.preventDefault()
    if (!current()) return
    if (!documentId) blocked()
    else void openLink(event.url)
  })
  view.setWindowOpenHandler(({ url, postBody }) => {
    if (!postBody && foreground()) {
      if (local(url)) void view.loadURL(url).catch(() => {})
      else void openLink(url)
    }
    return { action: 'deny' }
  })

  // Keep the native Save As dialog and do not open downloaded attachments.
  const download = (event: Electron.Event, item: Electron.DownloadItem, sender: WebContents) => {
    if (owners.get(site) !== view) return
    if (sender !== view || !foreground() || !downloadAllowed(item.getURL(), origin) ||
      !item.getURLChain().every(url => downloadAllowed(url, origin))) event.preventDefault()
  }
  site.on('will-download', download)
  site.setPermissionCheckHandler(() => false)
  site.setPermissionRequestHandler((sender, permission, respond, details) => {
    if (sender !== view || !foreground() || permission !== 'media' || !details.isMainFrame ||
      !chatPage(details.requestingUrl, origin) || !chatPage(view.getURL(), origin)) return respond(false)
    const types = 'mediaTypes' in details ? details.mediaTypes : undefined
    const devices = types?.length
      ? types.map(t => t === 'audio' ? 'микрофон' : 'камеру').join(' и ')
      : 'микрофон и камеру'
    void confirm('Разрешить доступ к устройствам?', origin + ' запрашивает ' + devices + '.', 'Разрешить')
      .then(respond)
  })
  view.once('destroyed', () => {
    site.off('will-download', download)
    if (owners.get(site) !== view) return
    owners.delete(site)
    site.setPermissionRequestHandler((_w, _p, reply) => reply(false))
  })
}
