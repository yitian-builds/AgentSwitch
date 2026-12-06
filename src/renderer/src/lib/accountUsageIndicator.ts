import type { MsgKey, Vars } from '@shared/i18n'
import { resolveKiroCreditsState } from '@shared/kiroCredits'
import { EFFORT_SUFFIX_RE, splitSpec } from '@shared/modelSpec'
import { canUseSubscriptionQuota } from '@shared/providerCapabilities'
import { isProfileRateLimited, isQuotaErrorRateLimitedActive, isQuotaLimitedAt, isQuotaWindowCurrent } from '@shared/rateLimit'
import type { AccountBalance, AccountUsage, BalanceInfo, ProfileState, QuotaGroup, QuotaWindow, UsageTotals } from '@shared/types'

export type QuotaDotHealth = 'ok' | 'warn' | 'danger' | 'unknown'

export interface QuotaDotTone {
  health: QuotaDotHealth
  dotClass: string
  titleClass: string
}

/** Single source of truth mapping account usage health to dot and popover title semantic colors. */
export const QUOTA_DOT_TONE: Record<QuotaDotHealth, QuotaDotTone> = {
  ok: { health: 'ok', dotClass: 'bg-green', titleClass: 'text-ok' },
  warn: { health: 'warn', dotClass: 'bg-orange', titleClass: 'text-warn' },
  danger: { health: 'danger', dotClass: 'bg-red', titleClass: 'text-danger' },
  unknown: { health: 'unknown', dotClass: 'bg-muted-dot', titleClass: 'text-ink-2' }
}

export function resolveQuotaDotTone(level: 'ok' | 'warn' | 'danger', known: boolean): QuotaDotTone {
  if (level === 'danger') return QUOTA_DOT_TONE.danger
  if (level === 'warn') return QUOTA_DOT_TONE.warn
  return known ? QUOTA_DOT_TONE.ok : QUOTA_DOT_TONE.unknown
}

export interface AccountUsageIndicator {
  health: QuotaDotHealth
  tone: QuotaDotTone
  status: string
  subtitle: string | null
  details: string[]
  extraTooltipLines: string[]
  alertLevel: 'ok' | 'warn' | 'danger'
  suggestSwitch: boolean
}

export interface ResolveAccountUsageIndicatorInput {
  account: ProfileState
  usage: AccountUsage | undefined
  model?: string | null
  uiMode?: 'simple' | 'developer'
  quotaWarn?: number
  now?: number
  locale?: string
  t: (key: MsgKey, vars?: Vars) => string
}

const norm = (s: string) => s.toLowerCase().replace(/[-_.()]+/g, ' ').replace(/\s+/g, ' ').trim()
const pad = (x: number) => String(x).padStart(2, '0')

