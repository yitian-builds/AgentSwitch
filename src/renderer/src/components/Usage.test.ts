import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AccountUsage, ProfileState, QuotaGroup } from '@shared/types'

vi.mock('../state/AppContext', () => {
  const actions = { openLogin: vi.fn(), toast: vi.fn() }
  const data = { profiles: [] }
  return {
    useApp: () => ({ ...actions, ...data }),
    useAppActions: () => actions,
    useAppData: () => data
  }
})
vi.mock('../state/settings', () => ({
  getSettings: () => ({ quotaWarn: 80 }),
  useSettings: () => ({ quotaWarn: 80 })
}))

vi.hoisted(() => {
  Object.assign(globalThis, {
    localStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    document: { documentElement: { lang: '' } },
    window: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      agentswitch: {
        i18n: { get: () => ({ locale: 'en', pref: 'en' }), onChanged: vi.fn(() => () => {}) },
        settings: {
          get: async () => ({ quotaWarn: 80, probeClaude: false }),
          onChanged: vi.fn(() => () => {})
        },
        usage: {
          get: async () => null,
          onChanged: vi.fn(() => () => {}),
          requestLogs: vi.fn(),
          onRequestLogsChanged: vi.fn(() => () => {})
        },
        chat: {
          open: async () => ({ session: 1, revision: 0, threads: [], activeId: null }),
          onEvent: vi.fn(() => () => {}),
          active: async () => [],
          pendingPermissions: async () => []
        }
      }
    }
  })
})

import {
  KiroUsageCard,
  QuotaCard,
  formatBankedResetCountdown,
  formatBankedResetDate,
  formatKiroCredits,
  formatQuotaGroupLabel,
  formatQuotaGroupTooltip,
  getLiveBankedResets,
  kiroCreditBarColor,
  kiroCreditBarLevel,
  quotaGroupAlertLevel,
  resolveActiveQuotaGroup
} from './Usage'

describe('banked reset display', () => {
  const hour = 3_600_000
  const now = 1_800_000_000_000

  it('drops expired batches, sorts the remaining batches and recalculates the total', () => {
    const resets = { remainingCount: 10, items: [
      { expiresAt: now + hour, count: 2 },
      { expiresAt: now, count: 7 },
      { expiresAt: now + 1000, count: 1 }
    ] }
    expect(getLiveBankedResets(resets, now)).toEqual({
      remainingCount: 3,
      items: [resets.items[2], resets.items[0]]
    })
    expect(getLiveBankedResets(resets, now + hour)).toBeNull()
    expect(getLiveBankedResets({ remainingCount: 2, items: [] }, now)).toEqual({ remainingCount: 2, items: [] })
    expect(getLiveBankedResets({ remainingCount: 0, items: [] }, now)).toBeNull()
    expect(getLiveBankedResets(undefined, now)).toBeNull()
  })

  it.each([['zh-CN', '12月13日'], ['zh-TW', '12月13日'], ['ja', '12月13日'], ['en', 'Dec 13']])(
    'formats the expiry date for %s',
    (locale, label) => expect(formatBankedResetDate(new Date(2026, 11, 13, 12).getTime(), locale)).toBe(label)
  )

  it.each([
    [(15 * 24 + 7) * hour, 'in 15d 7h'], [15 * 24 * hour, 'in 15d'], [24 * hour, 'in 1d'],
    [8 * hour, 'in 8h'], [hour, 'in 1h'], [hour - 1, 'in <1h']
  ])('formats the time remaining for %i milliseconds', (duration, label) => {
    expect(formatBankedResetCountdown(now + duration, now)).toBe(label)
  })
})

function makeGroup(overrides: Partial<QuotaGroup> & { key: string; name: string }): QuotaGroup {
  return {
    models: [],
    fiveHour: null,
    sevenDay: null,
    ...overrides
  }
}

