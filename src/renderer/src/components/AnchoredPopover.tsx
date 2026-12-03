import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useEscape } from '../lib/escStack'
import { clampAnchoredPopoverPosition, type PopoverPlacement } from '../lib/floatingPosition'
import { popover } from '../lib/ui'
import { usePopoverLayer } from './common'

export function AnchoredPopover({ anchor, onClose, placement = 'top-start', className = '', children, bare = false, keepFocus = false, manageDismissal = true, label }: {
  anchor: RefObject<HTMLElement | null>
  onClose: () => void
  placement?: PopoverPlacement
  className?: string
  children: ReactNode
  bare?: boolean
  keepFocus?: boolean
  manageDismissal?: boolean
  label?: string
}) {
  const layer = usePopoverLayer()
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEscape(() => {
    closeRef.current()
    anchor.current?.focus({ preventScroll: true })
  }, manageDismissal)

  useLayoutEffect(() => {
    const panel = ref.current
    const trigger = anchor.current
    if (!panel || !trigger) return
    const fit = () => {
      const pos = clampAnchoredPopoverPosition({
        anchor: trigger.getBoundingClientRect(),
        popoverWidth: panel.offsetWidth,
        popoverHeight: panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        placement,
        gap: 6,
        margin: 12
      })
      Object.assign(panel.style, {
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        maxHeight: `${pos.maxHeight}px`,
        visibility: 'visible'
      })
    }
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !trigger.contains(event.target) && !panel.contains(event.target)) closeRef.current()
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(panel)
    observer.observe(trigger)
    if (trigger.parentElement) observer.observe(trigger.parentElement)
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
  }, [anchor, placement, keepFocus, manageDismissal])

  return createPortal(
    <div ref={ref} tabIndex={-1} aria-label={label} data-anchored-popover
      className={`as-anchored-popover no-drag fixed overflow-auto overscroll-contain tabular-nums outline-none ${layer} ${bare ? '' : popover} ${className}`}
      style={{ visibility: 'hidden' }}>
      {children}
    </div>,
    document.body
  )
}
