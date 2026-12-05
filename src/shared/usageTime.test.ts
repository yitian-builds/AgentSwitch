import { describe, expect, it } from 'vitest'
import { translate, type Locale } from './i18n'
import type { AccountUsage } from './types'
import {
  formatRelativeTime,
  formatUsageUpdatedLabel,
  normalizeTimestampMs,
  resolveAccountSyncedAt,
  resolveLatestUsageSyncedAt,
  resolveRelativeTimeParts
} from './usageTime'

const emptyTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }

function makeAccount(overrides: Partial<AccountUsage> = {}): AccountUsage {
  return {
    today: { ...emptyTotals },
    week: { ...emptyTotals },
    total: { ...emptyTotals },
    quota: null,
    quotaError: null,
    quotaErrorKind: null,
    quotaErrorResetAt: null,
    limitedAt: null,
    ...overrides
  }
}

describe('normalizeTimestampMs', () => {
  it('accepts millisecond timestamps and converts 10-digit Unix seconds to ms', () => {
    expect(normalizeTimestampMs(1_800_000_000_000)).toBe(1_800_000_000_000)
    expect(normalizeTimestampMs(1_800_000_000)).toBe(1_800_000_000_000)
  })

  it('rejects null, undefined, NaN, Infinity, zero, negative, and out-of-range values', () => {
    expect(normalizeTimestampMs(null)).toBeNull()
    expect(normalizeTimestampMs(undefined)).toBeNull()
    expect(normalizeTimestampMs(Number.NaN)).toBeNull()
    expect(normalizeTimestampMs(Infinity)).toBeNull()
    expect(normalizeTimestampMs(0)).toBeNull()
    expect(normalizeTimestampMs(-1000)).toBeNull()
    expect(normalizeTimestampMs(12345)).toBeNull()
    expect(normalizeTimestampMs(9e15)).toBeNull()
  })
})

describe('resolveRelativeTimeParts & formatRelativeTime', () => {
  const now = new Date(2026, 11, 4, 14, 32, 8).getTime()
  const trZhCN = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate('zh-CN', k, v)

  it.each([
    [0, '刚刚', '刚刚更新'],
    [30_000, '刚刚', '刚刚更新'],
    [59_000, '刚刚', '刚刚更新'],
    [59_999, '刚刚', '刚刚更新'],
    [60_000, '1 分钟前', '1 分钟前更新'],
    [5 * 60_000, '5 分钟前', '5 分钟前更新'],
    [59 * 60_000, '59 分钟前', '59 分钟前更新'],
    [60 * 60_000, '1 小时前', '1 小时前更新'],
    [2 * 3600_000, '2 小时前', '2 小时前更新'],
    [23 * 3600_000, '23 小时前', '23 小时前更新'],
    [24 * 3600_000, '1 天前', '1 天前更新'],
    [2 * 86400_000, '2 天前', '2 天前更新']
  ])('formats offset %i ms as %s / %s in zh-CN', (offsetMs, relative, header) => {
    const ts = now - offsetMs
    expect(formatRelativeTime(ts, now, trZhCN)).toBe(relative)
    expect(formatUsageUpdatedLabel(ts, now, trZhCN)).toBe(header)
  })

  it('handles seconds-level timestamps without falling into huge day offsets', () => {
    const fiveMinAgoSec = Math.floor((now - 5 * 60_000) / 1000)
    expect(formatRelativeTime(fiveMinAgoSec, now, trZhCN)).toBe('5 分钟前')
  })

  it('handles minor clock skew gracefully and rejects far-future corrupted timestamps', () => {
    expect(resolveRelativeTimeParts(now + 30_000, now)).toEqual({ unit: 'justNow', value: 0 })
    expect(resolveRelativeTimeParts(now + 10 * 60_000, now)).toBeNull()
    expect(formatUsageUpdatedLabel(now + 10 * 60_000, now, trZhCN)).toBe('尚未刷新')
  })

  it('returns null / notRefreshed for empty or invalid timestamps', () => {
    for (const bad of [null, undefined, 0, -1, Number.NaN, Infinity]) {
      expect(formatRelativeTime(bad, now, trZhCN)).toBeNull()
      expect(formatUsageUpdatedLabel(bad, now, trZhCN)).toBe('尚未刷新')
    }
  })

  it.each<[Locale, string, string, string, string, string]>([
    ['zh-CN', '刚刚更新', '5 分钟前更新', '2 小时前更新', '2 天前更新', '尚未刷新'],
    ['zh-TW', '剛剛更新', '5 分鐘前更新', '2 小時前更新', '2 天前更新', '尚未重新整理'],
    ['ja', 'たった今に更新', '5 分前に更新', '2 時間前に更新', '2 日前に更新', '未更新'],
    ['en', 'Updated just now', 'Updated 5 min ago', 'Updated 2 hr ago', 'Updated 2 d ago', 'Not refreshed yet']
  ])('localizes header status across all 4 locales (%s)', (locale, justNow, fiveMin, twoHr, twoDay, notRefreshed) => {
    const tr = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate(locale, k, v)
    expect(formatUsageUpdatedLabel(now - 10_000, now, tr)).toBe(justNow)
    expect(formatUsageUpdatedLabel(now - 5 * 60_000, now, tr)).toBe(fiveMin)
    expect(formatUsageUpdatedLabel(now - 2 * 3600_000, now, tr)).toBe(twoHr)
    expect(formatUsageUpdatedLabel(now - 2 * 86400_000, now, tr)).toBe(twoDay)
    expect(formatUsageUpdatedLabel(null, now, tr)).toBe(notRefreshed)
  })
})

