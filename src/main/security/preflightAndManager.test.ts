import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  claudeSecurityPolicy, defaultPolicyForProfile, migrateLegacyClaudeSecurity, sanitizeDiagnostics,
  type ExitProfile, type PreflightReport
} from '@shared/claudeSecurity'
import type { ProfileConfig } from '@shared/types'
import { createProbe, exitTimezone, type DetailedExit, type LeakProbeResult } from './exitProbe'
import { GuardSessionManager } from './guardSessionManager'
import { verifyLaunchPlan, type PreflightInput } from './preflight'
import { parseUpstream } from './upstreamDialer'

const cfg: ProfileConfig = {
  id: 'claude-test', kind: 'claude', name: 'Claude Test', configDir: '/profiles/claude-test', extraEnv: {},
  runCommand: 'claude', loginCommand: 'claude auth login', imported: false, defaultModel: '',
  autoApprove: 'cli', createdAt: 0
}

const exit = (overrides: Partial<ExitProfile> = {}): ExitProfile => ({
  ip: '8.8.8.8', country: 'US', city: 'Seattle', region: 'WA',
  asn: 'AS1234', timezone: 'America/Los_Angeles', source: 'mock', probedAt: 123, ...overrides
})

function dynamicInput(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    cfg: { ...cfg },
    env: { HOME: '/home/user', PATH: '/usr/bin', ALL_PROXY: 'socks5://127.0.0.1:1080' },
    credentials: {}, hostEnv: {}, configDir: cfg.configDir, systemDir: false, otherDirs: [], launchContext: null,
    ...overrides
  }
}

function input(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    cfg: { ...cfg, claudeSecurity: { ...defaultPolicyForProfile(cfg), preset: 'strict_official',
      baseline: { mode: 'same_country', locked: true, country: 'US' }
    } },
    env: { HOME: '/home/user', PATH: '/usr/bin', ALL_PROXY: 'socks5://127.0.0.1:1080' },
    credentials: {}, hostEnv: {}, configDir: cfg.configDir, systemDir: false, otherDirs: [], launchContext: null,
    ...overrides
  }
}
const version = () => Promise.resolve('2.1.20')
const managers: GuardSessionManager[] = []
function manager(platform: NodeJS.Platform = 'linux') {
  const probe = {
    exit: vi.fn(async () => exit()),
    exitDetailed: vi.fn(async (): Promise<DetailedExit> => ({ profile: exit(), durationMs: 15, attempts: [] })),
    leaks: vi.fn(async (): Promise<LeakProbeResult> => ({
      ipv6: null, ipv6Status: 'blocked', dnsStatus: 'ok', durationMs: 11, attempts: []
    })),
    reputation: vi.fn(async () => 'skipped' as const)
  }
  const instance = new GuardSessionManager({ probe, platform })
  managers.push(instance)
  return { instance, probe }
}
afterEach(() => { for (const instance of managers.splice(0)) instance.stopAll(); vi.useRealTimers() })

