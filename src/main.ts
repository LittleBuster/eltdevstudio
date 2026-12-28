import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  clipboard,
  utilityProcess,
  nativeImage,
  net,
  safeStorage,
  screen,
  shell,
} from 'electron'
import type { UtilityProcess, MenuItemConstructorOptions } from 'electron'
import { createHost } from './buffer/host.ts'
import { createFileTransfers } from './file-transfer.ts'
import { createTftp } from './tftp/service.ts'
import { createSerial } from './serial/service.ts'
import type { TftpState } from './tftp-api.ts'
import { createChat } from './codex/chat.ts'
import { createScreenRequests, createVmInputRequests } from './codex/screen.ts'
import { chatLibraries } from './codex/libraries.ts'
import { startServer, profile, probe } from './codex/server.ts'
import { createRuntime } from './codex/runtime.ts'
import { createAppUpdater } from './app-update.ts'
import { listen } from './buffer/transport.ts'
import { serveStdio } from './buffer/stdio.ts'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import { join, extname, isAbsolute, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { MAX_VV, parseVV, type Options, type Session } from './vv'
import { OvirtManager, type OvirtTarget } from './ovirt/manager.ts'
import { OvirtProfiles } from './ovirt/profiles.ts'
import { minimumWindow, windowState } from './window-state.ts'
import type { Action } from './shared'

const macOS = process.platform === 'darwin'
const windows = process.platform === 'win32'
const rpc = process.argv.includes('--mcp')
const smoke = process.argv.includes('--smoke-test')
// Linux without a keyring may fall back to Chromium's built-in plaintext key.
// In that case keep credentials in memory and leave encrypted saves disabled.
const storage = process.platform !== 'linux' ? safeStorage : {
  async isAsyncEncryptionAvailable() {
    return await safeStorage.isAsyncEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text'
  },
  encryptStringAsync: safeStorage.encryptStringAsync.bind(safeStorage),
  decryptStringAsync: safeStorage.decryptStringAsync.bind(safeStorage),
}

function externalMcpBinary() {
  // AppImage mounts and portable EXE staging folders go away on exit.
  const portable = process.platform === 'linux' ? process.env.APPIMAGE :
    process.platform === 'win32' ? process.env.PORTABLE_EXECUTABLE_FILE : undefined
  return app.isPackaged && portable && isAbsolute(portable) ? portable : process.execPath
}
const fromArgs = (args: string[]) =>
  args.filter((s) => !s.startsWith('-') && /\.vv$/i.test(s)).map((s) => resolve(s))
const queue = fromArgs(process.argv.slice(1))
const smokeSession = smoke && queue.length > 0
let win: BrowserWindow | null = null
let ready = false,
  active = '',
  fullscreen = false,
  switching = false,
  picking = false
type Entry = {
  title: string
  clipboardAllowed: boolean
  source: { options: Options } | { target: OvirtTarget }
  pending?: AbortController
  child?: UtilityProcess
  sync: boolean
  enabled: boolean
  direct: boolean
  epoch: number
  agent: boolean
  fileTransfer: boolean
  last: string | null
}
const tabs = new Map<string, Entry>()
const fileTransfers = createFileTransfers({
  current(id) {
    const tab = tabs.get(id)
    if (id === active && tab?.fileTransfer) return tab.child
  },
  async choose(id) {
    if (!win || picking) return
    picking = true
    try {
      const result = await dialog.showOpenDialog(win, {
        title: 'Отправить файл на ВМ',
        message: 'Отправить файл на ВМ «' + tabs.get(id)!.title + '»',
        buttonLabel: 'Отправить',
        properties: ['openFile'],
      })
      if (!result.canceled) return result.filePaths[0]
    } finally {
      picking = false
    }
  },
  notify: (id, transfer) => emit('file-transfer', id, transfer),
  problem: (message) => emit('problem', message),
})
let ovirt: OvirtManager | undefined
let tftp: ReturnType<typeof createTftp> | undefined
let serial: ReturnType<typeof createSerial> | undefined
let bufferHost: ReturnType<typeof createHost> | undefined
let chat: ReturnType<typeof createChat> | undefined
let appUpdater: ReturnType<typeof createAppUpdater> | undefined
let checkAtStartup: (() => void) | undefined
let directId = ''
// Pass this only to our private Codex child, never in argv or the saved profile.
let screenToken = ''
function screenSession() {
  return active && tabs.get(active)?.child && (!directId || directId === active) ? active : undefined
}
const screens = createScreenRequests(screenSession, (request) => emit('screen-request', request))
const vmInputs = createVmInputRequests(screenSession, (request) => emit('vm-input', request))
function setupChat() {
  const root = app.getPath('userData'),
    version = app.getVersion()
  const bundled = app.isPackaged ? join(process.resourcesPath, 'codex') : resolve(__dirname, '../build/codex')
  const runtime = createRuntime({
    root,
    bundled,
    probe: (file) => probe(file, version),
    notify: () => chat?.publish(),
  })
  const init = runtime.init()
  const embedded = {
    command: process.execPath,
    args: windows
      ? [join(__dirname, 'mcp.cjs'), '--user-data-dir=' + root, '--mcp', '--embedded']
      : ['--user-data-dir=' + root, ...(app.isPackaged ? [] : [app.getAppPath()]), '--mcp', '--embedded'],
    runAsNode: windows,
  }
  const libraries = chatLibraries(root, async () => {
    if (!win || picking) return
    picking = true
    try {
      const selected = await dialog.showOpenDialog(win, {
        title: 'Папка чатов Codex',
        message: 'Проекты и чаты будут открываться и сохраняться в подпапке «SpiceBridge512 Chats». Выбирайте только свои папки.',
        buttonLabel: 'Открыть папку',
        properties: ['openDirectory', 'createDirectory', 'noResolveAliases'],
      })
      if (!selected.canceled) return selected.filePaths[0]
    } finally {
      picking = false
    }
  })
  const appChat = (chat = createChat({
    cwd: join(root, 'Chat', 'workspace'),
    libraries,
    version,
    async launch(cb, selection) {
      await init
      const paths = profile(root, embedded, app.getPath('home'))
      libraries.open(selection)
      paths.sqliteHome = libraries.sqliteHome
      screenToken = randomUUID()
      return startServer(runtime.binary(), paths, cb, screenToken)
    },
    runtime: () => runtime.state(),
    checkUpdate: async () => {
      await init
      await runtime.check()
    },
    open: (url) => shell.openExternal(url),
    notify: (event) => emit('codex-event', event),
    target: () => bufferHost?.target ?? undefined,
    invitation: () => bufferHost?.invitation,
    screenSession,
    requestScreen: screens.request,
    requestInput: vmInputs.request,
  }))
  const updater = (appUpdater = createAppUpdater({
    version,
    appPath: macOS && app.isPackaged ? resolve(process.execPath, '../../..') : '',
    notify: (state) => emit('app-update-state', state),
    canInstall: () =>
      !appChat.busy &&
      !fileTransfers.busy &&
      !bufferHost?.busy &&
      !['downloading', 'verifying', 'installing'].includes(runtime.state().phase),
    quit: () => app.quit(),
  }))
  if (!smoke)
    checkAtStartup = () => {
      void init.then(() => runtime.check()).catch(() => {})
      if (macOS) void updater.request('check').catch(() => {})
    }
  app.once('before-quit', () => {
    appChat.close()
    runtime.close()
    updater.close()
  })
}
function setupBuffer() {
  const root = app.getPath('userData')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const host = (bufferHost = createHost({
    root,
    storage,
    version: app.getVersion(),
    path: externalMcpBinary(),
    args: app.isPackaged ? ['--mcp'] : [app.getAppPath(), '--mcp'],
    bind(id) {
      const t = tabs.get(id)
      if (!t?.child || active !== id) throw Error('Для подключения выберите открытую вкладку SPICE.')
      if (!t.clipboardAllowed) throw Error('Передача через буфер запрещена в файле .vv.')
      if (!t.agent) throw Error('Для обмена нужен работающий spice-vdagent в гостевой системе.')
      // Never restore a previous Mac clipboard subscription when unbinding.
      for (const entry of tabs.values()) entry.sync = false
      directId = id
      updateClipboard()
      return { id, title: t.title }
    },
    unbind() {
      directId = ''
      updateClipboard()
    },
    send(id, text) {
      const t = tabs.get(id)
      if (!t?.child || !t.agent || !t.direct || directId !== id) throw Error('Канал SPICE закрыт.')
      t.child.postMessage({ kind: 'send', text })
      emit('transfer', id, 0, Buffer.byteLength(text))
    },
    async copy(text) {
      // Only a user-initiated Copy button can write the editor or TOML to macOS.
      const tab = tabs.get(active)
      if (tab?.enabled) tab.last = text
      try {
        await clipboard.writeText(text)
      } catch {
        throw Error('Система не разрешила запись в буфер обмена.')
      }
    },
    releases: () => shell.openExternal('https://github.com/LittleBuster/spicebridge512/releases'),
    notify: (state) => {
      emit('buffer-state', state)
      chat?.targetChanged(state.session)
    },
  }))
  let shutdown: (() => void) | undefined
  if (!smoke) {
    try {
      shutdown = listen(
        root,
        (modes) => {
          const peer = host.createPeer(modes)
          if (modes.embedded && chat) return chat.guard(peer)
          return peer
        },
        host.unavailable,
        (token) => !!screenToken && token === screenToken,
      )
    } catch {
      host.unavailable()
    }
  }
  app.once('before-quit', () => {
    host.close()
    shutdown?.()
  })
}

function emit(name: string, ...args: unknown[]) {
  if (ready && win && !win.isDestroyed()) win.webContents.send(name, ...args)
}
function launch() {
  const env = { ...process.env, GST_REGISTRY_1_0: join(app.getPath('userData'), 'gst-registry.bin') }
  return utilityProcess.fork(join(__dirname, 'worker.cjs'), [], {
    serviceName: 'SpiceBridge512 · SPICE',
    env,
  })
}
function stop(tab: Entry) {
  tab.pending?.abort()
  tab.pending = undefined
  if (tab.direct) bufferHost?.lost(directId)
  const child = tab.child
  tab.child = undefined
  if (tabs.get(active) === tab) chat?.targetChanged()
  tab.agent = tab.enabled = tab.fileTransfer = false
  tab.last = ''
  if (!child) return
  fileTransfers.lost(child)
  child.postMessage({ kind: 'stop' })
  setTimeout(() => {
    if (child.pid) child.kill()
  }, 1200).unref()
}
function clear() {
  serial?.close()
  serial = undefined
  tftp?.close()
  tftp = undefined
  ovirt?.close()
  ovirt = undefined
  for (const entry of tabs.values()) stop(entry)
  tabs.clear()
  active = ''
  ready = false
}
const MAX_TEXT = 16 * 1024 * 1024
function updateClipboard() {
  for (const [id, t] of tabs) {
    const direct = !!(id === directId && t.child && t.agent && t.clipboardAllowed)
    const enabled = !!(!directId && id === active && t.sync && t.clipboardAllowed && t.child)
    if (t.enabled === enabled && t.direct === direct) continue
    t.direct = direct
    t.epoch++
    t.enabled = enabled
    // Do not export pre-existing clipboard contents on connect or tab switch.
    t.last = null
    t.child?.postMessage({ kind: 'clipboard', enabled: enabled || direct, direct, epoch: t.epoch })
  }
}
let polling = false
async function poll() {
  const t = tabs.get(active)
  if (!t?.enabled || !t.agent || !t.child) return
  if (polling) return
  polling = true
  let text: string
  const base = t.last,
    epoch = t.epoch
  try {
    text = await clipboard.readText()
  } catch {
    return
  } finally {
    polling = false
  }
  if (!t.enabled || t.epoch !== epoch || t !== tabs.get(active) || t.last !== base || !t.child) return
  if (base === null) {
    t.last = text
    return
  }
  if (text === t.last) return
  t.last = text
  const size = Buffer.byteLength(text)
  if (size > 0 && size <= MAX_TEXT) {
    t.child.postMessage({ kind: 'send', text })
    emit('transfer', active, 0, size)
  } else t.child.postMessage({ kind: 'send', text: '' })
}
async function start(id: string) {
  const t = tabs.get(id)
  if (!t || !win) return
  stop(t)
  let options: Options
  if ('target' in t.source) {
    const pending = (t.pending = new AbortController())
    try {
      if (!ovirt) throw Error('Откройте настройки подключений oVirt.')
      const ticket = await ovirt.ticket(t.source.target, pending.signal)
      if (pending.signal.aborted || !win) return
      t.clipboardAllowed = ticket.clipboardAllowed
      if (!t.clipboardAllowed) t.sync = false
      emit('session-policy', id, t.clipboardAllowed)
      options = ticket.options
    } catch (e) {
      if (!pending.signal.aborted)
        emit(
          'ended',
          id,
          e instanceof Error && !('code' in e) ? e.message : 'Не удалось открыть консоль oVirt.',
        )
      return
    } finally {
      if (t.pending === pending) t.pending = undefined
    }
  } else options = t.source.options
  launchViewer(id, t, options)
}
function launchViewer(id: string, t: Entry, options: Options) {
  if (!win) return
  const child = launch()
  t.child = child
  const { port1, port2 } = new MessageChannelMain()
  child.on('message', (m) => {
    if (child !== t.child) return
    if (m.type === 'file') return fileTransfers.progress(child, m)
    if (m.type === 'agent') {
      t.agent = !!m.connected
      t.fileTransfer = t.agent && m.fileTransfer === true && !options.disableFileTransfer
      if (!t.fileTransfer) fileTransfers.lost(child)
      if (!t.agent) bufferHost?.lost(id)
    }
    if (m.type === 'clipboard' && t.epoch === m.epoch && typeof m.text === 'string') {
      const length = Buffer.byteLength(m.text)
      if (t.direct && directId === id) {
        bufferHost?.receive(id, m.text)
        emit('transfer', id, length, 0)
        return
      }
      if (!t.enabled || id !== active) return
      if (length > 0 && length <= MAX_TEXT && t.last !== m.text) {
        t.last = m.text
        void clipboard
          .writeText(m.text)
          .then(() => emit('transfer', id, length, 0))
          .catch(() => emit('problem', 'Система не разрешила запись в буфер обмена.'))
      }
    }
    if (m.type === 'done') {
      fileTransfers.lost(child)
      bufferHost?.lost(id)
      t.child = undefined
      chat?.targetChanged()
      t.enabled = t.agent = t.fileTransfer = false
      t.last = ''
    }
  })
  child.once('exit', () => {
    if (t.child !== child) return
    fileTransfers.lost(child)
    bufferHost?.lost(id)
    t.child = undefined
    chat?.targetChanged()
    t.enabled = t.agent = t.fileTransfer = false
    t.last = ''
    emit('ended', id, 'Сеанс SPICE завершился неожиданно. Попробуйте подключиться заново.')
  })
  win.webContents.postMessage('channel', id, [port2])
  child.postMessage({ kind: 'start', options }, [port1])
  updateClipboard()
}
function addSession(meta: Omit<Session, 'id'>, source: Entry['source']) {
  if (!win || !ready) return
  if (tabs.size >= 16) throw Error('Закройте одну из открытых вкладок.')
  const id = randomUUID()
  tabs.set(id, {
    source,
    title: meta.title,
    clipboardAllowed: meta.clipboardAllowed,
    sync: false,
    agent: false,
    fileTransfer: false,
    enabled: false,
    direct: false,
    epoch: 0,
    last: '',
  })
  emit('session', { ...meta, id })
}
function openOvirt(target: OvirtTarget, automatic: boolean) {
  const { displayKey, title, server: host } = target
  const meta = { displayKey, title, host, ovirt: true, automatic }
  for (const [id, tab] of tabs) {
    if ('target' in tab.source && tab.source.target.displayKey === displayKey) {
      if (!automatic) emit('session', { ...meta, id, clipboardAllowed: tab.clipboardAllowed })
      return
    }
  }
  addSession({ ...meta, clipboardAllowed: false }, { target })
}
function connections() {
  return (ovirt ??= new OvirtManager(
    new OvirtProfiles(join(app.getPath('userData'), 'ovirt.json'), storage),
    (url, init) => net.fetch(url instanceof URL ? url.href : url, init),
    openOvirt,
  ))
}
async function restoreConnections() {
  try {
    const skipped = await connections().startup()
    if (skipped) emit('problem', skipped)
  } catch {
    emit('problem', 'Не удалось прочитать настройки подключений oVirt.')
  }
}
async function load(path: string) {
  try {
    if (extname(path).toLowerCase() !== '.vv') throw Error('Перетащите файл подключения с расширением .vv.')
    if (tabs.size >= 16) throw Error('Закройте одну из открытых вкладок.')
    const f = await open(path, 'r').catch(() => {
      throw Error('Не удалось прочитать файл .vv.')
    })
    let input: string
    try {
      const meta = await f.stat()
      if (!meta.isFile() || meta.size > MAX_VV) throw Error('Ожидается файл .vv размером до 1 МБ.')
      const bytes = Buffer.alloc(meta.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await f.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw Error('Не удалось прочитать файл .vv целиком.')
        offset += bytesRead
      }
      input = bytes.toString('utf8')
    } finally {
      await f.close()
    }
    const session = parseVV(input)
    if (!win || !ready) return
    const { host, port, tlsPort } = session.options
    addSession(
      {
        title: session.title,
        host,
        displayKey: createHash('sha256')
          .update(JSON.stringify([host, port, tlsPort, session.title]))
          .digest('hex'),
        clipboardAllowed: session.clipboardAllowed,
      },
      { options: session.options },
    )
    if (session.fullscreen && !win.isFullScreen()) toggle()
  } catch (e) {
    emit('problem', e instanceof Error && !('code' in e) ? e.message : 'Не удалось прочитать файл .vv.')
    if (smoke) app.exit(1)
  }
}
let draining = false
async function enqueue(paths: string[]) {
  for (const p of paths) if (!queue.includes(p)) queue.push(p)
  if (!ready || draining) return
  draining = true
  try {
    while (ready && queue.length) await load(queue.shift()!)
  } finally {
    draining = false
  }
}
async function choose() {
  if (!win || picking) return
  picking = true
  try {
    const files = await dialog.showOpenDialog(win, {
      title: 'Открыть подключение SPICE',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Файл подключения SPICE', extensions: ['vv'] }],
    })
    if (!files.canceled) await enqueue(files.filePaths)
  } finally {
    picking = false
  }
}
function toggle() {
  if (win && !switching) {
    switching = true
    win.setFullScreen(!win.isFullScreen())
    setTimeout(() => {
      switching = false
    }, 1800).unref()
  }
}
function menu() {
  const item = (label: string, accelerator: string, key: Action): MenuItemConstructorOptions => ({
    label,
    accelerator: accelerator.replace('Cmd+', 'CmdOrCtrl+'),
    click: () => emit('action', key),
  })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'SpiceBridge512',
        submenu: [
          { label: 'О SpiceBridge512', role: 'about' },
          item('Настройки…', 'Cmd+,', 'settings'),
          { type: 'separator' },
          { label: 'Скрыть', role: 'hide' },
          { label: 'Завершить SpiceBridge512', role: 'quit' },
        ],
      },
      {
        label: 'Файл',
        submenu: [
          item('Подключения…', 'Cmd+Shift+O', 'connections'),
          { label: 'Открыть .vv…', accelerator: 'CmdOrCtrl+O', click: choose },
          item('Снимок экрана…', 'Cmd+Shift+S', 'screenshot'),
          {
            label: 'Закрыть вкладку',
            accelerator: 'CmdOrCtrl+W',
            click: () => (ready ? emit('action', 'close') : win?.close()),
          },
        ],
      },
      {
        label: 'Правка',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'Вид',
        submenu: [
          item('Увеличить', 'Cmd+=', 'zoom-in'),
          item('Уменьшить', 'Cmd+-', 'zoom-out'),
          item('Вписать в окно', 'Cmd+0', 'zoom-fit'),
          { type: 'separator' },
          item('Buffer512 и MCP', 'Cmd+Shift+M', 'mcp'),
          item('Чат Codex', 'Cmd+Shift+J', 'codex'),
          item('Сервер TFTP', 'Cmd+Shift+T', 'tftp'),
          item('Терминал', 'Cmd+Shift+U', 'terminal'),
          item('Буфер обмена', 'Cmd+Shift+C', 'clipboard'),
          { label: 'Полноэкранный режим', accelerator: macOS ? 'Ctrl+Cmd+F' : 'F11', click: toggle },
        ],
      },
      {
        label: 'Окно',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          item('Следующая вкладка', 'Ctrl+Tab', 'next'),
          item('Предыдущая вкладка', 'Ctrl+Shift+Tab', 'prev'),
        ],
      },
    ]),
  )
}
function create() {
  const saved = smoke ? undefined : windowState(app.getPath('userData'), screen)
  let restoring = saved?.fullscreen ?? false
  const w = new BrowserWindow({
    ...(saved?.bounds ?? { width: 1320, height: 840 }),
    ...minimumWindow,
    show: false,
    ...(macOS
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 18, y: 18 } }
      : { autoHideMenuBar: true, icon: join(__dirname, '../assets/icon.png') }),
    backgroundColor: '#0d131b',
    title: 'SpiceBridge512',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      webgl: true,
    },
  })
  win = w
  if (saved) app.once('before-quit', saved.watch(w))
  const wc = w.webContents
  wc.on('did-start-loading', () => {
    serial?.close()
    serial = undefined
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (e) => e.preventDefault())
  wc.session.setPermissionRequestHandler((sender, permission, cb) =>
    cb(sender === wc && permission === 'pointerLock'),
  )
  wc.on('render-process-gone', () => {
    clear()
    if (smoke) app.exit(1)
  })
  wc.on('did-fail-load', () => {
    if (smoke) app.exit(1)
  })
  w.on('enter-full-screen', () => {
    switching = false
    fullscreen = true
    emit('fullscreen', true, restoring)
    restoring = false
  })
  w.on('leave-full-screen', () => {
    switching = false
    fullscreen = false
    emit('fullscreen', false)
  })
  w.on('closed', () => {
    clear()
    win = null
  })
  w.once('ready-to-show', () => {
    if (smoke) return
    w.show()
    if (saved?.maximized && !switching && !fullscreen) w.maximize()
    if (restoring && !fullscreen) toggle()
  })
  void w.loadFile(join(__dirname, 'index.html'), smoke ? { search: 'smoke' } : {})
}
const on = (name: string, fn: (...args: any[]) => void) =>
  ipcMain.on(name, (evt, ...args) => {
    if (evt.sender === win?.webContents && evt.senderFrame === evt.sender.mainFrame) fn(...args)
  })
