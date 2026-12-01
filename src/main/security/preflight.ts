import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import {
  claudeProviderKind, claudeSecurityPolicy, sanitizeDiagnostics, validateClaudeSecurityPolicy, type ClaudeSecurityPolicy,
  type ClaudeProviderKind, type ExitBaseline, type ExitProfile, type LaunchSecurityPlan, type LockDisabledReason,
  type PreflightCheckEvidence, type PreflightCheckItem, type PreflightReasonCode, type PreflightReport, type ProbeAttempt
} from '@shared/claudeSecurity'
import type { ProfileConfig } from '@shared/types'
import { createProbe, describeProbeError, exitTimezone, type DetailedExit } from './exitProbe'
import { LocalGuardProxy } from './localGuardProxy'
import { parseUpstream, type Upstream } from './upstreamDialer'

export interface PreflightInput {
  cfg: ProfileConfig
  env: Record<string, string>
  hostEnv: Record<string, string>
  credentials: Record<string, string>
  configDir: string
  systemDir: boolean
  otherDirs: string[]
  launchContext: unknown
  cleanHostConflicts?: boolean
  settings?: { path: string; env?: Record<string, unknown>; credentialHelper?: boolean; invalid?: boolean }[]
}

const BLOCKED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'KP', 'IR', 'BY', 'SY', 'CU'])
export const regionBlocked = (exit: ExitProfile): boolean => BLOCKED_COUNTRIES.has(exit.country)
const officialBase = 'https://api.anthropic.com'
const SETTINGS_NETWORK_KEYS = new Set([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY',
  'CLAUDE_CONFIG_DIR', 'HOME', 'NODE_TLS_REJECT_UNAUTHORIZED',
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'
])
const ENV_KEYS = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'COLORTERM',
  'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'SSH_AUTH_SOCK',
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'
])

function gateway(value: string): URL | null {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.search && !url.hash ? url : null
  } catch { return null }
}

export const isOfficialBase = (value: string): boolean => gateway(value)?.origin === officialBase

function gatewayAllowed(value: string, candidate: string): boolean {
  const target = gateway(value)
  const allowed = gateway(candidate)
  if (!target || !allowed || target.origin !== allowed.origin) return false
  const prefix = allowed.pathname.replace(/\/$/, '')
  return target.pathname === prefix || target.pathname.startsWith(prefix + '/')
}

export function baselineMatches(baseline: ExitBaseline, exit: ExitProfile, initial?: ExitProfile): boolean {
  const { mode } = baseline
  if (mode === 'disabled') return true
  if (mode === 'region_allowlist') return !!baseline.regionAllowlist?.some((region) =>
    region === exit.country || region === `${exit.country}-${exit.region}`)
  const reference = baseline.locked ? baseline : (initial ?? baseline)
  if (mode === 'strict_ip') return !!reference.ip && reference.ip === exit.ip
  if (mode === 'same_city') return !!reference.city && reference.city === exit.city && reference.country === exit.country
  return !!reference.country && reference.country === exit.country
}

function stableValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stableValue)
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => [key, stableValue(val)]))
}

export const securityConfigFingerprint = (input: PreflightInput): string =>
  createHash('sha256').update(JSON.stringify(stableValue({
    ...input, cfg: { ...input.cfg, claudeSecurity: claudeSecurityPolicy(input.cfg) }
  }))).digest('hex')

export function verifyLaunchPlan(plan: LaunchSecurityPlan, input: PreflightInput): boolean {
  return Date.now() <= plan.expiresAt && plan.configFingerprint === securityConfigFingerprint(input)
}

export function sanitizeEnv(input: PreflightInput, policy: ClaudeSecurityPolicy, exit: ExitProfile | null, proxy?: LocalGuardProxy): Record<string, string> {
  const env = Object.fromEntries(Object.entries(input.env).filter(([key]) => ENV_KEYS.has(key)))
  if (!input.systemDir) env.CLAUDE_CONFIG_DIR = input.configDir
  const kind = claudeProviderKind(input.cfg)
  if (kind === 'official_api' && input.credentials.ANTHROPIC_API_KEY) {
    env.ANTHROPIC_API_KEY = input.credentials.ANTHROPIC_API_KEY
  }
  if (kind === 'third_party_compat') {
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) {
      if (input.credentials[key]) env[key] = input.credentials[key]
    }
  }
  if (proxy) {
    env.HTTP_PROXY = env.HTTPS_PROXY = proxy.url
    env.NODE_USE_ENV_PROXY = '1'
  }
  if (policy.allowLocalHttpMcp) env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost'
  env.TZ = exitTimezone(exit)
  env.LANG = env.LC_ALL = 'en_US.UTF-8'
  return env
}