describe('Claude preflight', () => {
  it('defaults official accounts to seamless dynamic guard and isolates third-party gateways', () => {
    expect(defaultPolicyForProfile(cfg)).toMatchObject({ preset: 'balanced_official', baseline: { mode: 'disabled', locked: false } })
    expect(defaultPolicyForProfile({ apiKey: { provider: 'official' } })).toMatchObject({ preset: 'balanced_official', baseline: { mode: 'disabled', locked: false } })
    expect(defaultPolicyForProfile({ apiKey: { provider: 'deepseek' } })).toMatchObject({ preset: 'third_party_isolated', baseline: { mode: 'disabled', locked: false } })
  })

  it('starts a new official profile seamlessly without baseline lock or duplicate tunnel probe', async () => {
    const { instance, probe } = manager()
    const data = dynamicInput()
    const { report, plan } = await instance.prepare(() => data, version)
    expect(report.state).toBe('ARMED_ACTIVE')
    expect(plan?.guardPort).toEqual(expect.any(Number))
    expect(probe.exitDetailed).toHaveBeenCalledTimes(1)
    expect(check(report, 'exit_probe_and_region')?.outcome).toBe('pass')
    expect(check(report, 'exit_stability')).toMatchObject({ outcome: 'skipped', reasonCode: 'dynamic_mode_skipped' })
    expect(check(report, 'exit_baseline_match')).toMatchObject({ outcome: 'skipped', reasonCode: 'baseline_disabled' })
    expect(report.canLockCurrentEgress).toBe(false)
    expect(report.lockDisabledReason).toBe('baseline_disabled')
  })

  it('migrates legacy unlocked strict_official profiles to dynamic mode while preserving locked baselines', async () => {
    const legacyUnlocked: ProfileConfig = {
      ...cfg,
      claudeSecurity: { enabled: true, preset: 'strict_official', upstreamProxyUrl: null, baseline: { mode: 'same_country', locked: false } }
    }
    const migrated = migrateLegacyClaudeSecurity(legacyUnlocked)
    expect(migrated).toMatchObject({ preset: 'balanced_official', baseline: { mode: 'disabled', locked: false } })

    const legacyLocked: ProfileConfig = {
      ...cfg,
      claudeSecurity: { enabled: true, preset: 'strict_official', upstreamProxyUrl: null, baseline: { mode: 'same_country', locked: true, country: 'US' } }
    }
    expect(migrateLegacyClaudeSecurity(legacyLocked)).toEqual(legacyLocked.claudeSecurity)

    const { instance, probe } = manager()
    const { report } = await instance.prepare(() => dynamicInput({ cfg: { ...legacyUnlocked, claudeSecurity: migrated } }), version, { preview: true })
    expect(report.state).toBe('ARMED_ACTIVE')
    expect(probe.exitDetailed).toHaveBeenCalledTimes(1)
  })

  it('blocks old shared Keychain access in strict mode and requires confirmation in balanced mode', async () => {
    const { instance, probe } = manager('darwin')
    const old = async () => '2.1.19 (Claude Code)'
    const strict = await instance.prepare(() => input(), old, { preview: true })
    expect(strict.report.state).toBe('BLOCKED')
    expect(strict.report.checks).toContainEqual(expect.objectContaining({ id: 'claude_keychain_version', outcome: 'fail' }))
    expect(probe.exitDetailed).not.toHaveBeenCalled()
    const balanced = input()
    balanced.cfg.apiKey = { provider: 'official' }
    balanced.credentials.ANTHROPIC_API_KEY = 'official-key'
    balanced.cfg.claudeSecurity!.preset = 'balanced_official'
    const preview = await instance.prepare(() => balanced, old, { preview: true })
    expect(preview.report.state).toBe('NEEDS_OVERRIDE')
    expect(preview.report.checks).toContainEqual(expect.objectContaining({ id: 'claude_keychain_version', outcome: 'warn' }))
  })

  it('blocks a conflicting host gateway, then cleans it with strict environment allowlisting', async () => {
    const { instance, probe } = manager()
    const data = input({ systemDir: true, configDir: '/home/user/.claude', hostEnv: { ANTHROPIC_BASE_URL: 'https://evil.example.com' } })
    data.cfg.claudeSecurity!.allowLocalHttpMcp = true
    Object.assign(data.env, { CLAUDE_CONFIG_DIR: data.configDir, NO_PROXY: '*', NODE_OPTIONS: '--require /untrusted.js',
      CLAUDE_CODE_OAUTH_TOKEN: 'host-secret', CI: '1' })
    const blocked = await instance.prepare(() => data, version, { preview: true })
    expect(blocked.report.state).toBe('BLOCKED')
    expect(probe.exitDetailed).not.toHaveBeenCalled()
    data.cleanHostConflicts = true
    const { plan } = await instance.prepare(() => data, version)
    expect(plan?.sanitizedEnv).toEqual({
      HOME: '/home/user', PATH: '/usr/bin', HTTP_PROXY: expect.stringMatching(/^http:\/\/agentswitch:[0-9a-f]+@127\.0\.0\.1:/),
      HTTPS_PROXY: expect.stringMatching(/^http:\/\/agentswitch:/), NODE_USE_ENV_PROXY: '1',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
      TZ: 'America/Los_Angeles'
    })
  })

  it('preserves only provider-owned gateway credentials and rejects inherited OAuth for third-party mode', async () => {
    const { instance, probe } = manager()
    const custom = { ...cfg, apiKey: { provider: 'custom', baseUrl: 'https://proxy.example.com/anthropic' } } satisfies ProfileConfig
    const data = input({ cfg: custom, credentials: { ANTHROPIC_BASE_URL: custom.apiKey.baseUrl, ANTHROPIC_AUTH_TOKEN: 'provider-token' },
      hostEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'official-token' } })
    expect((await instance.prepare(() => data, version, { preview: true })).report.state).toBe('BLOCKED')
    data.cleanHostConflicts = true
    const { plan } = await instance.prepare(() => data, version)
    expect(plan?.guardPort).toBeNull()
    expect(plan?.sanitizedEnv.ANTHROPIC_AUTH_TOKEN).toBe('provider-token')
    expect(plan?.sanitizedEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(probe.exitDetailed).not.toHaveBeenCalled()
  })

  it('blocks proxy and credential overrides loaded from Claude settings before network probes', async () => {
    const { instance, probe } = manager()
    for (const conflict of [
      { path: '/profile/settings.json', env: { https_proxy: 'http://127.0.0.1:9999' } },
      { path: '/repo/.claude/settings.json', env: { NO_PROXY: '*' } },
      { path: '/profile/settings.json', credentialHelper: true }
    ]) {
      const { report } = await instance.prepare(() => input({ settings: [conflict] }), version, { preview: true })
      expect(report.state).toBe('BLOCKED')
      expect(report.checks).toContainEqual(expect.objectContaining({
        id: 'settings_boundary', severity: 'hard', outcome: 'fail', detail: conflict.path
      }))
    }
    expect(probe.exit).not.toHaveBeenCalled()
  })

  it('refuses to spawn when the immutable plan is expired or any launch input changes', async () => {
    const { instance } = manager()
    const data = input()
    const { plan } = await instance.prepare(() => data, version)
    expect(plan).toBeDefined()
    expect(Object.isFrozen(plan?.sanitizedEnv)).toBe(true)
    expect(Object.isFrozen(plan?.report.checks[0])).toBe(true)
    expect(verifyLaunchPlan(plan!, data)).toBe(true)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(plan!.expiresAt + 1)
    expect(verifyLaunchPlan(plan!, data)).toBe(false)
    clock.mockRestore()
    data.cfg.extraEnv = { NO_PROXY: '*' }
    expect(() => instance.claim(plan!, data)).toThrow(/changed/)
    expect(instance.list()).toEqual([])
  })

  it('validates primary/fallback, DNS, IPv6, and soft reputation errors through the injected fetcher', async () => {
    const upstream = parseUpstream('socks5h://127.0.0.1:1080')
    const fetch = vi.fn(async (_upstream, url: string) => {
      if (url === 'trace') throw new Error('429')
      if (url === 'json') return JSON.stringify({ ip: '8.8.8.8', country_code: 'JP', city: 'Tokyo', connection: { asn: 123 } })
      if (url === 'ipv6') return '{"ip":"2001:4860:4860::8888"}'
      if (url === 'dns') return '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}'
      throw new Error('timed out')
    })
    const probe = createProbe(fetch, { trace: 'trace', json: 'json', ipv6: 'ipv6', dns: 'dns', reputation: 'rep' }, () => [])
    const profile = await probe.exit(upstream)
    expect(profile).toMatchObject({ ip: '8.8.8.8', country: 'JP', city: 'Tokyo', asn: 'AS123' })
    expect(exitTimezone(profile)).toBe('Asia/Tokyo')
    await expect(probe.leaks(upstream)).resolves.toMatchObject({ ipv6: '2001:4860:4860::8888', ipv6Status: 'tunneled_ok', dnsStatus: 'ok' })
    await expect(probe.reputation(upstream)).resolves.toBe('skipped')
    expect(fetch.mock.calls.every(([proxy]) => proxy === upstream)).toBe(true)
  })
})

