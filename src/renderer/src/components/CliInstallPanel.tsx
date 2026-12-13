import { useEffect, useState } from 'react'
import type { CliInstallProgressState, ProfileKind } from '@shared/types'
import { formatByteSize, formatTransferSpeed, isCliInstallActiveStage } from '@shared/cliInstall'
import { useAppActions } from '../state/AppContext'
import { ENGINE_TONE, KIND_META } from '../lib/ui'
import { t } from '../state/i18n'
import { IconAlert, IconCheck, IconChevronDown, IconCopy, IconRefresh, IconX, Spinner } from './icons'

const btnSolid =
  'inline-flex h-7 items-center justify-center gap-1.5 rounded-lg bg-accent-solid px-3 text-[12.5px] font-medium text-white transition-colors hover:bg-accent-solid-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'
const btnText =
  'inline-flex h-7 items-center rounded-lg px-2.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'
const btnIcon =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink active:bg-black/[0.08] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40'

const ENGINE_BAR_COLOR: Record<ProfileKind, string> = {
  claude: 'var(--engine-claude)',
  codex: 'var(--engine-codex)',
  gemini: 'var(--engine-gemini)',
  kiro: 'var(--engine-kiro)',
  reasonix: 'var(--engine-reasonix)'
}

function formatEta(seconds: number): string {
  if (seconds < 60) return t('eng.install.etaSec', { s: seconds })
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? t('eng.install.etaMinSec', { m: mins, s: rem }) : t('eng.install.etaMin', { m: mins })
}

