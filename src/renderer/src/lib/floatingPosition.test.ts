import { describe, expect, it } from 'vitest'
import { clampAnchoredPopoverPosition, clampMenuPosition } from './floatingPosition'

describe('clampMenuPosition', () => {
  it('keeps menu at cursor when there is sufficient room', () => {
    expect(
      clampMenuPosition({
        anchorX: 120,
        anchorY: 160,
        menuWidth: 260,
        menuHeight: 200,
        viewportWidth: 1280,
        viewportHeight: 800
      })
    ).toEqual({ left: 120, top: 160 })
  })

  it('flips left and stays inside viewport when a wide menu (e.g. 480px long branch name) overflows right edge', () => {
    const pos = clampMenuPosition({
      anchorX: 1050,
      anchorY: 200,
      menuWidth: 480,
      menuHeight: 220,
      viewportWidth: 1200,
      viewportHeight: 800,
      margin: 8
    })
    expect(pos.left).toBe(570)
    expect(pos.left + 480).toBeLessThanOrEqual(1200 - 8)
    expect(pos.top).toBe(200)
  })

  it('clamps to left margin when flipping left would cross the left edge', () => {
    const pos = clampMenuPosition({
      anchorX: 300,
      anchorY: 100,
      menuWidth: 480,
      menuHeight: 160,
      viewportWidth: 600,
      viewportHeight: 700,
      margin: 12
    })
    expect(pos.left).toBe(12)
    expect(pos.left + 480).toBeLessThanOrEqual(600 - 12)
  })

  it('flips upward using flipY when overflowing bottom edge', () => {
    const pos = clampMenuPosition({
      anchorX: 200,
      anchorY: 720,
      flipY: 690,
      menuWidth: 320,
      menuHeight: 240,
      viewportWidth: 1200,
      viewportHeight: 760,
      margin: 8
    })
    expect(pos).toEqual({ left: 200, top: 450 })
  })

  it('supports alignRight and clamps safely when menu exceeds viewport size', () => {
    const pos = clampMenuPosition({
      anchorX: 400,
      anchorY: 500,
      alignRight: true,
      menuWidth: 900,
      menuHeight: 800,
      viewportWidth: 640,
      viewportHeight: 480,
      margin: 8
    })
    expect(pos).toEqual({ left: 8, top: 8 })
  })
})

describe('clampAnchoredPopoverPosition', () => {
  it('anchors above-right and clamps left edge when wide popover (560px) expands near left edge', () => {
    const pos = clampAnchoredPopoverPosition({
      anchor: { left: 100, right: 260, top: 720, bottom: 748 },
      popoverWidth: 560,
      popoverHeight: 340,
      viewportWidth: 1280,
      viewportHeight: 800,
      placement: 'top-end',
      gap: 6,
      margin: 12
    })
    expect(pos.left).toBe(12)
    expect(pos.placedAbove).toBe(true)
    expect(pos.top).toBe(720 - 6 - 340)
    expect(pos.left + 560).toBeLessThanOrEqual(1280 - 12)
  })

  it('clamps right edge when top-start popover expands near right edge', () => {
    const pos = clampAnchoredPopoverPosition({
      anchor: { left: 900, right: 1040, top: 700, bottom: 728 },
      popoverWidth: 560,
      popoverHeight: 300,
      viewportWidth: 1280,
      viewportHeight: 800,
      placement: 'top-start',
      gap: 6,
      margin: 16
    })
    expect(pos.left).toBe(1280 - 560 - 16)
    expect(pos.left + 560).toBeLessThanOrEqual(1280 - 16)
    expect(pos.placedAbove).toBe(true)
  })

  it('flips from top to bottom when there is not enough room above', () => {
    const pos = clampAnchoredPopoverPosition({
      anchor: { left: 400, right: 560, top: 60, bottom: 88 },
      popoverWidth: 360,
      popoverHeight: 280,
      viewportWidth: 1280,
      viewportHeight: 800,
      placement: 'top-end',
      gap: 6,
      margin: 12
    })
    expect(pos.placedAbove).toBe(false)
    expect(pos.top).toBe(94)
    expect(pos.top + 280).toBeLessThanOrEqual(800 - 12)
  })
  it('keeps a bottom-anchored project menu scrollable inside both viewport margins', () => {
    const pos = clampAnchoredPopoverPosition({
      anchor: { left: 670, right: 790, top: 340, bottom: 370 },
      popoverWidth: 350, popoverHeight: 600,
      viewportWidth: 800, viewportHeight: 390, placement: 'top-start'
    })
    expect(pos).toEqual({ left: 438, top: 12, maxHeight: 322, placedAbove: true })
  })

  it('clamps correctly if an anchor has moved outside the viewport', () => {
    const pos = clampAnchoredPopoverPosition({
      anchor: { left: 48, right: 68, top: 520, bottom: 550 },
      popoverWidth: 240, popoverHeight: 560,
      viewportWidth: 600, viewportHeight: 400, placement: 'top-start'
    })
    expect(pos).toEqual({ left: 48, top: 12, maxHeight: 376, placedAbove: true })
  })

})