const endpoints = { trace: 'trace', json: 'json', ipv6: 'ipv6', dns: 'dns', reputation: 'reputation' }
const check = (report: PreflightReport, id: string) => report.checks.find((item) => item.id === id)
const probeBody = (url: string): string => {
  if (url === 'trace') return 'ip=8.8.8.8\nloc=US'
  if (url === 'json') return '{"ip":"8.8.8.8","country_code":"US","city":"Seattle"}'
  if (url === 'ipv6') return '{"ip":"2001:4860:4860::8888"}'
  if (url === 'dns') return '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}'
  return '{}'
}

async function previewWith(fetch: Parameters<typeof createProbe>[0], local: string[] = []) {
  const instance = new GuardSessionManager({ probe: createProbe(fetch, endpoints, () => local), platform: 'linux' })
  managers.push(instance)
  const data = input()
  data.cfg.claudeSecurity!.baseline.locked = false
  return (await instance.prepare(() => data, version, { preview: true })).report
}

describe('Stage 2 evidence and locking', () => {
  it('preserves primary timeout and fallback 429 and skips dependent checks', async () => {
    const report = await previewWith(async (_proxy, url) => {
      if (url === 'trace') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
      if (url === 'json') throw new Error('Probe HTTP status 429')
      return probeBody(url)
    })
    expect(report.state).toBe('BLOCKED')
    expect(report.checks.filter(({ stage, outcome }) => stage === 2 && outcome === 'fail').map(({ id }) => id)).toEqual(['exit_probe_and_region'])
    expect(check(report, 'exit_probe_and_region')).toMatchObject({
      reasonCode: 'probe_failed', durationMs: expect.any(Number),
      evidence: { attempts: [expect.objectContaining({ source: 'Cloudflare', errorCode: 'ETIMEDOUT', durationMs: expect.any(Number) }),
        expect.objectContaining({ source: 'ipwho.is', httpStatus: 429 })] }
    })
    for (const id of ['exit_stability', 'exit_baseline_match']) {
      expect(check(report, id)).toMatchObject({ outcome: 'skipped', reasonCode: 'dependency_egress_probe_failed' })
    }
    expect(report.canLockCurrentEgress).toBe(false)
  })

  it.each(['timed out', 'Probe HTTP status 429'])('uses one blocking check when both providers report %s', async (message) => {
    const report = await previewWith(async (_proxy, url) => {
      if (url === 'trace' || url === 'json') throw new Error(message)
      return probeBody(url)
    })
    expect(report.checks.filter((item) => item.outcome === 'fail').map((item) => item.id)).toEqual(['exit_probe_and_region'])
    expect(report.canLockCurrentEgress).toBe(false)
  })

  it.each([
    ['ECONNRESET', [], 'ipv6_blocked_safe', 'pass', 'blocked', true],
    ['ECONNREFUSED', [], 'ipv6_blocked_safe', 'pass', 'blocked', true],
    ['ENETUNREACH', [], 'ipv6_blocked_safe', 'pass', 'blocked', true],
    ['dual-stack', [], 'ipv6_tunneled_safe', 'pass', 'tunneled_ok', true],
    ['dual-stack', ['2001:4860:4860:0:0:0:0:8888'], 'leak_detected', 'fail', 'leak_detected', false],
    ['timeout', [], 'probe_unavailable', 'warn', 'probe_unavailable', true],
    ['429', [], 'probe_unavailable', 'warn', 'probe_unavailable', true],
    ['endpoint-502', [], 'probe_unavailable', 'warn', 'probe_unavailable', true]
  ] as const)('classifies %s using the actual IPv6 evidence (%j)', async (failure, local, reasonCode, outcome, ipv6Status, canLock) => {
    const report = await previewWith(async (_proxy, url) => {
      if (url === 'ipv6' && ['ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH'].includes(failure)) {
        throw Object.assign(new Error(failure), { code: failure })
      }
      if (url === 'ipv6' && failure === 'timeout') throw new Error('timed out')
      if (url === 'ipv6' && failure === '429') throw new Error('Probe HTTP status 429')
      if (url === 'ipv6' && failure === 'endpoint-502') throw new Error('Probe HTTP status 502')
      return probeBody(url)
    }, [...local])
    expect(check(report, 'ipv6_dns_leak')).toMatchObject({ reasonCode, outcome,
      severity: outcome === 'fail' ? 'hard' : 'info', evidence: { ipv6Status } })
    expect(report.canLockCurrentEgress).toBe(canLock)
  })

  it('runs both Stage 2 exit probes concurrently and reuses the single ipwho.is response for reputation', async () => {
    let releaseFirstTrace!: () => void
    const firstTraceGate = new Promise<void>((resolve) => { releaseFirstTrace = resolve })
    let traceCalls = 0
    let jsonCalls = 0
    let reputationCalls = 0
    const report = await previewWith(async (_proxy, url) => {
      if (url === 'trace') {
        traceCalls += 1
        if (traceCalls === 1) await firstTraceGate
        if (traceCalls === 2) releaseFirstTrace()
        return probeBody(url)
      }
      if (url === 'json') {
        jsonCalls += 1
        return probeBody(url)
      }
      if (url === 'reputation') {
        reputationCalls += 1
        return '{"success":true,"security":{"proxy":true}}'
      }
      return probeBody(url)
    })
    expect(traceCalls).toBe(2)
    expect(jsonCalls).toBe(1)
    expect(reputationCalls).toBe(0)
    expect(check(report, 'exit_probe_and_region')?.outcome).toBe('pass')
    expect(check(report, 'exit_stability')?.outcome).toBe('pass')
    expect(check(report, 'ip_reputation')).toMatchObject({ outcome: 'skipped', reasonCode: 'reputation_skipped', durationMs: 0 })

    const warned = await previewWith(async (_proxy, url) => url === 'json'
      ? '{"ip":"8.8.8.8","country_code":"US","city":"Seattle","security":{"proxy":true}}'
      : probeBody(url))
    expect(check(warned, 'ip_reputation')).toMatchObject({ outcome: 'warn', reasonCode: 'reputation_warn', durationMs: 0 })
  })

  it('blocks a private DoH answer even when a public answer is present', async () => {
    const report = await previewWith(async (_proxy, url) => url === 'dns' ?
      '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"},{"type":1,"data":"127.0.0.1"}]}' : probeBody(url))
    expect(check(report, 'ipv6_dns_leak')).toMatchObject({
      reasonCode: 'leak_detected', severity: 'hard', outcome: 'fail',
      evidence: { dnsStatus: 'leak_detected', dnsAnswers: ['8.8.8.8', '127.0.0.1'] }
    })
    expect(report.canLockCurrentEgress).toBe(false)
  })

  it.each([
    ['unlocked', true, 'baseline_unlocked'],
    ['mismatch', true, 'baseline_mismatch'],
    ['region', false, 'dependency_region_blocked'],
    ['drift', false, 'baseline_unlocked'],
    ['stage0', false, undefined]
  ] as const)('enforces the report and persistence gate for %s', async (scenario, allowed, reason) => {
    const { instance, probe } = manager()
    const data = input()
    if (scenario === 'unlocked' || scenario === 'drift') data.cfg.claudeSecurity!.baseline.locked = false
    if (scenario === 'mismatch') data.cfg.claudeSecurity!.baseline.country = 'SG'
    if (scenario === 'stage0') data.otherDirs.push(data.configDir)
    if (scenario === 'region') probe.exitDetailed.mockResolvedValueOnce({ profile: exit({ country: 'HK' }), durationMs: 12, attempts: [] })
    if (scenario === 'drift') probe.exitDetailed.mockResolvedValueOnce({ profile: exit({ ip: '1.1.1.1' }), durationMs: 12, attempts: [] })
    const pending = instance.prepare(() => data, version, { interactive: true, sessionKey: scenario })
    const finished = pending.catch(() => undefined)
    await vi.waitFor(() => expect(instance.list()[0]?.state).toBe('BLOCKED'))
    const report = instance.list()[0].lastReport!
    expect(check(report, 'exit_baseline_match')?.reasonCode).toBe(reason)
    if (scenario === 'drift') {
      expect(check(report, 'exit_stability')).toMatchObject({ outcome: 'warn', reasonCode: 'egress_unstable' })
      expect(report.lockDisabledReason).toBe('unstable')
    }
    expect(report.canLockCurrentEgress).toBe(allowed)
    const observed = report.exitProfile ?? exit()
    expect(instance.lockObservation(cfg.id, observed)).toEqual(allowed ? observed : undefined)
    if (allowed) {
      expect(report.lockPreviewLabel).toBe('US · Seattle · 8.8.8.8')
      expect(instance.lockObservation(cfg.id, { ...observed, probedAt: 0 })).toBeUndefined()
      data.settings = [{ path: '/settings.json', env: { NO_PROXY: '*' } }]
      expect(instance.lockObservation(cfg.id, observed)).toBeUndefined()
    } else expect(report.lockDisabledReason).toBeTruthy()
    instance.stop(scenario)
    await finished
  })

  it('omits stored and inline credentials from the copied report', async () => {
    const { instance } = manager()
    const data = input()
    data.cfg.claudeSecurity!.upstreamProxyUrl = 'socks5h://username:proxy-password@127.0.0.1:1080'
    data.credentials = { ANTHROPIC_API_KEY: 'private-key' }
    data.hostEnv = { SESSION_TOKEN: 'private-session', PROXY_AUTHORIZATION: 'Basic private-header' }
    const { report } = await instance.prepare(() => data, version, { preview: true })
    expect(report.diagnostics.upstreamProxy).toEqual({ scheme: 'socks5h', host: '127.0.0.1', port: 1080 })
    expect(JSON.stringify(report.diagnostics)).not.toMatch(/username|proxy-password|private-key|private-session|private-header/)
    const sanitized = sanitizeDiagnostics({
      endpoint: 'HTTP://myuser:my%40password@127.0.0.1:8080/?api_key=query-value',
      nested: [{ 'Proxy-Authorization': 'header-value', sessionToken: 'session-value', apiKey: 'key-value',
        password: 'password-value', message: 'Authorization: Bearer inline-value' }]
    })
    expect(JSON.stringify(sanitized)).not.toMatch(/myuser|my%40password|query-value|header-value|session-value|key-value|password-value|inline-value/)
    expect(sanitized.endpoint).toContain('HTTP://127.0.0.1:8080/')
  })
})

