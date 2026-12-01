import { randomUUID } from 'node:crypto'
import { claudeProviderKind, claudeSecurityPolicy, type ExitProfile, type GuardSessionSnapshot, type LaunchSecurityPlan, type PreflightReport } from '@shared/claudeSecurity'
import { createProbe } from './exitProbe'
import { LocalGuardProxy } from './localGuardProxy'
import { baselineMatches, buildLaunchPlan, frozen, regionBlocked, runPreflight, verifyLaunchPlan, type PreflightInput, type PreflightOptions } from './preflight'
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
}

type Dependencies = Partial<Pick<PreflightOptions, 'probe' | 'platform' | 'makeGuard'>> & {
  heartbeatMs?: number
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
      abort: new AbortController(), failures: 0, hidden: opts.hidden,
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
        const accepted = report.state === 'ARMED_ACTIVE' ? report : frozen({ ...report, state: 'ARMED_ACTIVE' as const })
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

  claim(plan: LaunchSecurityPlan, current: PreflightInput): void {
    const session = this.sessions.get(plan.sessionKey)
    if (!session || session.plan !== plan || session.snapshot.state !== 'PREFLIGHT_RUNNING' || !verifyLaunchPlan(plan, current)) {
      this.stop(plan.sessionKey)
      throw new Error('Claude launch configuration changed. Retry to run preflight again.')
    }
    session.plan = undefined
    session.proxy?.recoverLease()
    this.state(session, 'ARMED_ACTIVE')
    if (session.upstream) {
      session.timer = setInterval(() => { void this.heartbeat(plan.sessionKey) }, this.deps.heartbeatMs ?? 30_000).unref()
    }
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
    session.snapshot.tripReason = reason
    this.state(session, 'TRIPPED_LOCKED')
  }

  private trip(session: Session, reason: string): void {
    session.proxy?.trip(reason)
    if (session.snapshot.state !== 'TRIPPED_LOCKED') this.locked(session, reason)
  }

  private async recheck(session: Session, recovering: boolean): Promise<void> {
    if (!session.upstream || !session.proxy) return
    const expectedState = recovering ? 'RECOVERING' : session.snapshot.state
    const stillCurrent = (): boolean => !session.abort.signal.aborted && session.snapshot.state === expectedState
    try {
      const exit = await this.probe.exit(session.upstream, session.abort.signal, ['same_city', 'region_allowlist'].includes(session.snapshot.baseline.mode))
      if (!stillCurrent()) return
      if (!recovering && !session.proxy.isLeaseValid()) return this.trip(session, 'lease_expired')
      const { providerKind, baseline } = session.snapshot
      session.snapshot.exitProfile = exit
      session.snapshot.lastHeartbeatAt = Date.now()
      const initial = session.initialExit
      if (providerKind !== 'third_party_compat' && regionBlocked(exit)) return this.trip(session, 'region_blocked')
      if (providerKind !== 'third_party_compat' && !baselineMatches(baseline, exit, initial)) return this.trip(session, 'baseline_drift')
      if (!recovering && providerKind !== 'third_party_compat' && baseline.mode !== 'disabled' && initial && initial.ip !== exit.ip) {
        return this.trip(session, 'ip_drift')
      }
      if (recovering) session.initialExit = exit
      session.failures = 0
      session.snapshot.tripReason = null
      session.proxy.recoverLease()
      this.state(session, 'ARMED_ACTIVE')
    } catch (error) {
      if (!stillCurrent()) return
      session.failures++
      if (!recovering && session.failures === 1 && error instanceof Error && /timed out|timeout/i.test(error.message) &&
        session.proxy.isLeaseValid()) {
        this.state(session, 'HEARTBEAT_DEGRADED')
      } else this.trip(session, 'upstream_failed')
    }
  }

  async heartbeat(key: string): Promise<void> {
    const session = this.sessions.get(key)
    if (!session || !['ARMED_ACTIVE', 'HEARTBEAT_DEGRADED'].includes(session.snapshot.state)) return
    if (session.check) return session.check
    if (session.proxy && !session.proxy.isLeaseValid()) return this.trip(session, 'lease_expired')
    session.check = this.recheck(session, false)
    try { await session.check } finally { session.check = undefined }
  }

  async recover(key: string): Promise<GuardSessionSnapshot> {
    const session = this.sessions.get(key)
    if (!session || session.snapshot.state !== 'TRIPPED_LOCKED' || !session.upstream) throw new Error('Claude Guard is not tripped')
    this.state(session, 'RECOVERING')
    await session.check
    await this.recheck(session, true)
    return this.snapshotOf(session)
  }

  applyBaseline(profileId: string, baseline: GuardSessionSnapshot['baseline']): void {
    for (const session of this.sessions.values()) {
      if (session.snapshot.profileId !== profileId) continue
      session.snapshot.baseline = structuredClone(baseline)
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
    clearInterval(session.timer)
    session.proxy?.stop()
    this.state(session, 'STOPPED')
  }

  stopProfile(profileId: string): void {
    for (const [key, session] of this.sessions) if (session.snapshot.profileId === profileId) this.stop(key)
  }

  stopAll(): void { for (const key of this.sessions.keys()) this.stop(key) }
}

export const claudeSecurityManager = new GuardSessionManager()
