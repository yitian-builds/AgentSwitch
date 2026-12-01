import { afterEach, describe, expect, it, vi } from 'vitest'
import { claudeSecurityPolicy, defaultPolicyForProfile, type ExitProfile } from '@shared/claudeSecurity'
import type { ProfileConfig } from '@shared/types'
import { createProbe, exitTimezone } from './exitProbe'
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

function input(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    cfg: { ...cfg, claudeSecurity: { ...defaultPolicyForProfile(cfg),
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
    exit: vi.fn(async () => exit()), leaks: vi.fn(async () => ({ ipv6: null, dns: true })),
    reputation: vi.fn(async () => 'skipped' as const)
  }
  const instance = new GuardSessionManager({ probe, platform })
  managers.push(instance)
  return { instance, probe }
}
afterEach(() => { for (const instance of managers.splice(0)) instance.stopAll(); vi.useRealTimers() })

describe('Claude preflight', () => {
  it('selects the provider-specific presets', () => {
    expect(defaultPolicyForProfile(cfg).preset).toBe('strict_official')
    expect(defaultPolicyForProfile({ apiKey: { provider: 'official' } }).preset).toBe('balanced_official')
    expect(defaultPolicyForProfile({ apiKey: { provider: 'deepseek' } }).preset).toBe('third_party_isolated')
  })

  it('blocks old shared Keychain access in strict mode and requires confirmation in balanced mode', async () => {
    const { instance, probe } = manager('darwin')
    const old = async () => '2.1.19 (Claude Code)'
    const strict = await instance.prepare(() => input(), old, { preview: true })
    expect(strict.report.state).toBe('BLOCKED')
    expect(strict.report.checks).toContainEqual(expect.objectContaining({ id: 'claude_keychain_version', outcome: 'fail' }))
    expect(probe.exit).not.toHaveBeenCalled()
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
    expect(probe.exit).not.toHaveBeenCalled()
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
    expect(probe.exit).not.toHaveBeenCalled()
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
    const probe = createProbe(fetch, { trace: 'trace', json: 'json', ipv6: 'ipv6', dns: 'dns', reputation: 'rep' })
    const profile = await probe.exit(upstream)
    expect(profile).toMatchObject({ ip: '8.8.8.8', country: 'JP', city: 'Tokyo', asn: 'AS123' })
    expect(exitTimezone(profile)).toBe('Asia/Tokyo')
    await expect(probe.leaks(upstream)).resolves.toEqual({ ipv6: '2001:4860:4860::8888', dns: true })
    await expect(probe.reputation(upstream)).resolves.toBe('skipped')
    expect(fetch.mock.calls.every(([proxy]) => proxy === upstream)).toBe(true)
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
      probe.exit.mockResolvedValueOnce(exit({ ip: '1.1.1.1', country: 'US' }))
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
    probe.exit.mockRejectedValueOnce(new Error('Tunnel request timed out'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.list()[0]).toMatchObject({ state: 'HEARTBEAT_DEGRADED', leaseRemainingMs: 60_000 })
    probe.exit.mockRejectedValueOnce(new Error('Tunnel request timed out'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(instance.list()[0]).toMatchObject({ state: 'TRIPPED_LOCKED', leaseRemainingMs: 0 })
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
    expect(probe.exit.mock.calls.length).toBeGreaterThanOrEqual(6)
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
