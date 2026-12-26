export type Zoom = 'fit' | 'fill' | 'stretch' | 'native' | number
export type Point = { x: number; y: number }
export type Layout = Point & { w: number; h: number; zoom: number }
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
export const middle = { x: 0.5, y: 0.5 }

// Dimensions in CSS pixels. Round boundaries to the physical pixel grid so
// that native mode never interpolates a half-pixel translation on a Retina Mac.
export function layout(
  w: number,
  h: number,
  sw: number,
  sh: number,
  dpr: number,
  mode: Zoom,
  center: Point = middle,
): Layout {
  const scale =
    typeof mode === 'number'
      ? mode / 100
      : mode === 'native'
        ? 1 / dpr
        : mode === 'fill'
          ? Math.max(w / sw, h / sh)
          : Math.min(w / sw, h / sh)
  const snap = (n: number) => Math.round(n * dpr) / dpr
  const axis = (length: number, image: number, focus: number) =>
    snap(image <= length ? (length - image) / 2 : clamp(length / 2 - focus * image, length - image, 0))
  const width = mode === 'stretch' ? w : snap(sw * scale)
  const height = mode === 'stretch' ? h : snap(sh * scale)
  return {
    x: axis(w, width, center.x),
    y: axis(h, height, center.y),
    w: width,
    h: height,
    zoom: (100 * width) / sw,
  }
}
export function normalized(view: Layout, p: Point): Point {
  return { x: clamp((p.x - view.x) / view.w, 0, 1), y: clamp((p.y - view.y) / view.h, 0, 1) }
}
export function remotePoint(view: Layout, p: Point, sw: number, sh: number) {
  const n = normalized(view, p)
  return { x: Math.min(sw - 1, Math.floor(n.x * sw)), y: Math.min(sh - 1, Math.floor(n.y * sh)) }
}
export function guestSize(width: number, height: number, dpr: number) {
  const scale = Math.min(dpr, 5120 / width, 2880 / height)
  return {
    w: clamp(Math.round((width * scale) / 2) * 2, 640, 5120),
    h: clamp(Math.round((height * scale) / 2) * 2, 480, 2880),
  }
}
