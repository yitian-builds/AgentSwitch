export interface MenuPositionInput {
  anchorX: number
  anchorY: number
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
  alignRight?: boolean
  flipX?: number
  flipY?: number
}

export interface ClampedMenuPosition {
  left: number
  top: number
}

/**
 * Clamp a fixed-position context menu inside the viewport using its measured size.
 * Flips horizontally/vertically when the menu would overflow the right or bottom edge.
 */
export function clampMenuPosition({
  anchorX,
  anchorY,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  margin = 8,
  alignRight = false,
  flipX,
  flipY
}: MenuPositionInput): ClampedMenuPosition {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin)
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin)

  let left = alignRight ? anchorX - menuWidth : anchorX
  if (!alignRight && left + menuWidth > viewportWidth - margin) {
    left = flipX !== undefined ? flipX - menuWidth : anchorX - menuWidth
  }
  left = Math.min(Math.max(margin, left), maxLeft)

  let top = anchorY
  if (top + menuHeight > viewportHeight - margin) {
    top = flipY !== undefined ? flipY - menuHeight : anchorY - menuHeight
  }
  top = Math.min(Math.max(margin, top), maxTop)

  return { left, top }
}

export type PopoverPlacement = 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end'

export interface AnchorRectLike {
  left: number
  right: number
  top: number
  bottom: number
}

export interface AnchoredPopoverInput {
  anchor: AnchorRectLike
  popoverWidth: number
  popoverHeight: number
  viewportWidth: number
  viewportHeight: number
  placement?: PopoverPlacement
  gap?: number
  margin?: number
  allowFlip?: boolean
}

export interface ClampedPopoverPosition {
  left: number
  top: number
  maxHeight: number
  placedAbove: boolean
}

/**
 * Position a fixed-position popover relative to an anchor element using the popover's
 * measured width/height, flipping vertically if needed and clamping within viewport bounds.
 */
export function clampAnchoredPopoverPosition({
  anchor,
  popoverWidth,
  popoverHeight,
  viewportWidth,
  viewportHeight,
  placement = 'top-end',
  gap = 6,
  margin = 12,
  allowFlip = true
}: AnchoredPopoverInput): ClampedPopoverPosition {
  const preferTop = placement.startsWith('top')
  const alignEnd = placement.endsWith('end')

  const maxLeft = Math.max(margin, viewportWidth - popoverWidth - margin)
  const rawLeft = alignEnd ? anchor.right - popoverWidth : anchor.left
  const left = Math.min(Math.max(margin, rawLeft), maxLeft)

  const viewportSpace = Math.max(0, viewportHeight - 2 * margin)
  const spaceAbove = Math.min(viewportSpace, Math.max(0, anchor.top - gap - margin))
  const spaceBelow = Math.min(viewportSpace, Math.max(0, viewportHeight - anchor.bottom - gap - margin))

  let placedAbove = preferTop
  if (allowFlip && preferTop && popoverHeight > spaceAbove && spaceBelow > spaceAbove) {
    placedAbove = false
  } else if (allowFlip && !preferTop && popoverHeight > spaceBelow && spaceAbove > spaceBelow) {
    placedAbove = true
  }

  const placementSpace = placedAbove ? spaceAbove : spaceBelow
  const availableHeight = allowFlip ? placementSpace || viewportSpace : placementSpace
  const effectiveHeight = Math.min(popoverHeight, availableHeight)
  const rawTop = placedAbove ? anchor.top - gap - effectiveHeight : anchor.bottom + gap
  const maxTop = Math.max(margin, viewportHeight - effectiveHeight - margin)
  const top = Math.min(Math.max(margin, rawTop), maxTop)

  return {
    left,
    top,
    maxHeight: availableHeight,
    placedAbove
  }
}

export const QUICK_SKILLS_TRIPLE_MIN_WIDTH = 860
export const QUICK_SKILLS_DOUBLE_MIN_WIDTH = 560
export const QUICK_SKILLS_PACK_RAIL_WIDTH = 196
export const QUICK_SKILLS_DETAIL_WIDTH = 330

export interface ComposerPopoverGeometryInput {
  anchor: AnchorRectLike
  viewportWidth: number
  mode: 'match' | 'constrain'
  naturalWidth?: number
  margin?: number
}

