/**
 * Zoom/pan math for an element transformed with
 * `translate(x, y) scale(s)` and `transform-origin: 0 0`, inside a box of
 * the same unscaled size (w × h). A point q of the content sits on screen
 * at x + s·q, so zooming by k around a screen point p keeps p fixed when
 * the translate becomes p − (p − t)·k.
 *
 * Used by `useZoomPan` (the Triage image, inline and in the lightbox).
 */
export interface ZoomView {
  s: number
  x: number
  y: number
}

export const MIN_SCALE = 1
export const MAX_SCALE = 5
/** Double-tap target. */
export const TAP_SCALE = 2.5

export const IDENTITY: ZoomView = { s: 1, x: 0, y: 0 }

/** Keep the content covering the box: no empty gutter once zoomed in. */
export function clampView(v: ZoomView, w: number, h: number): ZoomView {
  const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.s))
  const clamp = (t: number, size: number) => Math.min(0, Math.max(size * (1 - s), t))
  return { s, x: clamp(v.x, w), y: clamp(v.y, h) }
}

/** Zoom by factor k around box point (px, py), clamped. */
export function zoomAt(v: ZoomView, px: number, py: number, k: number, w: number, h: number): ZoomView {
  const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.s * k))
  const real = s / v.s
  return clampView({ s, x: px - (px - v.x) * real, y: py - (py - v.y) * real }, w, h)
}

/** Pan by (dx, dy) screen pixels, clamped. */
export function panBy(v: ZoomView, dx: number, dy: number, w: number, h: number): ZoomView {
  return clampView({ s: v.s, x: v.x + dx, y: v.y + dy }, w, h)
}

/** Double-tap: back to 1× when zoomed, else TAP_SCALE around the tap. */
export function toggleAt(v: ZoomView, px: number, py: number, w: number, h: number): ZoomView {
  if (v.s > 1.01) return { ...IDENTITY }
  return zoomAt(v, px, py, TAP_SCALE / v.s, w, h)
}
