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

export function Toasts() {
  const toasts = useToasts()
  const { dismissToast } = useAppActions()
  return (
    <div
      role="region"
      aria-live="polite"
      className="pointer-events-none fixed top-[68px] right-5 z-[60] flex w-fit min-w-[320px] max-w-[min(460px,calc(100vw-32px))] flex-col gap-2.5"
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
    </div>
  )
}
