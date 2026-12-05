import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AccountUsage, ProfileState, UsageSnapshot } from '@shared/types'

const { state, usageGetMock, usageRefreshMock } = vi.hoisted(() => {
  const state = {
    currentSnap: null as UsageSnapshot | null,
    onChangedHandler: null as ((s: UsageSnapshot) => void) | null
  }
  const usageGetMock = vi.fn(async () => state.currentSnap)
  const usageRefreshMock = vi.fn(async () => state.currentSnap as UsageSnapshot)
  Object.assign(globalThis, {
    localStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    document: { documentElement: { lang: '' } },
    window: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      agentswitch: {
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) },
        settings: {
          get: async () => ({ quotaWarn: 80, probeClaude: false }),
          onChanged: vi.fn(() => () => {})
        },
        usage: {
          get: () => usageGetMock(),
          refresh: () => usageRefreshMock(),
          onChanged: (cb: (s: UsageSnapshot) => void) => {
            state.onChangedHandler = cb
            return () => {
              if (state.onChangedHandler === cb) state.onChangedHandler = null
            }
          },
          requestLogs: vi.fn(async () => ({
            entries: [], total: 0, filteredTotal: 0, hasMore: false,
            counts: { total: 0, accounts: 0, models: 0, status2xx: 0, status429: 0, statusError: 0 },
            availableModels: [], availableEngines: []
          })),
          onRequestLogsChanged: vi.fn(() => () => {})
        },
        chat: {
          open: async () => ({ session: 1, revision: 0, threads: [], activeId: null }),
          onEvent: vi.fn(() => () => {}),
          active: async () => [],
          pendingPermissions: async () => []
        },
        sys: { openExternal: vi.fn() }
      }
    }
  })
  return { state, usageGetMock, usageRefreshMock }
})

vi.mock('../state/AppContext', () => {
  const actions = { openLogin: vi.fn(), toast: vi.fn() }
  const data = { loaded: true, profiles: [] as ProfileState[] }
  return {
    useApp: () => ({ ...actions, ...data }),
    useAppActions: () => actions,
    useAppData: () => data
  }
})

vi.mock('../state/settings', () => ({
  getSettings: () => ({ quotaWarn: 80, probeClaude: false }),
  useSettings: () => ({ quotaWarn: 80, probeClaude: false })
}))

import { KiroUsageCard, QuotaCard, RefreshUsage } from '../components/Usage'
import { refreshUsage } from '../state/usage'
import { USAGE_CLOCK_INTERVAL_MS, UsagePage, startUsageClock } from './UsagePage'

const emptyTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }

function makeSnapshot(updatedAt: number | null, accounts: Record<string, AccountUsage> = {}): UsageSnapshot {
  return {
    accounts,
    backfill: 'done',
    claudeDays: 30,
    daily: [],
    models: {},
    customPrices: {},
    pricesAt: '2026-12-04',
    pricesLive: true,
    pricesSyncedAt: null,
    updatedAt
  }
}

function makeProfile(id: string, kind: ProfileState['kind'], name: string): ProfileState {
  return {
    id,
    name,
    kind,
    configDir: `/tmp/${id}`,
    resolvedConfigDir: `/tmp/${id}`,
    isManagedDir: true,
    isGlobalDir: false,
    sessionStoreKey: `${kind}:/tmp/${id}`,
    imported: false,
    loginCommand: '',
    runCommand: kind,
    extraEnv: {},
    defaultModel: '',
    autoApprove: 'cli',
    createdAt: 0,
    status: 'idle',
    binaryPath: `/usr/local/bin/${kind}`,
    loggedIn: true,
    sessionMode: null,
    installing: false
  }
}

afterEach(() => {
  vi.useRealTimers()
  usageRefreshMock.mockClear()
  usageGetMock.mockClear()
})