describe('formatQuotaGroupLabel', () => {
  it('maps Gemini and Claude/GPT pool names to compact macOS segment labels', () => {
    expect(formatQuotaGroupLabel({ key: 'gemini', name: 'Gemini Models' })).toBe('Gemini')
    expect(formatQuotaGroupLabel({ key: 'custom', name: 'Gemini models' })).toBe('Gemini')
    expect(formatQuotaGroupLabel({ key: '3p', name: 'Claude and GPT models' })).toBe('Claude & GPT')
    expect(formatQuotaGroupLabel({ key: 'other', name: 'Claude and GPT Models' })).toBe('Claude & GPT')
    expect(formatQuotaGroupLabel({ key: 'other', name: 'Claude & GPT' })).toBe('Claude & GPT')
  })

  it('compacts unknown group names and truncates overly long labels cleanly', () => {
    expect(formatQuotaGroupLabel({ key: 'gemini-argon', name: 'Gemini Argon Models' })).toBe('Gemini Argon')
    expect(formatQuotaGroupLabel({ key: 'alpha', name: 'Alpha and Beta models' })).toBe('Alpha & Beta')
    const longLabel = formatQuotaGroupLabel({ key: 'long', name: 'Enterprise Super Ultra Long Pool Models' })
    expect(longLabel.endsWith('…')).toBe(true)
    expect(longLabel.length).toBeLessThanOrEqual(16)
  })

  it('falls back to key when name is blank', () => {
    expect(formatQuotaGroupLabel({ key: 'custom-pool', name: '   ' })).toBe('custom-pool')
  })
})

describe('quotaGroupAlertLevel', () => {
  const future = Date.now() + 3600_000
  const past = Date.now() - 3600_000

  it('returns null when usage is below warning threshold', () => {
    const g = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      fiveHour: { percent: 45, resetsAt: future, minutes: 300 },
      sevenDay: { percent: 79.9, resetsAt: future, minutes: 10080 }
    })
    expect(quotaGroupAlertLevel(g)).toBeNull()
  })

  it('returns warn (orange) when max(5h, 7d) >= 80% and < 100%', () => {
    const g5h = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      fiveHour: { percent: 80, resetsAt: future, minutes: 300 },
      sevenDay: { percent: 20, resetsAt: future, minutes: 10080 }
    })
    const g7d = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      fiveHour: { percent: 15, resetsAt: future, minutes: 300 },
      sevenDay: { percent: 92, resetsAt: future, minutes: 10080 }
    })
    expect(quotaGroupAlertLevel(g5h)).toBe('warn')
    expect(quotaGroupAlertLevel(g7d)).toBe('warn')
  })

  it('returns danger (red) when rate-limited or max(5h, 7d) >= 100%', () => {
    const exhausted = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      fiveHour: { percent: 100, resetsAt: future, minutes: 300 },
      sevenDay: { percent: 50, resetsAt: future, minutes: 10080 }
    })
    const limited = makeGroup({
      key: 'gemini',
      name: 'Gemini Models',
      fiveHour: { percent: 10, resetsAt: future, minutes: 300 }
    })
    expect(quotaGroupAlertLevel(exhausted)).toBe('danger')
    expect(quotaGroupAlertLevel(limited, { limited: true })).toBe('danger')
  })

  it('ignores expired quota windows whose reset time is in the past', () => {
    const expired = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      fiveHour: { percent: 100, resetsAt: past, minutes: 300 },
      sevenDay: { percent: 90, resetsAt: past, minutes: 10080 }
    })
    expect(quotaGroupAlertLevel(expired)).toBeNull()
  })
})

