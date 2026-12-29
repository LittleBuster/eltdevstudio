import type { ChatImage } from '../../codex/api.ts'
import type { ScreenRequest } from '../../shared/ipc.ts'
import type { VmInput } from '../../vm/vm-input.ts'
import { bridge } from './viewer.ts'

export type Guest = {
  sessionId: string
  title: string
  capture(): Promise<HTMLCanvasElement>
  input(input: VmInput, signal: AbortSignal): Promise<void>
}
type Bounds = { x: number; y: number; width: number; height: number }
const element = (id: string) => document.getElementById('guest-image-' + id)!
const button = (id: string) => element(id) as HTMLButtonElement
const dimensions = ({ width, height }: Bounds | HTMLCanvasElement) => width + ' × ' + height

async function encode(source: HTMLCanvasElement, bounds?: Bounds, nativeSize = false) {
  // Crop at native resolution before any scaling, so pixels outside the
  // selected rectangle cannot influence the image sent to Codex.
  let canvas = source
  if (bounds && (bounds.width !== source.width || bounds.height !== source.height)) {
    const { x, y, width, height } = bounds
    canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    canvas.getContext('2d')!.drawImage(source, x, y, width, height, 0, 0, width, height)
  }
  function blob(type: string, quality = 0.92) {
    return new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(Error('Не удалось подготовить снимок.'))), type, quality),
    )
  }
  const limit = 6 * 1024 * 1024
  let data = await blob('image/png')
  if (data.size > limit) data = await blob('image/jpeg')
  // VM Use coordinates refer to the unscaled framebuffer, even on Retina.
  if (nativeSize) {
    for (const quality of [0.8, 0.65, 0.45]) {
      if (data.size <= limit) break
      data = await blob('image/jpeg', quality)
    }
    if (data.size > limit) throw Error('Для VM Use уменьшите разрешение экрана ВМ.')
  }
  while (data.size > limit) {
    const smaller = document.createElement('canvas')
    smaller.width = Math.max(1, Math.floor(canvas.width * 0.75))
    smaller.height = Math.max(1, Math.floor(canvas.height * 0.75))
    const ctx = smaller.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(canvas, 0, 0, smaller.width, smaller.height)
    canvas = smaller
    data = await blob('image/jpeg')
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(Error('Не удалось прочитать снимок.'))
    reader.readAsDataURL(data)
  })
  return { url, size: dimensions(canvas) }
}

