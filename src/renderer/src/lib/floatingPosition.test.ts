import { describe, expect, it } from 'vitest'
import {
  clampAnchoredPopoverPosition,
  clampMenuPosition,
  computeComposerPopoverGeometry,
  computeQuickSkillsLayout
} from './floatingPosition'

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
  it.each([
    { scenario: 'between the driver and model selectors', anchorLeft: 410, viewportWidth: 1280, expectedLeft: 410 },
    { scenario: 'near the left viewport edge', anchorLeft: 6, viewportWidth: 800, expectedLeft: 12 },
    // A 380px chat pane ends at x=620 with the editor docked to its right.
    { scenario: 'in a narrow chat pane beside the editor', anchorLeft: 512, viewportWidth: 800, expectedLeft: 488 }
  ])('keeps the quota popover above its trigger $scenario', ({ anchorLeft, viewportWidth, expectedLeft }) => {
    const anchor = { left: anchorLeft, right: anchorLeft + 24, top: 540, bottom: 568 }
    const popoverWidth = 300
    const popoverHeight = 128
    const margin = 12
    const gap = 6
    const pos = clampAnchoredPopoverPosition({
      anchor,
      popoverWidth,
      popoverHeight,
      viewportWidth,
      viewportHeight: 640,
      placement: 'top-start',
      margin,
      gap
    })

    expect(pos.placedAbove).toBe(true)
    expect(pos.top + popoverHeight + gap).toBe(anchor.top)
    expect(pos.maxHeight).toBeGreaterThanOrEqual(popoverHeight)
    expect(pos.top).toBeGreaterThanOrEqual(margin)
    expect(pos.left).toBe(expectedLeft)
    expect(pos.left).toBeGreaterThanOrEqual(margin)
    expect(pos.left + popoverWidth).toBeLessThanOrEqual(viewportWidth - margin)
  })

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

describe('computeComposerPopoverGeometry & computeQuickSkillsLayout', () => {
  it('renders 3-column master-detail layout on 1040px wide screen when multiple packs exist', () => {
    const geom = computeComposerPopoverGeometry({
      anchor: { left: 260, right: 1300, top: 680, bottom: 780 },
      viewportWidth: 1560,
      mode: 'match'
    })
    expect(geom).toEqual({ left: 260, width: 1040, maxWidth: 1040 })

    const layout = computeQuickSkillsLayout(geom.width, { hasMultiplePacks: true, hasSelection: true })
    expect(layout).toEqual({
      mode: 'triple',
      showPackRail: true,
      showPackSelect: false,
      showDetailPane: true,
      packRailWidth: 196,
      listWidth: 514,
      detailWidth: 330
    })
  })

  it('auto-hides left pack rail on wide screen for single-source categories (e.g. MCP / rules)', () => {
    const layout = computeQuickSkillsLayout(1040, { hasMultiplePacks: false, hasSelection: true })
    expect(layout).toEqual({
      mode: 'double',
      showPackRail: false,
      showPackSelect: false,
      showDetailPane: true,
      packRailWidth: 0,
      listWidth: 710,
      detailWidth: 330
    })
  })

  it('degrades to 2-column layout with pack dropdown on 720px medium split pane', () => {
    const geom = computeComposerPopoverGeometry({
      anchor: { left: 24, right: 744, top: 680, bottom: 780 },
      viewportWidth: 1440,
      mode: 'match'
    })
    expect(geom).toEqual({ left: 24, width: 720, maxWidth: 720 })

    const layout = computeQuickSkillsLayout(geom.width, { hasMultiplePacks: true, hasSelection: true })
    expect(layout).toEqual({
      mode: 'double',
      showPackRail: false,
      showPackSelect: true,
      showDetailPane: true,
      packRailWidth: 0,
      listWidth: 418,
      detailWidth: 302
    })
  })

  it('switches to single-column compact mode on 460px narrow split pane without overflowing composer', () => {
    const geom = computeComposerPopoverGeometry({
      anchor: { left: 20, right: 480, top: 680, bottom: 780 },
      viewportWidth: 1440,
      mode: 'match'
    })
    expect(geom).toEqual({ left: 20, width: 460, maxWidth: 460 })

    const layout = computeQuickSkillsLayout(geom.width, { hasMultiplePacks: true, hasSelection: true })
    expect(layout).toEqual({
      mode: 'single',
      showPackRail: false,
      showPackSelect: true,
      showDetailPane: false,
      packRailWidth: 0,
      listWidth: 460,
      detailWidth: 0
    })
  })

  it('enforces exact 560px (1->2 col) and 860px (2->3 col) breakpoints', () => {
    expect(computeQuickSkillsLayout(559).mode).toBe('single')
    expect(computeQuickSkillsLayout(560).mode).toBe('double')
    expect(computeQuickSkillsLayout(859).mode).toBe('double')
    expect(computeQuickSkillsLayout(860).mode).toBe('triple')
  })

  it('constrains @ and # inline popovers within composer width when split pane narrows', () => {
    const narrow = computeComposerPopoverGeometry({
      anchor: { left: 16, right: 476, top: 680, bottom: 780 },
      viewportWidth: 1440,
      mode: 'constrain',
      naturalWidth: 560
    })
    expect(narrow).toEqual({ left: 16, width: 460, maxWidth: 460 })

    const wide = computeComposerPopoverGeometry({
      anchor: { left: 260, right: 1300, top: 680, bottom: 780 },
      viewportWidth: 1560,
      mode: 'constrain',
      naturalWidth: 560
    })
    expect(wide).toEqual({ left: 260, width: 560, maxWidth: 1040 })
  })
})