describe('resolveActiveQuotaGroup', () => {
  const gemini = makeGroup({ key: 'gemini', name: 'Gemini Models' })
  const thirdParty = makeGroup({ key: '3p', name: 'Claude and GPT models' })

  it('returns null when groups are empty or undefined', () => {
    expect(resolveActiveQuotaGroup(undefined, null, null)).toBeNull()
    expect(resolveActiveQuotaGroup([], 'gemini', null)).toBeNull()
  })

  it('uses selectedKey when present and valid, otherwise falls back to defaultGroup or first group', () => {
    expect(resolveActiveQuotaGroup([gemini, thirdParty], '3p', gemini)).toBe(thirdParty)
    expect(resolveActiveQuotaGroup([gemini, thirdParty], null, thirdParty)).toBe(thirdParty)
    expect(resolveActiveQuotaGroup([gemini, thirdParty], 'missing', thirdParty)).toBe(thirdParty)
    expect(resolveActiveQuotaGroup([gemini, thirdParty], null, null)).toBe(gemini)
  })
})

describe('formatQuotaGroupTooltip', () => {
  const future = Date.now() + 3600_000

  it('formats full pool name, included models, and 5h/7d usage summary', () => {
    const g = makeGroup({
      key: 'gemini',
      name: 'Gemini Models',
      models: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon'],
      fiveHour: { percent: 34.4, resetsAt: future, minutes: 300 },
      sevenDay: { percent: 67.8, resetsAt: future, minutes: 10080 }
    })
    const tip = formatQuotaGroupTooltip(g, { isDefault: true })
    expect(tip).toContain('Gemini Models')
    expect(tip).toContain('Gemini 4 Neon · Gemini 4 Carbon · Gemini 4 Argon')
    expect(tip).toContain('5h 34% · 7d 68%')
  })

  it('renders em-dash for missing windows and appends limited suffix when exhausted', () => {
    const g = makeGroup({
      key: '3p',
      name: 'Claude and GPT models',
      models: ['Claude Sonnet', 'GPT-5'],
      fiveHour: { percent: 100, resetsAt: future, minutes: 300 },
      sevenDay: null
    })
    const tip = formatQuotaGroupTooltip(g)
    expect(tip).toContain('Claude and GPT models')
    expect(tip).toContain('Claude Sonnet · GPT-5')
    expect(tip).toContain('5h 100% · 7d —')
  })
})

describe('quota card limit display', () => {
  const profile: ProfileState = {
    id: 'claude-card', name: 'Claude', kind: 'claude', configDir: '/tmp/claude-card', imported: false,
    loginCommand: '', runCommand: '', extraEnv: {}, defaultModel: '', autoApprove: 'edits', createdAt: 0,
    status: 'rate_limited', binaryPath: '/usr/local/bin/claude', loggedIn: true, isManagedDir: true,
    isGlobalDir: false, resolvedConfigDir: '/tmp/claude-card', sessionStoreKey: 'claude:/tmp/claude-card',
    sessionMode: null, installing: false
  }
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }
  const now = 1_800_000_000_000
  const reset = now + 1000
  function card(p: ProfileState, five: number, seven: number) {
    const usage: AccountUsage = {
      today: totals, week: totals, total: totals, quotaError: null, quotaErrorKind: null, quotaErrorResetAt: null, limitedAt: null,
      quota: {
        fiveHour: { percent: five, resetsAt: five ? now + 300_000 : null, minutes: 300 },
        sevenDay: { percent: seven, resetsAt: now + 86400_000, minutes: 10080 },
        limited: false, plan: null, fetchedAt: now, source: 'claude-oauth'
      }
    }
    return renderToStaticMarkup(createElement(QuotaCard, {
      p, u: usage, idlest: false, activeGroup: null, onSelectGroup: vi.fn(), forecastAt: now
    }))
  }

  it('removes the badge and red strip after expiry or a healthy quota refresh', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const limited = { ...profile, rateLimitedUntil: reset }
      expect(card(limited, 0, 21)).toContain('>Rate limited<')
      expect(card(limited, 0, 21)).toContain('>Rate limit reached<')
      const refreshed = card({ ...limited, status: 'idle', rateLimitedUntil: null }, 0, 21)
      expect(refreshed).not.toContain('>Rate limited<')
      expect(refreshed).not.toContain('>Rate limit reached<')
      clock.mockReturnValue(reset)
      const expired = card(limited, 0, 21)
      expect(expired).not.toContain('>Rate limited<')
      expect(expired).not.toContain('>Rate limit reached<')
    } finally {
      clock.mockRestore()
    }
  })

  it.each([[100, 21], [0, 100]])('keeps both limit indicators when 5h is %i percent and 7d is %i percent', (five, seven) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const limited = card({ ...profile, status: 'idle' }, five, seven)
      expect(limited).toContain('>Rate limited<')
      expect(limited).toContain('>Rate limit reached<')
    } finally {
      clock.mockRestore()
    }
  })
})

