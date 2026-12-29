import test from 'node:test'
import assert from 'node:assert/strict'
import {
  type Zoom,
  type Point,
  type Layout,
  guestSize,
  layout,
  normalized,
  remotePoint,
} from '../../src/renderer/vm/geometry.ts'
import { scans, shortcuts } from '../../src/renderer/vm/keys.ts'

const fhd = (mode: Zoom, dpr = 2, center?: Point) => layout(1440, 900, 1920, 1080, dpr, mode, center)
const mouse = (view: Layout, x: number, y: number) => remotePoint(view, { x, y }, 1920, 1080)

test('Fit preserves Full HD proportions and maps letterboxing to the nearest guest edge', () => {
  const view = fhd('fit')
  assert.deepEqual(view, { x: 0, y: 45, w: 1440, h: 810, zoom: 75 })
  assert.deepEqual(mouse(view, 720, 450), { x: 960, y: 540 })
  assert.deepEqual(mouse(view, 0, 0), { x: 0, y: 0 })
  assert.deepEqual(mouse(view, 1439.5, 895), { x: 1919, y: 1079 })
  assert.deepEqual(mouse(view, 1440, 855), { x: 1919, y: 1079 })
})

test('Fill crops both sides of Full HD on a 16:10 screen and offsets pointer input', () => {
  const view = fhd('fill')
  assert.deepEqual(view, { x: -80, y: 0, w: 1600, h: 900, zoom: (100 * 1600) / 1920 })
  assert.deepEqual(mouse(view, 0, 0), { x: 96, y: 0 })
  assert.deepEqual(mouse(view, 1439.5, 899.5), { x: 1823, y: 1079 })
  assert.deepEqual(mouse(view, 720, 450), { x: 960, y: 540 })
})

test('Stretch uses both viewport dimensions and maps axes independently', () => {
  const view = fhd('stretch')
  assert.deepEqual(view, { x: 0, y: 0, w: 1440, h: 900, zoom: 75 })
  assert.deepEqual(mouse(view, 360, 675), { x: 480, y: 810 })
  assert.deepEqual(normalized(view, { x: -1, y: 901 }), { x: 0, y: 1 })
})

test('Native uses physical pixels, while 100% uses CSS pixels', () => {
  const retina = fhd('native')
  assert.deepEqual(retina, { x: 240, y: 180, w: 960, h: 540, zoom: 50 })
  assert.deepEqual(mouse(retina, 240.5, 180.5), { x: 1, y: 1 })
  assert.deepEqual(mouse(retina, 1199.5, 719.5), { x: 1919, y: 1079 })
  assert.deepEqual(fhd('native', 1), fhd(100))
  assert.deepEqual(fhd(100), { x: -240, y: -90, w: 1920, h: 1080, zoom: 100 })
  assert.deepEqual(fhd(100, 1), fhd(100, 2))
})

test('Zoom and pan stop at the two image boundaries and keep smaller axes centered', () => {
  assert.deepEqual(fhd(200, 2, { x: 0, y: 0 }), { x: 0, y: 0, w: 3840, h: 2160, zoom: 200 })
  const end = fhd(200, 2, { x: 1, y: 1 })
  assert.deepEqual(end, { x: -2400, y: -1260, w: 3840, h: 2160, zoom: 200 })
  assert.deepEqual(mouse(end, 1440, 900), { x: 1919, y: 1079 })
  assert.deepEqual(fhd(50, 2, { x: 1, y: 0 }), fhd(50))
  assert.deepEqual(fhd(80, 2, { x: 0, y: 1 }), { x: 0, y: 18, w: 1536, h: 864, zoom: 80 })
})

test('Fractional fit and zoom land on the Retina pixel grid', () => {
  for (const zoom of ['fit', 'fill', 'native', 83.3, 204.7] as const) {
    const { x, y, w, h } = layout(1201, 773, 1920, 1080, 2, zoom)
    for (const value of [x, y, w, h]) assert.ok(Number.isInteger(value * 2))
  }
})

test('Guest resize rounds to even dimensions, applies Retina and caps large displays proportionally', () => {
  assert.deepEqual(guestSize(1280, 800, 1), { w: 1280, h: 800 })
  assert.deepEqual(guestSize(1280, 800, 2), { w: 2560, h: 1600 })
  assert.deepEqual(guestSize(1333, 721, 1), { w: 1334, h: 722 })
  assert.deepEqual(guestSize(300, 240, 1), { w: 640, h: 480 })
  assert.deepEqual(guestSize(3840, 2160, 2), { w: 5120, h: 2880 })
  assert.deepEqual(guestSize(3000, 2000, 2), { w: 4320, h: 2880 })
  assert.deepEqual(guestSize(3200, 1400, 2), { w: 5120, h: 2240 })
})

test('SPICE keys use physical positions and distinguish extended keys from the numeric keypad', () => {
  assert.equal(scans.KeyQ, 0x10)
  assert.equal(scans.KeyZ, 0x2c)
  assert.equal(scans.F12, 0x58)
  assert.equal(scans.Enter, 0x1c)
  assert.equal(scans.NumpadEnter, 0x11c)
  assert.equal(scans.Numpad4, 0x4b)
  assert.equal(scans.ArrowLeft, 0x14b)
  assert.equal(scans.ControlLeft, 0x1d)
  assert.equal(scans.ControlRight, 0x11d)
  assert.equal(scans.AltRight, 0x138)
  assert.deepEqual(shortcuts['ctrl-alt-del'], [scans.ControlLeft, scans.AltLeft, scans.Delete])
  assert.deepEqual(shortcuts['ctrl-shift-v'], [scans.ControlLeft, scans.ShiftLeft, scans.KeyV])
  assert.deepEqual(shortcuts['alt-tab'], [scans.AltLeft, scans.Tab])
})
