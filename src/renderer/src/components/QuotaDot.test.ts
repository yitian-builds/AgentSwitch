import { translate } from '@shared/i18n'
import type { AccountUsage, ProfileState, QuotaWindow, UsageSnapshot } from '@shared/types'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAccountUsageIndicator } from '../lib/accountUsageIndicator'
import { QUOTA_DOT_TONE, QuotaDot, resolveQuotaDotTone } from './QuotaDot'

const { useSettings, useUsage } = vi.hoisted(() => ({
  useSettings: vi.fn(),
  useUsage: vi.fn()
}))

vi.mock('../state/AppContext', () => ({ useAppData: () => ({ profiles: [] }) }))
vi.mock('../state/i18n', () => ({ t: (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate('zh-CN', key, vars) }))
vi.mock('../state/settings', () => ({ useSettings }))
vi.mock('../state/usage', () => ({
  useUsage,
  recommendSwitch: () => null
}))

const t = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate('zh-CN', key, vars)

const makeDriver = (
  kind: ProfileState['kind'] = 'claude',
  name = 'Claude 账号 2',
  overrides: Partial<ProfileState> = {}
): ProfileState => ({
  id: `${kind}-2`,
  name,
  kind,
  configDir: `~/.${kind}`,
  imported: false,
  loginCommand: '',
  runCommand: '',
  extraEnv: {},
  defaultModel: '',
  autoApprove: 'cli',
  createdAt: 1,
  status: 'idle',
  binaryPath: `/usr/local/bin/${kind}`,
  loggedIn: true,
  resolvedConfigDir: `/tmp/.${kind}`,
  isManagedDir: true,
  isGlobalDir: false,
  sessionStoreKey: `/tmp/.${kind}`,
  sessionMode: null,
  installing: false,
  ...overrides
})

const emptyTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }

const makeAccountUsage = (overrides: Partial<AccountUsage> = {}): AccountUsage => ({
  today: emptyTotals,
  week: emptyTotals,
  total: emptyTotals,
  quota: null,
  limitedAt: null,
  ...overrides
})

const makeSnapshot = (id: string, account: AccountUsage): UsageSnapshot => ({
  accounts: { [id]: account },
  backfill: 'done',
  claudeDays: 7,
  daily: [],
  models: {},
  customPrices: {},
  pricesAt: '2026-12-04',
  pricesLive: false,
  pricesSyncedAt: null,
  updatedAt: Date.now()
})

function renderDot(driver: ProfileState) {
  return renderToStaticMarkup(createElement(QuotaDot, { driver, onSwitch: vi.fn() }))
}

function extractDot(markup: string) {
  const match = markup.match(/<span\b[^>]*data-quota-health="([^"]+)"[^>]*class="([^"]+)"/)
  return match ? { health: match[1], classes: match[2].split(' ') } : null
}

beforeEach(() => {
  useSettings.mockReturnValue({ uiMode: 'developer', quotaWarn: 80 })
  useUsage.mockReturnValue(null)
})

describe('resolveQuotaDotTone', () => {
  it('maps ok/warn/danger/unknown consistently for both dot and popover title', () => {
    expect(resolveQuotaDotTone('ok', true)).toEqual(QUOTA_DOT_TONE.ok)
    expect(resolveQuotaDotTone('warn', true)).toEqual(QUOTA_DOT_TONE.warn)
    expect(resolveQuotaDotTone('danger', true)).toEqual(QUOTA_DOT_TONE.danger)
    expect(resolveQuotaDotTone('ok', false)).toEqual(QUOTA_DOT_TONE.unknown)
  })
})

