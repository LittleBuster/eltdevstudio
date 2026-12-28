import type { BrowserWindow, Display, Rectangle, Screen } from 'electron'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const minimumWindow = { minWidth: 920, minHeight: 600 }
type State = { bounds: Rectangle; maximized: boolean; fullscreen: boolean }

// macOS positions "centered" windows above the midpoint. Center the artwork
// on the physical display, using the work area only to avoid clipping.
export function splashBounds({ bounds, workArea }: Pick<Display, 'bounds' | 'workArea'>): Rectangle {
  const aspect = 0.53
  const width = Math.floor(Math.min(880, workArea.width * 0.94, workArea.height * 0.94 / aspect))
  const height = Math.round(width * aspect)
  const x = bounds.x + Math.round((bounds.width - width) / 2)
  const y = bounds.y + Math.round((bounds.height - height) / 2)
  return {
    x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height)),
    width,
    height,
  }
}

function read(path: string): State | undefined {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 4096) return
    const { bounds, maximized, fullscreen } = JSON.parse(readFileSync(path, 'utf8'))
    const { x, y, width, height } = bounds
    if (![x, y, width, height].every((v) => Number.isInteger(v) && Math.abs(v) <= 1_000_000)) return
    if (width <= 0 || height <= 0) return
    return { bounds: { x, y, width, height }, maximized: maximized === true, fullscreen: fullscreen === true }
  } catch {
    return
  }
}

function write(path: string, state: State) {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

// Coordinates are in Electron's device-independent units. Displays to the
// left or above the primary display legitimately have negative origins.
function fit(screen: Screen, bounds?: Rectangle): Rectangle {
  const area = (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea
  const width = Math.max(minimumWindow.minWidth, Math.min(bounds?.width ?? 1320, area.width))
  const height = Math.max(minimumWindow.minHeight, Math.min(bounds?.height ?? 840, area.height))
  const dx = Math.max(0, area.width - width)
  const dy = Math.max(0, area.height - height)
  const visible =
    bounds &&
    bounds.x + bounds.width > area.x &&
    bounds.x < area.x + area.width &&
    bounds.y + bounds.height > area.y &&
    bounds.y < area.y + area.height
  return {
    x: area.x + (visible ? Math.min(dx, Math.max(0, bounds.x - area.x)) : Math.round(dx / 2)),
    y: area.y + (visible ? Math.min(dy, Math.max(0, bounds.y - area.y)) : Math.round(dy / 2)),
    width,
    height,
  }
}

export function windowState(root: string, screen: Screen) {
  const path = join(root, 'window-state.json')
  const saved = read(path)
  const initial: State = {
    bounds: fit(screen, saved?.bounds),
    maximized: saved?.maximized ?? false,
    fullscreen: saved?.fullscreen ?? false,
  }
  function watch(win: BrowserWindow) {
    const state = { ...initial }
    let timer: NodeJS.Timeout | undefined
    let closing = false
    function save() {
      if (closing || win.isDestroyed()) return
      // Keep the last normal bounds and zoom state while the window is in
      // a macOS full-screen Space, minimized or animating between states.
      if (!state.fullscreen && !win.isFullScreen() && !win.isMinimized()) {
        state.maximized = win.isMaximized()
        if (!state.maximized) state.bounds = win.getNormalBounds()
      }
      write(path, state)
    }
    function defer() {
      clearTimeout(timer)
      if (!closing) timer = setTimeout(save, 350).unref()
    }
    function refit() {
      if (closing || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return
      const current = win.getNormalBounds()
      const next = fit(screen, current)
      if (
        next.x !== current.x ||
        next.y !== current.y ||
        next.width !== current.width ||
        next.height !== current.height
      )
        win.setBounds(next)
    }
    // macOS may exit full screen while closing. Flush before that transition.
    function finish() {
      if (closing) return
      clearTimeout(timer)
      save()
      closing = true
      screen.off('display-removed', refit)
      screen.off('display-metrics-changed', refit)
    }
    win.on('move', defer)
    win.on('resize', defer)
    win.on('maximize', () => {
      if (!state.fullscreen) state.maximized = true
      defer()
    })
    win.on('unmaximize', () => {
      if (!state.fullscreen) state.maximized = false
      defer()
    })
    win.on('restore', defer)
    win.on('enter-full-screen', () => {
      state.fullscreen = true
      defer()
    })
    win.on('leave-full-screen', () => {
      state.fullscreen = false
      defer()
    })
    win.once('close', finish)
    win.once('closed', finish)
    screen.on('display-removed', refit)
    screen.on('display-metrics-changed', refit)
    return finish
  }
  return { ...initial, watch }
}
