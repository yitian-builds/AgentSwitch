import { createPortal } from 'react-dom'
import { MODAL_MOTION_MS, MODAL_SIZE_CLASSES, modalSurface, overlayLayer, type ModalSize } from '../lib/ui'
import { MODAL_OPEN_EVENT, ModalCloseButton, SheetOverlayContext } from './common'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useLayer } from '../lib/escStack'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'

let scrollLocks = 0
let previousOverflow = ''

function lockScroll() {
  if (scrollLocks++ === 0) {
    previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  return () => {
    if (--scrollLocks === 0) document.body.style.overflow = previousOverflow
  }
}

interface WorkspaceSheetModalProps {
  size?: Extract<ModalSize, 'lg' | 'workbench'>
  open?: boolean
  onClose: () => void
  onEsc?: () => void
  onExited?: () => void
  backdropClose?: boolean
  disableLayer?: boolean
  bottomOffset?: number
  inert?: boolean
  ariaLabel?: string
  ariaLabelledBy?: string
  panelClassName?: string
  bodyClassName?: string
  header?: ReactNode
  footer?: ReactNode
  children: ReactNode
  overlayRef?: RefObject<HTMLDivElement | null>
  overlayChildren?: ReactNode
}

export function WorkspaceSheetModal({
  size = 'lg', open = true, onClose, onEsc, onExited, backdropClose = true, disableLayer = false, bottomOffset = 0,
  inert, ariaLabel, ariaLabelledBy, panelClassName = '', bodyClassName = 'flex-col', header, footer,
  children, overlayRef, overlayChildren
}: WorkspaceSheetModalProps) {
  const [present, setPresent] = useState(open)
  const panel = useRef<HTMLDivElement>(null)
  const afterExit = useRef(onExited)
  afterExit.current = onExited
  const mounted = open || present

  useLayer({ onEsc: onEsc ?? onClose, onClose, active: open && !disableLayer })

  useEffect(() => {
    if (open) {
      setPresent(true)
    } else if (present) {
      const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : MODAL_MOTION_MS
      const timer = window.setTimeout(() => {
        setPresent(false)
        afterExit.current?.()
      }, duration)
      return () => window.clearTimeout(timer)
    }
  }, [open, present])

  useLayoutEffect(() => {
    if (mounted) return lockScroll()
  }, [mounted])

  useDialogFocus(panel, open)
  useLayoutEffect(() => {
    if (open && panel.current) window.dispatchEvent(new CustomEvent(MODAL_OPEN_EVENT, { detail: panel.current }))
  }, [open])

  if (!mounted) return null
  return createPortal(
    <div
      ref={overlayRef}
      className={`no-drag fixed inset-0 ${overlayLayer.modal} bg-(--scrim) ${open ? 'scrim-in' : 'scrim-out'}`}
      inert={!open}
      onMouseDown={(event) => {
        if (open && !inert && backdropClose && event.button === 0 && event.target === event.currentTarget) onClose()
      }}
    >
      <SheetOverlayContext.Provider value={true}>
        <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center" style={{ alignItems: 'safe center', bottom: bottomOffset }}>
          <div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            inert={inert}
            tabIndex={-1}
            onKeyDown={cycleDialogFocus}
            className={`workspace-sheet-panel pointer-events-auto flex shrink-0 ${MODAL_SIZE_CLASSES[size]} ${bottomOffset > 0 ? 'max-h-full' : ''} flex-col overflow-hidden text-ink outline-none ${modalSurface} ${open ? 'sheet-in' : 'sheet-out'} ${panelClassName}`}
          >
            {header && <div className="shrink-0">{header}</div>}
            <div className={`flex min-h-0 flex-1 ${bodyClassName}`}>{children}</div>
            {footer && <div className="shrink-0">{footer}</div>}
          </div>
        </div>
        {overlayChildren}
      </SheetOverlayContext.Provider>
    </div>,
    document.body
  )
}

export { ModalCloseButton as SheetCloseButton }