function tokenSum(totals: Pick<UsageTotals, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number {
  return totals.input + totals.output + totals.cacheRead + totals.cacheWrite
}

function hasLocalTotals(totals: UsageTotals | undefined): boolean {
  if (!totals) return false
  return tokenSum(totals) > 0 || totals.runs > 0 || totals.costUsd > 0
}

function fmtTokens(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}k`
  return String(Math.round(v))
}

function fmtCost(v: number): string {
  return v >= 100 ? `$${v.toFixed(0)}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(3)}`
}

function fmtEstimatedCost(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '$0.00'
  if (v < 0.01) return '<$0.01'
  return `$${v.toFixed(2)}`
}

function fmtReset(ts: number, now: number, t: (key: MsgKey, vars?: Vars) => string): string {
  const d = new Date(ts)
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (ts < day.getTime() + 86400_000) return hm
  if (ts < day.getTime() + 2 * 86400_000) return t('time.tomorrow', { time: hm })
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
}

function formatKiroCredits(value: number, locale?: string): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : 0
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(safe)
}

function formatKiroResetDate(ts: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(ts)
}

function balanceValue(raw: string): number {
  const v = Number(raw)
  return Number.isFinite(v) ? v : 0
}

function isBalanceInsufficient(balance: AccountBalance): boolean {
  if (!balance.isAvailable || !balance.balanceInfos.length) return true
  return balance.balanceInfos.every((info) => balanceValue(info.totalBalance) <= 0)
}

function formatBalanceAmount(currency: string, amount: string): string {
  const num = Number(amount)
  const formatted = Number.isFinite(num) ? num.toFixed(2) : amount
  const code = currency.trim().toUpperCase()
  if (code === 'CNY') return `¥${formatted}`
  if (code === 'USD') return `$${formatted}`
  return `${code} ${formatted}`
}

function selectDisplayBalances(infos: BalanceInfo[]): BalanceInfo[] {
  const nonZero = infos.filter((info) => balanceValue(info.totalBalance) > 0)
  if (nonZero.length) return nonZero
  return infos.slice(0, 1)
}

function groupFor(groups: QuotaGroup[] | undefined, model: string | null | undefined): QuotaGroup | null {
  if (!groups?.length) return null
  const base = splitSpec(model).model ?? ''
  const m = norm(EFFORT_SUFFIX_RE.exec(base)?.[1] ?? base)
  if (m) {
    let best: { g: QuotaGroup; len: number } | null = null
    for (const g of groups) {
      for (const name of [g.name, ...g.models]) {
        const c = norm(name)
        if (c && (m === c || m.startsWith(c + ' ') || c.startsWith(m)) && (!best || c.length > best.len)) {
          best = { g, len: c.length }
        }
      }
    }
    if (best) return best.g
    if (/^(claude|gpt)/.test(m)) return groups.find((g) => g.key === '3p') ?? null
  }
  return groups.find((g) => g.key === 'gemini') ?? groups[0]
}

function effectiveQuota(u: AccountUsage | undefined, model: string | null | undefined): {
  fiveHour: QuotaWindow | null
  sevenDay: QuotaWindow | null
  group: QuotaGroup | null
} {
  const q = u?.quota
  if (!q) return { fiveHour: null, sevenDay: null, group: null }
  const g = groupFor(q.groups, model)
  return g ? { fiveHour: g.fiveHour, sevenDay: g.sevenDay, group: g } : { fiveHour: q.fiveHour, sevenDay: q.sevenDay, group: null }
}

function liveWindow(w: QuotaWindow | null | undefined, now: number, fetchedAt?: number): QuotaWindow | null {
  return isQuotaWindowCurrent(w, now, fetchedAt) ? w : null
}

function isEffectiveQuotaLimited(
  u: AccountUsage | undefined,
  windows: ReturnType<typeof effectiveQuota>,
  now: number
): boolean {
  return !!u?.quota && isQuotaLimitedAt({ ...u.quota, ...windows }, now, !!windows.group)
}

function makeResult(
  health: QuotaDotHealth,
  status: string,
  opts?: {
    subtitle?: string | null
    details?: string[]
    extraTooltipLines?: string[]
    alertLevel?: 'ok' | 'warn' | 'danger'
    suggestSwitch?: boolean
    tone?: QuotaDotTone
  }
): AccountUsageIndicator {
  return {
    health,
    tone: opts?.tone ?? QUOTA_DOT_TONE[health],
    status,
    subtitle: opts?.subtitle ?? null,
    details: opts?.details ?? [],
    extraTooltipLines: opts?.extraTooltipLines ?? [],
    alertLevel: opts?.alertLevel ?? 'ok',
    suggestSwitch: opts?.suggestSwitch ?? false
  }
}

function formatLocalCostLines(u: AccountUsage | undefined, t: (key: MsgKey, vars?: Vars) => string): string[] {
  if (!u || (!hasLocalTotals(u.today) && !hasLocalTotals(u.week))) return []
  const todayPart = `${t('usage.localToday')} ${fmtEstimatedCost(u.today.costUsd)}`
  const weekPart = `${t('usage.localWeek')} ${fmtEstimatedCost(u.week.costUsd)}`
  return [`${todayPart} · ${weekPart}`]
}

function formatLocalTokenLines(u: AccountUsage | undefined, t: (key: MsgKey, vars?: Vars) => string): string[] {
  if (!u || (!hasLocalTotals(u.today) && !hasLocalTotals(u.week))) return []
  const todayTokens = fmtTokens(tokenSum(u.today))
  const weekTokens = fmtTokens(tokenSum(u.week))
  const todayCost = u.today.costUsd > 0 ? ` (${fmtCost(u.today.costUsd)})` : ''
  const weekCost = u.week.costUsd > 0 ? ` (${fmtCost(u.week.costUsd)})` : ''
  return [`${t('usage.localToday')} ${todayTokens}${todayCost} · ${t('usage.localWeek')} ${weekTokens}${weekCost}`]
}

function formatKiroLocalRequests(u: AccountUsage | undefined, locale: string | undefined, t: (key: MsgKey, vars?: Vars) => string): string[] {
  if (!u || (!hasLocalTotals(u.today) && !hasLocalTotals(u.week))) return []
  const todayRuns = u.today.runs
  const weekRuns = u.week.runs
  if (todayRuns > 0 || weekRuns > 0) {
    const todayText = `${t('usage.localToday')} ${t(todayRuns === 1 ? 'usage.kiroRequest' : 'usage.kiroRequests', { n: todayRuns.toLocaleString(locale) })}`
    const weekText = `${t('usage.localWeek')} ${t(weekRuns === 1 ? 'usage.kiroRequest' : 'usage.kiroRequests', { n: weekRuns.toLocaleString(locale) })}`
    return [`${todayText} · ${weekText}`]
  }
  return formatLocalTokenLines(u, t)
}

/**
 * Unified single source of truth for composer toolbar usage dot and hover/click popover
 * across all 5 engines (Claude, Codex, Kiro, Gemini, Reasonix), aligned with Usage View.
 */
export function resolveAccountUsageIndicator({
  account,
  usage: u,
  model,
  uiMode = 'developer',
  quotaWarn = 80,
  now = Date.now(),
  locale,
  t
}: ResolveAccountUsageIndicatorInput): AccountUsageIndicator {
  // 1. Account installation / sign-in blockers
  if (account.status === 'uninstalled') {
    return makeResult('danger', t('status.uninstalled'), { suggestSwitch: true })
  }
  if (account.status === 'not_logged_in') {
    return makeResult('danger', t('status.notLoggedIn'), { suggestSwitch: true })
  }

  // 2. Kiro (credits + bonus credits + local requests)
  if (account.kind === 'kiro') {
    const kiroUsage = u?.kiroUsage ?? null
    const localLines = formatKiroLocalRequests(u, locale, t)
    const creditDetails: string[] = []
    const credits = kiroUsage ? resolveKiroCreditsState(kiroUsage) : null
    if (kiroUsage && credits) {
      if (credits.hasBonus) {
        if (kiroUsage.resetAt) {
          creditDetails.push(
            t('usage.kiroBaseRemainingDetail', {
              remaining: formatKiroCredits(credits.baseRemaining, locale),
              limit: formatKiroCredits(credits.baseLimit, locale),
              reset: t('usage.kiroResetsOn', { date: formatKiroResetDate(kiroUsage.resetAt, locale) })
            })
          )
        } else {
          creditDetails.push(
            t('usage.kiroBaseRemainingNoReset', {
              remaining: formatKiroCredits(credits.baseRemaining, locale),
              limit: formatKiroCredits(credits.baseLimit, locale)
            })
          )
        }
        creditDetails.push(
          t('usage.kiroBonusRemainingDetail', {
            remaining: formatKiroCredits(credits.bonusRemaining, locale),
            limit: formatKiroCredits(credits.bonusLimit, locale)
          })
        )
      } else {
        creditDetails.push(
          t('usage.kiroRemainingDetail', {
            remaining: formatKiroCredits(credits.baseRemaining, locale),
            limit: formatKiroCredits(credits.baseLimit, locale),
            pct: Math.round(credits.baseUsedPct)
          })
        )
        if (kiroUsage.resetAt) {
          creditDetails.push(t('usage.kiroResetsOn', { date: formatKiroResetDate(kiroUsage.resetAt, locale) }))
        }
      }
    }

    if (isProfileRateLimited(account, now)) {
      return makeResult('danger', t('usage.limited'), {
        details: [...creditDetails, ...localLines],
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (u?.kiroUsageErrorKind === 'auth_expired') {
      return makeResult('danger', t('usage.authExpiredBadge'), {
        details: [t('usage.kiroAuthRequired'), ...localLines],
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (kiroUsage && credits) {
      const details = [...creditDetails, ...localLines]
      if (credits.health === 'exhausted') {
        return makeResult('danger', t('usage.kiroExhausted'), { details, alertLevel: 'danger', suggestSwitch: true })
      }
      if (credits.mode === 'bonus') {
        if (credits.health === 'warning') {
          return makeResult('warn', t('usage.kiroBonusLow'), { details, alertLevel: 'warn', suggestSwitch: true })
        }
        // Running on bonus credits is healthy, but the title uses the vivid green so it reads
        // differently from the regular "base credits OK" state.
        return makeResult('ok', t('usage.kiroUsingBonus'), {
          details,
          tone: { ...QUOTA_DOT_TONE.ok, titleClass: 'text-green' }
        })
      }
      if (credits.health === 'warning') {
        return makeResult('warn', t('usage.kiroLow'), { details, alertLevel: 'warn', suggestSwitch: true })
      }
      return makeResult('ok', t('usage.okShort'), { details })
    }
    if (u?.kiroUsageErrorKind === 'error') {
      return makeResult('warn', t('usage.kiroFetchFailed'), { details: localLines })
    }
    if (localLines.length > 0) {
      return makeResult('ok', t('usage.kiroLocal'), { details: localLines })
    }
    return makeResult('unknown', t('usage.noQuotaShort'))
  }

  // 3. Gemini API Key (key check + local estimated cost)
  const isGeminiApiKey = account.kind === 'gemini' && !!account.apiKey && !u?.quota && !u?.balance
  if (isGeminiApiKey) {
    const keyCheck = u?.keyCheck ?? null
    const localCostLines = formatLocalCostLines(u, t)
    const fallbackLocalLines = localCostLines.length > 0
      ? localCostLines
      : u
        ? [`${t('usage.localToday')} ${fmtEstimatedCost(u.today.costUsd)} · ${t('usage.localWeek')} ${fmtEstimatedCost(u.week.costUsd)}`]
        : []

    if (isProfileRateLimited(account, now)) {
      return makeResult('danger', t('usage.limited'), {
        details: localCostLines,
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (keyCheck?.status === 'invalid') {
      return makeResult('danger', t('usage.geminiKeyInvalid'), {
        details: [t('usage.geminiKeyInvalidDesc'), ...localCostLines],
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (keyCheck?.status === 'network_error') {
      return makeResult('warn', t('usage.geminiKeyCheckFailed'), {
        details: [...(keyCheck.error ? [keyCheck.error] : []), ...localCostLines]
      })
    }
    if (keyCheck?.status === 'valid') {
      return makeResult('ok', t('usage.geminiKeyValid'), { details: fallbackLocalLines })
    }
    if (keyCheck?.status === 'unsupported') {
      return makeResult(localCostLines.length > 0 ? 'ok' : 'unknown', localCostLines.length > 0 ? t('usage.okShort') : t('usage.noQuotaShort'), {
        details: [t('usage.geminiKeyUnsupported'), ...localCostLines]
      })
    }
    if (localCostLines.length > 0) {
      return makeResult('ok', t('usage.localEstimate'), { details: localCostLines })
    }
    return makeResult('unknown', t('usage.noQuotaShort'))
  }

  // 4. Balance-based accounts (Reasonix / DeepSeek API Key)
  if (!u?.quota && (u?.balance || u?.balanceErrorKind)) {
    const localLines = formatLocalTokenLines(u, t)
    const balance = u.balance ?? null
    const displayBalances = balance ? selectDisplayBalances(balance.balanceInfos) : []
    const balanceAmounts = displayBalances.map((info) => formatBalanceAmount(info.currency, info.totalBalance)).join(' · ')
    const balanceLines = balance ? [`${t('usage.balanceRemaining')} ${balanceAmounts || '—'}`] : []

    if (isProfileRateLimited(account, now)) {
      return makeResult('danger', t('usage.limited'), {
        details: [...balanceLines, ...localLines],
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (u.balanceErrorKind === 'auth_invalid') {
      return makeResult('danger', t('usage.apiKeyInvalid'), {
        details: localLines,
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (balance) {
      const details = [...balanceLines, ...localLines]
      if (isBalanceInsufficient(balance)) {
        return makeResult('danger', t('usage.balanceLowBadge'), {
          details,
          alertLevel: 'danger',
          suggestSwitch: true
        })
      }
      return makeResult('ok', t('usage.okShort'), { details })
    }
    if (u.balanceErrorKind === 'error') {
      return makeResult('warn', u.balanceError || t('usage.geminiKeyCheckFailed'), { details: localLines })
    }
  }

  // 5. Window-quota accounts (Claude, Codex, Gemini OAuth) & general fallback
  const eff = effectiveQuota(u, model ?? account.defaultModel)
  const five = liveWindow(eff.fiveHour, now, u?.quota?.fetchedAt)
  const seven = liveWindow(eff.sevenDay, now, u?.quota?.fetchedAt)
  const formatWindowLine = (which: string, w: QuotaWindow | null) =>
    w
      ? t('usage.remaining', { which, pct: Math.max(0, 100 - Math.round(w.percent)) }) +
        (w.resetsAt ? t('usage.remainingReset', { time: fmtReset(w.resetsAt, now, t) }) : '')
      : null
  const weeklyLine = uiMode === 'simple' && seven
    ? t('mode.quota', { pct: Math.max(0, 100 - Math.round(seven.percent)) }) +
      (seven.resetsAt ? t('usage.remainingReset', { time: fmtReset(seven.resetsAt, now, t) }) : '')
    : formatWindowLine('7d', seven)
  const windowDetails = [formatWindowLine(uiMode === 'simple' ? t('mode.quotaFiveHours') : '5h', five), weeklyLine].filter(Boolean) as string[]
  const extraTooltipLines = uiMode === 'simple' && seven ? ([formatWindowLine('7d', seven)].filter(Boolean) as string[]) : []
  const subtitle = eff.group ? t('usage.group', { name: eff.group.name }) : null
  const localLines = formatLocalTokenLines(u, t)

  if (u?.quotaErrorKind === 'auth_expired') {
    return makeResult('danger', t('usage.authExpiredBadge'), {
      subtitle,
      details: [t('usage.authExpiredMsg'), ...windowDetails],
      extraTooltipLines,
      alertLevel: 'danger',
      suggestSwitch: true
    })
  }

  const limited = isProfileRateLimited(account, now) || isQuotaErrorRateLimitedActive(u, now) || isEffectiveQuotaLimited(u, eff, now)
  if (limited) {
    return makeResult('danger', t('usage.limited'), {
      subtitle,
      details: windowDetails.length > 0 ? windowDetails : localLines,
      extraTooltipLines,
      alertLevel: 'danger',
      suggestSwitch: true
    })
  }

  if (five || seven) {
    const max = Math.max(five?.percent ?? 0, seven?.percent ?? 0)
    const which = (seven?.percent ?? 0) >= (five?.percent ?? 0) ? '7d' : '5h'
    if (max >= 95) {
      return makeResult('danger', t('usage.used', { which, pct: Math.round(max) }), {
        subtitle,
        details: windowDetails,
        extraTooltipLines,
        alertLevel: 'danger',
        suggestSwitch: true
      })
    }
    if (max >= quotaWarn) {
      return makeResult('warn', t('usage.used', { which, pct: Math.round(max) }), {
        subtitle,
        details: windowDetails,
        extraTooltipLines,
        alertLevel: 'warn',
        suggestSwitch: true
      })
    }
    return makeResult('ok', t('usage.okShort'), {
      subtitle,
      details: windowDetails,
      extraTooltipLines
    })
  }

  if (u?.quotaErrorKind === 'error') {
    return makeResult('warn', u.quotaError || t('usage.geminiKeyCheckFailed'), {
      details: localLines
    })
  }

  // Non-subscription / API-key / Reasonix fallback when local usage stats exist
  if (!canUseSubscriptionQuota(account.kind, !!account.apiKey) && localLines.length > 0) {
    return makeResult('ok', t('usage.okShort'), { details: localLines })
  }

  return makeResult('unknown', t('usage.noQuotaShort'))
}
