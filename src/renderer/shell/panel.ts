import { clamp } from '../vm/geometry.ts'

export const panelTitles = {
  display: 'Изображение',
  clipboard: 'Буфер обмена',
  mcp: 'Buffer512',
  codex: 'Codex',
  stats: 'Статистика',
  settings: 'Настройки',
}
export type Panel = keyof typeof panelTitles
type Side = Exclude<Panel, 'codex'>
export type PanelLayout = {
  panel?: Panel
  codexMain: boolean
  vmOnly: boolean
  previousPanel: Side
  editDefaults: boolean
  previousDefaults: boolean
}
const isPanel = (p: unknown): p is Panel => typeof p === 'string' && Object.hasOwn(panelTitles, p)
export function readLayout(value: string | null): PanelLayout {
  const fallback: PanelLayout = {
    panel: undefined,
    codexMain: false,
    vmOnly: false,
    previousPanel: 'mcp',
    editDefaults: false,
    previousDefaults: false,
  }
  try {
    const raw = JSON.parse(value || '{}')
    if (!raw || typeof raw !== 'object') return fallback
    const panel = isPanel(raw.panel) ? raw.panel : undefined
    return {
      panel,
      codexMain: raw.codexMain === true && panel !== 'codex',
      vmOnly: raw.vmOnly === true && !panel && raw.codexMain !== true,
      previousPanel: isPanel(raw.previousPanel) && raw.previousPanel !== 'codex' ? raw.previousPanel : 'mcp',
      editDefaults: panel === 'display' && raw.editDefaults === true,
      previousDefaults: raw.previousPanel === 'display' && raw.previousDefaults === true,
    }
  } catch {
    return fallback
  }
}

// Keep the user's requested width independent of temporary window constraints.
// Deleting an override hands sizing back to each panel's responsive CSS rule.
export function panelBounds(name: Panel, width: number) {
  const min = name === 'mcp' ? 340 : name === 'codex' ? 360 : 300
  return { min, max: Math.max(min, width - 460) }
}

export function panelResizer(aside: HTMLElement) {
  const main = aside.parentElement!
  const grip = aside.querySelector<HTMLElement>('#panel-resizer')!
  const widths: Partial<Record<Panel, number>> = {}
  let name: Panel | undefined
  try {
    const raw = JSON.parse(localStorage.getItem('panelWidths') || '{}')
    for (const key of Object.keys(panelTitles) as Panel[]) {
      if (Number.isSafeInteger(raw?.[key]) && raw[key] >= 300 && raw[key] <= 32768) widths[key] = raw[key]
    }
  } catch {
    /* No persisted widths. */
  }

  function apply(px = name && widths[name]) {
    if (!name) {
      main.style.removeProperty('--panel-width')
      return
    }
    const { min, max } = panelBounds(name, window.innerWidth)
    if (px == null) main.style.removeProperty('--panel-width')
    else main.style.setProperty('--panel-width', clamp(Math.round(px), min, max) + 'px')
    announceSize(grip, min, max, aside.offsetWidth)
  }
  function save(px?: number) {
    if (!name) return
    if (px == null) {
      delete widths[name]
      apply()
    } else {
      apply(px)
      widths[name] = aside.offsetWidth
    }
    try {
      localStorage.setItem('panelWidths', JSON.stringify(widths))
    } catch {
      /* Session only. */
    }
  }
  const cancel = resizeHandle(grip, aside, apply, save)
  window.addEventListener('resize', () => {
    cancel()
    apply()
  })
  return (panel?: Panel) => {
    cancel()
    name = panel
    apply()
  }
}

export function announceSize(grip: HTMLElement, min: number, max: number, value: number) {
  grip.setAttribute('aria-valuemin', String(min))
  grip.setAttribute('aria-valuemax', String(max))
  grip.setAttribute('aria-valuenow', String(value))
  grip.setAttribute('aria-valuetext', value + ' пикс.')
}

// Pointer capture keeps mouse moves and the final button-up away from the guest canvas.
export function resizeHandle(
  grip: HTMLElement,
  pane: HTMLElement,
  preview: (px?: number) => void,
  save: (px?: number) => void,
  edge: 'leading' | 'trailing' = 'leading',
) {
  const direction = edge === 'leading' ? 1 : -1
  let drag: { id: number; at: number; start: number } | undefined
  const vertical = grip.getAttribute('aria-orientation') === 'vertical'
  const size = () => (vertical ? pane.offsetWidth : pane.offsetHeight)
  const coordinate = (e: PointerEvent) => (vertical ? e.clientX : e.clientY)
  function finish(commit: boolean) {
    if (!drag) return
    const { id, start } = drag
    drag = undefined
    grip.classList.remove('dragging')
    if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id)
    if (commit && start !== size()) save(size())
    else preview()
  }
  grip.onpointerdown = (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return
    e.preventDefault()
    grip.focus({ preventScroll: true })
    grip.setPointerCapture(e.pointerId)
    drag = { id: e.pointerId, at: coordinate(e), start: size() }
    grip.classList.add('dragging')
  }
  grip.onpointermove = (e) => {
    if (drag?.id === e.pointerId) preview(drag.start + direction * (drag.at - coordinate(e)))
  }
  grip.onpointerup = (e) => {
    if (drag?.id === e.pointerId) finish(true)
  }
  grip.onpointercancel = grip.onlostpointercapture = (e) => {
    if (drag?.id === e.pointerId) finish(false)
  }
  grip.ondblclick = () => save()
  grip.onkeydown = (e) => {
    const step = direction * (e.shiftKey ? 40 : 10)
    if (drag) {
      if (e.key !== 'Escape') return
      finish(false)
    } else if (e.key === (vertical ? 'ArrowLeft' : 'ArrowUp')) save(size() + step)
    else if (e.key === (vertical ? 'ArrowRight' : 'ArrowDown')) save(size() - step)
    else if (e.key === 'Home') save(Number(grip.getAttribute('aria-valuemin')))
    else if (e.key === 'End') save(Number(grip.getAttribute('aria-valuemax')))
    else if (e.key === 'Enter') save()
    else return
    e.preventDefault()
  }
  window.addEventListener('blur', () => finish(false))
  return () => finish(false)
}
