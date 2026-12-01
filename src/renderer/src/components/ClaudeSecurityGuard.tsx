import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { sanitizeDiagnostics, type GuardSessionSnapshot, type PreflightCheckItem, type PreflightReport, type ProbeAttempt } from '@shared/claudeSecurity'
import { btnGhost, btnPrimary, btnSecondary } from '../lib/ui'
import { t } from '../state/i18n'
import { Modal } from './common'
import { IconLock } from './icons'

const Sessions = createContext<GuardSessionSnapshot[]>([])

export function ClaudeSecurityGuardProvider({ children, initialSessions = [] }: { children: ReactNode; initialSessions?: GuardSessionSnapshot[] }) {
  const [sessions, setSessions] = useState<GuardSessionSnapshot[]>(initialSessions)
  useEffect(() => {
    const api = window.agentswitch?.claudeSecurity
    if (!api) return
    let changed = false
    let mounted = true
    const unsubscribe = api.onChanged((next) => { changed = true; setSessions(next) })
    void api.list().then((initial) => { if (mounted && !changed) setSessions(initial) }).catch(() => {})
    return () => { mounted = false; unsubscribe() }
  }, [])
  return <Sessions.Provider value={sessions}>{children}</Sessions.Provider>
}

function useGuardAction(key?: string) {
  const [action, setAction] = useState({ key, busy: false, error: '' })
  const run = async (task: () => Promise<unknown>) => {
    setAction({ key, busy: true, error: '' })
    try {
      await task()
      setAction({ key, busy: false, error: '' })
    } catch (error) {
      setAction({ key, busy: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { run, busy: action.key === key && action.busy, error: action.key === key ? action.error : '' }
}

async function lockExit(session: GuardSessionSnapshot): Promise<boolean> {
  const report = session.lastReport
  if (!report?.canLockCurrentEgress || !report.exitProfile || !report.lockPreviewLabel ||
    !window.confirm(t('guard.lockConfirm', { ip: report.lockPreviewLabel }))) return false
  await window.agentswitch.claudeSecurity.lockBaseline(session.profileId, report.exitProfile)
  return true
}

export function LockCurrentExit({ report, busy, onLock, showReason = true }: {
  report: PreflightReport | null
  busy: boolean
  onLock: () => void
  showReason?: boolean
}) {
  const allowed = report?.canLockCurrentEgress === true
  const reason = allowed ? undefined : t(`guard.lockReason.${report?.lockDisabledReason ?? 'recheck_required'}`)
  const tooltip = allowed ? (report.lockPreviewLabel ? t('guard.lockObserved', { exit: report.lockPreviewLabel }) : undefined) : reason
  if (!showReason) {
    return (
      <button type="button" className={btnSecondary + ' shrink-0 whitespace-nowrap'} disabled={busy || !allowed}
        title={tooltip} onClick={onLock}>{t('guard.lock')}</button>
    )
  }
  return (
    <div className="min-w-0 max-w-full" title={tooltip}>
      <button type="button" className={btnSecondary + ' shrink-0 whitespace-nowrap'} disabled={busy || !allowed}
        title={tooltip} onClick={onLock}>{t('guard.lock')}</button>
      {reason && <div className="mt-1 text-xs text-ink-3">{reason}</div>}
    </div>
  )
}

function attemptError(attempt: ProbeAttempt): string {
  if (attempt.httpStatus) return attempt.error ?? `HTTP ${attempt.httpStatus}`
  if (attempt.errorCode === 'ETIMEDOUT') return t('guard.probeTimeout')
  if (attempt.errorCode === 'INVALID_RESPONSE') return t('guard.probeInvalid')
  return attempt.error ?? attempt.errorCode ?? '—'
}

export function checkMessage(check: PreflightCheckItem): string {
  const data = check.evidence
  const detail = data?.attempts?.filter((attempt) => !attempt.ok &&
    (check.reasonCode !== 'probe_unavailable' || (attempt.source === 'ipify IPv6'
      ? data.ipv6Status === 'probe_unavailable' : data.dnsStatus === 'probe_unavailable'))).map((attempt) =>
    `${attempt.source} · ${attemptError(attempt)}`).join(' / ') || data?.errorDetail || '—'
  const exit = [data?.country, data?.city, data?.ipv4 ?? data?.ipv6].filter(Boolean).join(' · ')
  switch (check.reasonCode) {
    case 'ok': return t(`guard.pass.${check.id}`)
    case 'probe_failed': return t('guard.probeFailed', { detail })
    case 'region_blocked': return t('guard.blockedCountry', { country: data?.country ?? '—' })
    case 'egress_unstable': return data?.secondaryIpv4 || data?.secondaryIpv6 ? t('guard.egressMismatch', {
      first: exit, second: [data.secondaryCountry, data.secondaryIpv4 ?? data.secondaryIpv6].filter(Boolean).join(' · ')
    }) : t('guard.secondProbeFailed', { detail })
    case 'dynamic_mode_skipped': return t('guard.dynamicModeSkipped')
    case 'baseline_disabled': return t('guard.baselineDisabled')
    case 'baseline_unlocked': return t('guard.baselineMissing', { exit })
    case 'baseline_mismatch': return t('guard.baselineMismatch', { expected: data?.expectedBaseline || t('guard.noBaselineData'), exit })
    case 'dependency_egress_probe_failed': return t('guard.dependencyProbe')
    case 'dependency_region_blocked': return t('guard.dependencyRegion')
    case 'dependency_egress_unstable': return t('guard.dependencyStability')
    case 'leak_detected': return [
      data?.ipv6Status === 'leak_detected' && t('guard.leakIpv6', { ip: data.ipv6 ?? '—' }),
      data?.dnsStatus === 'leak_detected' && t('guard.leakDns', { answers: data.dnsAnswers?.join(', ') ?? '—' })
    ].filter(Boolean).join(' ')
    case 'probe_unavailable': return t('guard.probeUnavailable', { detail })
    case 'ipv6_blocked_safe': return t('guard.ipv6Blocked')
    case 'ipv6_tunneled_safe': return t('guard.ipv6Tunneled', { ip: data?.ipv6 ?? '—' })
    case 'reputation_warn': return t('guard.ip_reputation')
    case 'reputation_skipped': return t('guard.reputationSkipped')
    case 'config_dir_conflict': return t('guard.config_dir_isolation')
    case 'keychain_version_old': return t('guard.keychainVersionOld')
    case 'keychain_version_unknown': return t('guard.keychainVersionUnknown')
    case 'missing_api_key': return t('guard.missingKey')
    case 'base_url_conflict': return t('guard.providerEndpointConflict')
    case 'oauth_token_conflict': return t('guard.providerOauthConflict')
    case 'settings_override': return t('guard.settings_boundary')
    case 'proxy_missing_or_invalid': return t('guard.proxyHelp')
    case 'proxy_scheme_legacy': return t('guard.proxySchemeLegacy')
    case 'no_proxy_bypass': return t('guard.noProxyBypass')
    case 'drill_failed': return t('guard.guard_fail_closed_drill')
    case 'drill_skipped': return t('guard.drillSkipped')
    default: return check.outcome === 'pass' ? t(`guard.pass.${check.id}`) : t(`guard.${check.id}`)
  }
}

export function GuardDetectionDetails({ report, initiallyExpanded = false }: { report: PreflightReport; initiallyExpanded?: boolean }) {
  const [open, setOpen] = useState(initiallyExpanded)
  const [copied, setCopied] = useState(false)
  const { run, busy, error } = useGuardAction()
  return (
    <section className="min-w-0 rounded-lg border border-editor-hairline">
      <button type="button" className={btnGhost + ' w-full justify-start'} aria-expanded={open}
        onClick={() => setOpen(!open)}>{t(open ? 'guard.detailsClose' : 'guard.detailsOpen')}</button>
      {open && <div className="border-t border-editor-hairline px-3 pb-3">
        <div className="flex justify-end py-2">
          <button type="button" className={btnSecondary} disabled={busy} onClick={() => void run(async () => {
            await window.agentswitch.sys.copy(JSON.stringify(sanitizeDiagnostics(report.diagnostics), null, 2))
            setCopied(true)
          })}>{t(copied ? 'guard.diagnosticsCopied' : 'guard.copyDiagnostics')}</button>
        </div>
        {error && <p className="break-words text-xs text-danger" role="alert">{error}</p>}
        <div className="max-h-72 space-y-3 overflow-y-auto overscroll-contain pr-2 text-xs">
          {([0, 1, 2, 3] as const).map((stage) => {
            const checks = report.checks.filter((check) => check.stage === stage)
            return checks.length > 0 && <div key={stage}>
              <h3 className="font-semibold text-ink-2">{t('guard.stage', { n: stage })}</h3>
              <ul className="divide-y divide-editor-hairline">
                {checks.map((check) => {
                  const data = check.evidence
                  const values = [data?.source, data?.ipv4, data?.ipv6, data?.country, data?.region, data?.city, data?.asn].filter(Boolean)
                  return <li key={check.id} className="space-y-1 break-words py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{t(`guard.check.${check.id}`)}</strong>
                      <span className={check.outcome === 'fail' ? 'text-danger' : check.outcome === 'warn' ? 'text-warn' :
                        check.outcome === 'pass' ? 'text-ok' : 'text-ink-3'}>{t(`guard.outcome.${check.outcome}`)}</span>
                      {check.durationMs !== undefined && <span className="tabular-nums text-ink-3">{check.durationMs} ms</span>}
                    </div>
                    <div className="text-ink-2">{checkMessage(check)}</div>
                    {check.detail && <div className="break-all text-ink-3">{check.detail}</div>}
                    {!!values.length && <div>{values.join(' · ')}</div>}
                    {(data?.secondaryIpv4 || data?.secondaryIpv6) && <div>{[data.secondaryCountry, data.secondaryIpv4 ?? data.secondaryIpv6].filter(Boolean).join(' · ')}</div>}
                    {data?.dnsStatus && <div>DNS · <code>{data.dnsStatus}</code></div>}
                    {!!data?.dnsAnswers?.length && <div>{t('guard.dnsAnswers')} · {data.dnsAnswers.join(', ')}</div>}
                    {data?.expectedBaseline && <div>{t('guard.expectedBaseline')} · {data.expectedBaseline}</div>}
                    {check.reasonCode && check.reasonCode !== 'ok' && <code className="text-ink-3">{check.reasonCode}</code>}
                    {data?.attempts?.map((attempt) => <div key={attempt.source} className="text-ink-3">
                      {[attempt.source, `${attempt.durationMs} ms`, attempt.httpStatus && `HTTP ${attempt.httpStatus}`,
                        attempt.errorCode, !attempt.ok && attemptError(attempt)].filter(Boolean).join(' · ')}
                    </div>)}
                  </li>
                })}
              </ul>
            </div>
          })}
        </div>
      </div>}
    </section>
  )
}

export function ClaudeSecurityDecision() {
  const pending = useContext(Sessions).find((session) => session.state === 'BLOCKED' || session.state === 'NEEDS_OVERRIDE')
  const { run, busy, error } = useGuardAction(pending?.sessionKey)
  if (!pending) return null
  const api = () => window.agentswitch.claudeSecurity
  const retry = () => api().runPreflight(pending.profileId, pending.sessionKey)
  const close = () => { void run(() => api().stop(pending.sessionKey)) }
  const report = pending.lastReport
  const anomalies = report?.checks.filter((check) => check.outcome === 'fail' || check.outcome === 'warn') ?? []
  const showLock = !!report && pending.providerKind !== 'third_party_compat' && pending.baseline.mode !== 'disabled' &&
    report.diagnostics.baseline.mode !== 'disabled'
  return (
    <Modal onClose={close} width={510}>
      <div className="space-y-4 p-5">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <IconLock size={16} />
          {t(pending.state === 'BLOCKED' ? 'guard.blocked' : 'guard.overrideTitle')}
          <span className="font-normal text-ink-2">{pending.profileName}</span>
        </div>
        <ul className="space-y-2 text-sm text-ink-2">
          {anomalies.map((check) => (
            <li key={check.id} title={check.summary}>
              <span className="mr-2 font-medium text-ink">{t('guard.stage', { n: check.stage })}</span>
              {checkMessage(check)}
              {check.detail && <div className="break-all text-xs text-ink-3">{check.detail}</div>}
            </li>
          ))}
        </ul>
        {report && <GuardDetectionDetails key={`${report.sessionKey}:${report.completedAt}`} report={report} />}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {showLock && !report.canLockCurrentEgress && (
          <p className="text-xs text-ink-3">{t(`guard.lockReason.${report.lockDisabledReason ?? 'recheck_required'}`)}</p>
        )}
        <div className="flex flex-nowrap items-center justify-end gap-2">
          <button type="button" className={btnGhost + ' shrink-0 whitespace-nowrap'} onClick={close}>{t('common.cancel')}</button>
          {anomalies.some((check) => check.actionHint === 'clean_base_url') &&
            <button type="button" className={btnSecondary + ' shrink-0 whitespace-nowrap'} disabled={busy} onClick={() => void run(async () => {
              await api().cleanConflicts(pending.profileId)
              await retry()
            })}>{t('guard.clean')}</button>}
          {showLock &&
            <LockCurrentExit report={report} busy={busy} showReason={false} onLock={() => void run(async () => {
              if (await lockExit(pending)) await retry()
            })} />}
          <button type="button" className={btnSecondary + ' shrink-0 whitespace-nowrap'} disabled={busy} onClick={() => void run(retry)}>{t('guard.retry')}</button>
          {pending.state === 'NEEDS_OVERRIDE' &&
            <button type="button" className={btnPrimary + ' shrink-0 whitespace-nowrap'} disabled={busy}
              onClick={() => void run(() => api().override(pending.sessionKey))}>{t('guard.override')}</button>}
        </div>
      </div>
    </Modal>
  )
}

function useThreadGuards(threadId: string | undefined, profileIds: string[]) {
  return useContext(Sessions).filter((session) =>
    session.threadId ? session.threadId === threadId : profileIds.includes(session.profileId))
}

export function ClaudeGuardPill({ threadId, profileIds }: { threadId?: string; profileIds: string[] }) {
  const guards = useThreadGuards(threadId, profileIds).filter((session) =>
    session.guardPort && ['ARMED_ACTIVE', 'HEARTBEAT_DEGRADED'].includes(session.state))
  const [open, setOpen] = useState(false)
  const { run, busy, error } = useGuardAction()
  const first = guards[0]
  if (!first) return null
  const location = first.exitProfile && [first.exitProfile.country, first.exitProfile.region].filter(Boolean).join('-')
  return (
    <>
      <button type="button" className="flex shrink-0 items-center gap-1 rounded-md bg-ok-soft px-2 py-1 text-xs text-ok"
        onClick={() => setOpen(true)} aria-label={t('guard.title')}>
        <IconLock size={13} />
        <span className="hidden @min-[520px]:inline">{location && `${location} · `}{t(first.state === 'HEARTBEAT_DEGRADED' ? 'guard.degraded' : 'guard.active')}</span>
      </button>
      {open && <Modal onClose={() => setOpen(false)} width={410}>
        <div className="space-y-3 p-5 text-sm">
          <h2 className="font-semibold">{t('guard.title')}</h2>
          {guards.map((session) => <div key={session.sessionKey} className="space-y-2 border-t border-editor-hairline pt-3">
            <div>{session.profileName} · {session.exitProfile?.ip} · {session.exitProfile?.city ?? session.exitProfile?.country}</div>
            {session.proxyAuthFallbackRisk && <p className="text-warn">{t('guard.authRisk')}</p>}
            {session.lastReport?.checks.filter((check) => check.outcome === 'warn').map((check) =>
              <p key={check.id} className="text-warn" >{checkMessage(check)}</p>)}
            {session.providerKind !== 'third_party_compat' && session.baseline.mode !== 'disabled' &&
              <LockCurrentExit report={session.lastReport} busy={busy || session.state !== 'ARMED_ACTIVE'} onLock={() => void run(() => lockExit(session))} />}
          </div>)}
          {error && <p role="alert" className="text-danger">{error}</p>}
        </div>
      </Modal>}
    </>
  )
}

export function ClaudeGuardBanner({ threadId, profileIds }: { threadId?: string; profileIds: string[] }) {
  const guards = useThreadGuards(threadId, profileIds)
  return guards.filter((session) => session.state === 'TRIPPED_LOCKED' || session.state === 'RECOVERING')
    .map((session) => <TrippedGuard key={session.sessionKey} session={session} />)
}

const TRIP_REASONS = ['baseline_drift', 'ip_drift', 'region_blocked', 'upstream_failed', 'leak_detected', 'lease_expired', 'listener_error'] as const

function TrippedGuard({ session }: { session: GuardSessionSnapshot }) {
  const { run, busy, error } = useGuardAction(session.sessionKey)
  const reason = TRIP_REASONS.find((value) => value === session.tripReason)
  return <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn" role="status">
    <IconLock size={15} />
    <div className="min-w-40 flex-1">
      <div className="font-semibold">{session.profileName} · {t('guard.tripped')}{reason && ` · ${t(`guard.${reason}`)}`}</div>
      <div>{error || t('guard.tripHelp')}</div>
    </div>
    {session.providerKind !== 'third_party_compat' && session.baseline.mode !== 'disabled' &&
      <LockCurrentExit report={session.lastReport} busy={busy || session.state === 'RECOVERING'} showReason={false} onLock={() => void run(() => lockExit(session))} />}
    <button type="button" className={btnSecondary + ' shrink-0 whitespace-nowrap'} disabled={busy || session.state === 'RECOVERING'}
      onClick={() => void run(() => window.agentswitch.claudeSecurity.recover(session.sessionKey))}>{t('guard.recover')}</button>
  </div>
}
