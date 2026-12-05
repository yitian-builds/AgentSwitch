import type { MsgKey, Vars } from './i18n'
import type { AccountUsage, ProfileId } from './types'

/** Minimum valid epoch value in seconds (2001-09-09) used to distinguish seconds from milliseconds. */
const MIN_EPOCH_SEC = 1e9
/** Boundary below which a valid positive epoch is treated as seconds rather than milliseconds. */
const MS_THRESHOLD = 1e12
/** Maximum valid JS Date timestamp (ms). */
const MAX_EPOCH_MS = 8.64e15
/** Small clock-skew tolerance (5 minutes) for timestamps slightly ahead of local clock. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000

export type RelativeTimeUnit = 'justNow' | 'minutes' | 'hours' | 'days'

export interface RelativeTimeParts {
  unit: RelativeTimeUnit
  value: number
}

/**
 * Normalizes a persisted/remote timestamp to epoch milliseconds.
 * - Rejects null/undefined/NaN/non-finite/non-positive or out-of-range values.
 * - Automatically converts 10-digit Unix seconds (`[1e9, 1e12)`) to milliseconds.
 */
export function normalizeTimestampMs(ts: number | null | undefined): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  if (ts < MIN_EPOCH_SEC) return null
  const ms = ts < MS_THRESHOLD ? Math.round(ts * 1000) : Math.round(ts)
  if (!Number.isFinite(ms) || ms > MAX_EPOCH_MS) return null
  return ms
}

/**
 * Resolves a timestamp into relative time buckets against `nowMs`:
 * - `< 60s`: `justNow`
 * - `1–59m`: `minutes`
 * - `1–23h`: `hours`
 * - `>= 24h`: `days`
 *
 * Returns `null` for empty/invalid timestamps or timestamps far in the future (`> 5m` ahead)
 * so corrupted values never get stuck displaying "just now".
 */
export function resolveRelativeTimeParts(
  ts: number | null | undefined,
  nowMs: number = Date.now()
): RelativeTimeParts | null {
  const normalizedTs = normalizeTimestampMs(ts)
  if (normalizedTs === null) return null
  const normalizedNow = normalizeTimestampMs(nowMs) ?? Date.now()
  const rawDiffMs = normalizedNow - normalizedTs
  if (rawDiffMs < -MAX_FUTURE_SKEW_MS) return null
  const diffSec = Math.floor(Math.max(0, rawDiffMs) / 1000)
  if (diffSec < 60) return { unit: 'justNow', value: 0 }
  if (diffSec < 3600) return { unit: 'minutes', value: Math.floor(diffSec / 60) }
  if (diffSec < 86400) return { unit: 'hours', value: Math.floor(diffSec / 3600) }
  return { unit: 'days', value: Math.floor(diffSec / 86400) }
}

/** Formats a timestamp into a localized relative label (`刚刚`, `5 分钟前`, `2 小时前`, `2 天前`), or `null` if invalid. */
export function formatRelativeTime(
  ts: number | null | undefined,
  nowMs: number,
  tr: (key: MsgKey, vars?: Vars) => string
): string | null {
  const parts = resolveRelativeTimeParts(ts, nowMs)
  if (!parts) return null
  switch (parts.unit) {
    case 'justNow':
      return tr('time.justNow')
    case 'minutes':
      return tr('time.minutesAgo', { n: parts.value })
    case 'hours':
      return tr('time.hoursAgo', { n: parts.value })
    case 'days':
      return tr('time.daysAgo', { n: parts.value })
  }
}

/** Formats the Usage panel header status (`刚刚更新`, `5 分钟前更新`, `尚未刷新`, etc.). */
export function formatUsageUpdatedLabel(
  ts: number | null | undefined,
  nowMs: number,
  tr: (key: MsgKey, vars?: Vars) => string
): string {
  const ago = formatRelativeTime(ts, nowMs, tr)
  if (!ago) return tr('usage.notRefreshed')
  return tr('usage.updatedAgo', { ago })
}

/** Returns the latest real remote sync timestamp (ms) recorded for a single account, or `null` if never synced. */
export function resolveAccountSyncedAt(account: AccountUsage | null | undefined): number | null {
  if (!account) return null
  const candidates: Array<number | null | undefined> = [
    account.quota?.fetchedAt,
    account.balance?.fetchedAt,
    account.kiroUsage?.fetchedAt
  ]
  const kc = account.keyCheck
  if (kc) {
    if (kc.status === 'valid' || kc.status === 'invalid') {
      candidates.push(kc.checkedAt)
    } else if (kc.status === 'network_error') {
      candidates.push(kc.lastValidAt)
    }
  }
  let best: number | null = null
  for (const raw of candidates) {
    const ms = normalizeTimestampMs(raw)
    if (ms !== null && (best === null || ms > best)) best = ms
  }
  return best
}

/**
 * Aggregates the latest real remote sync timestamp across all accounts.
 * Never fabricates `Date.now()` when no account has synced yet.
 */
export function resolveLatestUsageSyncedAt(
  accounts: Record<ProfileId, AccountUsage> | null | undefined
): number | null {
  if (!accounts) return null
  let best: number | null = null
  for (const account of Object.values(accounts)) {
    const ts = resolveAccountSyncedAt(account)
    if (ts !== null && (best === null || ts > best)) best = ts
  }
  return best
}
