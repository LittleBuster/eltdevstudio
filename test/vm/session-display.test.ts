import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionDisplay, type Display } from '../../src/renderer/vm/session-display.ts'
import { layout } from '../../src/renderer/vm/geometry.ts'

const defaults: Display = { zoom: 'fit', filter: 'sharp', automatic: false, retina: false }
const a = 'a'.repeat(64),
  b = 'b'.repeat(64)
function memory() {
  const rows = new Map()
  return {
    rows,
    getItem: (key: string) => rows.get(key),
    setItem: (key: string, value: string) => rows.set(key, value),
  }
}

test('opening a VM stores nothing and only edited fields override later global defaults', () => {
  const store = memory()
  const first = sessionDisplay(a, defaults, store)
  assert.deepEqual(first.display, defaults)
  assert.equal(store.rows.size, 0)
  first.changeDisplay({ filter: 'smooth', muted: true })
  const next: Display = { zoom: 'fill', filter: 'pixel', automatic: true, retina: true }
  assert.deepEqual(sessionDisplay(a, next, store).display, { ...next, filter: 'smooth', muted: true })
  assert.deepEqual(sessionDisplay(b, next, store).display, next)
  assert.equal(defaults.filter, 'sharp')
})

test('same VM tabs merge changes, restore normalized crop, manual size, Retina, mute and automatic sizing', () => {
  const store = memory()
  const first = sessionDisplay(a, defaults, store)
  const second = sessionDisplay(a, defaults, store)
  const customSize = { width: 1760, height: 910 }
  first.changeDisplay({ zoom: 170, center: { x: 0.5, y: 0.5 }, customSize })
  second.changeDisplay({ automatic: true, retina: true, muted: false })
  const center = { x: 0.63, y: 0.41 }
  first.changeDisplay({ zoom: undefined, center })
  const reopened = sessionDisplay(a, defaults, store)
  assert.deepEqual(reopened.display, {
    ...defaults,
    zoom: 170,
    center,
    customSize,
    automatic: true,
    retina: true,
    muted: false,
  })
  const view = layout(900, 600, 1920, 1080, 2, reopened.display.zoom, reopened.display.center)
  assert.ok(Math.abs((450 - view.x) / view.w - center.x) < 0.001)
  assert.ok(Math.abs((300 - view.y) / view.h - center.y) < 0.001)
  reopened.changeDisplay({ zoom: 'fit', center: { x: 0.5, y: 0.5 } })
  assert.deepEqual(sessionDisplay(a, defaults, store).display.center, { x: 0.5, y: 0.5 })
})

test('display preferences reject malformed values, extra connection data and raw host keys', () => {
  const store = memory()
  const token = 'sessionDisplay:' + a
  for (const payload of ['bad JSON', 'null', 'false', '[]']) {
    store.rows.set(token, payload)
    assert.deepEqual(sessionDisplay(a, defaults, store).display, defaults)
  }
  store.rows.set(
    token,
    JSON.stringify({
      host: 'example.invalid',
      password: 'fake',
      clipboard: true,
      filter: 'wrong',
      automatic: 1,
      zoom: 401,
      retina: 'false',
      center: { x: -2, y: 0 },
      customSize: { width: 640, height: 4096 },
    }),
  )
  const tab = sessionDisplay(a, defaults, store)
  assert.deepEqual(tab.display, defaults)
  const extra = { zoom: 'native', host: 'abc.invalid', center: { x: 0.3, y: 0.5, token: 'private' } } as const
  tab.changeDisplay(extra)
  assert.deepEqual(JSON.parse(store.rows.get(token)), { zoom: 'native', center: { x: 0.3, y: 0.5 } })
  sessionDisplay('not-a-digest', defaults, store).changeDisplay({ retina: true })
  assert.equal(store.rows.size, 1)
})

test('unavailable storage leaves per-tab adjustments functional', () => {
  const denied = () => {
    throw Error('disabled')
  }
  const tab = sessionDisplay(a, defaults, { getItem: denied, setItem: denied })
  tab.changeDisplay({ zoom: 'stretch', muted: true })
  assert.deepEqual(tab.display, { ...defaults, zoom: 'stretch', muted: true })
})
