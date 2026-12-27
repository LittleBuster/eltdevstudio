import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from './vv'
import type { Input, ServerEvent } from './shared'
type EngineEvent = ServerEvent | { type: 'clipboard'; text: string; epoch: number }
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
  refresh(): void
  pauseFrames(on: boolean): void
  mute?(on: boolean): void
}
process.env.GST_PLUGIN_FEATURE_RANK = 'osxaudiosrc:NONE,pulsesrc:NONE,osxaudiosink:NONE,pulsesink:NONE'
const build = join(__dirname, '../build')
if (existsSync(join(build, 'gst'))) {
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
  if (data.kind !== 'start' || running) return
  running = true
  const port = ports[0],
    options: Options = data.options
  let visible = true,
    pending = 0,
    firstFrame = true
  // Bound IPC latency. Invalidations accumulate in the native surface while
  // the renderer is drawing or when another tab owns the display.
  port.on('message', ({ data: m }) => {
    if (!Array.isArray(m)) return
    const input = m as Input
    switch (input[0]) {
      case 'ack':
        pending = Math.max(0, pending - 1)
        if (visible && pending < 2) engine.pauseFrames(false)
        break
      case 'visible':
        visible = !!input[1]
        engine.pauseFrames((!visible && !firstFrame) || pending >= 2)
        if (visible) engine.refresh()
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
    if (ev.type === 'clipboard') {
      parent.postMessage(ev)
      return
    }
    if (ev.type === 'agent') parent.postMessage(ev)
    if (ev.type === 'frame') {
      firstFrame = false
      pending++
      if (!visible || pending >= 2) engine.pauseFrames(true)
    }
    port.postMessage(ev)
    if (ev.type === 'error' || ev.type === 'disconnected') {
      ended = true
      clearInterval(timer)
      parent.postMessage({ type: 'done' })
      setTimeout(() => process.exit(0), 200)
    }
  })
})