export interface ComposerPopoverGeometry {
  left: number
  width: number
  maxWidth: number
}

/**
 * Computes horizontal bounds for popovers anchored to the composer surface.
 * - `match`: 1:1 width & horizontal edge alignment with the anchor (clamped to viewport).
 * - `constrain`: caps maxWidth to the anchor width and keeps the popover inside the anchor's edges.
 */
export function computeComposerPopoverGeometry({
  anchor,
  viewportWidth,
  mode,
  naturalWidth = 0,
  margin = 12
}: ComposerPopoverGeometryInput): ComposerPopoverGeometry {
  const anchorWidth = Math.max(0, anchor.right - anchor.left)
  const viewportLimit = Math.max(0, viewportWidth - 2 * margin)
  const maxWidth = Math.min(anchorWidth, viewportLimit)

  if (mode === 'match') {
    const maxLeft = Math.max(margin, viewportWidth - maxWidth - margin)
    const left = Math.min(Math.max(margin, anchor.left), maxLeft)
    return { left, width: maxWidth, maxWidth }
  }

  const width = Math.min(Math.max(0, naturalWidth), maxWidth)
  const anchorMaxLeft = Math.max(anchor.left, anchor.right - width)
  const viewportMaxLeft = Math.max(margin, viewportWidth - width - margin)
  const left = Math.min(Math.max(margin, anchor.left), Math.min(anchorMaxLeft, viewportMaxLeft))
  return { left, width, maxWidth }
}

export type QuickSkillsLayoutMode = 'triple' | 'double' | 'single'

export interface QuickSkillsLayoutOptions {
  hasMultiplePacks?: boolean
  hasSelection?: boolean
}

export interface QuickSkillsLayout {
  mode: QuickSkillsLayoutMode
  showPackRail: boolean
  showPackSelect: boolean
  showDetailPane: boolean
  packRailWidth: number
  listWidth: number
  detailWidth: number
}

/**
 * Computes the responsive column layout for the quick-capabilities popover:
 * - >= 860px with multiple packs: 3-column master-detail (196px pack rail + flex list + 330px detail)
 * - >= 860px with single source: 2-column (auto-hides pack rail, returns space to list + 330px detail)
 * - 560px–859px: 2-column (list + detail) with compact pack dropdown when multiple packs exist
 * - < 560px: 1-column compact list (with compact pack dropdown when multiple packs exist)
 */
export function computeQuickSkillsLayout(
  panelWidth: number,
  options: QuickSkillsLayoutOptions = {}
): QuickSkillsLayout {
  const safeWidth = Math.max(0, Math.round(panelWidth))
  const hasMultiplePacks = options.hasMultiplePacks ?? true
  const hasSelection = options.hasSelection ?? true

  if (safeWidth < QUICK_SKILLS_DOUBLE_MIN_WIDTH) {
    return {
      mode: 'single',
      showPackRail: false,
      showPackSelect: hasMultiplePacks,
      showDetailPane: false,
      packRailWidth: 0,
      listWidth: safeWidth,
      detailWidth: 0
    }
  }

  if (safeWidth < QUICK_SKILLS_TRIPLE_MIN_WIDTH) {
    const detailWidth = hasSelection ? Math.min(QUICK_SKILLS_DETAIL_WIDTH, Math.round(safeWidth * 0.42)) : 0
    return {
      mode: 'double',
      showPackRail: false,
      showPackSelect: hasMultiplePacks,
      showDetailPane: hasSelection,
      packRailWidth: 0,
      listWidth: Math.max(0, safeWidth - detailWidth),
      detailWidth
    }
  }

  const packRailWidth = hasMultiplePacks ? QUICK_SKILLS_PACK_RAIL_WIDTH : 0
  const detailWidth = hasSelection ? QUICK_SKILLS_DETAIL_WIDTH : 0
  return {
    mode: hasMultiplePacks ? 'triple' : 'double',
    showPackRail: hasMultiplePacks,
    showPackSelect: false,
    showDetailPane: hasSelection,
    packRailWidth,
    listWidth: Math.max(0, safeWidth - packRailWidth - detailWidth),
    detailWidth
  }
}