export function CliInstallPanel({
  kind,
  assistantName,
  state,
  onCancel,
  onRetry,
  onDismiss,
  onOpenProxySettings
}: {
  kind: ProfileKind
  assistantName?: string
  state: CliInstallProgressState
  onCancel: () => void
  onRetry: () => void
  onDismiss: () => void
  onOpenProxySettings: () => void
}) {
  const { toast } = useAppActions()
  const [cancelling, setCancelling] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copiedFix, setCopiedFix] = useState(false)
  const cliName = assistantName ?? KIND_META[kind].cli
  const isUpdate = state.action === 'update'
  const active = isCliInstallActiveStage(state.stage)

  useEffect(() => {
    if (!active) setCancelling(false)
  }, [active])

  if (state.stage === 'idle') return null

  if (state.stage === 'success') {
    const ver = state.installedVersion ? `v${state.installedVersion.replace(/^v/i, '')}` : ''
    return (
      <div className="flex items-center gap-2.5 border-b border-hairline bg-ok-soft px-4 py-2.5">
        <IconCheck size={14} className="shrink-0 text-ok" />
        <div className="flex min-w-0 flex-1 items-baseline gap-2 text-[12.5px] font-medium text-ink">
          <span>{isUpdate ? t('eng.install.doneUpdate', { cli: cliName }) : t('eng.install.doneInstall', { cli: cliName })}</span>
          {ver && <span className="font-mono text-[12px] font-normal text-ok tabular-nums">{ver}</span>}
        </div>
        <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
          <IconX size={12} />
        </button>
      </div>
    )
  }

  if (state.stage === 'cancelled') {
    return (
      <div className="flex items-center gap-2.5 border-b border-hairline bg-surface-2 px-4 py-2.5">
        <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">
          {isUpdate ? t('eng.install.cancelledUpdate') : t('eng.install.cancelledInstall')}
        </span>
        <button type="button" className={btnText + ' h-6 px-2 text-[12px]'} onClick={onRetry}>
          <IconRefresh size={12} className="mr-1" /> {t('eng.install.retry')}
        </button>
        <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
          <IconX size={12} />
        </button>
      </div>
    )
  }

  if (state.stage === 'error') {
    const isPermissionDenied = state.errorCode === 'permission_denied'
    const isUpdateTimeout = state.errorCode === 'update_timeout'
    const copyLog = async () => {
      if (!state.detailLog) return
      await window.agentswitch.sys.copy(state.detailLog)
      setCopied(true)
      toast({ kind: 'success', title: t('eng.install.logCopied') })
      setTimeout(() => setCopied(false), 1500)
    }
    const copyFixCommand = async () => {
      if (!state.fixCommand) return
      await window.agentswitch.sys.copy(state.fixCommand)
      setCopiedFix(true)
      toast({ kind: 'success', title: t('eng.install.fixCmdCopied') })
      setTimeout(() => setCopiedFix(false), 1500)
    }
    const displayErrorMessage = isPermissionDenied
      ? t('eng.install.permissionDeniedHint')
      : isUpdateTimeout
        ? t('eng.install.updateTimeoutHint')
        : state.errorMessage
    const showRouteBreakdown =
      !isPermissionDenied &&
      !isUpdateTimeout &&
      Boolean(state.directError && (state.proxyError || state.noProxyDetected))
    return (
      <div className="border-b border-hairline bg-danger-soft px-4 py-3">
        <div className="flex items-start gap-2.5">
          <IconAlert size={15} className="mt-0.5 shrink-0 text-danger" />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold text-ink">
              {isUpdate ? t('eng.install.failedUpdate', { cli: cliName }) : t('eng.install.failedInstall', { cli: cliName })}
            </div>
            {displayErrorMessage && (
              <div className="mt-0.5 text-[12px] leading-relaxed text-ink-2">{displayErrorMessage}</div>
            )}
            {showRouteBreakdown && (
              <div className="mt-1.5 space-y-0.5 text-[11.5px] leading-relaxed text-ink-3">
                <div>{t('eng.install.directErrorLine', { reason: state.directError ?? '' })}</div>
                <div>
                  {state.proxyError
                    ? t('eng.install.proxyErrorLine', { reason: state.proxyError })
                    : t('eng.install.noProxyLine')}
                </div>
              </div>
            )}
          </div>
          <button type="button" className={btnIcon + ' h-6 w-6'} onClick={onDismiss} aria-label={t('common.close')}>
            <IconX size={12} />
          </button>
        </div>
        {isPermissionDenied && state.fixCommand && (
          <div className="mt-2.5 ml-[25px] overflow-hidden rounded-lg border border-hairline bg-surface">
            <div className="flex h-7 items-center justify-between border-b border-hairline bg-surface-2 px-2.5">
              <span className="text-[11px] font-medium text-ink-3">{t('eng.install.fixCommandLabel')}</span>
              <button
                type="button"
                className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-fill hover:text-ink"
                onClick={() => void copyFixCommand()}
              >
                {copiedFix ? <IconCheck size={11} className="text-ok" /> : <IconCopy size={11} />}
                <span>{t('eng.install.copyFixCmd')}</span>
              </button>
            </div>
            <code className="block overflow-x-auto px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-ink select-text">
              {state.fixCommand}
            </code>
          </div>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-[25px]">
          <button type="button" className={btnSolid + ' h-6.5 px-2.5 text-[12px]'} onClick={onRetry}>
            <IconRefresh size={12} /> {t('eng.install.retry')}
          </button>
          {state.noProxyDetected && !isPermissionDenied && !isUpdateTimeout && (
            <button
              type="button"
              className="inline-flex h-6.5 items-center rounded-lg border border-hairline bg-surface px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-fill"
              onClick={onOpenProxySettings}
            >
              {t('eng.install.openProxySettings')}
            </button>
          )}
          {state.detailLog && (
            <button
              type="button"
              aria-expanded={detailsOpen}
              className={btnText + ' h-6.5 gap-1 px-2 text-[12px]'}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              <span>{detailsOpen ? t('eng.install.hideDetails') : t('eng.install.viewDetails')}</span>
              <IconChevronDown size={12} className={`transition-transform duration-150 ${detailsOpen ? '' : '-rotate-90'}`} />
            </button>
          )}
        </div>
        {detailsOpen && state.detailLog && (
          <div className="mt-2.5 ml-[25px] overflow-hidden rounded-lg border border-hairline bg-surface">
            <div className="flex h-7 items-center justify-between border-b border-hairline bg-surface-2 px-2.5">
              <span className="text-[11px] font-medium text-ink-3">{t('eng.install.detailsTitle')}</span>
              <button
                type="button"
                className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-fill hover:text-ink"
                onClick={() => void copyLog()}
              >
                {copied ? <IconCheck size={11} className="text-ok" /> : <IconCopy size={11} />}
                <span>{t('eng.install.copyLog')}</span>
              </button>
            </div>
            <pre className="max-h-36 overflow-y-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-2 select-text">
              {state.detailLog}
            </pre>
          </div>
        )}
      </div>
    )
  }

  // Active stages: checking / downloading / installing / verifying
  const headline =
    state.stage === 'checking'
      ? t('eng.install.stageChecking')
      : state.stage === 'installing'
        ? t('eng.install.stageInstalling')
        : state.stage === 'verifying'
          ? t('eng.install.stageVerifying')
          : isUpdate
            ? t('eng.install.stageUpdating', { cli: cliName })
            : t('eng.install.stageDownloading', { cli: cliName })

  const routeLabel = state.route === 'proxy' ? t('eng.install.routeProxy') : state.route === 'direct' ? t('eng.install.routeDirect') : null
  const determinate = state.stage === 'downloading' && state.percent !== null
  const barWidth = determinate ? Math.min(100, Math.max(2, state.percent ?? 0)) : 34

  const leftMetric = (() => {
    if (state.stage === 'downloading') {
      if (state.percent !== null && state.totalBytes !== null && state.totalBytes > 0) {
        return `${state.percent}% · ${formatByteSize(state.downloadedBytes)} / ${formatByteSize(state.totalBytes)}`
      }
      if (state.downloadedBytes > 0) {
        return t('eng.install.downloadedOnly', { size: formatByteSize(state.downloadedBytes) })
      }
      return t('eng.install.connecting')
    }
    if (state.stage === 'checking') return t('eng.install.checkingHint')
    if (state.stage === 'installing') return t('eng.install.installingHint')
    return t('eng.install.verifyingHint')
  })()

  const rightMetric = (() => {
    if (state.stage === 'downloading' && state.bytesPerSecond > 0) {
      const speed = formatTransferSpeed(state.bytesPerSecond)
      return state.etaSeconds !== null && state.etaSeconds > 0 ? `${speed} · ${formatEta(state.etaSeconds)}` : speed
    }
    return ''
  })()

  return (
    <div className="border-b border-hairline bg-surface-2 px-4 py-3">
      <div className="flex items-center gap-2">
        <Spinner size={13} className={`shrink-0 ${ENGINE_TONE[kind].text}`} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-[12.5px] font-medium text-ink">{headline}</span>
          {state.targetVersion && (
            <span className="font-mono text-[11.5px] text-ink-3 tabular-nums">
              v{state.targetVersion.replace(/^v/i, '')}
            </span>
          )}
          {routeLabel && (
            <span
              className={`inline-flex h-4.5 items-center rounded-md border px-1.5 text-[11px] font-medium ${
                state.route === 'proxy'
                  ? 'border-hairline bg-warn-soft text-warn'
                  : 'border-hairline bg-surface text-ink-2'
              }`}
            >
              {routeLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          className={btnText + ' h-6 shrink-0 px-2 text-[12px]'}
          disabled={cancelling}
          onClick={() => {
            setCancelling(true)
            onCancel()
          }}
        >
          {cancelling ? t('eng.install.cancelling') : t('common.cancel')}
        </button>
      </div>

      {state.fallbackReason && state.route === 'proxy' && (
        <div className="mt-1.5 text-[11.5px] leading-snug text-warn">
          {t('eng.install.fallbackNotice', { reason: state.fallbackReason })}
        </div>
      )}

      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={determinate ? state.percent ?? 0 : undefined}
        className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-fill"
      >
        {determinate ? (
          <div
            className="h-full rounded-full transition-[width] duration-150 ease-out"
            style={{ width: `${barWidth}%`, backgroundColor: ENGINE_BAR_COLOR[kind] }}
          />
        ) : (
          <div
            className="h-full w-1/3 rounded-full xfer-indeterminate"
            style={{ backgroundColor: ENGINE_BAR_COLOR[kind] }}
          />
        )}
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-3 text-[11.5px] text-ink-3 tabular-nums">
        <span className="truncate">{leftMetric}</span>
        {rightMetric && <span className="shrink-0 font-medium text-ink-2">{rightMetric}</span>}
      </div>
    </div>
  )
}

