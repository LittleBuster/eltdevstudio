import { randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import type { TftpAddress, TftpCommand, TftpOperation, TftpState } from '../tftp-api.ts'
import { openFolder, type TftpFolder } from './files.ts'
import { listenTftp, type Listen69, type TftpRequest, type TftpTransfer } from './server.ts'

type Options = {
  settings: string
  listen69?: Listen69
  choose(): Promise<string | undefined>
  reveal(folder: string): Promise<void>
  emit(state: TftpState): void
}

function interfaces(): TftpAddress[] {
  const local = { address: '127.0.0.1', device: process.platform === 'darwin' ? 'Этот Mac' : 'Этот ПК' }
  const available: TftpAddress[] = []
  try {
    for (const [device, entries] of Object.entries(networkInterfaces())) {
      for (const { family, internal, address } of entries ?? []) {
        if (family !== 'IPv4' || internal || address === '0.0.0.0') continue
        if (!available.some((item) => item.address === address)) available.push({ device, address })
      }
    }
  } catch {
    // Loopback remains usable during network changes.
  }
  const rank = ({ device }: TftpAddress) => (/^en\d+$/.test(device) ? 0 : 1)
  return [...available.sort((a, b) => rank(a) - rank(b)), local]
}

const validPort = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535
function describe(error: unknown) {
  // Only protocol errors carry messages intended for the UI and the remote peer.
  return error instanceof Error && 'code' in error && typeof error.code === 'number'
    ? error.message
    : 'Не удалось прочитать папку. Проверьте права доступа или выберите другую папку.'
}

export function createTftp({ settings, choose, reveal, emit, listen69 }: Options) {
  let addresses = interfaces()
  let address = addresses[0].address
  let port = 69
  let allowWrite = false
  let path = ''
  let folder: TftpFolder | undefined
  let listing: Pick<TftpState, 'files' | 'truncated'> = { files: [], truncated: false }
  let server: Awaited<ReturnType<typeof listenTftp>> | undefined
  let watcher: FSWatcher | undefined
  let scheduled: NodeJS.Timeout | undefined
  let refreshTimer: NodeJS.Timeout | undefined
  let closed = false
  let error: string | undefined
  const active = new Map<string, { op: TftpOperation; cancel: AbortController }>()
  let history: TftpOperation[] = []
  const snapshot = (): TftpState => ({
    running: !!server,
    addresses,
    address,
    port,
    allowWrite,
    folder: path,
    ...listing,
    error,
    operations: [...Array.from(active.values(), ({ op }) => ({ ...op })), ...history],
  })

  function publish() {
    clearTimeout(scheduled)
    scheduled = undefined
    if (!closed) emit(snapshot())
  }
  // Neither a data block nor a rejected request should trigger a full UI redraw.
  function changed() {
    if (!closed && !scheduled) scheduled = setTimeout(publish, 120)
  }
  function stop(message?: string) {
    for (const { cancel } of active.values()) cancel.abort()
    server?.close()
    server = undefined
    error = message
    if (message) publish()
  }
  function updateAddresses() {
    const next = interfaces()
    if (JSON.stringify(next) === JSON.stringify(addresses)) return
    addresses = next
    if (!addresses.some((item) => item.address === address)) {
      address = addresses[0].address
      if (server) return stop('IP-адрес компьютера изменился. Проверьте адрес и запустите сервер снова.')
    }
    publish()
  }
  const networkTimer = setInterval(updateAddresses, 4000).unref()

  let scan = 0
  async function refresh() {
    if (!path || closed) return
    const id = ++scan
    try {
      const current = folder ?? (await openFolder(path))
      const next = await current.list()
      if (closed || scan !== id) return
      folder = current
      listing = next
      if (!watcher) {
        try {
          watcher = watch(path, { persistent: false }, scheduleRefresh)
          watcher.on('error', () => {
            watcher?.close()
            watcher = undefined
            scheduleRefresh()
          })
        } catch {
          // Manual refresh also works for volumes without filesystem notifications.
        }
      }
    } catch (e) {
      if (closed || scan !== id) return
      listing = { files: [], truncated: false }
      stop(describe(e))
    }
  }
  function scheduleRefresh() {
    if (!closed && !refreshTimer) {
      refreshTimer = setTimeout(async () => {
        refreshTimer = undefined
        await refresh()
        publish()
      }, 250)
    }
  }
  async function remember() {
    const temp = settings + '.tmp-' + randomUUID()
    try {
      const device = addresses.find((item) => item.address === address)?.device
      const config = {
        folder: path,
        identity: folder?.identity,
        address,
        device,
        port,
        allowWrite,
        running: !!server,
      }
      await writeFile(temp, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
      await rename(temp, settings)
    } catch {
      error = 'Не удалось сохранить настройки TFTP.'
    }
  }
  async function restore() {
    let saved
    try {
      saved = JSON.parse(await readFile(settings, 'utf8'))
    } catch {
      return
    }
    if (!saved || typeof saved.folder !== 'string' || !validPort(saved.port)) return
    const endpoint = addresses.find((item) => item.address === saved.address && item.device === saved.device)
    if (endpoint) address = endpoint.address
    port = saved.port
    allowWrite = saved.allowWrite === true
    path = saved.folder
    await refresh()
    if (!saved.running || closed || error) return
    if (!endpoint) error = 'Прежний IP-адрес компьютера недоступен. Выберите адрес и запустите TFTP заново.'
    else if (!folder || folder.identity !== saved.identity)
      error = 'Папка TFTP изменилась. Проверьте её перед запуском сервера.'
    else if (saved.running === true) await start()
  }
  async function start() {
    try {
      const listener = await listenTftp({
        address,
        port,
        open,
        listen69,
        onError: (message) => stop(message),
      })
      if (closed) return listener.close()
      server = listener
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      error =
        code === 'EADDRINUSE'
          ? 'Порт занят. Закройте другой сервер или выберите свободный UDP-порт.'
          : code === 'EACCES' || code === 'EPERM'
            ? 'macOS не разрешила открыть порт. Попробуйте UDP-порт 1069.'
            : 'Не удалось запустить TFTP. Проверьте адрес и UDP-порт.'
    }
  }

  async function open(req: TftpRequest): Promise<TftpTransfer> {
    if (closed || !server || !folder) throw Error('Сервер остановлен')
    const cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, req.signal])
    const op: TftpOperation = {
      id: randomUUID(),
      start: Date.now(),
      name: req.name,
      peer: req.peer,
      status: 'active',
      direction: req.direction,
      total: req.size,
      bytes: 0,
    }
    active.set(op.id, { op, cancel })
    changed()
    function complete(status: TftpOperation['status'], message = op.message) {
      if (!active.delete(op.id)) return
      history.unshift({ ...op, status, message, end: Date.now() })
      if (history.length > 100) history.pop()
      changed()
    }
    try {
      const file = await folder.open({ ...req, signal }, allowWrite)
      if (req.direction === 'read') op.total = file.size
      if (signal.aborted) {
        await file.discard()
        signal.throwIfAborted()
      }
      return {
        signal: cancel.signal,
        size: op.total,
        read: file.read,
        write: file.write,
        download(port, blockSize, windowSize, direct, blockReason) {
          op.download = { start: Date.now(), blockSize, windowSize, blockReason }
          if (direct) {
            const window = windowSize > 1 ? ' · окно ' + windowSize : ''
            op.message = 'Режим совместимости · UDP ' + port + ' · ' + blockSize + ' Б' + window
          }
          changed()
        },
        progress(bytes) {
          op.bytes = bytes
          changed()
        },
        async finish() {
          await file.finish()
          complete('done')
          if (op.direction === 'write') scheduleRefresh()
        },
        fail(message) {
          complete(cancel.signal.aborted ? 'cancelled' : 'error', message)
          void file.discard().catch(() => {})
        },
      }
    } catch (e) {
      complete(cancel.signal.aborted ? 'cancelled' : 'error', describe(e))
      throw e
    }
  }
  async function request(cmd: TftpCommand): Promise<TftpState> {
    if (closed) return snapshot()
    if (cmd.action === 'state') return snapshot()
    error = undefined
    switch (cmd.action) {
      case 'choose': {
        if (server) break
        const selected = await choose()
        if (!selected || closed) break
        const next = await openFolder(selected)
        watcher?.close()
        watcher = undefined
        folder = next
        path = next.path
        await refresh()
        if (!error) await remember()
        break
      }
      case 'refresh':
        updateAddresses()
        await refresh()
        break
      case 'start': {
        if (server) break
        updateAddresses()
        if (!path) error = 'Сначала выберите папку для TFTP.'
        else if (!validPort(cmd.port)) error = 'Укажите UDP-порт от 1 до 65535.'
        else if (!addresses.some((item) => item.address === cmd.address))
          error = 'Выбранный IP-адрес недоступен. Проверьте подключение к сети.'
        if (error) break
        await refresh()
        if (!folder || closed || error) break
        address = cmd.address
        port = cmd.port
        allowWrite = cmd.allowWrite === true
        await start()
        if (server) await remember()
        break
      }
      case 'stop':
        stop()
        await remember()
        break
      case 'cancel':
        active.get(cmd.id)?.cancel.abort()
        break
      case 'clear':
        history = []
        break
      case 'reveal':
        await refresh()
        if (!error && path && !closed) await reveal(path)
        break
      default:
        error = 'Неизвестная команда TFTP.'
    }
    return snapshot()
  }
  // Serialize configuration changes, including native folder dialogs and async bind().
  let pending = restore()
  return {
    get busy() {
      return active.size > 0
    },
    // Local imports share the exact same folder identity and in-flight names
    // as TFTP, independently of whether remote clients may upload files.
    folder: () => folder,
    refreshFiles: scheduleRefresh,
    request(cmd: TftpCommand) {
      const result = pending
        .then(() => request(cmd))
        .catch((reason) => {
          error = describe(reason)
          return snapshot()
        })
      pending = result.then(() => {})
      return result
    },
    close() {
      closed = true
      clearInterval(networkTimer)
      clearTimeout(scheduled)
      clearTimeout(refreshTimer)
      watcher?.close()
      stop()
    },
  }
}
