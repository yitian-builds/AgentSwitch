import { getModeCopyKey, type UiMode } from '../lib/uiMode'
import { IconClock } from './icons'
import { t } from '../state/i18n'

export interface CacheColdBannerProps {
  uiMode?: UiMode
  accountName: string
  ago: string
  fullTokens: string
  handoffTokens?: string
  compacting?: boolean
  exporting?: boolean
  canAiHandoff: boolean
  aiHandoffSourceName?: string | null
  handoffFailedMessage?: string | null
  onQuickHandoff: () => void
  onAiHandoff: () => void
  onExportHandoff: () => void
  onContinue: () => void
}

const DEFAULT_HANDOFF_TOKENS = '16k'

const btnBase =
  'inline-flex h-7 shrink-0 items-center justify-center rounded-lg text-[12px] font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

export function CacheColdBanner({
  uiMode = 'developer',
  accountName,
  ago,
  fullTokens,
  handoffTokens = DEFAULT_HANDOFF_TOKENS,
  compacting = false,
  exporting = false,
  canAiHandoff,
  aiHandoffSourceName,
  handoffFailedMessage,
  onQuickHandoff,
  onAiHandoff,
  onExportHandoff,
  onContinue
}: CacheColdBannerProps) {
  const aiSourceName = aiHandoffSourceName || accountName

  return (
    <div
      role="status"
      data-cache-cold-banner
      className="relative mb-2 overflow-hidden rounded-xl border border-editor-hairline bg-surface-2"
    >
      <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-r-full bg-warn" />
      <div className="flex flex-col gap-2.5 py-2.5 pr-3 pl-4 @min-[720px]/chat-pane:flex-row @min-[720px]/chat-pane:items-center @min-[720px]/chat-pane:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <IconClock size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[13px] leading-snug">
              <span className="font-medium text-ink">{t(getModeCopyKey(uiMode, 'cacheTitle'), { name: accountName })}</span>
              {uiMode === 'developer' && <span className="text-[12px] text-ink-3 tabular-nums">· {ago}</span>}
            </div>
            <p title={uiMode === 'simple' ? t('wb.ctxColdDesc', { fullTokens, handoffTokens }) : undefined} className="mt-0.5 text-[12px] leading-relaxed text-ink-2 tabular-nums">
              {t(getModeCopyKey(uiMode, 'cacheDescription'), { fullTokens, handoffTokens })}
            </p>
            {handoffFailedMessage && (
              <p className="mt-0.5 text-[11.5px] leading-snug text-warn">{handoffFailedMessage}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-6 @min-[720px]/chat-pane:pl-0">
          <button
            type="button"
            disabled={compacting}
            onClick={onQuickHandoff}
            title={t('wb.ctxColdQuickHandoffTip', { handoffTokens })}
            className={`${btnBase} bg-(--as-primary-btn-bg) px-2.5 text-(--as-primary-btn-fg) hover:opacity-90`}
          >
            {t(getModeCopyKey(uiMode, 'cacheQuick'))}
          </button>
          {canAiHandoff ? (
            <button
              type="button"
              onClick={onAiHandoff}
              title={t('wb.ctxColdAiHandoffTip', { name: aiSourceName })}
              className={`${btnBase} border border-(--as-border-strong) bg-elevated px-2.5 text-ink hover:bg-fill-hover`}
            >
              {t(getModeCopyKey(uiMode, 'cacheAi'))}
            </button>
          ) : (
            <button
              type="button"
              disabled={exporting}
              onClick={onExportHandoff}
              title={t('wb.ctxExportNew')}
              className={`${btnBase} border border-(--as-border-strong) bg-elevated px-2.5 text-ink hover:bg-fill-hover`}
            >
              {exporting ? t('wb.exporting') : t(uiMode === 'simple' ? 'mode.cacheExport' : 'wb.ctxColdExportHandoff')}
            </button>
          )}
          <button
            type="button"
            onClick={onContinue}
            className={`${btnBase} px-2 text-ink-2 hover:bg-fill hover:text-ink`}
          >
            {t(getModeCopyKey(uiMode, 'cacheContinue'))}
          </button>
        </div>
      </div>
    </div>
  )
}