describe('DeepSeek balance card display', () => {
  const reasonixProfile: ProfileState = {
    id: 'reasonix-1', name: 'DeepSeek', kind: 'reasonix', configDir: '/tmp/reasonix-1', imported: false,
    loginCommand: '', runCommand: 'reasonix', extraEnv: {}, defaultModel: '', autoApprove: 'cli', createdAt: 0,
    status: 'idle', binaryPath: '/usr/local/bin/reasonix', loggedIn: true, isManagedDir: true,
    isGlobalDir: false, resolvedConfigDir: '/tmp/reasonix-1', sessionStoreKey: 'reasonix:/tmp/reasonix-1',
    sessionMode: null, installing: false
  }
  const totals = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.01, runs: 2 }
  const now = 1_800_000_000_000

  function renderBalanceCard(overrides: Partial<AccountUsage>) {
    const usage: AccountUsage = {
      today: totals, week: totals, total: totals, quota: null,
      quotaError: null, quotaErrorKind: null, quotaErrorResetAt: null, limitedAt: null,
      ...overrides
    }
    return renderToStaticMarkup(createElement(QuotaCard, {
      p: reasonixProfile, u: usage, idlest: false, activeGroup: null, onSelectGroup: vi.fn(), forecastAt: now
    }))
  }

  it('shows CNY balance with topped-up and granted breakdown and no low-balance badge when available', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const html = renderBalanceCard({
        balance: {
          isAvailable: true,
          balanceInfos: [{ currency: 'CNY', totalBalance: '110.00', grantedBalance: '10.00', toppedUpBalance: '100.00' }],
          fetchedAt: now
        }
      })
      expect(html).toContain('¥110.00')
      expect(html).toContain('Topped up ¥100.00 · Granted ¥10.00')
      expect(html).toContain('Balance data just now')
      expect(html).not.toContain('Low balance')
      expect(html).not.toContain('billed per use')
    } finally {
      clock.mockRestore()
    }
  })

  it('shows dual non-zero currencies and hides granted breakdown when grantedBalance is 0', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const html = renderBalanceCard({
        balance: {
          isAvailable: true,
          balanceInfos: [
            { currency: 'CNY', totalBalance: '50.00', grantedBalance: '0.00', toppedUpBalance: '50.00' },
            { currency: 'USD', totalBalance: '15.20', grantedBalance: '0.00', toppedUpBalance: '15.20' }
          ],
          fetchedAt: now
        }
      })
      expect(html).toContain('¥50.00')
      expect(html).toContain('$15.20')
      expect(html).not.toContain('Granted')
    } finally {
      clock.mockRestore()
    }
  })

  it('shows Low balance warning badge when isAvailable is false or total balance is 0', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const unavailable = renderBalanceCard({
        balance: {
          isAvailable: false,
          balanceInfos: [{ currency: 'CNY', totalBalance: '0.00', grantedBalance: '0.00', toppedUpBalance: '0.00' }],
          fetchedAt: now
        }
      })
      expect(unavailable).toContain('>Low balance<')
      expect(unavailable).toContain('¥0.00')
    } finally {
      clock.mockRestore()
    }
  })

  it('shows Invalid API key on auth_invalid and falls back to noQuota note when unsupported', () => {
    const invalid = renderBalanceCard({ balance: null, balanceError: 'HTTP 401', balanceErrorKind: 'auth_invalid' })
    expect(invalid).toContain('Invalid API key')

    const fallback = renderBalanceCard({ balance: null, balanceError: null, balanceErrorKind: null })
    expect(fallback).toContain('billed per use')
  })
})

