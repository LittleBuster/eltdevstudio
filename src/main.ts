import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  Notification,
  clipboard,
  utilityProcess,
  net,
  safeStorage,
  screen,
  shell,
} from 'electron'
import type { UtilityProcess, MenuItemConstructorOptions } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { createHost } from './buffer/host.ts'
import { createFileTransfers } from './vm/file-transfer.ts'
import { createTftp } from './tftp/service.ts'
import { createValidator } from './validator/service.ts'
import { createMail } from './mail/service.ts'
import type { Viewport } from './elphgram/api.ts'
import { createElphgram } from './elphgram/service.ts'
import { createNotes } from './notes/service.ts'
import { createInbox } from './mail/inbox.ts'
import { desktopAlerts, inboxAlerts } from './app/notifications.ts'
import { createSerial } from './serial/service.ts'
import type { TftpState } from './tftp/api.ts'
import { createChat } from './codex/chat.ts'
import { createErrorJournal } from './diagnostics/journal.ts'
import { createScreenRequests, createVmInputRequests } from './codex/screen.ts'
import { chatLibraries } from './codex/libraries.ts'
import { startServer, profile, probe } from './codex/server.ts'
import { createRuntime } from './codex/runtime.ts'
import { createAppUpdater } from './app/app-update.ts'
import { legacyName, profileDirectory } from './app/app-profile.ts'
import { listen } from './buffer/transport.ts'
import { serveStdio } from './buffer/stdio.ts'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import { join, extname, isAbsolute, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { MAX_VV, parseVV, type Options, type Session } from './vm/vv.ts'
import { OvirtManager, type OvirtTarget } from './ovirt/manager.ts'
import { OvirtProfiles } from './ovirt/profiles.ts'
import { minimumWindow, windowState } from './app/window-state.ts'
import { createSplash } from './app/splash.ts'
import { startupProgress, type StartupResult } from './app/startup.ts'
import type { Action } from './shared/ipc.ts'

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
let validator: ReturnType<typeof createValidator> | undefined
let mail: ReturnType<typeof createMail> | undefined
let notes: ReturnType<typeof createNotes> | undefined
let elphgram: ReturnType<typeof createElphgram> | undefined
let pendingNote = false
let inbox: ReturnType<typeof createInbox> | undefined
let serial: ReturnType<typeof createSerial> | undefined
let bufferHost: ReturnType<typeof createHost> | undefined
let chat: ReturnType<typeof createChat> | undefined
let codexRuntime: ReturnType<typeof createRuntime> | undefined
let appUpdater: ReturnType<typeof createAppUpdater> | undefined
let quitting = false
let splash: ReturnType<typeof createSplash> | undefined
const startup = startupProgress(view => splash?.render(view))
const terminalRestore = Promise.withResolvers<StartupResult>()
let prepareCodex: Promise<void>
let pendingFullscreen = false
const startupProblems: string[] = []
function startupProblem(message: string) {
  if (splash) startupProblems.push(message)
  else emit('problem', message)
}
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
    notify: state => {
      if (splash) startup.update('runtime', state)
      chat?.publish()
    },
  })
  codexRuntime = runtime
  const init = runtime.init()
  // An early 'start' from a restored sidebar must use the same verified
  // binary as the background launch, including a just-installed update.
  prepareCodex = smoke ? init : init.then(async () => {
    startup.status('local', runtime.state().version ? 'done' : 'warning')
    await startup.run('runtime', async () => {
      await runtime.check()
      return runtime.state().phase === 'error' ? 'warning' : 'done'
    })
  }).catch(() => {
    startup.status('local', 'warning')
    startup.status('runtime', 'warning')
  })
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
        message: 'Для новой библиотеки будет создана папка «Eltex Developer Studio Chats». Можно выбрать и прежнюю «SpiceBridge512 Chats». Выбирайте только свои папки.',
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
    logError: errorJournal.record,
    libraries,
    version,
    async launch(cb, selection) {
      await prepareCodex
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
    projectLink: bufferHost?.projectLink,
    invitation: () => bufferHost?.invitation,
    screenSession,
    requestScreen: screens.request,
    requestInput: vmInputs.request,
  }))
  app.once('will-quit', () => {
    appChat.close()
    runtime.close()
  })
}

