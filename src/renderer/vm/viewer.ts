import type { Client, Frame, Input, ServerEvent } from '../../shared/ipc.ts'
import type { Session } from '../../vm/vv.ts'
import type { VmInput } from '../../vm/vm-input.ts'
import { playVmInput } from './vm-input.ts'
import type { SessionDisplay } from './session-display.ts'
import { Display, createDisplay, guestCanvas, type Filter } from './display.ts'
import {
  layout,
  clamp,
  normalized,
  guestSize,
  remotePoint,
  middle,
  type Zoom,
  type Point,
  type Layout,
} from './geometry.ts'
import { scans, shortcuts } from './keys.ts'
import { isMac } from '../shell/platform.ts'
export type { Filter, Session, Zoom }

export const bridge = (window as Window & typeof globalThis & { spice: Client }).spice
export type Stats = {
  state: 'connecting' | 'connected' | 'disconnected' | 'error'
  message: string
  width: number
  height: number
  fps: number
  rtt: number | null
  cpu: number | null
  memory: number | null
  agent: boolean
  fileTransfer: boolean
  received: number
  sent: number
  rate: number
  zoom: number
  muted: boolean
  audio: boolean
}
function fresh(): Stats {
  return {
    state: 'connecting',
    message: '',
    width: 0,
    height: 0,
    fps: 0,
    rtt: null,
    cpu: null,
    memory: null,
    agent: false,
    fileTransfer: false,
    received: 0,
    sent: 0,
    rate: 0,
    zoom: 100,
    muted: false,
    audio: false,
  }
}

const viewers = new Map<string, Viewer>()
let fullscreen = false
bridge.onFullscreen((on) => (fullscreen = on))
bridge.onEnd((id, message) => viewers.get(id)?.receive({ type: 'error', message }))
bridge.onTransfer((id, rx, tx) => viewers.get(id)?.transfer(rx, tx))
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.kind !== 'spice-port' || !e.ports[0]) return
  const viewer = viewers.get(e.data.id)
  if (viewer) viewer.attach(e.ports[0])
  else e.ports[0].close()
})
window.addEventListener('dragover', (e) => {
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
})
window.addEventListener('drop', (e) => {
  e.preventDefault()
  if (e.dataTransfer?.files.length) bridge.drop([...e.dataTransfer.files])
})
// Only probe the graphics path on the smoke-test command, never replace real VM content.
if (location.search === '?smoke') {
  try {
    const c = document.createElement('canvas'),
      d = createDisplay(c)
    d.destroy()
    bridge.smoke(d instanceof Display ? 'WebGL2' : 'Canvas2D')
  } catch {
    bridge.smoke('failed')
  }
}

export class Viewer {
  onStats?: (s: Stats) => void
  onViewChange?: (change: { zoom?: Zoom; center: Point }) => void
  onAreaDone?: () => void
  private stats = fresh()
  private canvas = document.createElement('canvas')
  private overlay = document.createElement('div')
  private pointer = document.createElement('canvas')
  private display: ReturnType<typeof createDisplay>
  private port?: MessagePort
  private capture?: PromiseWithResolvers<Frame>
  private captureId = 0
  private vmAction?: AbortController
  private observer: ResizeObserver
  private cleanup = new AbortController()
  private active = false
  private visible = false
  private awaitingFrame = true
  private frameCount = 0
  private tick = 0
  private timeout = 0
  private request = 0
  private resizeTimeout = 0
  private auto: boolean
  private retina: boolean
  private filter: Filter
  private mode: Zoom
  private center: Point
  private view = layout(1, 1, 1, 1, 1, 'fit')
  private buttons = 0
  private pressed = new Set<number>()
  private drag?: { where: Point; view: Layout; crop: boolean }
  private selecting = false
  private wheel = 0
  private relative = false
  private guestCursor = 'default'
  private cursor = { x: 0, y: 0, hotX: 0, hotY: 0 }
  private previousBytes = 0
  private started = performance.now()
  private get cw() {
    return this.canvas.clientWidth
  }
  private get ch() {
    return this.canvas.clientHeight
  }
  private get locked() {
    return document.pointerLockElement === this.canvas
  }