export function frozen<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) frozen(child)
    Object.freeze(value)
  }
  return value
}

export interface PreflightOptions {
  platform?: NodeJS.Platform
  cliVersion: () => Promise<string | null>
  probe: ReturnType<typeof createProbe>
  signal: AbortSignal
  makeGuard: (upstream: Upstream, requireAuth: boolean) => LocalGuardProxy
}

function egressLabel(exit: Pick<ExitProfile, 'country' | 'city' | 'ip'>): string {
  return [exit.country, exit.city, exit.ip].filter(Boolean).join(' · ')
}

function exitEvidence(exit: ExitProfile | null): PreflightCheckEvidence {
  if (!exit) return {}
  return {
    ipv4: isIP(exit.ip) === 4 ? exit.ip : undefined, ipv6: isIP(exit.ip) === 6 ? exit.ip : undefined,
    country: exit.country, city: exit.city, region: exit.region, asn: exit.asn, source: exit.source
  }
}

export function reportWithChecks(report: Omit<PreflightReport, 'canLockCurrentEgress' | 'lockDisabledReason' | 'lockPreviewLabel' | 'diagnostics'>,
  baseline: ExitBaseline, upstream?: PreflightReport['diagnostics']['upstreamProxy'], overrideLockReason?: LockDisabledReason): PreflightReport {
  const { exitProfile, providerKind } = report
  const checks = sanitizeDiagnostics(report.checks)
  const regionDenied = exitProfile && regionBlocked(exitProfile)
  const otherBlock = checks.some(({ severity, outcome, reasonCode, id }) => severity === 'hard' && outcome === 'fail' &&
    (id !== 'exit_baseline_match' || (reasonCode !== 'baseline_unlocked' && reasonCode !== 'baseline_mismatch')))
  const lockDisabledReason = overrideLockReason ?? (providerKind === 'third_party_compat' || report.preset === 'third_party_isolated' ? 'third_party' :
    baseline.mode === 'disabled' ? 'baseline_disabled' :
    regionDenied ? 'blocked_region' :
      !exitProfile || isIP(exitProfile.ip) !== 4 || !/^[A-Z]{2}$/.test(exitProfile.country) || exitProfile.country === 'XX'
        ? otherBlock && !checks.some(({ id }) => id === 'exit_probe_and_region') ? 'hard_failure' : 'no_ipv4' :
        checks.find(({ id }) => id === 'exit_stability')?.outcome !== 'pass' ? 'unstable' : otherBlock ? 'hard_failure' : undefined)
  const canLockCurrentEgress = !lockDisabledReason
  return frozen({
    ...report, checks, canLockCurrentEgress, lockDisabledReason,
    lockPreviewLabel: canLockCurrentEgress && exitProfile ? sanitizeDiagnostics(egressLabel(exitProfile)) : undefined,
    diagnostics: sanitizeDiagnostics({
      profileId: report.profileId, providerKind, preset: report.preset, state: report.state, exitProfile, baseline,
      upstreamProxy: upstream && { scheme: upstream.scheme, host: upstream.host, port: upstream.port },
      checks, canLockCurrentEgress, lockDisabledReason
    })
  })
}

const attemptDetails = (attempts: ProbeAttempt[]): string =>
  attempts.filter((attempt) => !attempt.ok).map((attempt) => `${attempt.source}: ${attempt.error}`).join(' / ')