describe('resolveLatestUsageSyncedAt', () => {
  const base = 1_800_000_000_000

  it('returns null when no account has ever synced (never fabricates Date.now())', () => {
    expect(resolveLatestUsageSyncedAt({})).toBeNull()
    expect(resolveLatestUsageSyncedAt({ a: makeAccount() })).toBeNull()
    expect(resolveAccountSyncedAt(makeAccount())).toBeNull()
  })

  it('picks the maximum valid timestamp across quota, balance, kiroUsage, and keyCheck', () => {
    const accounts = {
      claude: makeAccount({
        quota: { fiveHour: null, sevenDay: null, limited: false, plan: null, fetchedAt: base - 600_000, source: 'claude-oauth' }
      }),
      deepseek: makeAccount({
        balance: { isAvailable: true, balanceInfos: [], fetchedAt: base - 300_000 }
      }),
      kiro: makeAccount({
        kiroUsage: {
          planName: 'Pro', usedCredits: 1, limitCredits: 100, remainingCredits: 99, usedPercent: 1,
          bonusUsed: null, bonusLimit: null, resetAt: null, fetchedAt: base - 120_000, source: 'acp_v3'
        }
      }),
      geminiKey: makeAccount({
        keyCheck: { status: 'valid', checkedAt: base - 60_000, isOfficial: true, lastValidAt: base - 60_000, error: null }
      })
    }
    expect(resolveLatestUsageSyncedAt(accounts)).toBe(base - 60_000)
  })

  it('ignores unsupported keyCheck and uses lastValidAt rather than checkedAt on network_error', () => {
    const unsupported = makeAccount({
      keyCheck: { status: 'unsupported', checkedAt: base, isOfficial: false, lastValidAt: null, error: null }
    })
    expect(resolveAccountSyncedAt(unsupported)).toBeNull()

    const transientErr = makeAccount({
      keyCheck: { status: 'network_error', checkedAt: base, isOfficial: true, lastValidAt: base - 10 * 60_000, error: 'timeout' }
    })
    expect(resolveAccountSyncedAt(transientErr)).toBe(base - 10 * 60_000)

    const transientErrNeverValid = makeAccount({
      keyCheck: { status: 'network_error', checkedAt: base, isOfficial: true, lastValidAt: null, error: 'timeout' }
    })
    expect(resolveAccountSyncedAt(transientErrNeverValid)).toBeNull()
  })
})