describe('UsagePage relative time & lightweight clock lifecycle', () => {
  it('renders cached 10-minute-old timestamp directly on open without triggering remote refresh', () => {
    const now = new Date(2026, 11, 4, 14, 32, 8).getTime()
    const tenMinAgo = now - 10 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const snap = makeSnapshot(tenMinAgo)
      state.currentSnap = snap
      state.onChangedHandler?.(snap)

      const html = renderToStaticMarkup(createElement(UsagePage, { onClose: vi.fn() }))
      expect(html).toContain('10 分钟前更新')
      expect(html).toContain('title="上次更新：2026-12-04 14:22:08"')
      expect(html).not.toContain('刚刚更新')
      expect(usageRefreshMock).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('shows 尚未刷新 when no account has ever been synced', () => {
    const now = new Date(2026, 11, 4, 14, 32, 8).getTime()
    const snap = makeSnapshot(null)
    state.currentSnap = snap
    state.onChangedHandler?.(snap)

    const html = renderToStaticMarkup(createElement(RefreshUsage, { nowMs: now }))
    expect(html).toContain('尚未刷新')
    expect(html).not.toContain('刚刚更新')
  })

  it('updates to 刚刚更新 only after manual refresh, advances to 1 分钟前 after 65s, and cleans up timer on unmount', async () => {
    vi.useFakeTimers()
    const startMs = new Date(2026, 11, 4, 14, 32, 8).getTime()
    vi.setSystemTime(startMs)

    // Initial cached data from 12 minutes ago
    const oldTs = startMs - 12 * 60_000
    const oldSnap = makeSnapshot(oldTs)
    state.currentSnap = oldSnap
    state.onChangedHandler?.(oldSnap)

    let nowMs = Date.now()
    const stopClock = startUsageClock((nextNow) => {
      nowMs = nextNow
    }, USAGE_CLOCK_INTERVAL_MS)

    // Before clicking refresh: shows 12 分钟前更新, zero network refresh calls
    expect(renderToStaticMarkup(createElement(RefreshUsage, { nowMs }))).toContain('12 分钟前更新')
    expect(usageRefreshMock).not.toHaveBeenCalled()

    // User clicks 刷新用量 -> remote refresh succeeds with fresh timestamp
    const freshTs = Date.now()
    const kiroProfile = makeProfile('kiro-1', 'kiro', 'Kiro Pro')
    const claudeProfile = makeProfile('claude-1', 'claude', 'Claude')
    const freshSnap = makeSnapshot(freshTs, {
      'kiro-1': {
        today: { ...emptyTotals },
        week: { ...emptyTotals },
        total: { ...emptyTotals },
        quota: null,
        kiroUsage: {
          planName: 'Pro', usedCredits: 10, limitCredits: 1000, remainingCredits: 990, usedPercent: 1,
          bonusUsed: null, bonusLimit: null, resetAt: null, fetchedAt: freshTs, source: 'acp_v3'
        },
        limitedAt: null
      },
      'claude-1': {
        today: { ...emptyTotals },
        week: { ...emptyTotals },
        total: { ...emptyTotals },
        quota: {
          fiveHour: { percent: 12, resetsAt: freshTs + 3600_000, minutes: 300 },
          sevenDay: { percent: 25, resetsAt: freshTs + 86400_000, minutes: 10080 },
          limited: false, plan: 'Pro', fetchedAt: freshTs, source: 'claude-oauth'
        },
        limitedAt: null
      }
    })
    usageRefreshMock.mockResolvedValueOnce(freshSnap)

    await refreshUsage()
    nowMs = Date.now()
    expect(usageRefreshMock).toHaveBeenCalledTimes(1)

    const headerFresh = renderToStaticMarkup(createElement(RefreshUsage, { nowMs }))
    expect(headerFresh).toContain('刚刚更新')
    expect(headerFresh).toContain('title="上次更新：2026-12-04 14:32:08"')

    const kiroFresh = renderToStaticMarkup(createElement(KiroUsageCard, { p: kiroProfile, u: freshSnap.accounts['kiro-1'], nowMs }))
    expect(kiroFresh).toContain('积分同步 刚刚')
    expect(kiroFresh).toContain('title="上次更新：2026-12-04 14:32:08"')

    const claudeFresh = renderToStaticMarkup(createElement(QuotaCard, {
      p: claudeProfile, u: freshSnap.accounts['claude-1'], idlest: false, activeGroup: null, onSelectGroup: vi.fn(), forecastAt: nowMs, nowMs
    }))
    expect(claudeFresh).toContain('额度数据 刚刚')
    expect(claudeFresh).toContain('title="上次更新：2026-12-04 14:32:08"')

    // Advance fake clock by 65 seconds (2 ticks of 30s -> at 60s): should advance to 1 分钟前 with NO extra IPC calls
    vi.advanceTimersByTime(65_000)
    expect(usageRefreshMock).toHaveBeenCalledTimes(1)

    const headerLater = renderToStaticMarkup(createElement(RefreshUsage, { nowMs }))
    expect(headerLater).toContain('1 分钟前更新')

    const kiroLater = renderToStaticMarkup(createElement(KiroUsageCard, { p: kiroProfile, u: freshSnap.accounts['kiro-1'], nowMs }))
    expect(kiroLater).toContain('积分同步 1 分钟前')

    const claudeLater = renderToStaticMarkup(createElement(QuotaCard, {
      p: claudeProfile, u: freshSnap.accounts['claude-1'], idlest: false, activeGroup: null, onSelectGroup: vi.fn(), forecastAt: nowMs, nowMs
    }))
    expect(claudeLater).toContain('额度数据 1 分钟前')

    // Unmount / cleanup strictly clears interval with zero timer leak
    stopClock()
    expect(vi.getTimerCount()).toBe(0)
    const frozenNow = nowMs
    vi.advanceTimersByTime(120_000)
    expect(nowMs).toBe(frozenNow)
  })
})
