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
  margin = 12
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
  if (preferTop && popoverHeight > spaceAbove && spaceBelow > spaceAbove) {
    placedAbove = false
  } else if (!preferTop && popoverHeight > spaceBelow && spaceAbove > spaceBelow) {
    placedAbove = true
  }

  const availableHeight = (placedAbove ? spaceAbove : spaceBelow) || viewportSpace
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
