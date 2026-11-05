import { describe, expect, it } from 'vitest'
import { IDENTITY, MAX_SCALE, clampView, panBy, toggleAt, zoomAt } from './zoom'

describe('zoom math', () => {
  it('keeps the zoom point fixed on screen', () => {
    const v = zoomAt(IDENTITY, 100, 50, 2, 400, 300)
    expect(v).toEqual({ s: 2, x: -100, y: -50 })
    // The content point under (100, 50) before is still there: x + s·q = p.
    expect(v.x + v.s * 100).toBe(100)
    expect(v.y + v.s * 50).toBe(50)
  })

  it('clamps scale to [1, MAX_SCALE]', () => {
    expect(zoomAt(IDENTITY, 0, 0, 0.5, 400, 300).s).toBe(1)
    expect(zoomAt(IDENTITY, 0, 0, 100, 400, 300).s).toBe(MAX_SCALE)
  })

  it('never pans past the content edges', () => {
    const v = zoomAt(IDENTITY, 0, 0, 2, 400, 300)
    expect(panBy(v, 50, 50, 400, 300)).toEqual({ s: 2, x: 0, y: 0 })
    expect(panBy(v, -1000, -1000, 400, 300)).toEqual({ s: 2, x: -400, y: -300 })
    expect(panBy(IDENTITY, 30, 30, 400, 300)).toEqual(IDENTITY)
  })

  it('clampView resets the translate at 1x', () => {
    expect(clampView({ s: 1, x: -20, y: 10 }, 400, 300)).toEqual(IDENTITY)
  })

  it('double-tap toggles 1x and 2.5x', () => {
    const z = toggleAt(IDENTITY, 200, 150, 400, 300)
    expect(z.s).toBe(2.5)
    expect(z.x + z.s * 200).toBeCloseTo(200)
    expect(toggleAt(z, 10, 10, 400, 300)).toEqual(IDENTITY)
  })

  it('zooming out from a panned state re-clamps the translate', () => {
    // 4x, panned to the far bottom-right corner.
    const v = panBy(zoomAt(IDENTITY, 0, 0, 4, 400, 300), -5000, -5000, 400, 300)
    expect(v).toEqual({ s: 4, x: -1200, y: -900 })
    // Out to 2x around the top-left: the raw translate (-600, -450) would
    // leave a gutter, so it is pulled back inside [w(1-s), 0].
    const out = zoomAt(v, 0, 0, 0.5, 400, 300)
    expect(out).toEqual({ s: 2, x: -400, y: -300 })
    expect(zoomAt(v, 0, 0, 0.1, 400, 300)).toEqual(IDENTITY)
  })

  it('clampView at an intermediate scale bounds each axis', () => {
    expect(clampView({ s: 1.5, x: -500, y: 40 }, 400, 300)).toEqual({ s: 1.5, x: -200, y: 0 })
    expect(clampView({ s: 1.5, x: -100, y: -100 }, 400, 300)).toEqual({ s: 1.5, x: -100, y: -100 })
  })
})