describe('Gemini API key card display', () => {
  const geminiApiProfile: ProfileState = {
    id: 'gemini-api-1', name: 'Gemini API', kind: 'gemini', configDir: '/tmp/gemini-api-1', imported: false,
    loginCommand: '', runCommand: 'agy', extraEnv: {}, defaultModel: '', autoApprove: 'cli', createdAt: 0,
    apiKey: { provider: 'official' },
    status: 'idle', binaryPath: '/usr/local/bin/agy', loggedIn: true, isManagedDir: true,
    isGlobalDir: false, resolvedConfigDir: '/tmp/gemini-api-1', sessionStoreKey: 'gemini:/tmp/gemini-api-1',
    sessionMode: null, installing: false
  }
  const now = 1_800_000_000_000

  function renderGeminiApiCard(overrides: Partial<AccountUsage>, profileOverrides?: Partial<ProfileState>) {
    const baseTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }
    const usage: AccountUsage = {
      today: baseTotals, week: baseTotals, total: baseTotals, quota: null,
      quotaError: null, quotaErrorKind: null, quotaErrorResetAt: null, limitedAt: null,
      ...overrides
    }
    return renderToStaticMarkup(createElement(QuotaCard, {
      p: { ...geminiApiProfile, ...profileOverrides },
      u: usage,
      idlest: false,
      activeGroup: null,
      onSelectGroup: vi.fn(),
      forecastAt: now
    }))
  }

  it('renders valid badge, today/week estimated cost, check time, and AI Studio link for official API', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const html = renderGeminiApiCard({
        today: { input: 800, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.004, runs: 2 },
        week: { input: 50_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.42, runs: 15 },
        keyCheck: { status: 'valid', checkedAt: now, isOfficial: true, lastValidAt: now, error: null }
      })
      expect(html).toContain('Key valid')
      expect(html).toContain('&lt;$0.01')
      expect(html).toContain('$0.42')
      expect(html).toContain('Estimated cost')
      expect(html).toContain('Local estimate')
      expect(html).toContain('Key checked just now')
      expect(html).toContain('AI Studio usage')
      expect(html).not.toContain('billed per use')
    } finally {
      clock.mockRestore()
    }
  })

  it('renders invalid badge and warning notice when keyCheck status is invalid', () => {
    const html = renderGeminiApiCard({
      keyCheck: { status: 'invalid', checkedAt: now, isOfficial: true, lastValidAt: null, error: null }
    })
    expect(html).toContain('>Invalid key<')
    expect(html).toContain('API key is invalid or disabled')
    expect(html).toContain('AI Studio usage')
  })

  it('renders amber check-failed badge on network_error without marking key invalid', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const html = renderGeminiApiCard({
        keyCheck: {
          status: 'network_error',
          checkedAt: now,
          isOfficial: true,
          lastValidAt: now - 120_000,
          error: 'Key check timed out'
        }
      })
      expect(html).toContain('>Check failed<')
      expect(html).toContain('Key check timed out')
      expect(html).not.toContain('>Invalid key<')
      expect(html).toContain('AI Studio usage')
    } finally {
      clock.mockRestore()
    }
  })

  it('hides AI Studio link and shows neutral note for unsupported third-party gateway', () => {
    const html = renderGeminiApiCard(
      { keyCheck: { status: 'unsupported', checkedAt: now, isOfficial: false, lastValidAt: null, error: null } },
      { extraEnv: { GOOGLE_GEMINI_BASE_URL: 'https://relay.example.com' } }
    )
    expect(html).toContain('Auto-check unavailable (third-party gateway)')
    expect(html).not.toContain('AI Studio usage')
    expect(html).not.toContain('>Invalid key<')
  })

  it('safely formats NaN or zero cost as $0.00', () => {
    const html = renderGeminiApiCard({
      today: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: Number.NaN, runs: 1 },
      week: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 },
      keyCheck: { status: 'valid', checkedAt: now, isOfficial: true, lastValidAt: now, error: null }
    })
    expect(html).toContain('$0.00')
    expect(html).not.toContain('NaN')
  })
})