function setupUpdater() {
  const updater = (appUpdater = createAppUpdater({
    version: app.getVersion(),
    appPath: macOS && app.isPackaged ? resolve(process.execPath, '../../..') : '',
    notify: state => {
      if (splash) startup.update('app', state)
      else emit('app-update-state', state)
    },
    canInstall: () =>
      !chat?.busy &&
      !pendingNote &&
      !tftp?.busy &&
      !fileTransfers.busy &&
      !bufferHost?.busy &&
      !['downloading', 'verifying', 'installing'].includes(codexRuntime?.state().phase ?? ''),
    quit: () => {
      quitting = true
      app.quit()
    },
  }))
  app.once('will-quit', updater.close)
}
function setupBuffer() {
  const root = app.getPath('userData')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const host = (bufferHost = createHost({
    root,
    logError: errorJournal.record,
    automatic: {},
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
    releases: () => shell.openExternal('https://github.com/LittleBuster/eltdevstudio/releases'),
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
  app.once('will-quit', () => {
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
    serviceName: 'Eltex Developer Studio · SPICE',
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
  elphgram?.close()
  elphgram = undefined
  pendingNote = false
  notes = undefined
  inbox?.close()
  inbox = undefined
  mail?.close()
  mail = undefined
  validator?.close()
  validator = undefined
  serial?.close()
  serial = undefined
  tftp?.close()
  tftp = undefined
  ovirt?.close()
  ovirt = undefined
  for (const [id, entry] of tabs) {
    stop(entry)
    bufferHost?.forget(id)
  }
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
function autoBuffer() {
  const tab = tabs.get(active)
  if (!directId && tab?.child && tab.agent && tab.clipboardAllowed && !tab.sync)
    bufferHost?.available(active)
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
      else autoBuffer()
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
      autoBuffer()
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
    autoBuffer()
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
  startup.add(id)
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
async function restoreConnections(): Promise<StartupResult> {
  try {
    const manager = connections()
    const skipped = await manager.startup()
    if (skipped) {
      startupProblem(skipped)
      return 'warning'
    }
    return (await manager.request({ type: 'state' })).signedIn.length ? 'done' : 'skipped'
  } catch {
    startupProblem('Не удалось прочитать настройки подключений oVirt.')
    return 'warning'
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
    if (session.fullscreen && !win.isFullScreen()) {
      if (splash) pendingFullscreen = true
      else toggle()
    }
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
  if (splash) return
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
        label: 'Eltex Developer Studio',
        submenu: [
          { label: 'О Eltex Developer Studio', role: 'about' },
          item('Настройки…', 'Cmd+,', 'settings'),
          { type: 'separator' },
          { label: 'Скрыть', role: 'hide' },
          { label: 'Завершить Eltex Developer Studio', role: 'quit' },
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
          item('Валидатор', 'Cmd+Shift+L', 'validator'),
          item('Терминал', 'Cmd+Shift+U', 'terminal'),
          item('Почта', 'Cmd+Shift+E', 'mail'),
          item('Elphgram', 'Cmd+Shift+G', 'elphgram'),
          item('Заметки', 'Cmd+Shift+N', 'notes'),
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
function create(saved: ReturnType<typeof windowState> | undefined) {
  let restoring = saved?.fullscreen ?? false
  const w = new BrowserWindow({
    ...(saved?.bounds ?? { width: 1320, height: 840 }),
    ...minimumWindow,
    show: false,
    ...(macOS
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 18, y: 18 } }
      : { autoHideMenuBar: true, icon: join(__dirname, '../assets/icon.png') }),
    backgroundColor: '#0d131b',
    title: 'Eltex Developer Studio',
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
  // The visible SPICE surface needs requestAnimationFrame while the main
  // window is still behind the splash. Restore normal throttling on reveal.
  if (splash) wc.setBackgroundThrottling(false)
  wc.on('did-start-loading', () => {
    elphgram?.close()
    elphgram = undefined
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
    else if (splash) w.close()
  })
  wc.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (!isMainFrame) return
    if (smoke) app.exit(1)
    else if (splash) w.close()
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
    dismissSplash()
    clear()
    win = null
  })
  w.once('ready-to-show', async () => {
    if (smoke) return
    if (splash) {
      await splash.reveal
      if (w.isDestroyed() || !splash) return
      dismissSplash()
      wc.setBackgroundThrottling(true)
      // Hand off any update still in progress (e.g. user chose Open now).
      if (macOS) void appUpdater?.request('state').then(state => emit('app-update-state', state))
      if (startupProblems.length) emit('problem', startupProblems.splice(0).join(' · '))
      restoring ||= pendingFullscreen
    }
    w.show()
    if (saved?.maximized && !switching && !fullscreen) w.maximize()
    if (restoring && !fullscreen) toggle()
  })
  void w.loadFile(join(__dirname, 'index.html'), smoke ? { search: 'smoke' } : {}).catch(() => {
    if (!w.isDestroyed()) w.close()
  })
}
function dismissSplash() {
  const current = splash
  splash = undefined
  startup.release()
  current?.dispose()
}

async function restoreTftp(): Promise<StartupResult> {
  const service = (tftp ??= tftpService())
  // The service serializes this request behind restoring the saved folder
  // and binding the socket, including any errors from the OS.
  const state = await service.request({ action: 'state' })
  if (tftp !== service || !ready) return 'skipped'
  emit('tftp-state', state)
  // Monitoring uses the restored folder even with the UDP listener stopped.
  // Start it without waiting for the user to open the tab or delaying the splash.
  const client = validatorService(service)
  void client.request({ action: 'state' }).then(view => {
    if (client === validator) emit('validator-state', view)
  }).catch(() => {
    if (client === validator) startupProblem('Не удалось восстановить состояние Валидатора.')
  })
  if (state.error) {
    startupProblem('TFTP · ' + state.error)
    return 'warning'
  }
  return state.running ? 'done' : 'skipped'
}

async function restoreBuffer(): Promise<StartupResult> {
  // Discovery starts on the agent event, even before the first frame. Limit only
  // the splash wait. A late agent or a guest started later is still picked up.
  const deadline = Date.now() + 2200
  autoBuffer()
  while (splash && bufferHost) {
    const tab = tabs.get(directId || active)
    if (!tab?.child || !tab.clipboardAllowed || tab.sync) break
    if (bufferHost.auto === 'connected') return 'done'
    if (bufferHost.auto === 'manual' || Date.now() >= deadline) break
    await delay(50)
  }
  return 'skipped'
}

async function checkStudioUpdate(): Promise<StartupResult> {
  const updater = appUpdater
  if (!macOS || !updater) return 'skipped'
  const state = await updater.request('check')
  if (state.phase === 'error') return 'warning'
  if (state.phase !== 'available' || !state.latest || !splash) return 'done'

  startup.offer(state.latest)
  const action = await splash.confirm()
  startup.offer()
  if (!action) return 'done'
  const result = await updater.request(action)
  if (result.phase === 'error') {
    startupProblem(result.message || 'Не удалось установить обновление приложения.')
    return 'warning'
  }
  return 'done'
}

async function startServices() {
  startup.status('ui', 'done')
  await Promise.all([
    startup.run('tftp', restoreTftp),
    // Port settings live in the renderer. Limit the splash wait, not the
    // driver's open operation, so a slow adapter can still come online.
    startup.run('terminal', () => Promise.race([
      terminalRestore.promise,
      delay(5000, 'warning' as const, { ref: false }),
    ])),
    startup.run('elphgram', async () => elphgram ? elphgram.warmup() : 'skipped'),
    startup.run('ovirt', async () => {
      // A file opened from Finder takes precedence over automatic tabs.
      await enqueue([])
      if (!ready) return 'skipped'
      return restoreConnections()
    }).then(() => startup.waitForFrames()).then(() => startup.run('buffer', restoreBuffer)),
    prepareCodex.then(() => startup.run('chat', async () => {
      const state = await chat?.warmup()
      return state === 'ready' ? 'done' : state === 'signedOut' ? 'skipped' : 'warning'
    })),
  ])
}

const on = <Args extends unknown[]>(name: string, fn: (...args: Args) => void) =>
  ipcMain.on(name, (evt, ...args: Args) => {
    if (evt.sender === win?.webContents && evt.senderFrame === evt.sender.mainFrame) fn(...args)
  })
on('ready', () => {
  const first = !ready
  ready = true
  // A restored macOS Space may have entered full screen before the
  // renderer subscribed, or the renderer may have been reloaded.
  if (fullscreen) emit('fullscreen', true, true)
  if (win && !smoke) {
    elphgram ??= createElphgram(win, join(app.getPath('userData'), 'elphgram.json'),
      event => emit('elphgram-event', event))
  }
  if (!smoke && first) {
    inboxService()
    void startServices().finally(() => splash?.complete())
  } else {
    if (!smoke) void restoreTftp()
    void enqueue([])
  }
})
on('terminal-restored', (result: StartupResult) => {
  terminalRestore.resolve(result === 'done' || result === 'skipped' ? result : 'warning')
})
on('first-frame', (id: string, success: boolean) => {
  if (tabs.has(id)) startup.frame(id, success === true)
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
  startup.frame(id, false)
  const entry = tabs.get(id)
  if (entry) stop(entry)
})
on('close', (id: string) => {
  startup.frame(id, false)
  const entry = tabs.get(id)
  if (entry) stop(entry)
  tabs.delete(id)
  bufferHost?.forget(id)
  if (active === id) active = ''
  autoBuffer()
})
on('active', (id: string, value: boolean) => {
  if (!tabs.has(id)) return
  if (value) active = id
  else if (active === id) active = ''
  chat?.targetChanged()
  updateClipboard()
  autoBuffer()
})
on('screen-reply', screens.reply)
on('vm-input-reply', vmInputs.reply)
on('clipboard', (id: string, value: boolean) => {
  const t = tabs.get(id)
  if (t) {
    t.sync = !directId && value === true
    updateClipboard()
    autoBuffer()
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
const alertsUnavailable = 'Системные уведомления недоступны на этом устройстве.'
function alertFailed() {
  emit('problem', 'Не удалось показать уведомление. Проверьте разрешение в настройках системы.')
}
function inboxService() {
  return inbox ??= createInbox({
    settings: join(app.getPath('userData'), 'inbox.json'),
    storage,
    async chooseSave(name) {
      if (!win || picking) return
      picking = true
      try {
        const result = await dialog.showSaveDialog(win, {
          title: 'Сохранить вложение',
          defaultPath: join(app.getPath('downloads'), name),
          buttonLabel: 'Сохранить',
          properties: ['createDirectory', 'showOverwriteConfirmation'],
        })
        if (!result.canceled) return result.filePath
      } finally {
        picking = false
      }
    },
    async preview(path, name) {
      if (!win || win.isDestroyed()) throw Error()
      if (macOS) win.previewFile(path, name)
      else if (await shell.openPath(path)) throw Error()
    },
    updated: state => emit('inbox-update', state),
    ...inboxAlerts(Notification, (id, uid) => {
      if (!ready || !win || win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      emit('inbox-open', id, uid)
    }, alertFailed),
  })
}
ipcMain.handle('inbox', async (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос входящей почты.')
  const service = inboxService()
  if (cmd?.action === 'folder' && cmd.notify === true && !Notification.isSupported())
    return { ...await service.request({ action: 'state' }), error: alertsUnavailable }
  return service.request(cmd)
})
on('note-pending', (pending) => { pendingNote = pending === true })
on('elphgram-viewport', (rect: Viewport | null) => elphgram?.viewport(rect))
ipcMain.handle('elphgram', (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || !elphgram)
    return 'Elphgram недоступен.'
  return elphgram.request(cmd)
})
ipcMain.handle('notes', async (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос заметок.')
  notes ??= createNotes({
    settings: join(app.getPath('userData'), 'notes.json'),
    trash: path => shell.trashItem(path),
    async choose(current) {
      if (!win || picking) return
      picking = true
      try {
        const result = await dialog.showOpenDialog(win, {
          title: 'Папка с заметками',
          buttonLabel: 'Выбрать папку',
          defaultPath: current,
          properties: ['openDirectory', 'createDirectory'],
        })
        if (!result.canceled) return result.filePaths[0]
      } finally {
        picking = false
      }
    },
  })
  try {
    return await notes.request(cmd)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Не удалось выполнить операцию с заметками.' }
  }
})
ipcMain.handle('mail', (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос почты.')
  mail ??= createMail({
    settings: join(app.getPath('userData'), 'mail.json'),
    storage,
    async pick() {
      if (!win || picking) return []
      picking = true
      try {
        const result = await dialog.showOpenDialog(win, {
          title: 'Вложения к письму',
          buttonLabel: 'Прикрепить',
          properties: ['openFile', 'multiSelections'],
        })
        return result.canceled ? [] : result.filePaths
      } finally {
        picking = false
      }
    },
  })
  return mail.request(cmd)
})
function validatorService(service: ReturnType<typeof createTftp>) {
  if (!validator) {
    const alerts = desktopAlerts(Notification, alertFailed)
    validator = createValidator({
      settings: join(app.getPath('userData'), 'validator.json'),
      storage,
      notify(name, folder) {
        alerts.show('validator', 'Валидатор · Файл загружен в TFTP', name,
          () => shell.showItemInFolder(join(folder, name)))
      },
      dismiss: alerts.dismiss,
      async chooseSave(name) {
        if (!win || picking) return
        picking = true
        try {
          const result = await dialog.showSaveDialog(win, {
            title: 'Сохранить прошивку',
            defaultPath: name,
            buttonLabel: 'Сохранить',
            properties: ['createDirectory', 'showOverwriteConfirmation'],
          })
          if (!result.canceled) return result.filePath
        } finally {
          picking = false
        }
      },
      folder: service.folder,
      refresh: service.refreshFiles,
      emit: (state) => emit('validator-state', state),
    })
  }
  return validator
}
ipcMain.handle('validator', async (event, cmd) => {
  if (!ready || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Недоступный запрос валидатора.')
  const service = (tftp ??= tftpService())
  if (!validator) await service.request({ action: 'state' })
  if (tftp !== service || !ready) throw Error('Окно закрыто.')
  const client = validatorService(service)
  if (cmd?.action === 'notifications' && cmd.enabled === true && !Notification.isSupported())
    return { ...await client.request({ action: 'state' }), error: alertsUnavailable }
  return client.request(cmd)
})
ipcMain.handle('tftp', async (event, cmd) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame ||
    !cmd || typeof cmd.action !== 'string')
    throw Error('Недоступный запрос TFTP.')
  const result = await (tftp ??= tftpService()).request(cmd)
  validator?.folderChanged()
  return result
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
on('chat-discard-file', (id: string) => chat?.discardFile(id))
ipcMain.handle('chat-prepare-file', async (event, name, data) => {
  if (!chat || !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    return { error: 'Чат недоступен.' }
  try {
    return { file: await chat.prepareFile(name, data) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Не удалось прочитать файл.' }
  }
})
ipcMain.handle('error-log', (event, action) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)
    throw Error('Журнал ошибок недоступен.')
  if (action === 'read') return errorJournal.read()
  if (action === 'folder') return errorJournal.openFolder()
  throw Error('Неизвестная команда журнала ошибок.')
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
    defaultPath: 'eltex-developer-studio-' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.png',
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
      console.log('Eltex Developer Studio ready: renderer and SPICE' + (smokeSession ? ' + remote frame' : ''))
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
const productName = 'Eltex Developer Studio'
if (windows && !rpc) app.setAppUserModelId('io.github.littlebuster.spicebridge512')
const appData = app.getPath('appData')
const defaultProfile = join(appData, productName)
if (!smoke && !app.commandLine.hasSwitch('user-data-dir') && app.getPath('userData') === defaultProfile) {
  const directory = profileDirectory(appData, productName)
  if (directory !== defaultProfile) {
    // Electron selects the OS credential service before ready. Keep the
    // existing service name during initialization, then use the new UI name.
    app.setName(legacyName)
    app.setPath('userData', directory)
    if (!rpc) app.setPath('sessionData', directory)
  }
}
app.whenReady().then(() => app.setName(productName))
if (rpc || smoke) {
  // A Codex stdio process must never acquire the GUI's Chromium profile locks.
  const sandbox = mkdtempSync(join(app.getPath('temp'), 'spicebridge-run-'))
  if (smoke) {
    app.setPath('userData', sandbox)
    // The WebGL probe exits immediately. A deferred shader cache write can
    // otherwise race removal of the throwaway profile on quit.
    app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
  }
  app.setPath('sessionData', sandbox)
  app.once('quit', () => {
    try {
      rmSync(sandbox, { recursive: true, force: true })
    } catch {}
  })
}
const errorJournal = createErrorJournal(app.getPath('userData'), (directory) => shell.openPath(directory))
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
    if (splash) splash.focus()
    else if (win) {
      win.show()
      win.focus()
    }
  })
  app.on('second-instance', (_, args) => {
    if (splash) splash.focus()
    else {
      win?.show()
      win?.focus()
    }
    void enqueue(fromArgs(args))
  })
  app.on('window-all-closed', () => app.quit())
  // A note may still be saving when the user quits. Keep IPC and the other
  // services alive until the window accepts the close.
  app.on('will-quit', () => {
    quitting = true
    dismissSplash()
    clear()
  })
  app.whenReady().then(async () => {
    // Standalone Electron scripts can embed the viewer without a launcher.
    const standalone = app.isPackaged || app.getAppPath() === resolve(__dirname, '..')
    const saved = smoke ? undefined : windowState(app.getPath('userData'), screen)
    if (saved && (standalone || process.argv.includes('--splash'))) {
      splash = createSplash(screen.getDisplayMatching(saved.bounds))
    }
    // The packaged app inherits its macOS icon from the bundle. Only Electron in
    // development needs a Dock override, with the same insets as the ICNS.
    if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '../build/dock.png'))
    menu()
    setupUpdater()
    if (!smoke) {
      // The renderer itself restores serial ports and starts other clients.
      // Keep even the hidden workspace uncreated until the update decision.
      const check = startup.run('app', checkStudioUpdate)
      await (splash ? Promise.race([check, splash.reveal]) : check)
      if (quitting) return
      splash?.startWorkspace()
      startup.status('ui', 'running')
      startup.status('local', 'running')
    }
    setupBuffer()
    setupChat()
    if (smoke) verify()
    create(saved)
    setInterval(poll, 350).unref()
  })
}