describe('resolveAccountUsageIndicator across all 5 engines', () => {
  const now = new Date('2026-12-04T12:00:00Z').getTime()

  it('resolves Claude healthy / warning / danger windows consistently', () => {
    const driver = makeDriver('claude', 'Claude 账号 2')
    const okUsage = makeAccountUsage({
      quota: {
        fiveHour: { percent: 30, resetsAt: now + 3600_000, minutes: 300 },
        sevenDay: { percent: 8, resetsAt: now + 86400_000, minutes: 10080 },
        limited: false,
        plan: 'Pro',
        source: 'claude-oauth',
        fetchedAt: now
      }
    })
    const ok = resolveAccountUsageIndicator({ account: driver, usage: okUsage, now, locale: 'zh-CN', t })
    expect(ok.health).toBe('ok')
    expect(ok.tone).toEqual(QUOTA_DOT_TONE.ok)
    expect(ok.status).toBe('用量正常')
    expect(ok.details[0]).toContain('5h 剩余 70%')
    expect(ok.details[1]).toContain('7d 剩余 92%')

    const warnUsage = makeAccountUsage({
      quota: {
        fiveHour: { percent: 84, resetsAt: now + 3600_000, minutes: 300 },
        sevenDay: { percent: 20, resetsAt: now + 86400_000, minutes: 10080 },
        limited: false,
        plan: 'Pro',
        source: 'claude-oauth',
        fetchedAt: now
      }
    })
    const warn = resolveAccountUsageIndicator({ account: driver, usage: warnUsage, now, locale: 'zh-CN', t })
    expect(warn.health).toBe('warn')
    expect(warn.tone.dotClass).toBe('bg-orange')
    expect(warn.alertLevel).toBe('warn')

    const dangerUsage = makeAccountUsage({
      quota: {
        fiveHour: { percent: 100, resetsAt: now + 3600_000, minutes: 300 },
        sevenDay: { percent: 40, resetsAt: now + 86400_000, minutes: 10080 },
        limited: true,
        plan: 'Pro',
        source: 'claude-oauth',
        fetchedAt: now
      }
    })
    const danger = resolveAccountUsageIndicator({ account: driver, usage: dangerUsage, now, locale: 'zh-CN', t })
    expect(danger.health).toBe('danger')
    expect(danger.tone.dotClass).toBe('bg-red')
    expect(danger.alertLevel).toBe('danger')
  })

  it('resolves Kiro credits (base healthy / using bonus / bonus low / exhausted / auth_expired) with clear base and bonus copy', () => {
    const driver = makeDriver('kiro', 'Kiro 账号 1')
    const resetAt = new Date('2027-01-01T00:00:00Z').getTime()

    // 1. Base healthy + bonus present
    const healthy = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        today: { ...emptyTotals, runs: 3, input: 10_000 },
        week: { ...emptyTotals, runs: 18, input: 90_000 },
        kiroUsage: {
          planName: 'KIRO PRO',
          usedCredits: 618.17,
          limitCredits: 1000,
          remainingCredits: 381.83,
          usedPercent: 61.82,
          resetAt,
          bonusUsed: 10,
          bonusLimit: 50,
          bonusLabel: 'Bonus',
          fetchedAt: now,
          source: 'acp_v3'
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(healthy.health).toBe('ok')
    expect(healthy.tone.dotClass).toBe('bg-green')
    expect(healthy.status).toBe('用量正常')
    expect(healthy.details[0]).toContain('基础积分')
    expect(healthy.details[0]).toContain('381.83')
    expect(healthy.details[0]).toContain('1,000')
    expect(healthy.details.some((d) => d.includes('重置'))).toBe(true)
    expect(healthy.details.some((d) => d.includes('赠送积分') && d.includes('40') && d.includes('50'))).toBe(true)
    expect(healthy.details.some((d) => d.includes('今日 3 次请求') && d.includes('本周 18 次请求'))).toBe(true)

    // 2. Base exhausted (0 / 1,000) + bonus > 20% (397.39 / 500 left) -> normal green, NOT exhausted
    const usingBonus = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        kiroUsage: {
          planName: 'KIRO PRO',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          resetAt,
          bonusUsed: 102.61,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          fetchedAt: now,
          source: 'acp_v3'
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(usingBonus.health).toBe('ok')
    expect(usingBonus.tone.dotClass).toBe('bg-green')
    expect(usingBonus.tone.titleClass).toBe('text-green')
    expect(usingBonus.status).toBe('使用赠送积分')
    expect(usingBonus.details[0]).toContain('基础积分 剩余 0 / 1,000')
    expect(usingBonus.details[1]).toContain('赠送积分 剩余 397.39 / 500')

    // 3. Base exhausted + bonus <= 20% (80 / 500 left, 16%) -> amber warning
    const bonusLow = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        kiroUsage: {
          planName: 'KIRO PRO',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          resetAt,
          bonusUsed: 420,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          fetchedAt: now,
          source: 'acp_v3'
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(bonusLow.health).toBe('warn')
    expect(bonusLow.tone.dotClass).toBe('bg-orange')
    expect(bonusLow.status).toBe('赠送积分偏低')
    expect(bonusLow.details[1]).toContain('赠送积分 剩余 80 / 500')

    // 4. Base low without bonus -> amber warning
    const low = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        kiroUsage: {
          planName: 'KIRO PRO',
          usedCredits: 850,
          limitCredits: 1000,
          remainingCredits: 150,
          usedPercent: 85,
          resetAt,
          bonusUsed: null,
          bonusLimit: null,
          bonusLabel: null,
          fetchedAt: now,
          source: 'acp_v3'
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(low.health).toBe('warn')
    expect(low.tone.dotClass).toBe('bg-orange')
    expect(low.status).toBe('积分偏低')

    // 5. Truly exhausted: base = 0 AND bonus = 0 -> danger red
    const exhausted = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        kiroUsage: {
          planName: 'KIRO PRO',
          usedCredits: 1000,
          limitCredits: 1000,
          remainingCredits: 0,
          usedPercent: 100,
          resetAt,
          bonusUsed: 500,
          bonusLimit: 500,
          bonusLabel: 'Bonus',
          fetchedAt: now,
          source: 'acp_v3'
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(exhausted.health).toBe('danger')
    expect(exhausted.tone.dotClass).toBe('bg-red')
    expect(exhausted.status).toBe('积分已耗尽')

    const expired = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({ kiroUsageErrorKind: 'auth_expired' }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(expired.health).toBe('danger')
    expect(expired.tone.dotClass).toBe('bg-red')
    expect(expired.status).toBe('登录已过期')
  })

  it('resolves Gemini API Key invalid (red) and valid (green) with local estimated cost', () => {
    const driver = makeDriver('gemini', 'Gemini 账号 2', {
      apiKey: { provider: 'official', baseUrl: 'https://generativelanguage.googleapis.com', models: ['gemini-2.5-pro'] }
    })

    const invalid = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        today: { ...emptyTotals, input: 100_000, costUsd: 2.23, runs: 5 },
        week: { ...emptyTotals, input: 1_800_000, costUsd: 44.21, runs: 62 },
        keyCheck: { status: 'invalid', checkedAt: now, lastValidAt: null, error: null, isOfficial: true }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(invalid.health).toBe('danger')
    expect(invalid.tone.dotClass).toBe('bg-red')
    expect(invalid.tone.titleClass).toBe('text-danger')
    expect(invalid.status).toBe('Key 无效')
    expect(invalid.details).toContain('API Key 无效或已停用')
    expect(invalid.details.some((d) => d.includes('今日 $2.23') && d.includes('本周 $44.21'))).toBe(true)

    const valid = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        today: { ...emptyTotals, input: 50_000, costUsd: 0.42, runs: 2 },
        week: { ...emptyTotals, input: 300_000, costUsd: 3.1, runs: 14 },
        keyCheck: { status: 'valid', checkedAt: now, lastValidAt: now, error: null, isOfficial: true }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(valid.health).toBe('ok')
    expect(valid.tone.dotClass).toBe('bg-green')
    expect(valid.status).toBe('Key 有效')
    expect(valid.details.some((d) => d.includes('今日 $0.42') && d.includes('本周 $3.10'))).toBe(true)
  })

  it('resolves Reasonix DeepSeek balance, low balance, auth invalid, and local-only stats', () => {
    const driver = makeDriver('reasonix', 'Reasonix 账号 1')

    const healthyBalance = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        today: { ...emptyTotals, input: 120_000, costUsd: 0.15, runs: 4 },
        week: { ...emptyTotals, input: 950_000, costUsd: 1.4, runs: 22 },
        balance: {
          isAvailable: true,
          balanceInfos: [{ currency: 'CNY', totalBalance: '48.50', grantedBalance: '0.00', toppedUpBalance: '48.50' }],
          fetchedAt: now
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(healthyBalance.health).toBe('ok')
    expect(healthyBalance.tone.dotClass).toBe('bg-green')
    expect(healthyBalance.details.some((d) => d.includes('¥48.50'))).toBe(true)
    expect(healthyBalance.details.some((d) => d.includes('今日 120k') && d.includes('本周 950k'))).toBe(true)

    const lowBalance = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        balance: {
          isAvailable: false,
          balanceInfos: [{ currency: 'CNY', totalBalance: '0.00', grantedBalance: '0.00', toppedUpBalance: '0.00' }],
          fetchedAt: now
        }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(lowBalance.health).toBe('danger')
    expect(lowBalance.tone.dotClass).toBe('bg-red')
    expect(lowBalance.status).toBe('余额不足')

    const authInvalid = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({ balanceErrorKind: 'auth_invalid' }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(authInvalid.health).toBe('danger')
    expect(authInvalid.tone.dotClass).toBe('bg-red')
    expect(authInvalid.status).toBe('API Key 无效')

    const localOnly = resolveAccountUsageIndicator({
      account: driver,
      usage: makeAccountUsage({
        today: { ...emptyTotals, input: 80_000, costUsd: 0.12, runs: 3 },
        week: { ...emptyTotals, input: 420_000, costUsd: 0.65, runs: 12 }
      }),
      now,
      locale: 'zh-CN',
      t
    })
    expect(localOnly.health).toBe('ok')
    expect(localOnly.tone.dotClass).toBe('bg-green')
    expect(localOnly.details.some((d) => d.includes('今日 80k'))).toBe(true)
  })
})

describe('QuotaDot rendered semantic colors', () => {
  it.each(['developer', 'simple'] as const)(
    'renders green dot for healthy Claude quota (5h 70%% left, 7d 92%% left) in %s mode',
    (uiMode) => {
      useSettings.mockReturnValue({ uiMode, quotaWarn: 80 })
      const driver = makeDriver('claude')
      const fiveHour: QuotaWindow = { percent: 30, resetsAt: Date.now() + 3600_000, minutes: 300 }
      const sevenDay: QuotaWindow = { percent: 8, resetsAt: Date.now() + 86400_000, minutes: 10080 }
      useUsage.mockReturnValue(
        makeSnapshot(
          driver.id,
          makeAccountUsage({
            quota: { fiveHour, sevenDay, limited: false, plan: null, source: 'claude-oauth', fetchedAt: Date.now() }
          })
        )
      )

      const markup = renderDot(driver)
      const dot = extractDot(markup)
      expect(dot?.health).toBe('ok')
      expect(dot?.classes).toContain('bg-green')
      expect(dot?.classes).not.toContain('bg-muted-dot')
      expect(markup).toContain('aria-label="Claude 账号 2: 用量正常"')
    }
  )

  it('renders amber/orange dot for Codex low-quota warning state', () => {
    const driver = makeDriver('codex', 'Codex 账号')
    const fiveHour: QuotaWindow = { percent: 85, resetsAt: Date.now() + 3600_000, minutes: 300 }
    useUsage.mockReturnValue(
      makeSnapshot(
        driver.id,
        makeAccountUsage({
          quota: { fiveHour, sevenDay: null, limited: false, plan: null, source: 'codex-rpc', fetchedAt: Date.now() }
        })
      )
    )

    const dot = extractDot(renderDot(driver))
    expect(dot?.health).toBe('warn')
    expect(dot?.classes).toContain('bg-orange')
  })

  it('renders red dot for Gemini invalid API Key instead of gray', () => {
    const driver = makeDriver('gemini', 'Gemini 账号 2', {
      apiKey: { provider: 'official', baseUrl: 'https://generativelanguage.googleapis.com', models: ['gemini-2.5-pro'] }
    })
    useUsage.mockReturnValue(
      makeSnapshot(
        driver.id,
        makeAccountUsage({
          today: { ...emptyTotals, costUsd: 2.23, runs: 5 },
          week: { ...emptyTotals, costUsd: 44.21, runs: 62 },
          keyCheck: { status: 'invalid', checkedAt: Date.now(), lastValidAt: null, error: null, isOfficial: true }
        })
      )
    )

    const markup = renderDot(driver)
    const dot = extractDot(markup)
    expect(dot?.health).toBe('danger')
    expect(dot?.classes).toContain('bg-red')
    expect(markup).toContain('aria-label="Gemini 账号 2: Key 无效"')
  })

  it('renders green dot for Kiro account with healthy credits instead of gray', () => {
    const driver = makeDriver('kiro', 'Kiro 账号 1')
    useUsage.mockReturnValue(
      makeSnapshot(
        driver.id,
        makeAccountUsage({
          kiroUsage: {
            planName: 'KIRO PRO',
            usedCredits: 618.17,
            limitCredits: 1000,
            remainingCredits: 381.83,
            usedPercent: 61.82,
            resetAt: Date.now() + 86400_000 * 10,
            bonusUsed: null,
            bonusLimit: null,
            bonusLabel: null,
            fetchedAt: Date.now(),
            source: 'acp_v3'
          }
        })
      )
    )

    const markup = renderDot(driver)
    const dot = extractDot(markup)
    expect(dot?.health).toBe('ok')
    expect(dot?.classes).toContain('bg-green')
    expect(markup).toContain('aria-label="Kiro 账号 1: 用量正常"')
  })

  it('renders neutral gray dot only when usage data is genuinely unknown/loading', () => {
    const driver = makeDriver('kiro', 'Kiro 账号')
    useUsage.mockReturnValue(null)

    const markup = renderDot(driver)
    const dot = extractDot(markup)
    expect(dot?.health).toBe('unknown')
    expect(dot?.classes).toContain('bg-muted-dot')
    expect(dot?.classes).not.toContain('bg-green')
    expect(markup).toContain('aria-label="Kiro 账号: 暂无额度数据"')
  })
})