export async function probeEgress(upstream: Upstream, options: Pick<PreflightOptions, 'probe' | 'signal'>,
  providerKind: ClaudeProviderKind, policy: ClaudeSecurityPolicy, initialExit?: ExitProfile) {
  const checks: PreflightCheckItem[] = []
  const add = (id: PreflightCheckItem['id'], severity: PreflightCheckItem['severity'], outcome: PreflightCheckItem['outcome'],
    reasonCode: PreflightReasonCode, summary: string, evidence?: PreflightCheckEvidence,
    actionHint?: PreflightCheckItem['actionHint']): void => {
    checks.push({ stage: 2, id, severity, outcome, reasonCode, summary, evidence, durationMs: evidence?.durationMs ?? 0, actionHint })
  }
  const { probe, signal } = options
  const thirdParty = providerKind === 'third_party_compat'
  const strictBaseline = !thirdParty && policy.preset === 'strict_official' && policy.baseline.mode !== 'disabled'
  const observation = (enrich: boolean): Promise<DetailedExit> => {
    const started = performance.now()
    return probe.exitDetailed(upstream, signal, enrich).catch((error: unknown) => {
      const durationMs = Math.round(performance.now() - started)
      return { profile: null, durationMs, attempts: [{ source: 'Exit probe', ok: false, durationMs, ...describeProbeError(error) }] }
    })
  }
  const [primary, secondary, leaks] = await Promise.all([
    observation(true), strictBaseline ? observation(false) : Promise.resolve(null), probe.leaks(upstream, signal)
  ])
  signal.throwIfAborted()
  const first = primary.profile
  const second = secondary?.profile ?? null
  const detectedRegion = !thirdParty && !!first && regionBlocked(first)
  const exitData = { ...exitEvidence(first), durationMs: primary.durationMs, attempts: primary.attempts }
  const otherExit = secondary ? {
    ...exitEvidence(first), durationMs: secondary.durationMs, attempts: secondary.attempts,
    secondaryIpv4: second && isIP(second.ip) === 4 ? second.ip : undefined,
    secondaryIpv6: second && isIP(second.ip) === 6 ? second.ip : undefined, secondaryCountry: second?.country
  } : undefined
  let dependency: PreflightReasonCode | undefined
  if (!first) {
    const reason = attemptDetails(primary.attempts)
    add('exit_probe_and_region', 'hard', 'fail', 'probe_failed', `Exit probe failed (${reason})`, { ...exitData, errorDetail: reason })
    dependency = 'dependency_egress_probe_failed'
    add('exit_stability', 'info', 'skipped', strictBaseline ? dependency : 'dynamic_mode_skipped',
      strictBaseline ? 'Primary exit observation is unavailable' : 'Dual-tunnel consistency check is skipped in dynamic mode', otherExit)
  } else if (detectedRegion) {
    add('exit_probe_and_region', 'hard', 'fail', 'region_blocked', `Exit region ${first.country} is blocked`, exitData)
    dependency = 'dependency_region_blocked'
    add('exit_stability', 'info', 'skipped', strictBaseline ? dependency : 'dynamic_mode_skipped',
      strictBaseline ? 'Exit region is blocked' : 'Dual-tunnel consistency check is skipped in dynamic mode', otherExit)
  } else {
    add('exit_probe_and_region', 'hard', 'pass', 'ok', 'Exit region accepted', exitData)
    if (!strictBaseline) {
      add('exit_stability', 'info', 'skipped', 'dynamic_mode_skipped', 'Dual-tunnel consistency check is skipped in dynamic mode')
    } else if (!second || first.ip !== second.ip || first.country !== second.country) {
      const reason = !second ? attemptDetails(secondary?.attempts ?? []) : undefined
      add('exit_stability', 'info', 'warn', 'egress_unstable', !second ? `Second exit probe failed (${reason})` :
        `Independent tunnels disagree (${first.country} · ${first.ip} vs ${second.country} · ${second.ip})`,
        { ...otherExit, errorDetail: reason })
    } else {
      add('exit_stability', 'info', 'pass', 'ok', 'Independent tunnels report the same exit', otherExit)
    }
  }

  if (!thirdParty) {
    const baseline = policy.baseline
    if (baseline.mode === 'disabled') {
      add('exit_baseline_match', 'info', 'skipped', 'baseline_disabled', 'Exit baseline comparison is disabled')
    } else if (dependency) {
      add('exit_baseline_match', 'info', 'skipped', dependency, 'Baseline comparison requires a verified exit')
    } else if (first) {
      const expected = baseline.mode === 'region_allowlist' ? baseline.regionAllowlist?.join(', ') :
        egressLabel({ ip: baseline.ip ?? '', city: baseline.city, country: baseline.country ?? '' })
      const evidence = { ...exitEvidence(first), expectedBaseline: expected }
      if (policy.preset === 'strict_official' && !baseline.locked) {
        add('exit_baseline_match', 'hard', 'fail', 'baseline_unlocked', `Exit baseline is not locked (${egressLabel(first)})`, evidence, 'lock_baseline')
      } else if (!baselineMatches(baseline, first, initialExit ?? first)) {
        add('exit_baseline_match', 'hard', 'fail', 'baseline_mismatch',
          `Exit differs from the baseline (expected ${expected || baseline.mode}, measured ${egressLabel(first)})`, evidence, 'lock_baseline')
      } else add('exit_baseline_match', 'hard', 'pass', 'ok', 'Exit matches the baseline', evidence)
    }
  }

  const { ipv6Status, dnsStatus } = leaks
  const evidence = {
    ipv6: leaks.ipv6, ipv6Status, dnsStatus, dnsAnswers: leaks.dnsAnswers, durationMs: leaks.durationMs,
    attempts: leaks.attempts, errorCode: leaks.ipv6ErrorCode, errorDetail: [leaks.ipv6Error, leaks.dnsError].filter(Boolean).join(' / ') || undefined
  }
  if (ipv6Status === 'leak_detected' || dnsStatus === 'leak_detected') {
    add('ipv6_dns_leak', 'hard', 'fail', 'leak_detected', [
      ipv6Status === 'leak_detected' && `IPv6 probe observed a host address (${leaks.ipv6})`,
      dnsStatus === 'leak_detected' && `DNS probe returned a restricted address (${leaks.dnsAnswers?.join(', ')})`
    ].filter(Boolean).join('. '), evidence)
  } else if (ipv6Status === 'probe_unavailable' || dnsStatus === 'probe_unavailable') {
    add('ipv6_dns_leak', 'info', 'warn', 'probe_unavailable',
      `Leak probe unavailable (${[ipv6Status === 'probe_unavailable' && leaks.ipv6Error, dnsStatus === 'probe_unavailable' && leaks.dnsError].filter(Boolean).join(' / ')})`, evidence)
  } else {
    add('ipv6_dns_leak', 'info', 'pass', ipv6Status === 'blocked' ? 'ipv6_blocked_safe' : 'ipv6_tunneled_safe',
      ipv6Status === 'blocked' ? 'IPv6 tunnel was explicitly refused' : 'IPv6 probe observed a separate tunnel address', evidence)
  }
  const repOutcome = primary.reputation ?? 'skipped'
  add('ip_reputation', 'info', repOutcome, repOutcome === 'warn' ? 'reputation_warn' :
    repOutcome === 'skipped' ? 'reputation_skipped' : 'ok', repOutcome === 'warn' ? 'Exit is labeled as a proxy or hosting network' :
    repOutcome === 'skipped' ? 'IP reputation metadata unavailable' : 'No proxy or hosting labels reported',
    { source: 'ipwho.is', durationMs: 0 })
  return { exitProfile: first, checks }
}

