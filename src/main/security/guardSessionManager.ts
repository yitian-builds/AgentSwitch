import { randomUUID } from 'node:crypto'
import { claudeProviderKind, claudeSecurityPolicy, type ExitProfile, type GuardSessionSnapshot, type LaunchSecurityPlan, type PreflightReport } from '@shared/claudeSecurity'
import { createProbe } from './exitProbe'
import { LocalGuardProxy } from './localGuardProxy'
import { baselineMatches, buildLaunchPlan, probeEgress, regionBlocked, reportWithChecks, runPreflight, securityConfigFingerprint, verifyLaunchPlan, type PreflightInput, type PreflightOptions } from './preflight'
import { type Upstream } from './upstreamDialer'

type Decision = 'retry' | 'override' | 'stop'

interface Session {
  snapshot: GuardSessionSnapshot
  abort: AbortController
  proxy?: LocalGuardProxy
  upstream?: Upstream
  plan?: LaunchSecurityPlan
  initialExit?: ExitProfile
  timer?: NodeJS.Timeout
  check?: Promise<void>
  decide?: (decision: Decision) => void
  nextReport?: (report: PreflightReport | null) => void
  failures: number
  hidden?: boolean
  read: () => PreflightInput
  reportFingerprint?: string
}

type Dependencies = Partial<Pick<PreflightOptions, 'probe' | 'platform' | 'makeGuard'>> & {
  heartbeatMs?: number
  degradedRetryMs?: number
  maxConsecutiveFailures?: number
}

export class GuardSessionManager {
  private readonly sessions = new Map<string, Session>()
  private onChanged?: (sessions: GuardSessionSnapshot[]) => void
  private readonly probe: PreflightOptions['probe']

  constructor(private readonly deps: Dependencies = {}) {
    this.probe = deps.probe ?? createProbe()
  }

  listen(callback: (sessions: GuardSessionSnapshot[]) => void): void { this.onChanged = callback }

  private snapshotOf(session: Session): GuardSessionSnapshot {
    return {
      ...session.snapshot,
      guardPort: session.proxy?.port ?? null,
      leaseRemainingMs: session.proxy?.leaseRemainingMs ?? null
    }
  }

  list(): GuardSessionSnapshot[] {
    return [...this.sessions.values()].filter((session) => !session.hidden).map((session) => this.snapshotOf(session))
  }

  private publish(): void { this.onChanged?.(this.list()) }

  private state(session: Session, state: GuardSessionSnapshot['state']): void {
    session.snapshot.state = state
    this.publish()
  }

