import type { ProfileConfig } from './types'

export type ClaudeProviderKind = 'official_oauth' | 'official_api' | 'third_party_compat'

export type SecurityPreset = 'strict_official' | 'balanced_official' | 'third_party_isolated'

export type BaselineMode = 'strict_ip' | 'same_city' | 'same_country' | 'region_allowlist' | 'disabled'

export type GuardState =
  | 'IDLE'
  | 'PREFLIGHT_RUNNING'
  | 'BLOCKED'
  | 'NEEDS_OVERRIDE'
  | 'ARMED_ACTIVE'
  | 'HEARTBEAT_DEGRADED'
  | 'TRIPPED_LOCKED'
  | 'RECOVERING'
  | 'STOPPED'

export interface ExitBaseline {
  mode: BaselineMode
  /** true 时后台心跳、重启或自动探测严禁静默覆写，必须经用户显式动作修改 */
  locked: boolean
  ip?: string
  country?: string
  city?: string
  asn?: string
  regionAllowlist?: string[]
  updatedAt?: number
}

export interface ClaudeSecurityPolicy {
  /** 是否启用安全检测与 Guard（默认 true） */
  enabled: boolean
  preset: SecurityPreset
  /** 显式上游代理 URL（推荐 socks5h:// 或 http://）；null 时从 profile/host 代理变量解析 */
  upstreamProxyUrl: string | null
  baseline: ExitBaseline
  /** third_party_compat 模式下允许的 ANTHROPIC_BASE_URL 白名单（前缀或完整 origin） */
  allowedBaseUrls?: string[]
  /** 是否为本地 HTTP MCP 放行精确 NO_PROXY=127.0.0.1,localhost（默认 false） */
  allowLocalHttpMcp?: boolean
  /** 是否启用会话级 Proxy-Authorization（默认 true；若显式关闭则退回仅 loopback 绑定并标注风险） */
  proxyAuthEnabled?: boolean
}

export interface ExitProfile {
  ip: string
  country: string
  city?: string
  region?: string
  asn?: string
  timezone?: string
  source: string
  probedAt: number
}

export type CheckSeverity = 'hard' | 'soft' | 'info'
export type CheckOutcome = 'pass' | 'warn' | 'fail' | 'skipped'

export type PreflightReasonCode =
  | 'ok'
  | 'probe_failed'
  | 'region_blocked'
  | 'egress_unstable'
  | 'dynamic_mode_skipped'
  | 'baseline_disabled'
  | 'baseline_unlocked'
  | 'baseline_mismatch'
  | 'dependency_egress_probe_failed'
  | 'dependency_egress_unstable'
  | 'dependency_region_blocked'
  | 'ipv6_blocked_safe'
  | 'ipv6_tunneled_safe'
  | 'leak_detected'
  | 'probe_unavailable'
  | 'reputation_warn'
  | 'reputation_skipped'
  | 'config_dir_conflict'
  | 'keychain_version_old'
  | 'keychain_version_unknown'
  | 'base_url_conflict'
  | 'oauth_token_conflict'
  | 'missing_api_key'
  | 'settings_override'
  | 'proxy_missing_or_invalid'
  | 'proxy_scheme_legacy'
  | 'no_proxy_bypass'
  | 'drill_failed'
  | 'drill_skipped'

export interface PreflightCheckEvidence {
  durationMs?: number
  source?: string
  ipv4?: string
  ipv6?: string | null
  country?: string
  city?: string
  region?: string
  asn?: string
  dnsStatus?: string
  secondaryIpv4?: string
  secondaryIpv6?: string
  expectedBaseline?: string
  httpStatus?: number
  errorCode?: string
  errorDetail?: string
  secondaryCountry?: string
  dnsAnswers?: string[]
  attempts?: ProbeAttempt[]
  ipv6Status?: string
}

export interface ProbeAttempt {
  source: string
  ok: boolean
  durationMs: number
  httpStatus?: number
  errorCode?: string
  error?: string
}

export type LockDisabledReason =
  | 'third_party'
  | 'baseline_disabled'
  | 'no_ipv4'
  | 'blocked_region'
  | 'hard_failure'
  | 'unstable'
  | 'recheck_required'

export interface PreflightCheckItem {
  id:
    | 'config_dir_isolation'
    | 'claude_keychain_version'
    | 'base_url_boundary'
    | 'settings_boundary'
    | 'proxy_scheme_and_no_proxy'
    | 'guard_fail_closed_drill'
    | 'exit_probe_and_region'
    | 'exit_baseline_match'
    | 'exit_stability'
    | 'ipv6_dns_leak'
    | 'ip_reputation'
  stage: 0 | 1 | 2 | 3
  severity: CheckSeverity
  outcome: CheckOutcome
  summary: string
  reasonCode?: PreflightReasonCode
  durationMs?: number
  evidence?: PreflightCheckEvidence
  detail?: string
  actionHint?: 'lock_baseline' | 'clean_base_url' | 'upgrade_socks5h' | 'upgrade_claude' | 'recover'
}

export interface PreflightDiagnostics {
  profileId: string
  providerKind: ClaudeProviderKind
  preset: SecurityPreset
  state: PreflightReport['state']
  exitProfile: ExitProfile | null
  baseline: ExitBaseline
  upstreamProxy?: { scheme: string; host: string; port: number }
  checks: PreflightCheckItem[]
  canLockCurrentEgress: boolean
  lockDisabledReason?: LockDisabledReason
}

export interface PreflightReport {
  sessionKey: string
  profileId: string
  providerKind: ClaudeProviderKind
  preset: SecurityPreset
  state: 'BLOCKED' | 'NEEDS_OVERRIDE' | 'ARMED_ACTIVE'
  checks: PreflightCheckItem[]
  exitProfile: ExitProfile | null
  proxyAuthFallbackRisk?: string
  completedAt: number
  canLockCurrentEgress: boolean
  lockDisabledReason?: LockDisabledReason
  lockPreviewLabel?: string
  diagnostics: PreflightDiagnostics
}

