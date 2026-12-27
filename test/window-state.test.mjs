import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { windowState } from '../src/window-state.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sb512-window-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'window-state.json')
  const area = { x: 0, y: 30, width: 1440, height: 900 }
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ workArea: area }),
    getDisplayMatching: () => ({ workArea: area }),
  })
  const load = () => windowState(root, screen)
  const win = Object.assign(new EventEmitter(), {
    bounds: load().bounds,
    isDestroyed: () => false,
    isMinimized: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
    getNormalBounds: () => ({ ...win.bounds }),
    setBounds: (b) => {
      win.bounds = b
      win.emit('resize')
    },
  })
  return { path, load, area, screen, win }
}

test('window close flushes pending normal bounds and only stores window settings', (t) => {
  const { win, load, path, screen } = fixture(t)
  load().watch(win)
  win.setBounds({ x: 130, y: 51, width: 1210, height: 722 })
  win.emit('close')
  assert.deepEqual(load().bounds, win.bounds)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    bounds: win.bounds,
    maximized: false,
    fullscreen: false,
  })
  assert.equal(screen.listenerCount('display-removed'), 0)
})

test('quit in a fullscreen Space preserves normal bounds and maximized state during teardown', (t) => {
  const { win, load, path } = fixture(t)
  const bounds = { x: 150, y: 60, width: 1100, height: 780 }
  writeFileSync(path, JSON.stringify({ bounds, maximized: false, fullscreen: false }))
  const beforeQuit = load().watch(win)
  win.emit('maximize')
  win.emit('enter-full-screen')
  win.setBounds({ x: 0, y: 0, width: 1440, height: 960 })
  beforeQuit()
  win.emit('leave-full-screen')
  win.emit('close')
  const restored = load()
  assert.deepEqual(restored.bounds, bounds)
  assert.equal(restored.fullscreen, true)
  assert.equal(restored.maximized, true)
  restored.watch(win)
  win.setBounds(bounds)
  win.emit('leave-full-screen')
  win.emit('close')
  assert.equal(load().fullscreen, false)
  assert.equal(load().maximized, false)
})

test('external display coordinates are valid and unplugging recovers the window on the new work area', (t) => {
  const { win, load, path, screen, area } = fixture(t)
  Object.assign(area, { x: -1680, y: -250, width: 1680, height: 1024 })
  const bounds = { x: -1650, y: -202, width: 1480, height: 940 }
  writeFileSync(path, JSON.stringify({ bounds }))
  const restored = load()
  assert.deepEqual(restored.bounds, bounds)
  win.setBounds(bounds)
  restored.watch(win)
  Object.assign(area, { x: 0, y: 38, width: 1280, height: 760 })
  const fitted = { x: 0, y: 38, width: 1280, height: 760 }
  assert.deepEqual(load().bounds, fitted)
  screen.emit('display-removed')
  assert.deepEqual(win.bounds, fitted)
  win.emit('close')
})

test('invalid preferences cannot force a bad window or fullscreen mode', (t) => {
  const { load, path } = fixture(t)
  const fallback = load().bounds
  for (const payload of [
    'bad JSON',
    '{"fullscreen":true}',
    '{"bounds":{"x":1e99,"y":0,"width":0,"height":-1}}',
  ]) {
    writeFileSync(path, payload)
    assert.deepEqual(load().bounds, fallback)
    assert.equal(load().fullscreen, false)
  }
  writeFileSync(
    path,
    JSON.stringify({ bounds: { x: -20, y: 600, width: 170, height: 230 }, maximized: 'yes' }),
  )
  assert.deepEqual(load().bounds, { x: 0, y: 330, width: 920, height: 600 })
  assert.equal(load().maximized, false)
})
