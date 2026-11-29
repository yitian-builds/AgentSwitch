import type { AccountQuota, AccountUsage, ProfileState, QuotaReport, QuotaWindow } from './types'

export const DEFAULT_RATE_LIMIT_TTL_MS = 15 * 60_000

export interface RateLimitState {
  until: number
  reason: string | null
}

export function resolveRateLimitUntil(resetAt: number | null | undefined, now = Date.now()): number {
  return resetAt != null && Number.isFinite(resetAt) && resetAt > now ? resetAt : now + DEFAULT_RATE_LIMIT_TTL_MS
}

export function isProfileRateLimited(p: Pick<ProfileState, 'rateLimitedUntil'> & { status: string } | undefined, now = Date.now()): boolean {
  if (!p) return false
  // Running accounts still carry the deadline. The status fallback supports older snapshots.
  if (p.rateLimitedUntil == null) return p.status === 'rate_limited'
  return (p.status === 'rate_limited' || p.status === 'running') && p.rateLimitedUntil > now
}

export function isQuotaErrorRateLimitedActive(u: Pick<AccountUsage, 'quotaErrorKind' | 'quotaErrorResetAt'> | undefined, now = Date.now()): boolean {
  return u?.quotaErrorKind === 'rate_limited' && (u.quotaErrorResetAt == null || u.quotaErrorResetAt > now)
}

export function isQuotaWindowCurrent(w: QuotaWindow | null | undefined, now = Date.now(), fetchedAt?: number): w is QuotaWindow {
  if (!w) return false
  if (w.resetsAt != null) return w.resetsAt > now
  // A rolling window below the limit remains useful. A full window without a reset has a TTL.
  return w.percent < 100 || fetchedAt === undefined || fetchedAt + DEFAULT_RATE_LIMIT_TTL_MS > now
}

export function isQuotaWindowExhausted(w: QuotaWindow | null | undefined, now = Date.now(), fetchedAt?: number): boolean {
  return isQuotaWindowCurrent(w, now, fetchedAt) && w.percent >= 100
}

export function quotaWindowLimitResetAt(w: QuotaWindow | null | undefined, now: number, fetchedAt: number): number | null {
  return w && isQuotaWindowExhausted(w, now, fetchedAt) ? w.resetsAt ?? fetchedAt + DEFAULT_RATE_LIMIT_TTL_MS : null
}

type QuotaWithGroups = QuotaReport & Partial<Pick<AccountQuota, 'groups' | 'fetchedAt'>>
type QuotaWindows = Pick<QuotaReport, 'fiveHour' | 'sevenDay'>

function windowsLimitResetAt(quota: QuotaWindows, now: number, fetchedAt: number): number | null {
  // Both windows must permit requests before this group recovers.
  const five = quotaWindowLimitResetAt(quota.fiveHour, now, fetchedAt)
  const seven = quotaWindowLimitResetAt(quota.sevenDay, now, fetchedAt)
  return five === null || seven === null ? five ?? seven : Math.max(five, seven)
}

export function activeQuotaLimitResetAt(quota: QuotaWithGroups | null | undefined, now = Date.now(), hasActiveGroup = false): number | null {
  if (!quota) return null
  const fetchedAt = quota.fetchedAt ?? now
  if (!hasActiveGroup && quota.groups?.length) {
    const deadlines = quota.groups.map((group) => windowsLimitResetAt(group, now, fetchedAt))
    // Any group becoming available releases the account-wide limit.
    return deadlines.every((at): at is number => at !== null) ? Math.min(...deadlines) : null
  }

  const windows = windowsLimitResetAt(quota, now, fetchedAt)
  if (hasActiveGroup || !quota.limited) return windows
  if (quota.rateLimitResetAt != null) {
    return quota.rateLimitResetAt > now ? Math.max(windows ?? 0, quota.rateLimitResetAt) : windows
  }
  if (windows !== null) return windows
  // Historical explicit flags cannot keep a known exhausted window blocked after its reset.
  if ([quota.fiveHour, quota.sevenDay].some((w) => w && w.percent >= 100 && !isQuotaWindowCurrent(w, now, fetchedAt))) return null
  const fallback = fetchedAt + DEFAULT_RATE_LIMIT_TTL_MS
  return fallback > now ? fallback : null
}

