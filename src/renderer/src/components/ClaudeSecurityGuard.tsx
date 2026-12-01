import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { GuardSessionSnapshot } from '@shared/claudeSecurity'
import { btnGhost, btnPrimary, btnSecondary } from '../lib/ui'
import { t } from '../state/i18n'
import { Modal } from './common'
import { IconLock } from './icons'

const Sessions = createContext<GuardSessionSnapshot[]>([])

export function ClaudeSecurityGuardProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<GuardSessionSnapshot[]>([])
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
  const exit = session.exitProfile
  if (!exit || !window.confirm(t('guard.lockConfirm', { ip: exit.ip }))) return false
  await window.agentswitch.claudeSecurity.lockBaseline(session.profileId, exit)
  return true
}

export function ClaudeSecurityDecision() {
  const pending = useContext(Sessions).find((session) => session.state === 'BLOCKED' || session.state === 'NEEDS_OVERRIDE')
  const { run, busy, error } = useGuardAction(pending?.sessionKey)
  if (!pending) return null
  const api = window.agentswitch.claudeSecurity
  const retry = () => api.runPreflight(pending.profileId, pending.sessionKey)
  const close = () => { void run(() => api.stop(pending.sessionKey)) }
  const anomalies = pending.lastReport?.checks.filter((check) => check.outcome === 'fail' || check.outcome === 'warn') ?? []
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
              {t(`guard.${check.id}`)}
              {check.detail && <div className="break-all text-xs text-ink-3">{check.detail}</div>}
            </li>
          ))}
        </ul>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={btnGhost} onClick={close}>{t('common.cancel')}</button>
          {anomalies.some((check) => check.actionHint === 'clean_base_url') &&
            <button type="button" className={btnSecondary} disabled={busy} onClick={() => void run(async () => {
              await api.cleanConflicts(pending.profileId)
              await retry()
            })}>{t('guard.clean')}</button>}
          {pending.exitProfile && anomalies.some((check) => check.actionHint === 'lock_baseline') &&
            <button type="button" className={btnSecondary} disabled={busy} onClick={() => void run(async () => {
              if (await lockExit(pending)) await retry()
            })}>{t('guard.lock')}</button>}
          <button type="button" className={btnSecondary} disabled={busy} onClick={() => void run(retry)}>{t('guard.retry')}</button>
          {pending.state === 'NEEDS_OVERRIDE' &&
            <button type="button" className={btnPrimary} disabled={busy}
              onClick={() => void run(() => api.override(pending.sessionKey))}>{t('guard.override')}</button>}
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
              <p key={check.id} className="text-warn" title={check.summary}>{t(`guard.${check.id}`)}</p>)}
            {session.providerKind !== 'third_party_compat' &&
              <button type="button" className={btnSecondary} disabled={busy} onClick={() => void run(() => lockExit(session))}>{t('guard.lock')}</button>}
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

const TRIP_REASONS = ['baseline_drift', 'ip_drift', 'region_blocked', 'upstream_failed', 'lease_expired', 'listener_error'] as const

function TrippedGuard({ session }: { session: GuardSessionSnapshot }) {
  const { run, busy, error } = useGuardAction(session.sessionKey)
  const reason = TRIP_REASONS.find((value) => value === session.tripReason)
  return <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn" role="status">
    <IconLock size={15} />
    <div className="min-w-40 flex-1">
      <div className="font-semibold">{session.profileName} · {t('guard.tripped')}{reason && ` · ${t(`guard.${reason}`)}`}</div>
      <div>{error || t('guard.tripHelp')}</div>
    </div>
    {session.providerKind !== 'third_party_compat' && session.exitProfile && reason !== 'region_blocked' &&
      <button type="button" className={btnGhost} disabled={busy} onClick={() => void run(() => lockExit(session))}>{t('guard.lock')}</button>}
    <button type="button" className={btnSecondary} disabled={busy || session.state === 'RECOVERING'}
      onClick={() => void run(() => window.agentswitch.claudeSecurity.recover(session.sessionKey))}>{t('guard.recover')}</button>
  </div>
}