  private session: Session
  constructor(
    session: Session,
    container: HTMLElement,
    initial: SessionDisplay,
  ) {
    this.session = session
    // Initialize before connecting and without generating user-change events.
    this.auto = initial.automatic
    this.retina = initial.retina
    this.filter = initial.filter
    this.mode = initial.zoom
    this.center = initial.center ?? middle
    this.stats.muted = initial.muted ?? false
    const canvas = this.canvas
    canvas.tabIndex = 0
    canvas.setAttribute('aria-label', 'Удалённый экран ' + session.title)
    canvas.style.cssText = 'display:block;width:100%;height:100%;outline:none;touch-action:none'
    this.overlay.style.cssText =
      'position:absolute;pointer-events:none;border:2px solid #5affcb;background:#5affcb22;box-shadow:0 0 0 9999px #0006;display:none'
    this.pointer.style.cssText = 'position:absolute;pointer-events:none;display:none'
    container.style.overflow = 'hidden'
    container.append(canvas, this.pointer, this.overlay)
    this.display = createDisplay(canvas)
    this.observer = new ResizeObserver(() => {
      this.layout()
      this.resizeGuest()
    })
    this.observer.observe(container)
    this.input()
    viewers.set(session.id, this)
    this.reconnect()
    this.tick = window.setInterval(() => {
      const now = performance.now(),
        seconds = (now - this.started) / 1000
      this.stats.fps = Math.round(this.frameCount / seconds)
      this.stats.rate = Math.round((this.stats.received - this.previousBytes) / seconds)
      this.previousBytes = this.stats.received
      this.started = now
      this.frameCount = 0
      this.publish()
    }, 1000)
    canvas.addEventListener('webglcontextlost', (e) => e.preventDefault())
    canvas.addEventListener('webglcontextrestored', () => {
      this.display = createDisplay(canvas)
      this.send(['refresh'])
    })
  }

