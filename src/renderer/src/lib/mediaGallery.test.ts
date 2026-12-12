import { describe, expect, it, vi } from 'vitest'

vi.mock('../state/i18n', () => ({ t: (key: string) => key }))
import {
  MEDIA_DOUBLE_CLICK_ZOOM,
  MEDIA_MAX_ZOOM,
  MEDIA_MIN_ZOOM,
  applyRubberBandOffset,
  clampMediaZoom,
  clampPanOffset,
  computeAnchorZoom,
  computeFilmstripCenterScrollLeft,
  resolveFilmstripScrubIndex
} from './mediaGallery'

describe('mediaGallery Apple Photos interaction math', () => {
  it('clamps zoom strictly to [1, 5]', () => {
    expect(clampMediaZoom(0.2)).toBe(MEDIA_MIN_ZOOM)
    expect(clampMediaZoom(1)).toBe(1)
    expect(clampMediaZoom(2.5)).toBe(2.5)
    expect(clampMediaZoom(8.4)).toBe(MEDIA_MAX_ZOOM)
    expect(clampMediaZoom(Number.NaN)).toBe(MEDIA_MIN_ZOOM)
  })

  it('clamps pan offset to image bounds and resets at 1.0x', () => {
    const viewport = { width: 1000, height: 800 }
    const content = { width: 800, height: 600 }

    expect(clampPanOffset({ x: 120, y: -90 }, 1, viewport, content)).toEqual({ x: 0, y: 0 })

    // At 2x: scaled width = 1600 -> maxX = (1600 - 1000) / 2 = 300
    // scaled height = 1200 -> maxY = (1200 - 800) / 2 = 200
    expect(clampPanOffset({ x: 500, y: -450 }, 2, viewport, content)).toEqual({ x: 300, y: -200 })
    expect(clampPanOffset({ x: -120, y: 80 }, 2, viewport, content)).toEqual({ x: -120, y: 80 })
  })

  it('computes anchor-based zoom keeping pointer point stationary and clamping to bounds', () => {
    const viewport = { width: 1000, height: 800 }
    const content = { width: 1000, height: 800 }

    // Click at (100, -50) from center while at 1.0x -> zoom to 2.5x
    // Expected pan = anchor - anchor * 2.5 = -1.5 * anchor = (-150, 75)
    const zoomed = computeAnchorZoom({
      currentZoom: 1,
      nextZoom: MEDIA_DOUBLE_CLICK_ZOOM,
      currentPan: { x: 0, y: 0 },
      anchorOffsetFromCenter: { x: 100, y: -50 },
      viewport,
      content
    })
    expect(zoomed.zoom).toBe(2.5)
    expect(zoomed.pan).toEqual({ x: -150, y: 75 })

    // Returning to 1.0x resets pan to origin
    const reset = computeAnchorZoom({
      currentZoom: 2.5,
      nextZoom: 1,
      currentPan: zoomed.pan,
      anchorOffsetFromCenter: { x: 100, y: -50 },
      viewport,
      content
    })
    expect(reset).toEqual({ zoom: 1, pan: { x: 0, y: 0 } })
  })

  it('computes zero-animation filmstrip center scrollLeft with clamping', () => {
    // Active thumb at offsetLeft=2400, width=58 inside 600px viewport, total scrollWidth=3000
    // raw = 2400 - (600 - 58) / 2 = 2400 - 271 = 2129 (clamped within [0, 2400])
    expect(computeFilmstripCenterScrollLeft(2400, 58, 600, 3000)).toBe(2129)
    // First item clamps to 0
    expect(computeFilmstripCenterScrollLeft(10, 58, 600, 3000)).toBe(0)
    // Last item clamps to maxScroll = 2400
    expect(computeFilmstripCenterScrollLeft(2920, 58, 600, 3000)).toBe(2400)
  })

  it('resolves filmstrip scrub index from pointer X across items, gaps, and edges', () => {
    const bounds = [
      { left: 10, right: 44 },
      { left: 47, right: 81 },
      { left: 91, right: 149 },
      { left: 159, right: 193 }
    ]
    expect(resolveFilmstripScrubIndex(0, bounds)).toBe(0)
    expect(resolveFilmstripScrubIndex(50, bounds)).toBe(1)
    expect(resolveFilmstripScrubIndex(87, bounds)).toBe(1) // gap closer to item 1 center (64) vs item 2 center (120)
    expect(resolveFilmstripScrubIndex(120, bounds)).toBe(2)
    expect(resolveFilmstripScrubIndex(500, bounds)).toBe(3)
    expect(resolveFilmstripScrubIndex(50, [])).toBe(-1)
  })

  it('applies soft rubber-band damping for edge overscroll', () => {
    const small = applyRubberBandOffset(20, 140)
    const large = applyRubberBandOffset(400, 140)
    expect(small).toBeGreaterThan(0)
    expect(small).toBeLessThan(20)
    expect(large).toBeLessThan(140 * 0.55)
    expect(applyRubberBandOffset(-100, 140)).toBe(-applyRubberBandOffset(100, 140))
  })
})
