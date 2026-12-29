import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { frameStream } from './vm/frame-stream.ts'
import type { Options } from './vm/vv.ts'
import type { FileProgress, Input, ServerEvent } from './shared/ipc.ts'
type EngineEvent =
  | ServerEvent
  | { type: 'clipboard'; text: string; epoch: number }
  | ({ type: 'file' } & FileProgress)
interface Native {
  connect(o: Options, fn: (event: EngineEvent) => void): void
  disconnect(): void
  mouse(x: number, y: number, b: number): void
  motion(x: number, y: number, b: number): void
  button(b: number, on: boolean, buttons: number): void
  key(scan: number, down: boolean): void
  resize(w: number, h: number): void
  clipboardEnabled(on: boolean, direct: boolean, epoch: number): void
  sendClipboard(text: string): void
  sendFile(id: string, path: string): void
  cancelFile(id: string): void
  refresh(): void
  pauseFrames(on: boolean): void
  mute?(on: boolean): void
}
process.env.GST_PLUGIN_FEATURE_RANK = 'osxaudiosrc:NONE,pulsesrc:NONE,osxaudiosink:NONE,pulsesink:NONE'
const build = join(__dirname, '../build')
if (existsSync(join(build, 'gst'))) {
  if (process.platform === 'win32') process.env.PATH = build + ';' + (process.env.PATH ?? '')
  Object.assign(process.env, {
    GST_PLUGIN_SYSTEM_PATH_1_0: join(build, 'gst'),
    GST_PLUGIN_PATH_1_0: '',
    GST_REGISTRY_FORK: 'no',
    GIO_MODULE_DIR: join(build, 'gio'),
    SSL_CERT_FILE: join(build, 'cacert.pem'),
  })
}
const engine: Native = require(join(build, 'spice.node'))
const parent = process.parentPort
let running = false
let fileTransfer = false
parent.on('message', ({ data, ports }) => {
  if (data.kind === 'probe') {
    parent.postMessage({ type: 'loaded', ok: typeof engine.connect === 'function' })
    return
  }
  if (data.kind === 'stop') {
    if (running) engine.disconnect()
    process.exit(0)
  }
  if (data.kind === 'clipboard') {
    engine.clipboardEnabled(data.enabled, data.direct, data.epoch)
    return
  }
  if (data.kind === 'send') {
    engine.sendClipboard(data.text)
    return
  }
  // Only the main process can supply a path chosen in the macOS file picker.
  // Never accept a path over the renderer's input port.
  if (data.kind === 'send-file') {
    if (fileTransfer) engine.sendFile(data.id, data.path)
    else
      parent.postMessage({
        type: 'file',
        id: data.id,
        phase: 'error',
        sent: 0,
        total: 0,
        message: 'Передача файлов на эту ВМ недоступна.',
      })
    return
  }
  if (data.kind === 'cancel-file') {
    engine.cancelFile(data.id)
    return
  }
  if (data.kind !== 'start' || running) return
  running = true
  const port = ports[0],
    options: Options = data.options
  const frames = frameStream(engine)
  port.on('message', ({ data: m }) => {
    if (!Array.isArray(m)) return
    const input = m as Input
    switch (input[0]) {
      case 'ack':
        frames.ack()
        break
      case 'visible':
        frames.setVisible(!!input[1])
        break
      case 'capture':
        frames.capture(input[1])
        break
      case 'cancelCapture':
        frames.cancel(input[1])
        break
      case 'refresh':
        engine.refresh()
        break
      case 'mouse':
        engine.mouse(input[1], input[2], input[3])
        break
      case 'motion':
        engine.motion(input[1], input[2], input[3])
        break
      case 'button':
        engine.button(input[1], input[2], input[3])
        break
      case 'key':
        engine.key(input[1], input[2])
        break
      case 'resize':
        if (input[1] >= 640 && input[1] <= 5120 && input[2] >= 480 && input[2] <= 2880)
          engine.resize(input[1], input[2])
        break
      case 'mute':
        engine.mute?.(!!input[1])
        break
    }
  })
  port.start()

  let last = process.cpuUsage(),
    time = performance.now()
  const timer = setInterval(() => {
    const cpu = process.cpuUsage(),
      now = performance.now()
    const delta = cpu.system + cpu.user - last.system - last.user
    port.postMessage({
      type: 'usage',
      cpu: delta / ((now - time) * 10),
      memory: process.memoryUsage.rss() / 1048576,
    })
    last = cpu
    time = now
  }, 1000)
  let ended = false
  engine.connect(options, (ev) => {
    if (ended) return
    if (ev.type === 'clipboard' || ev.type === 'file') {
      parent.postMessage(ev)
      return
    }
    if (ev.type === 'agent') {
      fileTransfer = ev.fileTransfer = ev.connected && ev.fileTransfer && !options.disableFileTransfer
      parent.postMessage(ev)
    }
    if (ev.type === 'frame') frames.prepare(ev)
    port.postMessage(ev)
    if (ev.type === 'error' || ev.type === 'disconnected') {
      ended = true
      fileTransfer = false
      clearInterval(timer)
      parent.postMessage({ type: 'done' })
      setTimeout(() => process.exit(0), 200)
    }
  })
})
