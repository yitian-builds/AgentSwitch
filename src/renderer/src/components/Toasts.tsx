import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAppActions, useToasts } from '../state/AppContext'
import { t } from '../state/i18n'
import { IconAlert, IconCheck, IconX } from './icons'

const ICON = {
  success: (
    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-ok-soft text-ok">
      <IconCheck size={14} strokeWidth={2.4} />
    </span>
  ),
  error: (
    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-danger-soft text-danger">
      <IconAlert size={14} />
    </span>
  ),
  warn: (
    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-warn-soft text-warn">
      <IconAlert size={14} />
    </span>
  ),
  info: (
    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-info-soft text-accent">
      <span className="text-[13px] font-bold">i</span>
    </span>
  )
}

/**
 * Native modals (`showModal()`) live in the browser top layer, above any z-index, and make the
 * rest of the page inert. To stay visible *and* clickable, the toast stack is a manual popover
 * (top layer too) portaled into the most recently opened modal: a popover inside the modal is not
 * inert, and as a top-layer element it isn't clipped by the dialog's overflow or transform.
 */
export function topmostModalHost(previous: readonly HTMLDialogElement[], open: readonly HTMLDialogElement[]): HTMLDialogElement[] {
  const kept = previous.filter((dialog) => open.includes(dialog))
  return [...kept, ...open.filter((dialog) => !kept.includes(dialog))]
}

function useModalHost(): HTMLElement {
  const [stack, setStack] = useState<HTMLDialogElement[]>([])
  useEffect(() => {
    const sync = () => setStack((previous) => {
      const next = topmostModalHost(previous, [...document.querySelectorAll<HTMLDialogElement>('dialog')].filter((d) => d.open && d.matches(':modal')))
      return next.length === previous.length && next.every((d, i) => d === previous[i]) ? previous : next
    })
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
    return () => observer.disconnect()
  }, [])
  return stack.at(-1) ?? document.body
}

export function toastPlacementStyle(placement: 'top-right' | 'bottom-right' = 'top-right') {
  return placement === 'bottom-right'
    ? { inset: 'auto', bottom: 20, right: 20, margin: 0 }
    : { inset: 'auto', top: 68, right: 20, margin: 0 }
}

export function Toasts({ placement = 'top-right' }: { placement?: 'top-right' | 'bottom-right' } = {}) {
  const toasts = useToasts()
  const { dismissToast } = useAppActions()
  const host = useModalHost()
  const region = useRef<HTMLDivElement>(null)
  // (Re)enter the top layer whenever the stack mounts in a new host, so it sits above that modal.
  useLayoutEffect(() => {
    const el = region.current
    if (!el?.showPopover || el.matches(':popover-open')) return
    el.showPopover()
  }, [host])
  const posStyle = toastPlacementStyle(placement)
  return createPortal(
    <div
      ref={region}
      popover="manual"
      role="region"
      aria-live="polite"
      data-toast-placement={placement}
      style={posStyle}
      className="pointer-events-none fixed flex as-toast-stack flex-col gap-2.5 overflow-visible border-0 bg-transparent p-0 text-inherit"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className="pointer-events-auto flex items-start gap-3 rounded-xl border border-editor-hairline bg-elevated px-4 py-3.5 shadow-[0_10px_30px_rgba(0,0,0,0.12)]"
        >
          {ICON[toast.kind]}
          <div className="min-w-0 flex-1 pt-0.5">
            <div className="text-[14px] leading-5 font-semibold break-words [overflow-wrap:anywhere] text-ink">{toast.title}</div>
            {toast.desc && <div className="mt-0.5 max-h-48 overflow-y-auto text-[13px] leading-relaxed break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-ink-2">{toast.desc}</div>}
            {toast.action && (
              <button
                type="button"
                className="mt-1.5 text-[13px] font-medium text-accent hover:text-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                onClick={() => {
                  toast.action!.run()
                  dismissToast(toast.id)
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>
          <button
            type="button"
            title={t('common.close')}
            aria-label={t('common.close')}
            className="mt-0.5 rounded-full p-1 text-ink-3 hover:bg-black/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
            onClick={() => dismissToast(toast.id)}
          >
            <IconX size={13} />
          </button>
        </div>
      ))}
    </div>,
    host
  )
}