  private send(m: Input) {
    this.port?.postMessage(m)
  }
  private publish() {
    this.onStats?.({ ...this.stats })
  }
  private cancelGuestRequests(message: string) {
    this.vmAction?.abort()
    this.capture?.reject(Error(message))
  }
  attach(port: MessagePort) {
    this.cancelGuestRequests('Подключение к виртуальной машине изменилось.')
    this.port?.close()
    this.port = port
    port.onmessage = (e) => {
      if (this.port === port) this.receive(e.data)
    }
    this.send(['visible', this.visible])
    this.send(['mute', this.stats.muted || !this.active])
  }
  transfer(received: number, sent: number) {
    this.stats.received += received
    this.stats.sent += sent
    this.publish()
  }
  receive(ev: ServerEvent) {
    const s = this.stats
    switch (ev.type) {
      case 'connected':
        s.state = 'connected'
        s.message = 'Ожидание изображения…'
        break
      case 'error':
      case 'disconnected':
        this.reportFrame(false)
        this.cancelGuestRequests('Соединение с виртуальной машиной прервано.')
        window.clearTimeout(this.timeout)
        this.release()
        s.state = ev.type
        s.message = ev.message || ''
        s.agent = s.audio = s.fileTransfer = false
        s.rtt = null
        this.port?.close()
        this.port = undefined
        if (location.search === '?smoke') bridge.smoke('failed')
        break
      case 'agent':
        s.agent = ev.connected
        s.fileTransfer = ev.connected && ev.fileTransfer
        this.resizeGuest()
        break
      case 'stats':
        s.rtt = ev.rtt
        break
      case 'usage':
        s.cpu = ev.cpu
        s.memory = ev.memory
        break
      case 'audio':
        s.audio = ev.available
        break
      case 'mouseMode':
        if (this.relative !== ev.relative) this.vmAction?.abort()
        this.relative = ev.relative
        if (!this.relative && this.locked) document.exitPointerLock()
        this.updateCursor()
        return
      case 'cursorMove':
        this.cursor.x = ev.x
        this.cursor.y = ev.y
        this.updateCursor()
        return
      case 'cursor':
        this.guestCursor = ev.hidden ? 'none' : 'default'
        if (ev.data && ev.width && ev.height) {
          this.pointer.width = ev.width
          this.pointer.height = ev.height
          const ctx = this.pointer.getContext('2d')!
          const pixels = ctx.createImageData(ev.width, ev.height)
          pixels.data.set(ev.data)
          ctx.putImageData(pixels, 0, 0)
          this.cursor.hotX = ev.hotX || 0
          this.cursor.hotY = ev.hotY || 0
          this.guestCursor =
            'url(' + this.pointer.toDataURL() + ') ' + this.cursor.hotX + ' ' + this.cursor.hotY + ', default'
        }
        this.updateCursor()
        return
      case 'frame': {
        const changed = s.width !== ev.width || s.height !== ev.height
        window.clearTimeout(this.timeout)
        s.width = ev.width
        s.height = ev.height
        s.message = ''
        s.state = 'connected'
        this.display.update(ev)
        this.send(['ack'])
        if (ev.captureId === this.captureId) this.capture?.resolve(ev)
        if (changed) {
          this.vmAction?.abort()
          this.publish()
          this.layout()
          // A guest resize (including auto-fit while opening a panel) must
          // never redirect typing from the local composer into the VM.
          if (!this.capture && this.visible && !document.activeElement?.closest('aside, dialog')) this.focus()
          if (location.search === '?smoke') {
            this.display.draw(this.view, this.filter)
            bridge.smoke('frame:' + s.width + 'x' + s.height)
          }
        }
        this.draw()
        // A hidden session pauses here. Its surface is uploaded and ready
        // to display as soon as the user switches to this tab.
        if (!this.visible) this.reportFrame(true)
        return
      }
    }
    this.publish()
  }
  private reportFrame(success: boolean) {
    if (!this.awaitingFrame) return
    this.awaitingFrame = false
    bridge.firstFrame(this.session.id, success)
  }
  private draw() {
    if (!this.visible || this.request || !this.stats.width) return
    this.request = requestAnimationFrame(() => {
      this.request = 0
      if (this.visible && this.stats.width) {
        this.display.draw(this.view, this.filter)
        this.reportFrame(true)
        this.frameCount++
      }
    })
  }
  private layout() {
    const { width, height } = this.stats
    if (!this.visible || !width || !this.cw || !this.ch) return
    this.view = layout(this.cw, this.ch, width, height, devicePixelRatio, this.mode, this.center)
    if (this.stats.zoom !== this.view.zoom) {
      this.stats.zoom = this.view.zoom
      this.publish()
    }
    this.draw()
    this.updateCursor()
  }
  private updateCursor() {
    const v = this.view,
      p = this.cursor,
      s = this.stats
    this.canvas.style.cursor = this.selecting
      ? 'crosshair'
      : this.drag
        ? 'grabbing'
        : this.relative
          ? 'default'
          : this.guestCursor
    const show = this.relative && this.guestCursor.startsWith('url') && s.width > 0
    this.pointer.style.display = show ? 'block' : 'none'
    if (!show) return
    this.pointer.style.left = v.x + (p.x * v.w) / s.width - p.hotX + 'px'
    this.pointer.style.top = v.y + (p.y * v.h) / s.height - p.hotY + 'px'
  }
  private resizeGuest() {
    clearTimeout(this.resizeTimeout)
    if (!this.auto || !this.stats.agent || !this.visible) return
    this.resizeTimeout = window.setTimeout(() => {
      if (!this.visible || !this.cw || !this.ch) return
      const { w, h } = guestSize(this.cw, this.ch, this.retina ? devicePixelRatio : 1)
      if (w !== this.stats.width || h !== this.stats.height) this.setResolution(w, h)
    }, 400)
  }
  setResolution(w: number, h: number) {
    if (this.stats.agent) this.send(['resize', Math.round(w), Math.round(h)])
  }
  setRetina(on: boolean) {
    this.retina = on
    this.resizeGuest()
  }
  setAutoResize(on: boolean) {
    this.auto = on
    this.resizeGuest()
  }
  setFilter(filter: Filter) {
    this.filter = filter
    this.draw()
  }
  setClipboard(on: boolean) {
    bridge.clipboard(this.session.id, on && this.session.clipboardAllowed)
  }
  setMuted(on: boolean) {
    this.stats.muted = on
    this.send(['mute', on || !this.active])
    this.publish()
  }
  activate(on: boolean, visible = on) {
    if (!on) this.cancelGuestRequests('Вкладка виртуальной машины сменилась.')
    this.active = on
    this.send(['mute', !on || this.stats.muted])
    bridge.active(this.session.id, on)
    this.setVisible(visible)
  }
  // Codex can cover the desktop without deselecting its session in the
  // main process. Audio, MCP and clipboard routing still use the active tab.
  setVisible(on: boolean) {
    this.visible = on && this.active
    this.send(['visible', this.visible])
    if (this.visible) {
      this.layout()
      this.publish()
    } else {
      if (this.stats.width) this.reportFrame(true)
      this.release()
    }
    this.resizeGuest()
  }
  reconnect() {
    this.cancelGuestRequests('Виртуальная машина переподключается.')
    clearTimeout(this.timeout)
    this.release()
    this.port?.close()
    this.port = undefined
    this.stats = { ...fresh(), muted: this.stats.muted }
    this.previousBytes = 0
    this.frameCount = 0
    this.relative = false
    this.guestCursor = 'default'
    this.updateCursor()
    this.publish()
    bridge.connect(this.session.id)
    this.timeout = window.setTimeout(() => {
      if (!this.stats.width) {
        this.receive({
          type: 'error',
          message: this.session.ovirt
            ? 'Нет ответа от сервера oVirt или консоли SPICE. Проверьте сеть.'
            : 'Нет ответа от сервера. Проверьте сеть и срок действия файла .vv.',
        })
        bridge.abort(this.session.id)
      }
    }, 45000)
  }
  destroy() {
    this.cancelGuestRequests('Вкладка виртуальной машины закрыта.')
    this.release()
    this.port?.close()
    this.port = undefined
    this.cleanup.abort()
    this.observer.disconnect()
    clearInterval(this.tick)
    clearTimeout(this.timeout)
    clearTimeout(this.resizeTimeout)
    cancelAnimationFrame(this.request)
    this.display.destroy()
    viewers.delete(this.session.id)
    bridge.close(this.session.id)
  }
  focus() {
    if (this.visible) this.canvas.focus({ preventScroll: true })
  }
  resetView() {
    this.setZoom('fit')
  }
  private commitView(zoom?: Zoom) {
    // Store a normalized focus once per gesture. Relayouts caused by the
    // sidebar, Retina scale or guest resolution must not overwrite it.
    if (this.visible && this.stats.width && this.cw && this.ch)
      this.center = normalized(this.view, { x: this.cw / 2, y: this.ch / 2 })
    this.onViewChange?.({ zoom, center: this.center })
  }
  setZoom(mode: Zoom) {
    this.cancelSelection()
    if (typeof mode !== 'number') this.center = { ...middle }
    this.mode = mode
    this.layout()
    this.commitView(mode)
  }
  zoomBy(factor: number, at: Point = { x: this.cw / 2, y: this.ch / 2 }) {
    if (!this.stats.width) return
    const size = clamp(Math.round(this.view.zoom * factor), 25, 400)
    const p = normalized(this.view, at)
    this.center = {
      x: p.x + ((this.cw / 2 - at.x) * 100) / (this.stats.width * size),
      y: p.y + ((this.ch / 2 - at.y) * 100) / (this.stats.height * size),
    }
    this.setZoom(size)
  }
  selectArea() {
    this.vmAction?.abort()
    this.release()
    this.selecting = true
    this.focus()
    this.updateCursor()
  }
  private cancelSelection() {
    if (this.selecting) this.onAreaDone?.()
    this.drag = undefined
    this.selecting = false
    this.overlay.style.display = 'none'
    this.updateCursor()
  }
  private area(a: Point, b: Point) {
    const p = normalized(this.view, a),
      q = normalized(this.view, b)
    const w = Math.abs(q.x - p.x),
      h = Math.abs(q.y - p.y)
    this.cancelSelection()
    if (w * this.view.w < 5 || h * this.view.h < 5) return
    this.center = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }
    this.setZoom(
      clamp(
        Math.floor(100 * Math.min(this.cw / (w * this.stats.width), this.ch / (h * this.stats.height))),
        25,
        400,
      ),
    )
  }
  async vmInput(input: VmInput, signal: AbortSignal): Promise<void> {
    // The local Codex panel may cover the canvas. Bind the command to the
    // active guest's current port, never the focused element on the Mac.
    const port = this.port
    const { state, width, height } = this.stats
    if (!this.active || !port || state !== 'connected' || !width || !height)
      throw Error('Для управления нужен активный экран ВМ.')
    if (this.vmAction || this.buttons || this.pressed.size || this.selecting || this.locked || this.drag)
      throw Error('Ввод в ВМ занят. Дождитесь завершения текущего действия.')
    const controller = (this.vmAction = new AbortController())
    try {
      await playVmInput(
        input,
        { width, height, relative: this.relative },
        (event) => port.postMessage(event),
        AbortSignal.any([signal, controller.signal]),
      )
    } finally {
      this.vmAction = undefined
    }
  }
  async captureGuest(): Promise<HTMLCanvasElement> {
    const port = this.port
    if (!this.active || !port || this.stats.state !== 'connected')
      throw Error('Для снимка экрана подключитесь к виртуальной машине.')
    if (this.capture) throw Error('Снимок экрана уже запрошен.')
    const id = ++this.captureId
    const capture = (this.capture = Promise.withResolvers<Frame>())
    const timer = window.setTimeout(
      () => capture.reject(Error('Виртуальная машина не прислала полный кадр за 5 секунд.')),
      5000,
    )
    try {
      this.send(['capture', id])
      const frame = await capture.promise
      if (!this.active || this.port !== port) throw Error('Подключение к виртуальной машине изменилось.')
      return guestCanvas(frame)
    } catch (error) {
      if (this.port === port) this.send(['cancelCapture', id])
      throw error
    } finally {
      clearTimeout(timer)
      this.capture = undefined
    }
  }
  async screenshot() {
    this.display.draw(this.view, this.filter)
    const blob = await new Promise<Blob | null>((resolve) => this.canvas.toBlob(resolve, 'image/png'))
    return blob ? bridge.screenshot(await blob.arrayBuffer()) : false
  }
  shortcut(name: keyof typeof shortcuts) {
    if (!this.visible) return
    const list = shortcuts[name]
    if (!list) return
    this.vmAction?.abort()
    this.releaseKeys()
    for (const n of list) this.send(['key', n, true])
    for (const n of [...list].reverse()) this.send(['key', n, false])
  }
  private releaseKeys() {
    for (const key of this.pressed) this.send(['key', key, false])
    this.pressed.clear()
  }
  private release() {
    this.releaseKeys()
    for (let i = 0; i < 3; i++) if (this.buttons & (1 << i)) this.press(i + 1, false)
    if (this.locked) document.exitPointerLock()
    this.cancelSelection()
  }
  private press(b: number, on: boolean) {
    const mask = 1 << (b - 1)
    this.buttons = on ? this.buttons | mask : this.buttons & ~mask
    this.send(['button', b, on, this.buttons])
  }
  private input() {
    const c = this.canvas
    const point = (e: MouseEvent) => {
      const r = c.getBoundingClientRect()
      return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    const inside = (p: Point) =>
      p.x >= this.view.x &&
      p.x < this.view.x + this.view.w &&
      p.y >= this.view.y &&
      p.y < this.view.y + this.view.h
    const move = (p: Point) => {
      const remote = remotePoint(this.view, p, this.stats.width, this.stats.height)
      this.send(['mouse', remote.x, remote.y, this.buttons])
    }
    c.oncontextmenu = (e) => e.preventDefault()
    c.onpointerdown = (e) => {
      if (!this.visible || !this.stats.width || e.button > 2) return
      const p = point(e)
      if (!inside(p) && !this.locked) return
      this.vmAction?.abort()
      this.focus()
      if (this.selecting || e.altKey) {
        this.releaseKeys()
        c.setPointerCapture(e.pointerId)
        this.drag = { where: p, view: this.view, crop: this.selecting }
        this.updateCursor()
        return
      }
      if (this.relative && !this.locked) {
        void c.requestPointerLock().catch(() => {})
      } else if (!this.locked) c.setPointerCapture(e.pointerId)
      if (!this.locked) move(p)
      this.press(e.button + 1, true)
    }
    c.onpointermove = (e) => {
      if (!this.visible) return
      const p = point(e)
      if (this.drag) {
        const { where, view, crop } = this.drag
        const dx = p.x - where.x,
          dy = p.y - where.y
        if (crop) {
          Object.assign(this.overlay.style, {
            display: 'block',
            left: Math.min(p.x, where.x) + 'px',
            top: Math.min(p.y, where.y) + 'px',
            width: Math.abs(dx) + 'px',
            height: Math.abs(dy) + 'px',
          })
        } else {
          this.center = normalized(view, { x: this.cw / 2 - dx, y: this.ch / 2 - dy })
          this.layout()
        }
        return
      }
      if (!this.stats.width || this.selecting) return
      if (inside(p)) this.vmAction?.abort()
      if (this.locked) this.send(['motion', e.movementX, e.movementY, this.buttons])
      else if (this.buttons || inside(p)) move(p)
    }
    c.onpointerup = (e) => {
      if (this.drag) {
        if (this.drag.crop) this.area(this.drag.where, point(e))
        else {
          const previous = this.drag.view
          this.cancelSelection()
          if (previous.x !== this.view.x || previous.y !== this.view.y) this.commitView()
        }
      } else if (e.button <= 2 && this.buttons & (1 << e.button)) this.press(e.button + 1, false)
    }
    c.onpointercancel = () => this.release()
    c.ondblclick = (e) => {
      if (e.altKey) this.resetView()
    }
    c.onwheel = (e) => {
      if (!this.visible) return
      this.vmAction?.abort()
      e.preventDefault()
      const pinch = e.ctrlKey && !this.pressed.has(29) && !this.pressed.has(0x11d)
      if ((isMac ? e.metaKey : e.ctrlKey) || pinch) {
        this.zoomBy(Math.exp(clamp(-e.deltaY * 0.008, -0.36, 0.36)), point(e))
        return
      }
      if (!this.stats.width || !inside(point(e))) return
      this.wheel += clamp(e.deltaY * (e.deltaMode === 1 ? 35 : 1), -300, 300)
      while (Math.abs(this.wheel) >= 35) {
        const up = this.wheel < 0
        this.send(['button', up ? 4 : 5, true, this.buttons])
        this.send(['button', up ? 4 : 5, false, this.buttons])
        this.wheel += up ? 35 : -35
      }
    }
    c.onkeydown = (e) => {
      if (!this.visible) return
      this.vmAction?.abort()
      if (e.code === 'Escape') {
        if (this.selecting || this.drag || this.locked) {
          e.preventDefault()
          this.release()
          return
        }
        if (fullscreen) return
      }
      if (e.metaKey || (e.code === 'Tab' && e.ctrlKey)) return
      const key = scans[e.code]
      if (key) {
        e.preventDefault()
        if (!e.repeat && !this.pressed.has(key)) {
          this.pressed.add(key)
          this.send(['key', key, true])
        }
      }
    }
    c.onkeyup = (e) => {
      const key = scans[e.code]
      if (key && this.pressed.delete(key)) {
        e.preventDefault()
        this.send(['key', key, false])
      }
    }
    c.onblur = () => this.release()
    const signal = this.cleanup.signal
    window.addEventListener('blur', () => this.release(), { signal })
    window.addEventListener(
      'resize',
      () => {
        this.layout()
        this.resizeGuest()
      },
      { signal },
    )
    document.addEventListener(
      'pointerlockchange',
      () => {
        if (this.locked && !this.visible) document.exitPointerLock()
        if (!this.locked) this.release()
      },
      { signal },
    )
  }
}
