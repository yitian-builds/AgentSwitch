import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useEscape } from '../lib/escStack'
import { clampAnchoredPopoverPosition, computeComposerPopoverGeometry, type PopoverPlacement } from '../lib/floatingPosition'
import { popover } from '../lib/ui'
import { usePopoverLayer } from './common'

export function AnchoredPopover({ anchor, triggerRef = anchor, onClose, placement = 'top-start', className = '', children, bare = false, keepFocus = false, manageDismissal = true, matchAnchorWidth = false, constrainToAnchorWidth = false, gap = 6, allowFlip = true, label }: {
  anchor: RefObject<HTMLElement | null>
  /** Interaction trigger when the panel aligns to a different element. */
  triggerRef?: RefObject<HTMLElement | null>
  onClose: () => void
  placement?: PopoverPlacement
  className?: string
  children: ReactNode
  bare?: boolean
  keepFocus?: boolean
  manageDismissal?: boolean
  /** Syncs popover width and horizontal edges 1:1 with the anchor element. */
  matchAnchorWidth?: boolean
  /** Caps popover max-width to the anchor element width so it never overflows into adjacent split panes. */
  constrainToAnchorWidth?: boolean
  /** Vertical gap in pixels between anchor and popover. */
  gap?: number
  /** Keep the requested side and cap panel height to the space available there. */
  allowFlip?: boolean
  label?: string
}) {
  const layer = usePopoverLayer()
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEscape(() => {
    closeRef.current()
    triggerRef.current?.focus({ preventScroll: true })
  }, manageDismissal)

  useLayoutEffect(() => {
    const panel = ref.current
    const trigger = anchor.current
    if (!panel || !trigger) return
    const fit = () => {
      const anchorRect = trigger.getBoundingClientRect()
      const margin = 12
      let popoverWidth = panel.offsetWidth
      let forcedLeft: number | null = null

      if (matchAnchorWidth) {
        const geom = computeComposerPopoverGeometry({
          anchor: anchorRect,
          viewportWidth: window.innerWidth,
          mode: 'match',
          margin
        })
        panel.style.width = `${geom.width}px`
        panel.style.maxWidth = `${geom.maxWidth}px`
        popoverWidth = geom.width
        forcedLeft = geom.left
      } else if (constrainToAnchorWidth) {
        const geom = computeComposerPopoverGeometry({
          anchor: anchorRect,
          viewportWidth: window.innerWidth,
          mode: 'constrain',
          naturalWidth: panel.offsetWidth,
          margin
        })
        panel.style.maxWidth = `${geom.maxWidth}px`
        popoverWidth = Math.min(panel.offsetWidth, geom.maxWidth)
        forcedLeft = computeComposerPopoverGeometry({
          anchor: anchorRect,
          viewportWidth: window.innerWidth,
          mode: 'constrain',
          naturalWidth: popoverWidth,
          margin
        }).left
      }

      const pos = clampAnchoredPopoverPosition({
        anchor: anchorRect,
        popoverWidth,
        popoverHeight: panel.getBoundingClientRect().height + Math.max(0, panel.scrollHeight - panel.clientHeight),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        placement,
        gap,
        margin,
        allowFlip
      })
      Object.assign(panel.style, {
        left: `${forcedLeft ?? pos.left}px`,
        top: `${pos.top}px`,
        maxHeight: `${pos.maxHeight}px`,
        visibility: pos.maxHeight > 0 ? 'visible' : 'hidden'
      })
    }
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !triggerRef.current?.contains(event.target) && !panel.contains(event.target)) closeRef.current()
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(panel)
    observer.observe(trigger)
    let ancestor: HTMLElement | null = trigger.parentElement
    for (let depth = 0; ancestor && depth < 4; depth++) {
      observer.observe(ancestor)
      ancestor = ancestor.parentElement
    }
    window.addEventListener('resize', fit)
    if (manageDismissal) window.addEventListener('mousedown', outside)
    if (!keepFocus && !panel.contains(document.activeElement)) {
      const initial = panel.querySelector<HTMLElement>('[data-popover-autofocus]') ?? panel
      initial.focus({ preventScroll: true })
    }
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
      window.removeEventListener('mousedown', outside)
    }
  }, [anchor, triggerRef, placement, keepFocus, manageDismissal, matchAnchorWidth, constrainToAnchorWidth, gap, allowFlip])

  return createPortal(
    <div ref={ref} tabIndex={-1} aria-label={label} data-anchored-popover
      className={`as-anchored-popover no-drag fixed overflow-auto overscroll-contain tabular-nums outline-none ${layer} ${bare ? '' : popover} ${className}`}
      style={{ visibility: 'hidden' }}>
      {children}
    </div>,
    document.body
  )
}
