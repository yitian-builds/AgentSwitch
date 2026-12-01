import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  claudeProviderKind, claudeSecurityPolicy, validateClaudeSecurityPolicy, type ClaudeSecurityPolicy,
  type ExitBaseline, type ExitProfile, type LaunchSecurityPlan, type PreflightCheckItem, type PreflightReport
} from '@shared/claudeSecurity'
import type { ProfileConfig } from '@shared/types'
import { createProbe, exitTimezone } from './exitProbe'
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

const fingerprint = (input: PreflightInput): string =>
  createHash('sha256').update(JSON.stringify(stableValue(input))).digest('hex')

export function verifyLaunchPlan(plan: LaunchSecurityPlan, input: PreflightInput): boolean {
  return Date.now() <= plan.expiresAt && plan.configFingerprint === fingerprint(input)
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
    outcome: PreflightCheckItem['outcome'], summary: string, actionHint?: PreflightCheckItem['actionHint']): void => {
    checks.push({ stage, id, severity, outcome, summary, actionHint })
  }
  const hardFailure = (): boolean => checks.some((item) => item.severity === 'hard' && item.outcome === 'fail')
  const result = () => {
    const report: PreflightReport = frozen({
      sessionKey, profileId: cfg.id, providerKind, preset: policy.preset, checks, exitProfile, completedAt: Date.now(),
      proxyAuthFallbackRisk: proxy && policy.proxyAuthEnabled === false ? 'Other local processes can use this guard port.' : undefined,
      state: hardFailure() ? 'BLOCKED' : checks.some((item) => item.outcome === 'warn' && item.severity === 'soft' &&
        item.id === 'claude_keychain_version') ? 'NEEDS_OVERRIDE' : 'ARMED_ACTIVE'
    })
    return { report, proxy, upstream, policy }
  }

  try { validateClaudeSecurityPolicy(cfg, policy) } catch {
    check(0, 'proxy_scheme_and_no_proxy', 'hard', 'fail', 'Invalid or incompatible security policy')
    return result()
  }

  const hasConflict = input.otherDirs.includes(input.configDir) || (thirdParty && input.systemDir)
  check(0, 'config_dir_isolation', 'hard', hasConflict ? 'fail' : 'pass', hasConflict ? 'Claude configuration directory is shared' : 'Claude configuration directory is isolated')

  const envSources = [cfg.extraEnv, input.cleanHostConflicts ? {} : hostEnv, env]
  const baseConflict = thirdParty
    ? !input.credentials.ANTHROPIC_AUTH_TOKEN || !input.credentials.ANTHROPIC_BASE_URL || ![input.credentials.ANTHROPIC_BASE_URL, ...envSources.map((source) => source.ANTHROPIC_BASE_URL).filter(Boolean)]
      .every((value) => [input.credentials.ANTHROPIC_BASE_URL, ...(policy.allowedBaseUrls ?? [])].some((allowed) => gatewayAllowed(value, allowed))) ||
      envSources.some((source) => !!source.CLAUDE_CODE_OAUTH_TOKEN)
    : [...envSources.map((source) => source.ANTHROPIC_BASE_URL), cfg.apiKey?.baseUrl].some((value) => value && !isOfficialBase(value))
  const missingKey = providerKind === 'official_api' ? !input.credentials.ANTHROPIC_API_KEY :
    thirdParty && !input.credentials.ANTHROPIC_AUTH_TOKEN
  check(0, 'base_url_boundary', 'hard', baseConflict || missingKey ? 'fail' : 'pass',
    missingKey ? 'This Claude API account has no stored key' : baseConflict ? 'Conflicting Claude endpoint or credentials' :
      'Claude endpoint matches account boundary', baseConflict && !missingKey ? 'clean_base_url' : undefined)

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
      summary: 'Claude settings can override the guarded environment', detail: unsafeSettings.path
    })
  }

  const proxyFrom = (source: Record<string, string>): string | undefined =>
    source.https_proxy || source.HTTPS_PROXY || source.http_proxy || source.HTTP_PROXY || source.all_proxy || source.ALL_PROXY
  const proxyUrl = policy.upstreamProxyUrl?.trim() || (!thirdParty ? proxyFrom(cfg.extraEnv) || proxyFrom(env) : '')
  try {
    if (proxyUrl && policy.enabled) upstream = parseUpstream(proxyUrl)
    if (!thirdParty && !upstream) throw new Error('Missing upstream proxy')
    const bypass = envSources.some((source) => [source.NO_PROXY, source.no_proxy].some((value) =>
      value?.split(/[\s,]+/).some((entry) => /\*|anthropic\.com|claude\.ai/i.test(entry))))
    const legacy = upstream?.scheme === 'socks5'
    check(0, 'proxy_scheme_and_no_proxy', 'info', bypass || legacy ? 'warn' : 'pass',
      [bypass && 'Broad NO_PROXY entries were removed', legacy && 'Use socks5h:// for explicit remote DNS'].filter(Boolean).join('. ') || 'Proxy settings validated',
      legacy ? 'upgrade_socks5h' : undefined)
  } catch {
    check(0, 'proxy_scheme_and_no_proxy', 'hard', 'fail', 'Set an HTTP or SOCKS5h upstream proxy with a numeric IP address')
  }

  if ((options.platform ?? process.platform) === 'darwin' && (!input.systemDir || input.otherDirs.length)) {
    const version = (await options.cliVersion().catch(() => null))?.match(/(\d+)\.(\d+)\.(\d+)/)
    const old = version && (+version[1] < 2 || (+version[1] === 2 && (+version[2] < 1 || (+version[2] === 1 && +version[3] <= 19))))
    if (old || !version) {
      const severity = policy.preset === 'balanced_official' ? 'soft' : 'hard'
      check(0, 'claude_keychain_version', severity, severity === 'hard' ? 'fail' : 'warn',
        old ? 'Claude Code 2.1.19 and older can share macOS Keychain credentials' : 'Unable to verify Claude Code Keychain isolation', 'upgrade_claude')
    } else check(0, 'claude_keychain_version', 'info', 'pass', 'Claude Code version supports directory-scoped Keychain credentials')
  }

  if (hardFailure()) return result()
  options.signal.throwIfAborted()
  if (upstream) {
    proxy = options.makeGuard(upstream, policy.proxyAuthEnabled !== false)
    try {
      await proxy.start()
      await proxy.runFailClosedDrill()
      check(1, 'guard_fail_closed_drill', 'hard', 'pass', 'Locked and simulated failure requests were rejected')
    } catch {
      if (!options.signal.aborted) check(1, 'guard_fail_closed_drill', 'hard', 'fail', 'Guard fail-closed drill failed')
    }
    options.signal.throwIfAborted()
    if (hardFailure()) return result()
    const [profiles, leaks, reputation] = await Promise.all([
      Promise.allSettled([options.probe.exit(upstream, options.signal, true), options.probe.exit(upstream, options.signal)]),
      options.probe.leaks(upstream, options.signal), options.probe.reputation(upstream, options.signal)
    ])
    options.signal.throwIfAborted()
    const [first, second] = profiles.map((profile) => profile.status === 'fulfilled' ? profile.value : null)
    exitProfile = first
    const safe = !!first && (thirdParty || !regionBlocked(first))
    check(2, 'exit_probe_and_region', 'hard', safe ? 'pass' : 'fail',
      first ? safe ? 'Exit region accepted' : 'Exit region is blocked' : 'Unable to determine the proxy exit')
    const stable = !!first && !!second && first.ip === second.ip && first.country === second.country
    check(2, 'exit_stability', 'hard', stable ? 'pass' : 'fail', stable ? 'Independent tunnels report the same exit' : 'Independent tunnels disagree or failed')
    if (first && !thirdParty) {
      const match = baselineMatches(policy.baseline, first, first)
      const mustLock = policy.preset === 'strict_official' && !policy.baseline.locked
      check(2, 'exit_baseline_match', 'hard', match && !mustLock ? 'pass' : 'fail',
        match && !mustLock ? 'Exit matches the baseline' : mustLock ? 'Confirm the exit baseline before starting' : 'Exit does not match the baseline',
        'lock_baseline')
    }
    const alternateIpv6 = !!leaks.ipv6 && leaks.ipv6 !== first?.ip
    check(2, 'ipv6_dns_leak', 'info', alternateIpv6 ? 'warn' : leaks.dns && leaks.ipv6 ? 'pass' : 'skipped',
      [leaks.dns ? 'Tunneled DNS responded' : 'Tunneled DNS was unavailable',
        alternateIpv6 ? 'A separate tunneled IPv6 exit was observed' : leaks.ipv6 ? 'Tunneled IPv6 exit verified' : 'Tunneled IPv6 was unavailable'].join('. '))
    check(2, 'ip_reputation', 'info', reputation, reputation === 'warn' ? 'Exit may be a proxy, VPN or hosting network' :
      reputation === 'skipped' ? 'IP reputation unavailable' : 'No proxy or hosting labels reported')
  } else {
    check(1, 'guard_fail_closed_drill', 'info', 'skipped', 'No upstream configured for this isolated gateway')
  }
  return result()
}

export function buildLaunchPlan(input: PreflightInput, report: PreflightReport, policy: ClaudeSecurityPolicy, proxy?: LocalGuardProxy): LaunchSecurityPlan {
  const issuedAt = Date.now()
  return frozen({
    sessionKey: report.sessionKey, profileId: input.cfg.id, providerKind: report.providerKind, preset: policy.preset,
    configFingerprint: fingerprint(input), issuedAt, expiresAt: issuedAt + 60_000, guardPort: proxy?.port ?? null,
    sanitizedEnv: sanitizeEnv(input, policy, report.exitProfile, proxy), report
  })
}

export const sameBaseline = (a: ExitBaseline, b: ExitBaseline): boolean => isDeepStrictEqual(a, b)