export function guestImages(
  guest: () => Guest | undefined,
  changed: () => void,
  notify: (message: string) => void,
  allowAutomatic: (sessionId: string) => boolean,
) {
  const dialog = element('window') as HTMLDialogElement
  const frame = element('frame')
  const selection = element('selection')
  const status = element('status')
  const accept = button('accept')
  const retake = button('retake')
  const reset = button('reset')
  const strip = document.getElementById('codex-attachment')!
  const thumbnail = strip.querySelector('img')!
  const camera = document.getElementById('codex-screen') as HTMLButtonElement
  const edit = document.getElementById('codex-crop') as HTMLButtonElement
  const remove = document.getElementById('codex-remove') as HTMLButtonElement
  const input = document.getElementById('codex-input')!
  let pending: { guest: Guest; request?: ScreenRequest; direct?: boolean } | undefined
  let attachment: ChatImage | undefined
  let canvas: HTMLCanvasElement | undefined
  let crop: Bounds | undefined
  let drag: { id: number; x: number; y: number } | undefined

  function clear() {
    attachment = undefined
    thumbnail.removeAttribute('src')
    strip.hidden = true
    changed()
  }
  function release() {
    drag = crop = undefined
    if (canvas) {
      canvas.remove()
      canvas.width = canvas.height = 0
      canvas = undefined
    }
    selection.hidden = frame.hidden = true
    element('size').textContent = ''
  }
  function finish(result?: { url: string; size: string }) {
    if (!pending) return
    const { guest: source, request, direct } = pending
    pending = undefined
    if (!direct) {
      release()
      dialog.close()
    }
    const { sessionId } = source
    if (guest()?.sessionId !== sessionId) result = undefined
    if (request) bridge.screenReply(request.id, sessionId, result?.url)
    else if (result) {
      attachment = { sessionId, url: result.url }
      thumbnail.src = result.url
      strip.querySelector('strong')!.textContent = source.title
      strip.querySelector('small')!.textContent = 'Снимок ВМ · ' + result.size
      strip.hidden = false
      if (!direct) input.focus()
    }
    if (!request) changed()
  }
  camera.onclick = async () => {
    const source = guest()
    if (!source || pending || camera.disabled) return
    const job = (pending = { guest: source, direct: true })
    input.focus({ preventScroll: true })
    changed()
    try {
      const shot = await source.capture()
      if (pending !== job) return
      const result = await encode(shot)
      if (pending === job) finish(result)
    } catch (error) {
      if (pending !== job) return
      finish()
      notify(error instanceof Error ? error.message : 'Не удалось прикрепить снимок ВМ.')
    }
  }
  function draw() {
    if (!canvas) return
    reset.disabled = !crop
    selection.hidden = !crop
    if (crop) {
      const { x, y, width, height } = crop
      selection.style.left = (100 * x) / canvas.width + '%'
      selection.style.top = (100 * y) / canvas.height + '%'
      selection.style.width = (100 * width) / canvas.width + '%'
      selection.style.height = (100 * height) / canvas.height + '%'
    }
    element('size').textContent = dimensions(crop || canvas)
    accept.disabled = !!drag || !!(crop && (!crop.width || !crop.height))
  }
  function point(e: PointerEvent) {
    const rect = frame.getBoundingClientRect()
    const clamp = (n: number) => Math.min(1, Math.max(0, n))
    return {
      x: Math.round(clamp((e.clientX - rect.x) / rect.width) * canvas!.width),
      y: Math.round(clamp((e.clientY - rect.y) / rect.height) * canvas!.height),
    }
  }
  frame.onpointerdown = (e) => {
    if (!canvas || retake.disabled || drag || e.button !== 0) return
    e.preventDefault()
    frame.setPointerCapture(e.pointerId)
    drag = { id: e.pointerId, ...point(e) }
    draw()
  }
  frame.onpointermove = frame.onpointerup = (e) => {
    if (!drag || drag.id !== e.pointerId) return
    const { x, y } = point(e)
    crop = {
      x: Math.min(x, drag.x),
      y: Math.min(y, drag.y),
      width: Math.abs(x - drag.x),
      height: Math.abs(y - drag.y),
    }
    if (e.type === 'pointerup') drag = undefined
    draw()
  }
  frame.onlostpointercapture = () => {
    if (drag) {
      drag = undefined
      draw()
    }
  }
  reset.onclick = () => {
    crop = undefined
    draw()
  }
  async function capture(fromDraft = false) {
    const job = pending
    if (!job) return
    release()
    status.textContent = 'Получаем кадр ВМ…'
    accept.disabled = retake.disabled = reset.disabled = true
    try {
      // Editing starts from the exact image in the draft. Only an explicit
      // retake or a new Codex request should fetch another live frame.
      let next: HTMLCanvasElement
      if (fromDraft) {
        await thumbnail.decode()
        if (job !== pending || !dialog.open) return
        next = document.createElement('canvas')
        next.width = thumbnail.naturalWidth
        next.height = thumbnail.naturalHeight
        next.getContext('2d')!.drawImage(thumbnail, 0, 0)
      } else next = await job.guest.capture()
      if (job !== pending || !dialog.open) return
      canvas = next
      frame.prepend(next)
      frame.hidden = false
      status.textContent = ''
      draw()
    } catch (error) {
      if (job === pending) status.textContent = error instanceof Error ? error.message : 'Нет кадра ВМ.'
    } finally {
      if (job === pending) retake.disabled = false
    }
  }
  accept.onclick = async () => {
    const job = pending
    if (!job || !canvas || accept.disabled) return
    accept.disabled = retake.disabled = reset.disabled = true
    try {
      const result = await encode(canvas, crop)
      if (job === pending && dialog.open) finish(result)
    } catch {
      if (job !== pending) return
      release()
      status.textContent = 'Не удалось подготовить снимок. Попробуйте ещё раз.'
      retake.disabled = false
    }
  }
  retake.onclick = () => capture()
  button('cancel').onclick = () => finish()
  dialog.onclose = () => {
    if (!dialog.open && !pending?.direct) finish()
  }
  function preview(request?: ScreenRequest) {
    const source = guest()
    if (
      !source ||
      pending ||
      document.querySelector('dialog[open]') ||
      source.sessionId !== (request ?? attachment)?.sessionId
    ) {
      if (request) bridge.screenReply(request.id, request.sessionId)
      return
    }
    pending = { guest: source, request }
    element('title').textContent = request ? 'Codex запрашивает снимок ВМ' : 'Обрезать снимок ВМ'
    element('source').textContent = source.title
    accept.textContent = request ? 'Передать один раз' : 'Применить'
    dialog.showModal()
    void capture(!request)
  }
  remove.onclick = clear
  edit.onclick = () => preview()
  let automatic: ScreenRequest | undefined
  async function autoCapture(request: ScreenRequest) {
    const { id, sessionId } = request
    const source = guest()
    if (automatic || pending || !source || source.sessionId !== sessionId || !allowAutomatic(sessionId)) {
      bridge.screenReply(id, sessionId)
      return
    }
    automatic = request
    let url: string | undefined
    try {
      const shot = await source.capture()
      if (automatic === request && allowAutomatic(sessionId)) url = (await encode(shot, undefined, true)).url
    } catch (error) {
      if (automatic === request && allowAutomatic(sessionId) && error instanceof Error) notify(error.message)
    } finally {
      if (automatic === request) {
        automatic = undefined
        bridge.screenReply(id, sessionId, allowAutomatic(sessionId) ? url : undefined)
      }
    }
  }
  bridge.onScreenRequest((request) => {
    if (request.cancel) {
      if (automatic?.id === request.id) automatic = undefined
      if (pending?.request?.id === request.id) finish()
    } else if (request.automatic) void autoCapture(request)
    else preview(request)
  })
  return {
    clear,
    get attachment() {
      return attachment
    },
    get capturing() {
      return !!pending?.direct
    },
    update(wait: boolean, reason: string) {
      const source = guest()
      if (pending && (reason || source?.sessionId !== pending.guest.sessionId)) finish()
      if (attachment && (reason || source?.sessionId !== attachment.sessionId)) clear()
      const capturing = !!pending?.direct
      camera.disabled = wait || capturing || !!reason || !source
      camera.setAttribute('aria-busy', String(capturing))
      camera.title = !source
        ? 'Подключите ВМ, чтобы приложить снимок'
        : reason || (attachment ? 'Заменить снимок ВМ' : 'Прикрепить снимок ВМ')
      camera.setAttribute('aria-label', camera.title)
      edit.disabled = remove.disabled = wait || capturing
    },
  }
}