export async function runPreflight(sessionKey: string, input: PreflightInput, options: PreflightOptions) {
  const { cfg, env, hostEnv } = input
  if (cfg.kind !== 'claude') throw new Error('Expected a Claude account')
  const providerKind = claudeProviderKind(cfg)
  const thirdParty = providerKind === 'third_party_compat'
  const policy = claudeSecurityPolicy(cfg)
  const checks: PreflightCheckItem[] = []
  let exitProfile: ExitProfile | null = null
  let proxy: LocalGuardProxy | undefined
  let upstream: Upstream | undefined
  const check = (stage: PreflightCheckItem['stage'], id: PreflightCheckItem['id'], severity: PreflightCheckItem['severity'],
    outcome: PreflightCheckItem['outcome'], summary: string, actionHint?: PreflightCheckItem['actionHint'],
    reasonCode: PreflightReasonCode = 'ok', durationMs = 0): void => {
    checks.push({ stage, id, severity, outcome, summary, actionHint, reasonCode, durationMs })
  }
  const hardFailure = (): boolean => checks.some((item) => item.severity === 'hard' && item.outcome === 'fail')
  const result = () => {
    const report = reportWithChecks({
      sessionKey, profileId: cfg.id, providerKind, preset: policy.preset, checks, exitProfile, completedAt: Date.now(),
      proxyAuthFallbackRisk: proxy && policy.proxyAuthEnabled === false ? 'Other local processes can use this guard port.' : undefined,
      state: hardFailure() ? 'BLOCKED' : checks.some((item) => item.outcome === 'warn' && item.severity === 'soft' &&
        item.id === 'claude_keychain_version') ? 'NEEDS_OVERRIDE' : 'ARMED_ACTIVE'
    }, policy.baseline, upstream)
    return { report, proxy, upstream, policy }
  }

  try { validateClaudeSecurityPolicy(cfg, policy) } catch {
    check(0, 'proxy_scheme_and_no_proxy', 'hard', 'fail', 'Invalid or incompatible security policy', undefined, 'proxy_missing_or_invalid')
    return result()
  }

  const directoryConflict = input.otherDirs.includes(input.configDir) ? 'Another Claude account shares this configuration directory' :
    thirdParty && input.systemDir ? 'The third-party account uses the system Claude directory' : undefined
  check(0, 'config_dir_isolation', 'hard', directoryConflict ? 'fail' : 'pass',
    directoryConflict ?? 'Claude configuration directory is isolated', undefined, directoryConflict ? 'config_dir_conflict' : 'ok')

  const envSources = [cfg.extraEnv, input.cleanHostConflicts ? {} : hostEnv, env]
  const baseConflict = thirdParty
    ? !input.credentials.ANTHROPIC_BASE_URL || ![input.credentials.ANTHROPIC_BASE_URL, ...envSources.map((source) => source.ANTHROPIC_BASE_URL).filter(Boolean)]
      .every((value) => [input.credentials.ANTHROPIC_BASE_URL, ...(policy.allowedBaseUrls ?? [])].some((allowed) => gatewayAllowed(value, allowed)))
    : [...envSources.map((source) => source.ANTHROPIC_BASE_URL), cfg.apiKey?.baseUrl].some((value) => value && !isOfficialBase(value))
  const oauthConflict = thirdParty && envSources.some((source) => !!source.CLAUDE_CODE_OAUTH_TOKEN)
  const missingKey = providerKind === 'official_api' ? !input.credentials.ANTHROPIC_API_KEY :
    thirdParty && !input.credentials.ANTHROPIC_AUTH_TOKEN
  check(0, 'base_url_boundary', 'hard', baseConflict || missingKey || oauthConflict ? 'fail' : 'pass',
    missingKey ? 'This Claude API account has no stored key' : baseConflict ? 'The configured provider does not allow this Claude API endpoint' :
      oauthConflict ? 'An official Claude OAuth token is present in a third-party account environment' : 'Claude endpoint matches account boundary',
    (baseConflict || oauthConflict) && !missingKey ? 'clean_base_url' : undefined,
    missingKey ? 'missing_api_key' : baseConflict ? 'base_url_conflict' : oauthConflict ? 'oauth_token_conflict' : 'ok')

  const unsafeSettings = input.settings?.find(({ env: settingsEnv, invalid, credentialHelper }) =>
    invalid || credentialHelper || Object.entries(settingsEnv ?? {}).some(([key, value]) => {
      const name = key.toUpperCase()
      if (name === 'ANTHROPIC_BASE_URL') {
        return typeof value !== 'string' || (thirdParty
          ? !gatewayAllowed(value, input.credentials.ANTHROPIC_BASE_URL ?? '') ||
            !gatewayAllowed(input.credentials.ANTHROPIC_BASE_URL ?? '', value)
          : !isOfficialBase(value))
      }
      return SETTINGS_NETWORK_KEYS.has(name)
    }))
  if (unsafeSettings) {
    checks.push({
      stage: 0, id: 'settings_boundary', severity: 'hard', outcome: 'fail',
      summary: 'Claude settings can override the guarded environment', detail: unsafeSettings.path, reasonCode: 'settings_override', durationMs: 0
    })
  }

  const isolationOnly = thirdParty || policy.preset === 'third_party_isolated'
  const proxyFrom = (source: Record<string, string>): string | undefined =>
    source.https_proxy || source.HTTPS_PROXY || source.http_proxy || source.HTTP_PROXY || source.all_proxy || source.ALL_PROXY
  const proxyUrl = !isolationOnly ? (policy.upstreamProxyUrl?.trim() || proxyFrom(cfg.extraEnv) || proxyFrom(env)) : ''
  try {
    if (proxyUrl && policy.enabled) upstream = parseUpstream(proxyUrl)
    if (!isolationOnly && !upstream) throw new Error('Missing upstream proxy')
    const bypass = envSources.some((source) => [source.NO_PROXY, source.no_proxy].some((value) =>
      value?.split(/[\s,]+/).some((entry) => /\*|anthropic\.com|claude\.ai/i.test(entry))))
    const legacy = upstream?.scheme === 'socks5'
    check(0, 'proxy_scheme_and_no_proxy', 'info', bypass || legacy ? 'warn' : 'pass',
      [bypass && 'Broad NO_PROXY entries were removed', legacy && 'Use socks5h:// for explicit remote DNS'].filter(Boolean).join('. ') || 'Proxy settings validated',
      legacy ? 'upgrade_socks5h' : undefined, bypass ? 'no_proxy_bypass' : legacy ? 'proxy_scheme_legacy' : 'ok')
  } catch {
    check(0, 'proxy_scheme_and_no_proxy', 'hard', 'fail', 'Set an HTTP or SOCKS5h upstream proxy with a numeric IP address', undefined, 'proxy_missing_or_invalid')
  }

  if ((options.platform ?? process.platform) === 'darwin' && (!input.systemDir || input.otherDirs.length)) {
    const started = performance.now()
    const version = (await options.cliVersion().catch(() => null))?.match(/(\d+)\.(\d+)\.(\d+)/)
    const old = version && (+version[1] < 2 || (+version[1] === 2 && (+version[2] < 1 || (+version[2] === 1 && +version[3] <= 19))))
    if (old || !version) {
      const severity = policy.preset === 'balanced_official' ? 'soft' : 'hard'
      check(0, 'claude_keychain_version', severity, severity === 'hard' ? 'fail' : 'warn',
        old ? 'Claude Code 2.1.19 and older can share macOS Keychain credentials' : 'Unable to verify Claude Code Keychain isolation', 'upgrade_claude', old ? 'keychain_version_old' : 'keychain_version_unknown', Math.round(performance.now() - started))
    } else check(0, 'claude_keychain_version', 'info', 'pass', 'Claude Code version supports directory-scoped Keychain credentials', undefined, 'ok', Math.round(performance.now() - started))
  }

  if (hardFailure()) return result()
  options.signal.throwIfAborted()
  if (upstream) {
    proxy = options.makeGuard(upstream, policy.proxyAuthEnabled !== false)
    const started = performance.now()
    try {
      await proxy.start()
      await proxy.runFailClosedDrill()
      check(1, 'guard_fail_closed_drill', 'hard', 'pass', 'Locked and simulated failure requests were rejected', undefined, 'ok', Math.round(performance.now() - started))
    } catch {
      if (!options.signal.aborted) check(1, 'guard_fail_closed_drill', 'hard', 'fail', 'Guard fail-closed drill failed', undefined, 'drill_failed', Math.round(performance.now() - started))
    }
    options.signal.throwIfAborted()
    if (hardFailure()) return result()
    const observation = await probeEgress(upstream, options, providerKind, policy)
    exitProfile = observation.exitProfile
    checks.push(...observation.checks)
  } else {
    check(1, 'guard_fail_closed_drill', 'info', 'skipped', 'No upstream configured for this isolated gateway', undefined, 'drill_skipped')
  }
  return result()
}

export function buildLaunchPlan(input: PreflightInput, report: PreflightReport, policy: ClaudeSecurityPolicy, proxy?: LocalGuardProxy): LaunchSecurityPlan {
  const issuedAt = Date.now()
  return frozen({
    sessionKey: report.sessionKey, profileId: input.cfg.id, providerKind: report.providerKind, preset: policy.preset,
    configFingerprint: securityConfigFingerprint(input), issuedAt, expiresAt: issuedAt + 60_000, guardPort: proxy?.port ?? null,
    sanitizedEnv: sanitizeEnv(input, policy, report.exitProfile, proxy), report
  })
}

export const sameBaseline = (a: ExitBaseline, b: ExitBaseline): boolean => isDeepStrictEqual(a, b)