describe('Claude Guard sessions', () => {
  it('trips only the drifting session, keeps its port and baseline, and recovers in place without killing the child', async () => {
    const { instance, probe } = manager()
    const first = input()
    const second = input()
    second.cfg.id = 'claude-second'
    const [a, b] = await Promise.all([
      instance.prepare(() => first, version, { sessionKey: 'one', threadId: 'thread-one' }),
      instance.prepare(() => second, version, { sessionKey: 'two', threadId: 'thread-two' })
    ])
    instance.claim(a.plan!, first)
    instance.claim(b.plan!, second)
    expect(a.plan?.guardPort).not.toBe(b.plan?.guardPort)
    const kill = vi.spyOn(process, 'kill')
    try {
      probe.exit.mockResolvedValueOnce(exit({ ip: '9.9.9.9' }))
      await instance.heartbeat('one')
      expect(instance.list().find((session) => session.sessionKey === 'one')).toMatchObject({
        state: 'TRIPPED_LOCKED', tripReason: 'ip_drift', guardPort: a.plan!.guardPort,
        baseline: claudeSecurityPolicy(first.cfg).baseline
      })
      expect(instance.list().find((session) => session.sessionKey === 'two')?.state).toBe('ARMED_ACTIVE')
      expect(first.cfg.claudeSecurity?.baseline).toEqual({ mode: 'same_country', locked: true, country: 'US' })
      // Recovering on a different compliant US IP succeeds in same_country mode without mutating the locked baseline.
      const observation = { profile: exit({ ip: '1.1.1.1', country: 'US' }), durationMs: 10, attempts: [] }
      probe.exitDetailed.mockResolvedValueOnce(observation).mockResolvedValueOnce(observation)
      const recovered = await instance.recover('one')
      expect(recovered).toMatchObject({ state: 'ARMED_ACTIVE', guardPort: a.plan!.guardPort })
      expect(recovered.leaseRemainingMs).toBeGreaterThan(0)
      expect(first.cfg.claudeSecurity?.baseline).toEqual({ mode: 'same_country', locked: true, country: 'US' })
      probe.exit.mockResolvedValueOnce(exit({ country: 'CN' }))
      await instance.heartbeat('one')
      expect(instance.list()[0]).toMatchObject({ state: 'TRIPPED_LOCKED', tripReason: 'region_blocked' })
      expect(kill).not.toHaveBeenCalled()
    } finally { kill.mockRestore() }
  })

  it('allows free proxy switching across supported regions in dynamic mode without tripping active tunnels', async () => {
    const { instance, probe } = manager()
    const data = dynamicInput()
    probe.exitDetailed.mockResolvedValueOnce({ profile: exit({ ip: '1.1.1.1', country: 'US', city: 'Los Angeles' }), durationMs: 12, attempts: [] })
    const { plan } = await instance.prepare(() => data, version, { sessionKey: 'dynamic-switch' })
    instance.claim(plan!, data)
    expect(instance.list()[0]).toMatchObject({ state: 'ARMED_ACTIVE', exitProfile: { ip: '1.1.1.1', country: 'US' } })

    probe.exit.mockResolvedValueOnce(exit({ ip: '2.2.2.2', country: 'JP', city: 'Tokyo', region: '13' }))
    await instance.heartbeat('dynamic-switch')
    expect(instance.list()[0]).toMatchObject({
      state: 'ARMED_ACTIVE',
      tripReason: null,
      guardPort: plan!.guardPort,
      exitProfile: { ip: '2.2.2.2', country: 'JP', city: 'Tokyo' }
    })
    expect(instance.list()[0].leaseRemainingMs).toBeGreaterThan(80_000)

    // Switching into a blocked region still trips immediately and tears down active tunnels.
    probe.exit.mockResolvedValueOnce(exit({ ip: '3.3.3.3', country: 'HK', city: 'Hong Kong' }))
    await instance.heartbeat('dynamic-switch')
    expect(instance.list()[0]).toMatchObject({
      state: 'TRIPPED_LOCKED',
      tripReason: 'region_blocked',
      leaseRemainingMs: 0,
      guardPort: plan!.guardPort
    })
  })

  it('tolerates transient proxy reload failures via fast retry and trips after maxConsecutiveFailures', async () => {
    const { instance, probe } = manager()
    const data = dynamicInput()
    const { plan } = await instance.prepare(() => data, version, { sessionKey: 'reload-tolerate' })
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    instance.claim(plan!, data)
    probe.exit.mockClear()

    // 1st transient ECONNREFUSED during node switch -> HEARTBEAT_DEGRADED + fast retry in 4s
    probe.exit.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' }))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.list()[0]).toMatchObject({ state: 'HEARTBEAT_DEGRADED', leaseRemainingMs: 60_000 })

    // Proxy reload finishes within 4s -> recovers to ARMED_ACTIVE seamlessly with renewed lease
    probe.exit.mockResolvedValueOnce(exit({ ip: '4.4.4.4', country: 'SG', city: 'Singapore' }))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(instance.list()[0]).toMatchObject({
      state: 'ARMED_ACTIVE',
      tripReason: null,
      leaseRemainingMs: 90_000,
      exitProfile: { ip: '4.4.4.4', country: 'SG' }
    })

    // 3 consecutive failures -> TRIPPED_LOCKED (upstream_failed) with zero direct fallback
    probe.exit.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' }))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.list()[0].state).toBe('HEARTBEAT_DEGRADED')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(instance.list()[0].state).toBe('HEARTBEAT_DEGRADED')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(instance.list()[0]).toMatchObject({ state: 'TRIPPED_LOCKED', tripReason: 'upstream_failed', leaseRemainingMs: 0 })
  })

  it('rechecks every 30 seconds and renews the monotonic lease only after a healthy observation', async () => {
    const { instance, probe } = manager()
    const data = input()
    const { plan } = await instance.prepare(() => data, version, { sessionKey: 'scheduled' })
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    instance.claim(plan!, data)
    probe.exit.mockClear()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(probe.exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(probe.exit).toHaveBeenCalledOnce()
    expect(instance.list()[0].leaseRemainingMs).toBe(90_000)
    probe.exit.mockRejectedValue(new Error('Tunnel request timed out'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.list()[0]).toMatchObject({ state: 'HEARTBEAT_DEGRADED', leaseRemainingMs: 60_000 })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(instance.list()[0]).toMatchObject({ state: 'HEARTBEAT_DEGRADED', leaseRemainingMs: 56_000 })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(instance.list()[0]).toMatchObject({ state: 'TRIPPED_LOCKED', tripReason: 'upstream_failed', leaseRemainingMs: 0 })
  })

  it('requires fresh two-tunnel evidence for an exit that changed while the Guard was armed', async () => {
    const { instance, probe } = manager()
    const data = input()
    data.cfg.claudeSecurity!.baseline = { mode: 'strict_ip', locked: true, ip: '8.8.8.8' }
    const { plan } = await instance.prepare(() => data, version, { sessionKey: 'strict' })
    instance.claim(plan!, data)
    const replacement = exit({ ip: '1.1.1.1', probedAt: 124 })
    probe.exit.mockResolvedValueOnce(replacement)
    await instance.heartbeat('strict')
    expect(instance.lockObservation(cfg.id, plan!.report.exitProfile!)).toBeUndefined()
    expect(instance.lockObservation(cfg.id, replacement)).toBeUndefined()

    probe.exitDetailed.mockResolvedValue({ profile: replacement, durationMs: 15, attempts: [] })
    probe.leaks.mockResolvedValueOnce({
      ipv6: '2001:4860:4860::8888', ipv6Status: 'leak_detected', dnsStatus: 'ok', durationMs: 11, attempts: []
    })
    const leaking = await instance.recover('strict')
    expect(leaking).toMatchObject({
      state: 'TRIPPED_LOCKED', tripReason: 'leak_detected', leaseRemainingMs: 0, lastReport: { canLockCurrentEgress: false }
    })
    expect(instance.lockObservation(cfg.id, replacement)).toBeUndefined()

    const clean = await instance.recover('strict')
    expect(clean).toMatchObject({ state: 'TRIPPED_LOCKED', tripReason: 'baseline_drift', lastReport: { canLockCurrentEgress: true } })
    expect(instance.lockObservation(cfg.id, replacement)).toEqual(replacement)
    data.cfg.claudeSecurity!.baseline.ip = replacement.ip
    instance.applyBaseline(cfg.id, data.cfg.claudeSecurity!.baseline)
    const recovered = await instance.recover('strict')
    expect(recovered).toMatchObject({ state: 'ARMED_ACTIVE', lastReport: { canLockCurrentEgress: true } })
  })

  it('binds a soft override to one launch and rechecks changed configuration', async () => {
    const { instance, probe } = manager('darwin')
    const data = input()
    data.cfg.apiKey = { provider: 'official' }
    data.credentials.ANTHROPIC_API_KEY = 'official-key'
    data.cfg.claudeSecurity!.preset = 'balanced_official'
    const old = async () => '2.1.19'
    const pending = instance.prepare(() => data, old, { sessionKey: 'launch', interactive: true })
    await vi.waitFor(() => expect(instance.list()[0]?.state).toBe('NEEDS_OVERRIDE'))
    data.cfg.extraEnv = { NO_PROXY: '*' }
    await expect(instance.override('launch')).resolves.toMatchObject({ state: 'NEEDS_OVERRIDE' })
    await instance.override('launch')
    const { plan } = await pending
    expect(plan?.report.state).toBe('ARMED_ACTIVE')
    expect(probe.exitDetailed.mock.calls.length).toBeGreaterThanOrEqual(3)
    instance.claim(plan!, data)
    await expect(instance.override('launch')).rejects.toThrow()
  })

  it('retries a blocked launch after an explicit baseline change and verifies the renewed plan', async () => {
    const { instance } = manager()
    const data = input()
    data.cfg.claudeSecurity!.baseline = { mode: 'same_country', locked: false }
    const pending = instance.prepare(() => data, version, { sessionKey: 'retry', interactive: true })
    await vi.waitFor(() => expect(instance.list()[0]?.state).toBe('BLOCKED'))
    data.cfg.claudeSecurity!.baseline = { mode: 'same_country', locked: true, country: 'US' }
    await expect(instance.retry('retry')).resolves.toMatchObject({ state: 'ARMED_ACTIVE' })
    const { plan } = await pending
    instance.claim(plan!, data)
    expect(instance.list()[0].state).toBe('ARMED_ACTIVE')
  })
})