  async prepare(read: () => PreflightInput, cliVersion: PreflightOptions['cliVersion'], opts: {
    sessionKey?: string
    threadId?: string
    signal?: AbortSignal
    interactive?: boolean
    preview?: boolean
    hidden?: boolean
  } = {}): Promise<{ report: PreflightReport; plan?: LaunchSecurityPlan }> {
    let input = structuredClone(read())
    if (input.cfg.kind !== 'claude') throw new Error('Expected a Claude account')
    let approval: LaunchSecurityPlan | undefined
    const initialPolicy = claudeSecurityPolicy(input.cfg)
    const sessionKey = opts.sessionKey ?? randomUUID()
    if (this.sessions.has(sessionKey)) throw new Error('Claude security session already exists')
    const session: Session = {
      abort: new AbortController(), failures: 0, hidden: opts.hidden, read,
      snapshot: {
        sessionKey, profileId: input.cfg.id, profileName: input.cfg.name, state: 'IDLE',
        threadId: opts.threadId,
        providerKind: claudeProviderKind(input.cfg), preset: initialPolicy.preset, baseline: initialPolicy.baseline,
        exitProfile: null, lastReport: null, lastHeartbeatAt: null, tripReason: null, guardPort: null, leaseRemainingMs: null
      }
    }
    this.sessions.set(sessionKey, session)
    const stop = (): void => this.stop(sessionKey)
    opts.signal?.addEventListener('abort', stop, { once: true })
    if (opts.signal?.aborted) stop()
    try {
      for (;;) {
        session.abort.signal.throwIfAborted()
        this.state(session, 'PREFLIGHT_RUNNING')
        const attempt = await runPreflight(sessionKey, input, {
          cliVersion, platform: this.deps.platform, probe: this.probe, signal: session.abort.signal,
          makeGuard: (upstream, auth) => session.proxy = this.deps.makeGuard?.(upstream, auth) ??
            new LocalGuardProxy(upstream, (reason) => this.locked(session, reason), auth)
        })
        session.abort.signal.throwIfAborted()
        const { report, policy, proxy, upstream } = attempt
        session.reportFingerprint = securityConfigFingerprint(input)
        Object.assign(session.snapshot, {
          providerKind: report.providerKind, preset: policy.preset, baseline: structuredClone(policy.baseline),
          exitProfile: report.exitProfile, lastReport: report, proxyAuthFallbackRisk: report.proxyAuthFallbackRisk
        })
        const approved = report.state === 'NEEDS_OVERRIDE' && approval && verifyLaunchPlan(approval, input)
        if (opts.preview || (report.state !== 'ARMED_ACTIVE' && !opts.interactive)) {
          stop()
          return { report }
        }
        if (report.state !== 'ARMED_ACTIVE' && !approved) {
          const candidate = report.state === 'NEEDS_OVERRIDE' ? buildLaunchPlan(input, report, policy, proxy) : undefined
          proxy?.stop()
          session.proxy = undefined
          const decision = new Promise<Decision>((resolve) => { session.decide = resolve })
          this.state(session, report.state)
          session.nextReport?.(report)
          session.nextReport = undefined
          const choice = await decision
          session.decide = undefined
          session.abort.signal.throwIfAborted()
          approval = choice === 'override' ? candidate : undefined
          input = structuredClone(read())
          continue
        }
        const accepted = report.state === 'ARMED_ACTIVE' ? report : reportWithChecks({ ...report, state: 'ARMED_ACTIVE' }, policy.baseline, upstream)
        session.snapshot.lastReport = accepted
        session.upstream = upstream
        session.initialExit = accepted.exitProfile ?? undefined
        session.plan = buildLaunchPlan(input, accepted, policy, proxy)
        session.nextReport?.(accepted)
        session.nextReport = undefined
        return { report: accepted, plan: session.plan }
      }
    } catch (error) {
      stop()
      throw error
    } finally {
      opts.signal?.removeEventListener('abort', stop)
    }
  }

  private scheduleHeartbeat(session: Session, delayMs = this.deps.heartbeatMs ?? 30_000): void {
    clearTimeout(session.timer)
    session.timer = undefined
    if (session.abort.signal.aborted || !session.upstream) return
    session.timer = setTimeout(() => {
      session.timer = undefined
      void this.heartbeat(session.snapshot.sessionKey)
    }, delayMs).unref()
  }

  claim(plan: LaunchSecurityPlan, current: PreflightInput): void {
    const session = this.sessions.get(plan.sessionKey)
    if (!session || session.plan !== plan || session.snapshot.state !== 'PREFLIGHT_RUNNING' || !verifyLaunchPlan(plan, current)) {
      this.stop(plan.sessionKey)
      throw new Error('Claude launch configuration changed. Retry to run preflight again.')
    }
    session.plan = undefined
    session.proxy?.recoverLease()
    this.state(session, 'ARMED_ACTIVE')
    if (session.upstream) this.scheduleHeartbeat(session)
  }

  private decide(key: string, decision: 'retry' | 'override'): Promise<PreflightReport> {
    const session = this.sessions.get(key)
    if (!session?.decide || session.nextReport ||
      (decision === 'override' && session.snapshot.state !== 'NEEDS_OVERRIDE')) {
      return Promise.reject(new Error('This Claude launch is not waiting for that decision'))
    }
    return new Promise((resolve, reject) => {
      session.nextReport = (report) => report ? resolve(report) : reject(new Error('Claude launch stopped'))
      session.decide?.(decision)
    })
  }

  retry(key: string): Promise<PreflightReport> { return this.decide(key, 'retry') }

  async override(key: string): Promise<GuardSessionSnapshot> {
    await this.decide(key, 'override')
    const snapshot = this.list().find((session) => session.sessionKey === key)
    if (!snapshot) throw new Error('Claude launch stopped')
    return snapshot
  }