describe('KiroUsageCard', () => {
  const now = new Date(2026, 11, 1, 14, 0, 0).getTime()
  const baseProfile: ProfileState = {
    id: 'kiro-1',
    name: 'Kiro Pro',
    kind: 'kiro',
    configDir: '/tmp/kiro',
    resolvedConfigDir: '/tmp/kiro',
    isManagedDir: true,
    isGlobalDir: false,
    sessionStoreKey: 'kiro:/tmp/kiro',
    imported: false,
    loginCommand: 'kiro-cli login',
    runCommand: 'kiro-cli',
    extraEnv: {},
    defaultModel: '',
    autoApprove: 'cli',
    createdAt: 0,
    binaryPath: '/Users/dev/.local/bin/kiro-cli',
    loggedIn: true,
    installing: false,
    status: 'idle',
    sessionMode: null,
    rateLimitedUntil: null
  }
  const baseUsage: AccountUsage = {
    email: 'dev@example.com',
    planType: 'Google',
    today: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 2 },
    week: { input: 8000, output: 2000, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 10 },
    total: { input: 8000, output: 2000, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 10 },
    quota: null,
    limitedAt: null
  }

  it('formats credits with up to 2 decimals and drops trailing zeros', () => {
    expect(formatKiroCredits(12.45, 'en')).toBe('12.45')
    expect(formatKiroCredits(12.4, 'en')).toBe('12.4')
    expect(formatKiroCredits(1000, 'en')).toBe('1,000')
    expect(formatKiroCredits(0, 'en')).toBe('0')
    expect(formatKiroCredits(Number.NaN, 'en')).toBe('0')
  })

  it('switches progress bar color at 80% warn and 95% danger thresholds', () => {
    expect(kiroCreditBarLevel(0)).toBe('normal')
    expect(kiroCreditBarLevel(79.9)).toBe('normal')
    expect(kiroCreditBarLevel(80)).toBe('warn')
    expect(kiroCreditBarLevel(94.9)).toBe('warn')
    expect(kiroCreditBarLevel(95)).toBe('danger')
    expect(kiroCreditBarColor(40)).toBe('var(--engine-kiro)')
    expect(kiroCreditBarColor(85)).toBe('var(--orange)')
    expect(kiroCreditBarColor(96)).toBe('var(--red)')
  })

  it('renders real plan, credits progress bar, reset date, compact local usage, and console link', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const html = renderToStaticMarkup(createElement(KiroUsageCard, {
        p: baseProfile,
        u: {
          ...baseUsage,
          kiroUsage: {
            planName: 'Pro',
            usedCredits: 12.45,
            limitCredits: 1000,
            remainingCredits: 987.55,
            usedPercent: 1.25,
            bonusUsed: null,
            bonusLimit: null,
            resetAt: new Date(2027, 0, 1).getTime(),
            fetchedAt: now,
            source: 'acp_v3'
          }
        }
      }))
      expect(html).toContain('>Pro<')
      expect(html).toContain('12.45 / 1,000 credits')
      expect(html).toContain('987.55 left')
      expect(html).toContain('Resets on Jan 1')
      expect(html).toContain('var(--engine-kiro)')
      expect(html).toContain('Kiro console')
      expect(html).toContain('tabular-nums')
      expect(html).not.toContain('backdrop-blur')
      expect(html).not.toContain('Bonus credits')
    } finally {
      clock.mockRestore()
    }
  })

  it('renders amber warning at >=80% and rose danger at >=95%', () => {
    const warnHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 820,
          limitCredits: 1000,
          remainingCredits: 180,
          usedPercent: 82,
          bonusUsed: null,
          bonusLimit: null,
          resetAt: null,
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(warnHtml).toContain('var(--orange)')
    expect(warnHtml).toContain('text-warn')

    const dangerHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 960,
          limitCredits: 1000,
          remainingCredits: 40,
          usedPercent: 96,
          bonusUsed: null,
          bonusLimit: null,
          resetAt: null,
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(dangerHtml).toContain('var(--red)')
    expect(dangerHtml).toContain('text-danger')
  })

  it('renders bonus credits remaining clearly when bonusLimit > 0 and handles base=0 with active/low/exhausted bonus', () => {
    const baseHealthyHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 0,
          limitCredits: 1000,
          remainingCredits: 1000,
          usedPercent: 0,
          bonusUsed: 12.5,
          bonusLimit: 500,
          bonusLabel: 'Trial credits',
          resetAt: new Date(2027, 0, 1).getTime(),
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(baseHealthyHtml).toContain('Bonus credits 487.5 / 500 left')
    expect(baseHealthyHtml).toContain('Trial credits')

    // Base = 0, bonus > 20% (397.39 / 500 left) -> Using bonus credits, violet bar, NOT red/danger
    const usingBonusHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          bonusUsed: 102.61,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          resetAt: new Date(2027, 0, 1).getTime(),
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(usingBonusHtml).toContain('Using bonus credits')
    expect(usingBonusHtml).toContain('397.39 / 500')
    expect(usingBonusHtml).toContain('var(--engine-kiro)')
    expect(usingBonusHtml).not.toContain('Credits exhausted')
    expect(usingBonusHtml).not.toContain('text-danger')

    // Base = 0, bonus <= 20% (50 / 500 left) -> Bonus credits low, amber bar
    const bonusLowHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          bonusUsed: 450,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          resetAt: new Date(2027, 0, 1).getTime(),
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(bonusLowHtml).toContain('Bonus credits low')
    expect(bonusLowHtml).toContain('50 / 500')
    expect(bonusLowHtml).toContain('var(--orange)')
    expect(bonusLowHtml).not.toContain('Credits exhausted')

    // Base = 0, bonus = 0 -> truly exhausted, red bar
    const exhaustedHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          bonusUsed: 500,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          resetAt: new Date(2027, 0, 1).getTime(),
          fetchedAt: now,
          source: 'acp_v3'
        }
      }
    }))
    expect(exhaustedHtml).toContain('var(--red)')
    expect(exhaustedHtml).toContain('text-danger')
  })

  it('falls back cleanly to local usage view when no real credits snapshot is available', () => {
    const html = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: baseUsage
    }))
    expect(html).toContain('>Signed in<')
    expect(html).toContain('Local usage')
    expect(html).toContain('Kiro console')
    expect(html).not.toContain('role="progressbar"')
  })

  it('shows gentle reauth prompt on auth_expired and keeps cached credits on transient fetch error', () => {
    const authHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: null,
        kiroUsageError: 'Authentication required',
        kiroUsageErrorKind: 'auth_expired'
      }
    }))
    expect(authHtml).toContain('Kiro is signed out or session expired')
    expect(authHtml).toContain('Sign in again')

    const errWithCacheHtml = renderToStaticMarkup(createElement(KiroUsageCard, {
      p: baseProfile,
      u: {
        ...baseUsage,
        kiroUsage: {
          planName: 'Pro',
          usedCredits: 50,
          limitCredits: 1000,
          remainingCredits: 950,
          usedPercent: 5,
          bonusUsed: null,
          bonusLimit: null,
          resetAt: null,
          fetchedAt: now - 60_000,
          source: 'acp_v3'
        },
        kiroUsageError: 'Kiro usage request timed out',
        kiroUsageErrorKind: 'error'
      }
    }))
    expect(errWithCacheHtml).toContain('50 / 1,000 credits')
    expect(errWithCacheHtml).toContain('Unable to fetch credits')
  })
})
