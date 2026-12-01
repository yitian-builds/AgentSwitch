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
  detail?: string
  actionHint?: 'lock_baseline' | 'clean_base_url' | 'upgrade_socks5h' | 'upgrade_claude' | 'recover'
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

export const BASELINE_MODES = ['strict_ip', 'same_city', 'same_country', 'region_allowlist', 'disabled'] as const

export function claudeProviderKind(cfg: Pick<ProfileConfig, 'apiKey'>): ClaudeProviderKind {
  if (!cfg.apiKey) return 'official_oauth'
  return cfg.apiKey.provider === 'official' ? 'official_api' : 'third_party_compat'
}

export function defaultPolicyForProfile(cfg: Pick<ProfileConfig, 'apiKey'>): ClaudeSecurityPolicy {
  const kind = claudeProviderKind(cfg)
  return {
    enabled: true,
    preset: kind === 'official_oauth' ? 'strict_official' : kind === 'official_api' ? 'balanced_official' : 'third_party_isolated',
    upstreamProxyUrl: null,
    baseline: { mode: kind === 'third_party_compat' ? 'disabled' : 'same_country', locked: false }
  }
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
    !['strict_official', 'balanced_official'].includes(policy.preset) || !policy.enabled ||
    (policy.preset === 'strict_official' && policy.baseline.mode === 'disabled')) {
    throw new Error('Claude security preset is incompatible with this account')
  }
}