  private locked(session: Session, reason: string): void {
    if (session.abort.signal.aborted || session.snapshot.state === 'STOPPED') return
    clearTimeout(session.timer)
    session.timer = undefined
    session.snapshot.tripReason = reason
    this.invalidateLock(session)
    this.state(session, 'TRIPPED_LOCKED')
  }

  private trip(session: Session, reason: string): void {
    session.proxy?.trip(reason)
    if (session.snapshot.state !== 'TRIPPED_LOCKED') this.locked(session, reason)
  }

  private invalidateLock(session: Session): void {
    const report = session.snapshot.lastReport
    if (!report?.canLockCurrentEgress) return
    session.snapshot.lastReport = reportWithChecks(report, session.snapshot.baseline, report.diagnostics.upstreamProxy, 'recheck_required')
  }

  lockObservation(profileId: string, observed: ExitProfile | undefined): ExitProfile | undefined {
    for (const session of this.sessions.values()) {
      const { lastReport: report, state, exitProfile } = session.snapshot
      const exit = report?.exitProfile
      if (session.hidden || session.snapshot.profileId !== profileId || !report?.canLockCurrentEgress || !observed || !exit ||
        !['BLOCKED', 'NEEDS_OVERRIDE', 'ARMED_ACTIVE', 'TRIPPED_LOCKED'].includes(state) ||
        observed.ip !== exit.ip || observed.country !== exit.country || observed.probedAt !== exit.probedAt ||
        exitProfile?.ip !== exit.ip || exitProfile.country !== exit.country) continue
      if (state === 'ARMED_ACTIVE' && !session.proxy?.isLeaseValid()) continue
      try {
        if (securityConfigFingerprint(session.read()) === session.reportFingerprint) return exit
      } catch { /* An unreadable launch configuration cannot authorize a lock. */ }
    }
    return undefined
  }

  private async recheck(session: Session): Promise<void> {
    if (!session.upstream || !session.proxy) return
    const expectedState = session.snapshot.state
    const stillCurrent = (): boolean => !session.abort.signal.aborted && session.snapshot.state === expectedState
    try {
      const exit = await this.probe.exit(session.upstream, session.abort.signal, ['same_city', 'region_allowlist'].includes(session.snapshot.baseline.mode))
      if (!stillCurrent()) return
      if (!session.proxy.isLeaseValid()) return this.trip(session, 'lease_expired')
      const { providerKind, baseline } = session.snapshot
      session.snapshot.exitProfile = exit
      session.snapshot.lastHeartbeatAt = Date.now()
      const initial = session.initialExit
      if (providerKind !== 'third_party_compat' && regionBlocked(exit)) return this.trip(session, 'region_blocked')
      if (providerKind !== 'third_party_compat' && baseline.locked && baseline.mode !== 'disabled') {
        if (!baselineMatches(baseline, exit, initial)) return this.trip(session, 'baseline_drift')
        if (initial && initial.ip !== exit.ip) return this.trip(session, 'ip_drift')
      }
      session.failures = 0
      session.snapshot.tripReason = null
      session.proxy.recoverLease()
      this.state(session, 'ARMED_ACTIVE')
      this.scheduleHeartbeat(session)
    } catch {
      if (!stillCurrent()) return
      session.failures++
      if (!session.proxy.isLeaseValid()) return this.trip(session, 'lease_expired')
      const maxFailures = this.deps.maxConsecutiveFailures ?? 3
      if (session.failures < maxFailures) {
        this.invalidateLock(session)
        this.state(session, 'HEARTBEAT_DEGRADED')
        this.scheduleHeartbeat(session, this.deps.degradedRetryMs ?? 4_000)
      } else this.trip(session, 'upstream_failed')
    }
  }

  async heartbeat(key: string): Promise<void> {
    const session = this.sessions.get(key)
    if (!session || !['ARMED_ACTIVE', 'HEARTBEAT_DEGRADED'].includes(session.snapshot.state)) return
    if (session.check) return session.check
    if (session.proxy && !session.proxy.isLeaseValid()) return this.trip(session, 'lease_expired')
    session.check = this.recheck(session)
    try { await session.check } finally { session.check = undefined }
  }

