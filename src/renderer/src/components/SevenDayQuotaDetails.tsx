import { AnchoredPopover } from './AnchoredPopover'
import { POPOVER_WIDTH_CLASSES } from '../lib/ui'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { AccountWindowLogSummary } from '@shared/types'
import { formatSevenDayEstimateTime, type SevenDayEstimate } from '../lib/sevenDayEstimate'
import { currentLocale, t } from '../state/i18n'
import { fmtCost } from '../state/usage'

function describeEstimate(estimate: SevenDayEstimate, now: number): string {
  switch (estimate.status) {
    case 'within_limit': return t('usage.estimateWithinDetail', { pct: estimate.projectedPct })
    case 'will_deplete': return t('usage.estimateDepleteDetail', {
      time: formatSevenDayEstimateTime(estimate.depleteAt, now, currentLocale(), true)
    })
    case 'unavailable': return t('usage.estimateUnavailable')
    case 'depleted': return t('usage.estimateDepleted')
    case 'no_local_logs': return t('usage.estimateNoLogs')
    case 'insufficient_sample': return t('usage.estimateInsufficient')
  }
}

export function SevenDayQuotaDetails({ estimate, summary, now, children }: {
  estimate: SevenDayEstimate
  summary?: AccountWindowLogSummary
  now: number
  children: ReactNode
}) {
  const id = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [mode, setMode] = useState<'peek' | 'pinned' | null>(null)
  const open = mode !== null

  const cancelHide = () => clearTimeout(hideTimer.current)
  const close = useCallback(() => {
    clearTimeout(hideTimer.current)
    setMode(null)
  }, [])
  const peek = () => {
    cancelHide()
    setMode((value) => value ?? 'peek')
  }
  const leave = () => {
    cancelHide()
    hideTimer.current = setTimeout(() => setMode((value) => value === 'peek' ? null : value), 140)
  }
  useEffect(() => () => clearTimeout(hideTimer.current), [])

  const tokens = summary && ('basis' in estimate ? estimate.basis === 'tokens' : summary.windowCost <= 0 && summary.windowTokens > 0)
  const formatWeight = (cost: number, count: number) => tokens
    ? t('usage.estimateTokenCount', { n: count.toLocaleString(currentLocale()) })
    : fmtCost(cost)

  return (
    <>
      <button ref={anchor} type="button" aria-expanded={open} aria-controls={open ? id : undefined}
        className="block w-full min-w-0 rounded-sm text-left focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-accent/60"
        onPointerEnter={(event) => { if (event.pointerType === 'mouse') peek() }}
        onPointerLeave={(event) => { if (event.pointerType === 'mouse') leave() }}
        onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) peek() }}
        onBlur={leave}
        onClick={() => {
          cancelHide()
          setMode((value) => value === 'pinned' ? null : 'pinned')
        }}
      >
        {children}
      </button>
      {open && (
        <AnchoredPopover anchor={anchor} onClose={close} placement="bottom-end" keepFocus
          className={POPOVER_WIDTH_CLASSES.detail + ' text-[12px] leading-[1.5]'}>
          <div id={id} role="region" aria-labelledby={`${id}-title`} className="px-1.5 py-1" onPointerEnter={cancelHide} onPointerLeave={leave}>
            <p id={`${id}-title`} className="font-medium text-ink">{describeEstimate(estimate, now)}</p>
            {summary && (
              <div className="mt-1 space-y-0.5 text-ink-2">
                <p>{t(summary.windowRequestCount === 1 ? 'usage.estimateWindowSingle' : 'usage.estimateWindow', {
                  weight: formatWeight(summary.windowCost, summary.windowTokens),
                  n: summary.windowRequestCount.toLocaleString(currentLocale())
                })}</p>
                <p>{summary.last24hRequestCount > 0
                  ? t('usage.estimateRecent', { weight: formatWeight(summary.last24hCost, summary.last24hTokens) })
                  : t('usage.estimateRecentEmpty')}</p>
              </div>
            )}
            <p className="mt-2 border-t border-editor-hairline pt-2 text-[11.5px] text-ink-2">{t('usage.estimateScope')}</p>
          </div>
        </AnchoredPopover>
      )}
    </>
  )
}