export interface LaunchSecurityPlan {
  readonly sessionKey: string
  readonly profileId: string
  readonly providerKind: ClaudeProviderKind
  readonly preset: SecurityPreset
  readonly configFingerprint: string
  readonly issuedAt: number
  readonly expiresAt: number
  readonly guardPort: number | null
  readonly sanitizedEnv: Readonly<Record<string, string>>
  readonly report: PreflightReport
}

export interface GuardSessionSnapshot {
  threadId?: string
  sessionKey: string
  profileId: string
  profileName: string
  providerKind: ClaudeProviderKind
  preset: SecurityPreset
  state: GuardState
  guardPort: number | null
  exitProfile: ExitProfile | null
  baseline: ExitBaseline
  leaseRemainingMs: number | null
  tripReason: string | null
  lastHeartbeatAt: number | null
  lastReport: PreflightReport | null
  proxyAuthFallbackRisk?: string
}

const SENSITIVE_FIELD = /pass|secret|token|auth|key|cookie|credential/i

/** Remove credential fields and inline credentials before report data crosses IPC or reaches the clipboard. */
export function sanitizeDiagnostics<T>(raw: T): T {
  if (typeof raw === 'string') {
    return raw
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, '$1')
      .replace(/((?:proxy[-_ ]?)?authorization|(?:set[-_ ]?)?cookie)\s*[:=]\s*[^\r\n]*/gi, '$1: [redacted]')
      .replace(/\b(?:Basic|Bearer)\s+[a-z0-9+/_.=-]{4,}/gi, '[redacted]')
      .replace(/\b([\w-]*(?:password|passwd|secret|token|api[-_ ]?key|credentials?)[\w-]*)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&#;,]+)/gi, '$1=[redacted]') as T
  }
  if (Array.isArray(raw)) return raw.map(sanitizeDiagnostics) as T
  if (raw && typeof raw === 'object') {
    return Object.fromEntries(Object.entries(raw).filter(([key]) => !SENSITIVE_FIELD.test(key))
      .map(([key, value]) => [key, sanitizeDiagnostics(value)])) as T
  }
  return raw
}

export const BASELINE_MODES = ['strict_ip', 'same_city', 'same_country', 'region_allowlist', 'disabled'] as const

export function claudeProviderKind(cfg: Pick<ProfileConfig, 'apiKey'>): ClaudeProviderKind {
  if (!cfg.apiKey) return 'official_oauth'
  return cfg.apiKey.provider === 'official' ? 'official_api' : 'third_party_compat'
}

export function defaultPolicyForProfile(cfg: Pick<ProfileConfig, 'apiKey'>): ClaudeSecurityPolicy {
  const kind = claudeProviderKind(cfg)
  return {
    enabled: true,
    preset: kind === 'third_party_compat' ? 'third_party_isolated' : 'balanced_official',
    upstreamProxyUrl: null,
    baseline: { mode: 'disabled', locked: false }
  }
}

export function migrateLegacyClaudeSecurity(cfg: Pick<ProfileConfig, 'kind' | 'apiKey' | 'claudeSecurity'>): ClaudeSecurityPolicy | undefined {
  if (cfg.kind !== 'claude' || !cfg.claudeSecurity) return undefined
  if (claudeProviderKind(cfg) === 'third_party_compat') return cfg.claudeSecurity
  if (cfg.claudeSecurity.preset === 'strict_official' && cfg.claudeSecurity.baseline?.locked === false) {
    return {
      ...cfg.claudeSecurity,
      preset: 'balanced_official',
      baseline: { ...cfg.claudeSecurity.baseline, mode: 'disabled', locked: false }
    }
  }
  return cfg.claudeSecurity
}

export function claudeSecurityPolicy(cfg: ProfileConfig): ClaudeSecurityPolicy {
  return { ...defaultPolicyForProfile(cfg), ...cfg.claudeSecurity }
}

export function validateClaudeSecurityPolicy(cfg: ProfileConfig, policy: ClaudeSecurityPolicy): void {
  const defaults = defaultPolicyForProfile(cfg)
  if (typeof policy.enabled !== 'boolean' || !policy.baseline ||
    !BASELINE_MODES.includes(policy.baseline.mode) || typeof policy.baseline.locked !== 'boolean' ||
    (policy.upstreamProxyUrl !== null && typeof policy.upstreamProxyUrl !== 'string') ||
    (policy.allowLocalHttpMcp !== undefined && typeof policy.allowLocalHttpMcp !== 'boolean') ||
    (policy.proxyAuthEnabled !== undefined && typeof policy.proxyAuthEnabled !== 'boolean') ||
    (policy.allowedBaseUrls !== undefined && (!Array.isArray(policy.allowedBaseUrls) || policy.allowedBaseUrls.some((url) => typeof url !== 'string'))) ||
    (policy.baseline.regionAllowlist !== undefined && (!Array.isArray(policy.baseline.regionAllowlist) ||
      policy.baseline.regionAllowlist.some((region) => typeof region !== 'string' || !/^[A-Z]{2}(?:-[A-Z0-9]{1,8})?$/.test(region))))) {
    throw new Error('Invalid Claude security policy')
  }
  if (defaults.preset === 'third_party_isolated' ? policy.preset !== defaults.preset :
    !['strict_official', 'balanced_official', 'third_party_isolated'].includes(policy.preset) || !policy.enabled ||
    (policy.preset === 'strict_official' && policy.baseline.mode === 'disabled')) {
    throw new Error('Claude security preset is incompatible with this account')
  }
}