  async recover(key: string): Promise<GuardSessionSnapshot> {
    const session = this.sessions.get(key)
    if (!session || session.snapshot.state !== 'TRIPPED_LOCKED' || !session.upstream) throw new Error('Claude Guard is not tripped')
    this.state(session, 'RECOVERING')
    const isRecovering = () => !session.abort.signal.aborted && session.snapshot.state === 'RECOVERING'
    await session.check
    if (!isRecovering()) return this.snapshotOf(session)
    try {
      const current = session.read()
      const fingerprint = securityConfigFingerprint(current)
      const previous = session.snapshot.lastReport
      const { baseline, providerKind, preset } = session.snapshot
      const policy = { ...claudeSecurityPolicy(current.cfg), baseline, preset }
      // Keep the established listener locked while revalidating this upstream.
      const observation = await probeEgress(session.upstream, { probe: this.probe, signal: session.abort.signal }, providerKind, policy, session.initialExit)
      if (!isRecovering()) return this.snapshotOf(session)
      const blocked = observation.checks.filter((check) => check.severity === 'hard' && check.outcome === 'fail')
      const failure = blocked.find((check) => check.id !== 'exit_baseline_match') ?? blocked[0]
      if (previous) {
        const diagnosticsUpstream = previous.diagnostics.upstreamProxy
        // A changed launch configuration cannot authorize a new lock on evidence from the old route.
        const verifiedConfig = fingerprint === session.reportFingerprint && fingerprint === securityConfigFingerprint(session.read())
        session.snapshot.lastReport = reportWithChecks({
          ...previous, ...observation, checks: [...previous.checks.filter(({ stage }) => stage !== 2), ...observation.checks],
          state: failure ? 'BLOCKED' : 'ARMED_ACTIVE', completedAt: Date.now()
        }, baseline, diagnosticsUpstream, verifiedConfig ? undefined : 'recheck_required')
      }
      session.snapshot.exitProfile = observation.exitProfile
      session.snapshot.lastHeartbeatAt = Date.now()
      if (failure || !observation.exitProfile) {
        session.snapshot.tripReason = failure?.reasonCode === 'region_blocked' ? 'region_blocked' :
          failure?.reasonCode === 'leak_detected' ? 'leak_detected' :
          failure?.id === 'exit_baseline_match' ? 'baseline_drift' : 'upstream_failed'
        this.state(session, 'TRIPPED_LOCKED')
      } else {
        session.initialExit = observation.exitProfile
        session.failures = 0
        session.snapshot.tripReason = null
        session.proxy?.recoverLease()
        this.state(session, 'ARMED_ACTIVE')
        this.scheduleHeartbeat(session)
      }
    } catch {
      this.trip(session, 'upstream_failed')
    }
    return this.snapshotOf(session)
  }

  applyBaseline(profileId: string, baseline: GuardSessionSnapshot['baseline']): void {
    for (const session of this.sessions.values()) {
      if (session.snapshot.profileId !== profileId) continue
      const current = (() => { try { return session.read() } catch { return undefined } })()
      if (current && session.reportFingerprint) {
        const cfg = current.cfg
        const previousBaseline = session.snapshot.baseline
        const previousPolicy = { ...claudeSecurityPolicy(cfg), baseline: previousBaseline }
        if (securityConfigFingerprint({ ...current, cfg: { ...cfg, claudeSecurity: previousPolicy } }) === session.reportFingerprint) {
          session.reportFingerprint = securityConfigFingerprint(current)
        }
      }
      session.snapshot.baseline = structuredClone(baseline)
      this.invalidateLock(session)
      if (session.snapshot.state === 'TRIPPED_LOCKED' && session.snapshot.exitProfile &&
        !regionBlocked(session.snapshot.exitProfile) && baselineMatches(baseline, session.snapshot.exitProfile)) {
        session.initialExit = session.snapshot.exitProfile
      }
    }
    this.publish()
  }

  stop(key: string): void {
    const session = this.sessions.get(key)
    if (!session) return
    this.sessions.delete(key)
    session.abort.abort()
    session.decide?.('stop')
    session.nextReport?.(null)
    clearTimeout(session.timer)
    session.proxy?.stop()
    this.state(session, 'STOPPED')
  }

  stopProfile(profileId: string): void {
    for (const [key, session] of this.sessions) if (session.snapshot.profileId === profileId) this.stop(key)
  }

  stopAll(): void { for (const key of this.sessions.keys()) this.stop(key) }
}

export const claudeSecurityManager = new GuardSessionManager()