export function isQuotaLimitedAt(quota: QuotaWithGroups | null | undefined, now = Date.now(), hasActiveGroup = false): boolean {
  return activeQuotaLimitResetAt(quota, now, hasActiveGroup) !== null
}

export function shouldClearRateLimitFromQuota(quota: QuotaWithGroups, now = Date.now()): boolean {
  if (isQuotaLimitedAt(quota, now)) return false
  if (quota.groups?.length) {
    return quota.groups.some((group) => [group.fiveHour, group.sevenDay].some((w) => isQuotaWindowCurrent(w, now, quota.fetchedAt)) &&
      windowsLimitResetAt(group, now, quota.fetchedAt ?? now) === null)
  }
  const present = [quota.fiveHour, quota.sevenDay].filter((w): w is QuotaWindow => w != null)
  return present.length > 0 && present.some((w) => isQuotaWindowCurrent(w, now, quota.fetchedAt)) && present.every((w) => w.percent < 100)
}

/** Interpret the epoch seconds, epoch milliseconds and ISO timestamps used by the CLIs. */
export function parseRateLimitTimestamp(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  if (typeof raw === 'number' || /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw)
    const at = Math.round(n < 1e12 ? n * 1000 : n)
    return Number.isFinite(at) && at > 0 && at <= 8.64e15 ? at : null
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

export function parseRateLimitDuration(raw: string): number | null {
  const units: Record<string, number> = { ms: 1, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ns: 1e-6, s: 1000, m: 60_000, h: 3600_000, d: 86400_000 }
  const parts = [...raw.matchAll(/(\d+(?:\.\d+)?|\.\d+)\s*(milliseconds?|ms|us|µs|μs|ns|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)/gi)]
  const total = parts.reduce((sum, [, amount, unit]) => {
    const u = unit.toLowerCase()
    return sum + Number(amount) * (units[u] ?? (u.startsWith('milli') ? 1 : units[u[0]]))
  }, 0)
  return Number.isFinite(total) && total > 0 ? Math.max(1, Math.round(total)) : null
}

/** Extract reset metadata from a CLI error envelope or its rendered stderr text. */
export function readRateLimitResetAt(payload: unknown, message = '', now = Date.now()): number | null {
  const pending: { value: unknown; depth: number }[] = [{ value: payload, depth: 0 }]
  let retryAt: number | null = null
  const retry = (value: unknown, multiplier: number): void => {
    const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
    const ms = Number.isFinite(n) && n > 0 ? n * multiplier : typeof value === 'string' ? parseRateLimitDuration(value) : null
    if (ms && Number.isFinite(ms)) retryAt ??= now + ms
  }
  for (let i = 0; i < pending.length && i < 32; i++) {
    const { value, depth } = pending[i]
    if (!value || typeof value !== 'object') continue
    if (Array.isArray(value)) {
      if (depth < 3) for (const item of value.slice(0, 8)) pending.push({ value: item, depth: depth + 1 })
      continue
    }
    const fields = value as Record<string, unknown>
    for (const [key, raw] of Object.entries(fields)) {
      if (/^(?:resets?_?(?:at|time)|quotaResetTimeStamp)$/i.test(key)) {
        const at = parseRateLimitTimestamp(raw)
        if (at !== null && at > now) return at
      }
      if (/^(?:retry[_-]?after(?:_?ms)?|retry_?delay|quotaResetDelay|resets?_in_seconds)$/i.test(key)) retry(raw, /ms$/i.test(key) ? 1 : 1000)
      if (depth < 3 && /^(?:error|data|details|metadata|headers|rate_limit_info)$/i.test(key)) pending.push({ value: raw, depth: depth + 1 })
    }
  }

  const stamp = /\b(?:quotaResetTimeStamp|resets?[_ ]?(?:at|time))["']?\s*[:=]?\s*["']?([^\s"'\],}]+)/i.exec(message)?.[1]
    ?? /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/i.exec(message)?.[1]
  const at = parseRateLimitTimestamp(stamp)
  if (at !== null && at > now) return at
  const delay = /\b(?:quotaResetDelay|retryDelay|retry[_-]after)["']?\s*:\s*["']?([^\s"'\],}]+)/i.exec(message)?.[1]
    ?? /(?:retry|try\s+again|resets?)\s+(?:after|in)\s+([^,;\n]+)/i.exec(message)?.[1]
  if (delay) retry(delay, 1000)
  return retryAt
}
