import type { AccountUsage, ProfileState, QuotaWindow, UsageSnapshot } from '@shared/types'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QUOTA_DOT_TONE, QuotaDot, resolveQuotaDotTone } from './QuotaDot'

const { useSettings, useUsage, quotaLevel, effectiveQuota, liveWindow } = vi.hoisted(() => ({
  useSettings: vi.fn(),
  useUsage: vi.fn(),
  quotaLevel: vi.fn(),
  effectiveQuota: vi.fn(),
  liveWindow: vi.fn()
}))

vi.mock('../state/AppContext', () => ({ useAppData: () => ({ profiles: [] }) }))
vi.mock('../state/i18n', () => ({ t: (key: string) => key }))
vi.mock('../state/settings', () => ({ useSettings }))
vi.mock('../state/usage', () => ({
  useUsage,
  quotaLevel,
  effectiveQuota,
  liveWindow,
  fmtReset: () => '18:00',
  recommendSwitch: () => null
}))

const makeDriver = (kind: ProfileState['kind'] = 'claude', name = 'Claude 账号 2'): ProfileState => ({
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
  installing: false
})

const emptyTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, runs: 0 }

const makeSnapshot = (id: string, fiveHour: QuotaWindow | null, sevenDay: QuotaWindow | null): UsageSnapshot => {
  const account: AccountUsage = {
    today: emptyTotals,
    week: emptyTotals,
    total: emptyTotals,
    limitedAt: null,
    quota: {
      fiveHour,
      sevenDay,
      limited: false,
      plan: null,
      source: 'claude-oauth',
      fetchedAt: Date.now()
    }
  }
  return {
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
  }
}

function renderDot(driver: ProfileState) {
  return renderToStaticMarkup(createElement(QuotaDot, { driver, onSwitch: vi.fn() }))
}

function extractDot(markup: string) {
  const match = markup.match(/<span\b[^>]*data-quota-health="([^"]+)"[^>]*class="([^"]+)"/)
  return match ? { health: match[1], classes: match[2].split(' ') } : null
}

beforeEach(() => {
  useSettings.mockReturnValue({ uiMode: 'developer' })
  useUsage.mockReturnValue(null)
  quotaLevel.mockReturnValue({ level: 'ok', reason: null })
  effectiveQuota.mockReturnValue({ fiveHour: null, sevenDay: null, group: null })
  liveWindow.mockImplementation((w: QuotaWindow | null | undefined) => w ?? null)
})

describe('resolveQuotaDotTone', () => {
  it('maps ok/warn/danger/unknown consistently for both dot and popover title', () => {
    expect(resolveQuotaDotTone('ok', true)).toEqual(QUOTA_DOT_TONE.ok)
    expect(resolveQuotaDotTone('warn', true)).toEqual(QUOTA_DOT_TONE.warn)
    expect(resolveQuotaDotTone('danger', true)).toEqual(QUOTA_DOT_TONE.danger)
    expect(resolveQuotaDotTone('ok', false)).toEqual(QUOTA_DOT_TONE.unknown)
  })
})

describe('QuotaDot semantic colors across 4 health states', () => {
  it.each(['developer', 'simple'] as const)(
    'renders green dot for healthy quota (5h 70%% left, 7d 92%% left) in %s mode',
    (uiMode) => {
      useSettings.mockReturnValue({ uiMode })
      const driver = makeDriver('claude')
      const fiveHour: QuotaWindow = { percent: 30, resetsAt: Date.now() + 3600_000, minutes: 300 }
      const sevenDay: QuotaWindow = { percent: 8, resetsAt: Date.now() + 86400_000, minutes: 10080 }
      useUsage.mockReturnValue(makeSnapshot(driver.id, fiveHour, sevenDay))
      quotaLevel.mockReturnValue({ level: 'ok', reason: null })
      effectiveQuota.mockReturnValue({ fiveHour, sevenDay, group: null })

      const markup = renderDot(driver)
      const dot = extractDot(markup)
      expect(dot?.health).toBe('ok')
      expect(dot?.classes).toContain('bg-green')
      expect(dot?.classes).not.toContain('bg-muted-dot')
      expect(dot?.classes).not.toContain('bg-ink-3/50')
      expect(markup).toContain('aria-label="Claude 账号 2: usage.okShort"')
    }
  )

  it('renders amber/orange dot for low-quota warning state', () => {
    const driver = makeDriver('codex', 'Codex 账号')
    const fiveHour: QuotaWindow = { percent: 85, resetsAt: Date.now() + 3600_000, minutes: 300 }
    useUsage.mockReturnValue(makeSnapshot(driver.id, fiveHour, null))
    quotaLevel.mockReturnValue({ level: 'warn', reason: '5h used 85%' })
    effectiveQuota.mockReturnValue({ fiveHour, sevenDay: null, group: null })

    const dot = extractDot(renderDot(driver))
    expect(dot?.health).toBe('warn')
    expect(dot?.classes).toContain('bg-orange')
  })

  it('renders red dot for exhausted / rate-limited state', () => {
    const driver = makeDriver('gemini', 'Gemini 账号')
    quotaLevel.mockReturnValue({ level: 'danger', reason: 'usage.limited' })
    effectiveQuota.mockReturnValue({ fiveHour: null, sevenDay: null, group: null })

    const dot = extractDot(renderDot(driver))
    expect(dot?.health).toBe('danger')
    expect(dot?.classes).toContain('bg-red')
  })

  it('renders neutral gray dot only when quota data is unknown or loading', () => {
    const driver = makeDriver('kiro', 'Kiro 账号')
    useUsage.mockReturnValue(null)
    quotaLevel.mockReturnValue({ level: 'ok', reason: null })
    effectiveQuota.mockReturnValue({ fiveHour: null, sevenDay: null, group: null })

    const markup = renderDot(driver)
    const dot = extractDot(markup)
    expect(dot?.health).toBe('unknown')
    expect(dot?.classes).toContain('bg-muted-dot')
    expect(dot?.classes).not.toContain('bg-green')
    expect(markup).toContain('aria-label="Kiro 账号: usage.noQuotaShort"')
  })
})
