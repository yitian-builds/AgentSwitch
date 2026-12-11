import type { Thread } from '@shared/chat'
import { CTX_COST_REDISPLAY_TURNS } from '../lib/compactCommand'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { ContextDiagnosis, DoctorAction } from '@shared/contextDoctor'
import { t } from '../state/i18n'
import { fmtTokens } from '../state/usage'
import { AnchoredPopover } from './AnchoredPopover'

export function showContextCost(diagnosis: ContextDiagnosis | null, legacyCostly: boolean, simple: boolean,
  dismissal: Thread['contextCostDismissed'], messageId: string, userTurns: number): boolean {
  if (dismissal && (dismissal.messageId === messageId || (!dismissal.compacted &&
    userTurns < dismissal.userTurns + CTX_COST_REDISPLAY_TURNS))) return false
  return simple ? diagnosis?.health === 'critical' : !diagnosis && legacyCostly
}

/** Native compaction stays one click away unless a diagnosis action already compacts the same thread. */
export function showCompactAction(diagnosis: ContextDiagnosis | null, canCompact: boolean): boolean {
  return canCompact && !diagnosis?.actions.some((action) => action.type === 'trim-tool-logs')
}

export function useContextDiagnosis(threadId: string | null, revision: string, busy: boolean) {
  const [response, setResponse] = useState<{ threadId: string; data: ContextDiagnosis | null } | null>(null)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    if (!threadId) return
    const request = ++sequence.current
    const data = await window.agentswitch.chat.diagnoseContext(threadId).catch(() => null)
    if (sequence.current === request) setResponse({ threadId, data })
  }, [threadId])

  useEffect(() => {
    if (!threadId || busy) return
    const timer = window.setTimeout(() => void refresh(), 1000)
    return () => window.clearTimeout(timer)
  }, [threadId, revision, busy, refresh])
  useEffect(() => () => { sequence.current++ }, [threadId])
  return { diagnosis: response?.threadId === threadId ? response.data : null,
    resolved: response?.threadId === threadId, refresh }
}

export function ContextDoctorPopover({ anchor, diagnosis, resolved, disabled, canCompact, accountName, onClose, onAction, onCompact }: {
  anchor: RefObject<HTMLButtonElement | null>
  diagnosis: ContextDiagnosis | null
  resolved: boolean
  disabled: boolean
  canCompact: boolean
  accountName: (id: string) => string | undefined
  onClose: () => void
  onAction: (action: DoctorAction) => void
  onCompact: () => void
}) {
  const actionButton = 'w-fit max-w-full rounded-md px-2 py-1 text-left font-medium text-accent transition-colors duration-[150ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45'
  const step = diagnosis?.step
  return (
    <AnchoredPopover anchor={anchor} placement="top-end" label={t('doctor.title')}
      className="w-[min(440px,calc(100vw-24px))] !min-w-0 border-editor-hairline text-[12px]" onClose={onClose}>
      <div className="px-2 py-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h2 className="font-semibold text-ink">{t('doctor.title')}</h2>
          {diagnosis && <span className={diagnosis.health === 'critical' ? 'text-danger' : diagnosis.health === 'warn' ? 'text-warn' : 'text-ink-2'}>{t(`doctor.${diagnosis.health}`)}</span>}
        </div>
        <p className="mt-1 text-ink-2">
          {diagnosis ? t('doctor.stats', { tokens: fmtTokens(diagnosis.latestContext), rate: Math.round(diagnosis.cacheHitRate * 100) })
            : t(resolved ? 'doctor.unavailable' : 'doctor.loading')}
        </p>
        {step && <p className="mt-1 text-ink-2 tabular-nums">
          {t('doctor.stepStats', {
            remaining: fmtTokens(step.remaining),
            write: fmtTokens(step.cacheWrite), calls: fmtTokens(step.toolCalls)
          })}
        </p>}
      </div>
      {!!diagnosis?.causes.length && (
        <ul className="border-t border-editor-hairline px-2 py-1.5">
          {diagnosis.causes.map((cause) => (
            <li key={cause.kind} className="flex items-baseline justify-between gap-3 py-1">
              <span className="min-w-0 break-words [overflow-wrap:anywhere] text-ink">
                {t(cause.label.key, cause.kind === 'cache_rebuild' ? { tokens: fmtTokens(cause.impactTokens) } : cause.label.vars)}
              </span>
              {cause.kind !== 'tool_churn' && cause.kind !== 'cache_rebuild' && (
                <span className="shrink-0 text-ink-2">{fmtTokens(cause.impactTokens)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-1 border-t border-editor-hairline px-1 pt-1">
        {showCompactAction(diagnosis, canCompact) && (
          <button type="button" className={actionButton} disabled={disabled} onClick={onCompact}>{t('wb.compactBtn')}</button>
        )}
        {diagnosis?.actions.map((action) => {
          const name = action.type === 'switch-account' ? accountName(action.targetProfileId) : undefined
          if (action.type === 'switch-account' && !name) return null
          const label = 'label' in action ? t(action.label.key, action.label.vars)
            : action.type === 'set-mcp-profile' ? t('doctor.downgradeMcp', { profile: t(`cap.mcpProfile.${action.profile}`), count: action.idleCount })
            : action.type === 'manage-mcp' ? t('doctor.manage') : t('doctor.switch', { name: name ?? '' })
          return <button type="button" key={action.type} className={actionButton}
            disabled={disabled || (action.type === 'trim-tool-logs' && !canCompact)} onClick={() => onAction(action)}>{label}</button>
        })}
      </div>
    </AnchoredPopover>
  )
}