on('ready', () => {
  const first = !ready
  ready = true
  // A restored macOS Space may have entered full screen before the
  // renderer subscribed, or the renderer may have been reloaded.
  if (fullscreen) emit('fullscreen', true, true)
  if (!smoke) {
    const service = (tftp ??= tftpService())
    void service.request({ action: 'state' }).then((state) => {
      if (tftp === service) emit('tftp-state', state)
    })
  }
  void enqueue([]).then(() => {
    if (!smoke && first && ready) void restoreConnections()
  })
  checkAtStartup?.()
  checkAtStartup = undefined
})
on('open', choose)
on('close-window', () => {
  if (!tabs.size) win?.close()
})
on('send-file', fileTransfers.send)
on('cancel-file', fileTransfers.cancel)
on('drop', (files: string[]) => {
  if (Array.isArray(files)) void enqueue(files.filter((p) => typeof p === 'string').slice(0, 16))
})
on('connect', start)
on('abort', (id: string) => {
  const entry = tabs.get(id)
  if (entry) stop(entry)
})
on('close', (id: string) => {
  const entry = tabs.get(id)
  if (entry) stop(entry)
  tabs.delete(id)
  if (active === id) active = ''
})
on('active', (id: string, value: boolean) => {
  if (!tabs.has(id)) return
  if (value) active = id
  else if (active === id) active = ''
  chat?.targetChanged()
  updateClipboard()
})
on('screen-reply', screens.reply)
on('vm-input-reply', vmInputs.reply)
on('clipboard', (id: string, value: boolean) => {
  const t = tabs.get(id)
  if (t) {
    t.sync = !directId && value === true
    updateClipboard()
  }
})
on('fullscreen', toggle)
ipcMain.handle('serial', (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос к порту.')
  if (!serial) {
    const service = createSerial((message) => {
      if (service === serial) emit('serial-event', message)
    })
    serial = service
  }
  return serial.request(cmd)
})
function tftpService() {
  let lastFiles: TftpState['files'] | undefined
  return createTftp({
    settings: join(app.getPath('userData'), 'tftp.json'),
    listen69: macOS ? (...args) => require(join(__dirname, '../build/tftp-listener.node')).listen(...args) : undefined,
    async choose() {
      if (!win || picking) return
      picking = true
      try {
        const result = await dialog.showOpenDialog(win, {
          title: 'Папка сервера TFTP',
          message: 'Выберите отдельную папку для прошивок. Её файлы будут доступны без пароля.',
          buttonLabel: 'Выбрать папку',
          properties: ['openDirectory', 'createDirectory', 'noResolveAliases'],
        })
        if (!result.canceled) return result.filePaths[0]
      } finally {
        picking = false
      }
    },
    async reveal(folder) {
      if (extname(folder).toLowerCase() === '.app') return shell.showItemInFolder(folder)
      if (await shell.openPath(folder)) throw Error('Не удалось открыть папку.')
    },
    emit({ files, ...update }) {
      emit('tftp-state', lastFiles === files ? update : { ...update, files })
      lastFiles = files
    },
  })
}
ipcMain.handle('tftp', (event, cmd) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame ||
    !cmd || typeof cmd.action !== 'string')
    throw Error('Недоступный запрос TFTP.')
  return (tftp ??= tftpService()).request(cmd)
})
ipcMain.handle('ovirt', async (event, request) => {
  if (!win || !ready || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос oVirt.')
  try {
    return await connections().request(request)
  } catch {
    return { profiles: [], signedIn: [], error: 'Не удалось прочитать настройки подключений oVirt.' }
  }
})
on('chat-discard-file', (id) => chat?.discardFile(id))
ipcMain.handle('chat-prepare-file', async (event, name, data) => {
  if (!chat || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    return { error: 'Чат недоступен.' }
  try {
    return { file: await chat.prepareFile(name, data) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Не удалось прочитать файл.' }
  }
})
ipcMain.handle('codex', (event, request) => {
  if (
    !chat ||
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    typeof request?.action !== 'string'
  )
    throw Error('Некорректный запрос Codex.')
  return chat.request(request)
})
ipcMain.handle('app-update', (event, action) => {
  if (
    !appUpdater ||
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    !['state', 'check', 'install', 'dismiss'].includes(action)
  )
    throw Error('Некорректный запрос обновления.')
  return appUpdater.request(action)
})
ipcMain.handle('buffer', (event, request) => {
  if (
    !bufferHost ||
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    !request ||
    typeof request.action !== 'string'
  )
    throw Error('Некорректный запрос.')
  return bufferHost.request(request)
})
ipcMain.handle('screenshot', async (evt, bytes: ArrayBuffer) => {
  if (
    !win ||
    evt.sender !== win.webContents ||
    !(bytes instanceof ArrayBuffer) ||
    bytes.byteLength > 128 * 1024 * 1024
  )
    return false
  const png = Buffer.from(bytes)
  if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false
  const { filePath, canceled } = await dialog.showSaveDialog(win, {
    defaultPath: 'SpiceBridge512-' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.png',
    filters: [{ name: 'Изображение PNG', extensions: ['png'] }],
  })
  if (!filePath || canceled) return false
  try {
    await writeFile(filePath, png)
    return true
  } catch {
    emit('problem', 'Не удалось сохранить снимок.')
    return false
  }
})
let smokeReady = false
function verify() {
  const probe = launch()
  let native = false,
    ui = false,
    frame = !smokeSession
  function check() {
    if (ui && frame && native && smokeReady) {
      console.log('SpiceBridge512 ready: renderer and SPICE' + (smokeSession ? ' + remote frame' : ''))
      probe.kill()
      app.exit(0)
    }
  }
  on('ready', () => {
    smokeReady = true
    check()
  })
  probe.on('message', (m) => {
    native = !!m.ok
    check()
  })
  probe.postMessage({ kind: 'probe' })
  on('smoke', (phase: string) => {
    console.log('smoke:', phase)
    if (phase === 'WebGL2' || phase === 'Canvas2D') ui = true
    if (phase.startsWith('frame:')) frame = true
    if (phase === 'failed') app.exit(1)
    check()
  })
  setTimeout(() => {
    console.error('Smoke test timed out', { ui, frame, native })
    app.exit(1)
  }, 60000).unref()
}
app.setName('SpiceBridge512')
if (rpc || smoke) {
  // A Codex stdio process must never acquire the GUI's Chromium profile locks.
  const sandbox = mkdtempSync(join(app.getPath('temp'), 'spicebridge-run-'))
  if (smoke) app.setPath('userData', sandbox)
  app.setPath('sessionData', sandbox)
  app.once('quit', () => {
    try {
      rmSync(sandbox, { recursive: true, force: true })
    } catch {}
  })
}
if (rpc) {
  app.disableHardwareAcceleration()
  app.dock?.hide()
  app
    .whenReady()
    .then(async () => {
      app.exit(await serveStdio(app.getPath('userData'), app.getVersion(), process.argv))
    })
    .catch(() => app.exit(1))
} else if (!smoke && !app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on('open-file', (event, path) => {
    event.preventDefault()
    void enqueue([path])
    if (win) {
      win.show()
      win.focus()
    }
  })
  app.on('second-instance', (_, args) => {
    win?.show()
    win?.focus()
    void enqueue(fromArgs(args))
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', clear)
  app.whenReady().then(() => {
    if (!app.isPackaged) app.dock?.setIcon(nativeImage.createFromPath(join(__dirname, '../assets/icon.png')))
    menu()
    setupBuffer()
    setupChat()
    if (smoke) verify()
    create()
    setInterval(poll, 350).unref()
  })
}
