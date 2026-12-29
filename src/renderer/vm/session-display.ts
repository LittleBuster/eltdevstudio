import type { Zoom, Point } from './geometry.ts'
import type { Filter } from './display.ts'

export type Display = { zoom: Zoom; automatic: boolean; retina: boolean; filter: Filter }
export type SessionDisplay = Display & {
  center?: Point
  muted?: boolean
  customSize?: { width: number; height: number }
}
type Overrides = Partial<SessionDisplay>
type Store = Pick<Storage, 'getItem' | 'setItem'>

// Keep only display choices. Never serialize a .vv session, even by accident.
function validated(value: unknown): Overrides {
  const clean: Overrides = {}
  if (!value || typeof value !== 'object') return clean
  const raw = value as Overrides
  const { zoom, filter, center, customSize } = raw
  if (
    zoom === 'fit' ||
    zoom === 'fill' ||
    zoom === 'native' ||
    zoom === 'stretch' ||
    (typeof zoom === 'number' && zoom >= 25 && zoom <= 400)
  )
    clean.zoom = zoom
  if (filter === 'sharp' || filter === 'smooth' || filter === 'pixel') clean.filter = filter
  for (const key of ['automatic', 'retina', 'muted'] as const) {
    if (typeof raw[key] === 'boolean') clean[key] = raw[key]
  }
  if (center && [center.x, center.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
    clean.center = { x: center.x, y: center.y }
  if (customSize) {
    const { width, height } = customSize
    if (
      Number.isInteger(width) &&
      width >= 640 &&
      width <= 5120 &&
      Number.isInteger(height) &&
      height >= 480 &&
      height <= 2880
    )
      clean.customSize = { width, height }
  }
  return clean
}

function localStore() {
  try {
    if (location.search !== '?smoke') return localStorage
  } catch {
    /* Continue without persistent storage. */
  }
}

export function sessionDisplay(
  displayKey: string,
  defaults: Display,
  store: Store | undefined = localStore(),
) {
  const key = /^[a-f0-9]{64}$/.test(displayKey) ? 'sessionDisplay:' + displayKey : undefined
  function read(): Overrides {
    if (!key || !store) return {}
    try {
      return validated(JSON.parse(store.getItem(key) || '{}'))
    } catch {
      return {}
    }
  }
  const display: SessionDisplay = { ...defaults, ...read() }
  function changeDisplay(changes: Overrides) {
    const patch = validated(changes)
    Object.assign(display, patch)
    if (!key || !store || !Object.keys(patch).length) return
    try {
      // Another tab can edit this VM. Merge just the fields changed by the
      // user so the rest continue to inherit the defaults on next open.
      store.setItem(key, JSON.stringify({ ...read(), ...patch }))
    } catch {
      /* In-memory controls continue to work if the store is full. */
    }
  }
  return { display, changeDisplay }
}
