import { lstat, readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { autoDetect } from '@serialport/bindings-cpp'
import { SerialPortStream } from '@serialport/stream'
import {
  maxSerialPorts, serialDeviceKey, serialIdentity,
  type SerialCommand, type SerialDevice, type SerialEvent, type SerialOptions, type SerialResult,
} from './api.ts'

const binding = autoDetect()
const windows = process.platform === 'win32'
const disconnected = 'Последовательный порт отключён.'
const invalid = 'Некорректный запрос к последовательному порту.'
const maxChunk = 64 * 1024

async function deadline<T>(task: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('ETIMEDOUT')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function describe(error: unknown) {
  const message = String(error)
  if (/ETIMEDOUT/.test(message)) return 'Порт не отвечает. Проверьте подключение устройства.'
  if (/permission|access denied|EACCES|EPERM/i.test(message))
    return 'Нет доступа к порту. Проверьте права и закройте другие программы, использующие его.'
  if (/busy|lock port|EBUSY/i.test(message)) return 'Порт занят другой программой.'
  if (/no such|not found|ENOENT|ENXIO/i.test(message)) return 'Порт не найден. Обновите список устройств.'
  if (/baud|invalid argument|not supported/i.test(message)) return 'Устройство не поддерживает выбранные параметры порта.'
  return 'Не удалось открыть порт. Проверьте устройство и параметры подключения.'
}

async function scanPorts(): Promise<SerialDevice[]> {
  // IOKit returns only one side of a dial-in/callout pair. Match metadata
  // to actual device nodes and prefer the callout side for outgoing sessions.
  let found: SerialDevice[] = []
  try {
    found = await deadline(binding.list(), 3000)
  } catch (error) {
    // devfs still works on Unix without a metadata provider (e.g. udevadm).
    if (windows) throw error
  }
  const info = new Map(found.filter((p) => p.path).map((port) => [serialDeviceKey(port.path), port]))
  const device = (path: string) => {
    const { manufacturer, serialNumber, vendorId, productId } = info.get(serialDeviceKey(path)) ?? {}
    return { path, manufacturer, serialNumber, vendorId, productId }
  }
  let paths: string[]
  if (windows) {
    paths = [...info.keys()].filter((path) => /^COM\d+$/i.test(path))
  } else {
    const serialName = process.platform === 'darwin'
      ? /^(cu|tty)\..+/
      : /^(tty(S|WCH|ACM|USB|AMA|MFD|O|XRUSB|THS)|rfcomm)\d+$/
    const nodes = await readdir('/dev', { withFileTypes: true })
    paths = nodes
      .filter((entry) => entry.isCharacterDevice() && serialName.test(entry.name))
      .map((entry) => '/dev/' + entry.name)
  }
  const rank = (path: string) => (/usb|acm/i.test(path) ? 0 : /bluetooth|debug-console/i.test(path) ? 4 : 2)
    + Number(path.startsWith('/dev/tty.'))
  return paths.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en', { numeric: true })).map(device)
}

function valid(o: SerialOptions) {
  return o && typeof o.path === 'string' && o.path.length > 0 && o.path.length < 1024 &&
    Number.isInteger(o.baudRate) && o.baudRate >= 1 && o.baudRate <= 4_000_000 &&
    [5, 6, 7, 8].includes(o.dataBits) && [1, 2].includes(o.stopBits) &&
    ['none', 'even', 'odd'].includes(o.parity) && ['none', 'hardware', 'software'].includes(o.flow)
}

type Session = {
  id: number
  key: string
  closing?: Promise<void>
  port: SerialPortStream
  opened: boolean
  breaking: boolean
  writes: Set<(result: SerialResult) => void>
  flush: () => void
  watchdog?: NodeJS.Timeout
}

let nextId = 0

export function createSerial(emit: (event: SerialEvent) => void, listPorts = scanPorts) {
  const sessions = new Map<number, Session>()
  let disposed = false
  let scanning: Promise<SerialDevice[]> | undefined

  // Share an in-flight system enumeration across concurrent opens, but never
  // cache completed results: a USB adapter may have just been removed.
  function discover() {
    return scanning ??= deadline(listPorts(), 5000).finally(() => { scanning = undefined })
  }

  function finish(session: Session, error?: string) {
    if (!sessions.delete(session.id)) return
    clearInterval(session.watchdog)
    // A native driver can disappear without completing its queued writes.
    for (const resolve of session.writes) resolve({ error: disconnected })
    session.writes.clear()
    session.flush()
    if (session.opened && !disposed) emit({ type: 'closed', id: session.id, error })
  }

  function stop(session: Session, error?: string) {
    return session.closing ??= closePort(session, error)
  }

  async function closePort(session: Session, error?: string) {
    if (!sessions.has(session.id)) return
    const { port } = session
    if (port.isOpen) {
      try {
        await deadline(new Promise<void>((resolve, reject) => {
          port.close((err) => err ? reject(err) : resolve())
        }), 3000)
      } catch {
        error ??= 'Не удалось закрыть порт.'
      }
    }
    finish(session, error)
  }

  async function open(options: SerialOptions, resume?: string): Promise<SerialResult> {
    if (!valid(options)) return { error: 'Проверьте параметры последовательного порта.' }
    const { path, baudRate, dataBits, stopBits, parity, flow } = options
    const key = serialDeviceKey(path)
    for (const active of sessions.values()) {
      if (active.key === key) return { error: 'Этот порт уже используется в другом терминале.' }
    }
    if (sessions.size >= maxSerialPorts) return { error: `Одновременно можно открыть до ${maxSerialPorts} портов.` }
    const port = new SerialPortStream({
      binding, path, baudRate, dataBits, stopBits, parity,
      rtscts: flow === 'hardware', xon: flow === 'software', xoff: flow === 'software',
      lock: true, autoOpen: false, highWaterMark: maxChunk,
    })
    const id = ++nextId
    // Reserve the device and count the slot before awaiting discovery. Concurrent
    // opens must not both reach the driver, including via the tty/cu alias.
    const session: Session = { id, key, port, opened: false, breaking: false, writes: new Set(), flush() {} }
    sessions.set(id, session)
    let identity: string
    try {
      // Re-enumerate on open. Never pass an arbitrary renderer path to the OS.
      const ports = await discover()
      if (!sessions.has(session.id)) return { error: disconnected }
      const device = ports.find((p) => p.path === path)
      if (!device) throw Error('ENOENT')
      identity = serialIdentity(device)
      if (resume !== undefined && resume !== identity) {
        finish(session)
        return { error: 'Данные устройства изменились. Проверьте порт и подключитесь вручную.' }
      }
      await deadline(new Promise<void>((resolve, reject) => {
        port.open((err) => {
          if (err) return reject(err)
          // An outstanding native open may complete after cancellation or timeout.
          if (!sessions.has(session.id)) port.close(() => {})
          resolve()
        })
      }), 8000)
    } catch (error) {
      finish(session)
      return { error: describe(error) }
    }
    if (disposed || !sessions.has(id)) return { error: disconnected }
    session.opened = true
    port.on('error', () => void stop(session, disconnected))
    port.on('close', (err?: Error) => {
      if (err) finish(session, disconnected)
    })
    port.on('end', () => void stop(session, disconnected))
    // Some Unix drivers return repeated zero-length reads after a USB unplug.
    if (!windows) session.watchdog = setInterval(async () => {
      const node = await lstat(path).catch(() => undefined)
      if (!node?.isCharacterDevice()) void stop(session, disconnected)
    }, 1000).unref()

    // Coalesce small UART reads into short IPC batches. Copy only received
    // bytes, never the unused contents of SerialPortStream's pooled buffer.
    let pending: Buffer[] = []
    let size = 0
    let timer: NodeJS.Timeout | undefined
    session.flush = () => {
      clearTimeout(timer)
      timer = undefined
      if (size && !disposed) {
        const data = new Uint8Array(size)
        let offset = 0
        for (const chunk of pending) {
          data.set(chunk, offset)
          offset += chunk.length
        }
        emit({ type: 'data', id, data })
      }
      pending = []
      size = 0
    }
    port.on('data', (data: Buffer) => {
      if (!sessions.has(session.id)) return
      if (size + data.length > maxChunk) session.flush()
      pending.push(data)
      size += data.length
      timer ??= setTimeout(session.flush, 8)
    })
    return { id, identity }
  }

  async function sendBreak(session: Session): Promise<SerialResult> {
    const set = (brk: boolean) => deadline(new Promise<void>((resolve, reject) => {
      session.port.set({ brk }, (err) => err ? reject(err) : resolve())
    }), 3000)
    session.breaking = true
    try {
      try {
        await set(true)
        await delay(250)
      } finally {
        // The driver can report an error *after* asserting the break line.
        if (session.port.isOpen) await set(false)
      }
      return sessions.has(session.id) ? {} : { error: disconnected }
    } catch {
      return { error: 'Не удалось отправить сигнал BREAK.' }
    } finally {
      session.breaking = false
    }
  }

  async function request(cmd: SerialCommand): Promise<SerialResult> {
    if (disposed) return { error: disconnected }
    if (!cmd || typeof cmd !== 'object') return { error: invalid }
    const session = 'id' in cmd ? sessions.get(cmd.id) : undefined
    switch (cmd.type) {
      case 'list':
        try {
          return { ports: await discover() }
        } catch {
          return { error: 'Не удалось получить список портов. Повторите поиск.' }
        }
      case 'open':
        return open(cmd.options, cmd.resume)
      case 'close':
        if (!session?.opened) return { error: disconnected }
        await stop(session)
        return {}
      case 'write':
      case 'break':
        if (!session?.opened || !session.port.isOpen || session.closing) return { error: disconnected }
        if (session.breaking) return { error: 'Дождитесь завершения сигнала BREAK.' }
        if (cmd.type === 'break') return sendBreak(session)
        if (!(cmd.data instanceof Uint8Array) || !cmd.data.length || cmd.data.length > maxChunk) return { error: invalid }
        if (session.writes.size >= 256 || session.port.writableLength + cmd.data.length > 4 * maxChunk)
          return { error: 'Очередь передачи заполнена. Повторите отправку позже.' }
        return new Promise((resolve) => {
          session.writes.add(resolve)
          session.port.write(Buffer.from(cmd.data), (err) => {
            session.writes.delete(resolve)
            resolve(err || !sessions.has(session.id) ? { error: disconnected } : {})
          })
        })
      default:
        return { error: invalid }
    }
  }

  return {
    request,
    close() {
      disposed = true
      for (const session of sessions.values()) void stop(session)
    },
  }
}
