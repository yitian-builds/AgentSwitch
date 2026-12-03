import { createPortal } from 'react-dom'
import { modalSurface } from '../lib/ui'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useLayer } from '../lib/escStack'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'
import { t } from '../state/i18n'
import { IconX } from './icons'

const EXIT_MS = 150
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
  open = true, onClose, onEsc, onExited, backdropClose = true, disableLayer = false, bottomOffset = 0,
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
      const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : EXIT_MS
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

  if (!mounted) return null
  return createPortal(
    <div
      ref={overlayRef}
      className={`no-drag fixed inset-0 z-40 bg-(--scrim) ${open ? 'scrim-in' : 'scrim-out'}`}
      inert={!open}
      onMouseDown={(event) => {
        if (open && !inert && backdropClose && event.button === 0 && event.target === event.currentTarget) onClose()
      }}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center" style={{ bottom: bottomOffset }}>
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          inert={inert}
          tabIndex={-1}
          onKeyDown={cycleDialogFocus}
          className={`workspace-sheet-panel pointer-events-auto flex h-[calc(100vh*2/3)] min-h-[min(460px,calc(100%-32px))] max-h-[min(1040px,calc(100%-32px))] w-[calc(100vw*2/3)] min-w-[min(720px,calc(100vw-32px))] max-w-[min(1600px,calc(100vw-32px))] flex-col overflow-hidden text-ink outline-none ${modalSurface} ${open ? 'sheet-in' : 'sheet-out'} ${panelClassName}`}
        >
          {header && <div className="shrink-0">{header}</div>}
          <div className={`flex min-h-0 flex-1 ${bodyClassName}`}>{children}</div>
          {footer && <div className="shrink-0">{footer}</div>}
        </div>
      </div>
      {overlayChildren}
    </div>,
    document.body
  )
}

export function SheetCloseButton({ onClick, label = t('common.close') }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-black/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent">
      <IconX size={16} aria-hidden="true" />
    </button>
  )
}
