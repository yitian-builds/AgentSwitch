import { execFile } from 'node:child_process'
import type { KiroUsageErrorKind, KiroUsageSnapshot } from '@shared/types'
import { startAcpProcess, type AcpProcess } from './acp/acpProcess'
import { JsonRpcError } from './acp/jsonrpc'
import { buildKiroAcpArgs, kiroRedactor, withKiroProfileLock } from './kiro'

/** Official Kiro console refreshes credits roughly every 5 minutes. */
export const KIRO_USAGE_CACHE_TTL_MS = 5 * 60_000
export const KIRO_USAGE_TIMEOUT_MS = 10_000

/**
 * Legacy V2 fallback command.
 * NEVER invoke `kiro-cli chat --no-interactive "/usage"` without `--v2`:
 * in V3 that sends "/usage" as a normal prompt, burns credits, and pollutes ~/.kiro/sessions/.
 */
export const KIRO_V2_USAGE_ARGS = ['chat', '--v2', '--no-interactive', '/usage'] as const

const PLAN_ALIASES: Record<string, string> = {
  free: 'Free',
  pro: 'Pro',
  'pro+': 'Pro+',
  pro_plus: 'Pro+',
  'pro plus': 'Pro+',
  pro_max: 'Pro Max',
  'pro max': 'Pro Max',
  promax: 'Pro Max',
  power: 'Power',
  enterprise: 'Enterprise',
  team: 'Team'
}

const AUTH_ERROR_RE = /authentication required|not logged in|not signed in|unauthenticated|unauthorized|token expired|invalid[_ -]?token|session expired|\b401\b/i
const V3_UNSUPPORTED_RE = /unexpected argument ['"]?--agent-engine|unknown (?:flag|option) ['"]?--agent-engine|unrecognized option ['"]?--agent-engine|found argument ['"]?--agent-engine['"]? which wasn't expected/i

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' ? v.trim() || null : null)

const finiteNonNeg = (...values: unknown[]): number | null => {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
    if (typeof v === 'string' && v.trim()) {
      const parsed = Number(v.replace(/,/g, '').trim())
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

const roundCredits = (v: number): number => {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.round((v + Number.EPSILON) * 100) / 100
}

const clampPercent = (v: number): number => {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.min(100, Math.round((v + Number.EPSILON) * 100) / 100)
}

export function normalizeKiroPlanName(raw: unknown): string | null {
  const text = nonEmpty(raw)
  if (!text) return null
  const stripped = text.replace(/^kiro[\s_-]+/i, '').trim()
  if (!stripped) return null
  const key = stripped.toLowerCase().replace(/\s+/g, ' ')
  if (PLAN_ALIASES[key]) return PLAN_ALIASES[key]
  const underscore = key.replace(/[\s-]+/g, '_')
  if (PLAN_ALIASES[underscore]) return PLAN_ALIASES[underscore]
  return stripped
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

export function parseKiroResetDate(raw: unknown, now = Date.now()): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  const text = nonEmpty(raw)
  if (!text) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text)
    if (!Number.isFinite(num) || num <= 0) return null
    return num < 1e12 ? Math.round(num * 1000) : Math.round(num)
  }
  // Pure ISO date YYYY-MM-DD: construct local midnight so timezone offsets never shift the calendar day.
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (ymd) {
    const year = Number(ymd[1])
    const month = Number(ymd[2])
    const day = Number(ymd[3])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const ts = new Date(year, month - 1, day).getTime()
      if (Number.isFinite(ts)) return ts
    }
  }
  // MM/DD (common in V2 CLI "resets on 01/01"): resolve to current year or next year if already passed.
  const md = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(text)
  if (md) {
    const month = Number(md[1])
    const day = Number(md[2])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      if (md[3]) {
        const yr = md[3].length === 2 ? 2000 + Number(md[3]) : Number(md[3])
        const ts = new Date(yr, month - 1, day).getTime()
        return Number.isFinite(ts) ? ts : null
      }
      const ref = new Date(now)
      const startOfToday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime()
      let candidate = new Date(ref.getFullYear(), month - 1, day).getTime()
      if (candidate < startOfToday) candidate = new Date(ref.getFullYear() + 1, month - 1, day).getTime()
      return Number.isFinite(candidate) ? candidate : null
    }
  }
  // Month name + day without year, e.g. "Jan 1" or "January 1"
  const monthDay = /^([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?$/.exec(text)
  if (monthDay) {
    const ref = new Date(now)
    const year = monthDay[3] ? Number(monthDay[3]) : ref.getFullYear()
    const parsed = Date.parse(`${monthDay[1]} ${monthDay[2]}, ${year}`)
    if (Number.isFinite(parsed)) {
      if (!monthDay[3]) {
        const startOfToday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime()
        if (parsed < startOfToday) {
          const nextYear = Date.parse(`${monthDay[1]} ${monthDay[2]}, ${year + 1}`)
          return Number.isFinite(nextYear) ? nextYear : parsed
        }
      }
      return parsed
    }
  }
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

export type KiroAcpParseResult =
  | { ok: true; snapshot: KiroUsageSnapshot }
  | { ok: false; kind: KiroUsageErrorKind; message: string }

/**
 * Normalizes the response payload of `_kiro/account/getUsage`.
 * Verified against local `kiro-cli 3.8.0`:
 * `{ success: true, message: "...", data: { planName, billingCycleReset, usageBreakdowns: [...], bonusCredits: [...] } }`.
 */
export function parseKiroAcpUsage(raw: unknown, now = Date.now()): KiroAcpParseResult {
  const root = record(raw)
  if (!root) return { ok: false, kind: 'error', message: 'Empty Kiro usage response' }
  if (root.success === false) {
    const msg = nonEmpty(root.message) ?? nonEmpty(root.error) ?? 'Failed to fetch Kiro usage'
    return { ok: false, kind: AUTH_ERROR_RE.test(msg) ? 'auth_expired' : 'error', message: msg }
  }
  const data = record(root.data) ?? root
  const breakdowns = Array.isArray(data.usageBreakdowns)
    ? data.usageBreakdowns.map(record).filter((x): x is Record<string, unknown> => !!x)
    : []
  const creditBreakdown =
    breakdowns.find((b) => nonEmpty(b.resourceType)?.toUpperCase() === 'CREDIT') ??
    breakdowns.find((b) => nonEmpty(b.displayName)?.toLowerCase().includes('credit')) ??
    breakdowns[0] ??
    null

  const limitRaw = finiteNonNeg(
    creditBreakdown?.limit,
    creditBreakdown?.limitCredits,
    creditBreakdown?.total,
    data.limitCredits,
    data.limit,
    data.monthlyLimit
  )
  const usedRaw = finiteNonNeg(
    creditBreakdown?.used,
    creditBreakdown?.usedCredits,
    data.usedCredits,
    data.used
  )
  const remainingRaw = finiteNonNeg(
    creditBreakdown?.remaining,
    creditBreakdown?.remainingCredits,
    data.remainingCredits,
    data.remaining
  )

  if (limitRaw === null && usedRaw === null && remainingRaw === null && !nonEmpty(data.planName)) {
    return { ok: false, kind: 'error', message: 'Unrecognized Kiro usage payload' }
  }

  const limitCredits = roundCredits(limitRaw ?? ((usedRaw ?? 0) + (remainingRaw ?? 0)))
  const usedCredits = roundCredits(
    usedRaw !== null ? usedRaw : remainingRaw !== null ? Math.max(0, limitCredits - remainingRaw) : 0
  )
  const remainingCredits = roundCredits(
    remainingRaw !== null ? remainingRaw : Math.max(0, limitCredits - usedCredits)
  )

  const reportedPct = finiteNonNeg(creditBreakdown?.percentage, data.usedPercent, data.percentage)
  const computedPct = limitCredits > 0 ? (usedCredits / limitCredits) * 100 : (reportedPct ?? 0)
  const usedPercent = clampPercent(limitCredits > 0 ? computedPct : (reportedPct ?? 0))

  // Bonus credits: array of `{ name, used, total, daysUntilExpiry }` (verified on kiro-cli 3.8.0) or object/flat fields.
  let bonusUsed: number | null = null
  let bonusLimit: number | null = null
  let bonusLabel: string | null = null
  if (Array.isArray(data.bonusCredits) && data.bonusCredits.length > 0) {
    let sumUsed = 0
    let sumLimit = 0
    const names: string[] = []
    for (const item of data.bonusCredits) {
      const entry = record(item)
      if (!entry) continue
      const total = finiteNonNeg(entry.total, entry.limit, entry.limitCredits)
      const used = finiteNonNeg(entry.used, entry.usedCredits) ?? 0
      const remaining = finiteNonNeg(entry.remaining, entry.remainingCredits)
      const entryLimit = total ?? (remaining !== null ? used + remaining : 0)
      if (entryLimit > 0 || used > 0) {
        sumLimit += entryLimit
        sumUsed += used
        const name = nonEmpty(entry.name) ?? nonEmpty(entry.displayName)
        if (name) names.push(name)
      }
    }
    if (sumLimit > 0 || sumUsed > 0) {
      bonusUsed = roundCredits(sumUsed)
      bonusLimit = roundCredits(sumLimit)
      if (names.length === 1) bonusLabel = names[0]
    }
  } else {
    const bLimit = finiteNonNeg(data.bonusLimit, record(data.bonusCredits)?.total, record(data.bonusCredits)?.limit)
    const bUsed = finiteNonNeg(data.bonusUsed, record(data.bonusCredits)?.used)
    if (bLimit !== null && bLimit > 0) {
      bonusLimit = roundCredits(bLimit)
      bonusUsed = roundCredits(bUsed ?? 0)
    }
  }

  const overageRaw = finiteNonNeg(creditBreakdown?.currentOverages, data.overageCredits, data.currentOverages)
  const overageCredits = overageRaw !== null && overageRaw > 0 ? roundCredits(overageRaw) : null

  const resetAt = parseKiroResetDate(
    data.billingCycleReset ?? data.resetAt ?? data.resetsAt ?? data.nextResetDate ?? creditBreakdown?.resetAt,
    now
  )

  return {
    ok: true,
    snapshot: {
      planName: normalizeKiroPlanName(data.planName ?? data.plan ?? data.tier),
      usedCredits,
      limitCredits,
      remainingCredits,
      usedPercent,
      bonusUsed,
      bonusLimit,
      ...(bonusLabel ? { bonusLabel } : {}),
      ...(overageCredits !== null ? { overageCredits } : {}),
      resetAt,
      fetchedAt: now,
      source: 'acp_v3'
    }
  }
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
}

/**
 * Parses output of legacy `kiro-cli chat --v2 --no-interactive "/usage"`.
 */
export function parseKiroV2UsageOutput(stdout: string, now = Date.now()): KiroUsageSnapshot | null {
  const clean = stripAnsi(stdout).trim()
  if (!clean || AUTH_ERROR_RE.test(clean)) return null

  const covered = /([\d,]+(?:\.\d+)?)\s+of\s+([\d,]+(?:\.\d+)?)\s+covered/i.exec(clean)
    ?? /([\d,]+(?:\.\d+)?)\s*\/\s*([\d,]+(?:\.\d+)?)\s*credits?/i.exec(clean)
  if (!covered) return null

  const usedCredits = roundCredits(Number(covered[1].replace(/,/g, '')))
  const limitCredits = roundCredits(Number(covered[2].replace(/,/g, '')))
  if (!Number.isFinite(usedCredits) || !Number.isFinite(limitCredits)) return null

  const remainingCredits = roundCredits(Math.max(0, limitCredits - usedCredits))
  const usedPercent = clampPercent(limitCredits > 0 ? (usedCredits / limitCredits) * 100 : 0)

  const planMatch = /(?:^|\n|\|)\s*(?:plan\s*[:|-]\s*)?(kiro\s+(?:pro\s+max|pro\+|pro|free|power|enterprise|team))(?=$|[\s|()])/i.exec(clean)
    ?? /plan\s*[:|-]\s*([A-Za-z0-9+ ]+?)(?:\s*(?:\||\(|\n|$))/i.exec(clean)
  const planName = normalizeKiroPlanName(planMatch?.[1])

  const resetMatch = /resets?\s+on\s+(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|[A-Za-z]{3,9}\s+\d{1,2}(?:,?\s*\d{4})?)/i.exec(clean)
  const resetAt = resetMatch ? parseKiroResetDate(resetMatch[1], now) : null

  let bonusUsed: number | null = null
  let bonusLimit: number | null = null
  const bonusPair = /(?:bonus|trial)\s+credits?[^\n]*?([\d,]+(?:\.\d+)?)\s*(?:of|\/)\s*([\d,]+(?:\.\d+)?)/i.exec(clean)
  if (bonusPair) {
    bonusUsed = roundCredits(Number(bonusPair[1].replace(/,/g, '')))
    bonusLimit = roundCredits(Number(bonusPair[2].replace(/,/g, '')))
  } else {
    const bonusRemaining = /(?:bonus|trial)\s+credits?[^\n]*?([\d,]+(?:\.\d+)?)\s*(?:remaining|left|available)/i.exec(clean)
    if (bonusRemaining) {
      bonusUsed = 0
      bonusLimit = roundCredits(Number(bonusRemaining[1].replace(/,/g, '')))
    }
  }

  return {
    planName,
    usedCredits,
    limitCredits,
    remainingCredits,
    usedPercent,
    bonusUsed,
    bonusLimit,
    resetAt,
    fetchedAt: now,
    source: 'cli_v2'
  }
}

export function isKiroUsageCacheFresh(
  cached: KiroUsageSnapshot | null | undefined,
  now = Date.now(),
  ttlMs = KIRO_USAGE_CACHE_TTL_MS
): boolean {
  return !!cached && Number.isFinite(cached.fetchedAt) && now - cached.fetchedAt < ttlMs
}

export function isKiroAuthError(error: unknown): boolean {
  if (error instanceof JsonRpcError) {
    if (error.code === -32000 && AUTH_ERROR_RE.test(error.message)) return true
    if (AUTH_ERROR_RE.test(error.message)) return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return AUTH_ERROR_RE.test(msg)
}

export function shouldFallbackToKiroV2(error: unknown): boolean {
  if (isKiroAuthError(error)) return false
  if (error instanceof JsonRpcError) {
    return error.code === -32601 || /method not found/i.test(error.message)
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /method not found/i.test(msg) || V3_UNSUPPORTED_RE.test(msg)
}

export type KiroUsageFetchResult =
  | { status: 'ok'; snapshot: KiroUsageSnapshot }
  | { status: 'auth_expired'; message: string }
  | { status: 'error'; message: string }

export interface KiroUsageRpcClient {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>
}

export interface KiroUsageLease {
  rpc: KiroUsageRpcClient
  release: () => void
}

export interface FetchKiroUsageOptions {
  bin: string
  env: NodeJS.ProcessEnv
  cwd: string
  version: string
  signal?: AbortSignal
  timeoutMs?: number
  now?: () => number
  /** Reuse an already-running healthy V3 ACP connection if available. */
  borrowConnection?: () => KiroUsageLease | null
  /** Override short-lived V3 ACP startup (for testing). */
  spawnAcp?: (args: string[], signal: AbortSignal) => Promise<Pick<AcpProcess, 'rpc' | 'terminate'>>
  /** Override legacy V2 CLI execution (for testing). */
  runV2Cli?: (bin: string, args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{ ok: boolean; stdout: string; stderr: string }>
}

function defaultRunV2Cli(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      [...args],
      { env, timeout: KIRO_USAGE_TIMEOUT_MS, maxBuffer: 256 * 1024, signal },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: stdout ?? '', stderr: stderr ?? (error?.message ?? '') })
      }
    )
    child.stdin?.end()
  })
}

export function fetchKiroUsage(opts: FetchKiroUsageOptions): Promise<KiroUsageFetchResult> {
  return withKiroProfileLock(opts.env, async (): Promise<KiroUsageFetchResult> => {
    if (opts.signal?.aborted) return { status: 'error', message: 'Cancelled' }
    const now = opts.now ?? Date.now
    const timeoutMs = opts.timeoutMs ?? KIRO_USAGE_TIMEOUT_MS
    const redact = kiroRedactor(opts.env.KIRO_API_KEY)
    const cleanMsg = (e: unknown): string => redact(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, 220)

    const queryViaAcp = async (): Promise<unknown> => {
      const borrowed = opts.borrowConnection?.()
      if (borrowed) {
        try {
          return await borrowed.rpc.request('_kiro/account/getUsage', {}, timeoutMs)
        } finally {
          borrowed.release()
        }
      }

      const controller = new AbortController()
      const onParentAbort = () => controller.abort(opts.signal?.reason)
      opts.signal?.addEventListener('abort', onParentAbort, { once: true })
      const timer = setTimeout(() => controller.abort(new Error('Kiro usage request timed out')), timeoutMs)
      timer.unref?.()

      let proc: Pick<AcpProcess, 'rpc' | 'terminate'> | null = null
      try {
        const args = buildKiroAcpArgs('v3')
        proc = opts.spawnAcp
          ? await opts.spawnAcp(args, controller.signal)
          : await startAcpProcess({
              bin: opts.bin,
              args,
              env: opts.env,
              cwd: opts.cwd,
              version: opts.version,
              signal: controller.signal,
              redact,
              onLog: () => {}
            })
        return await proc.rpc.request('_kiro/account/getUsage', {}, timeoutMs)
      } finally {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onParentAbort)
        proc?.terminate()
      }
    }

    try {
      const raw = await queryViaAcp()
      const parsed = parseKiroAcpUsage(raw, now())
      if (parsed.ok) return { status: 'ok', snapshot: parsed.snapshot }
      return { status: parsed.kind, message: redact(parsed.message) }
    } catch (error) {
      if (opts.signal?.aborted) return { status: 'error', message: 'Cancelled' }
      if (isKiroAuthError(error)) {
        return { status: 'auth_expired', message: cleanMsg(error) }
      }
      if (!shouldFallbackToKiroV2(error)) {
        return { status: 'error', message: cleanMsg(error) }
      }
    }

    // Confirmed legacy CLI without V3 ACP `_kiro/account/getUsage`: fall back to explicit `--v2` command only.
    try {
      const runV2 = opts.runV2Cli ?? defaultRunV2Cli
      const res = await runV2(opts.bin, KIRO_V2_USAGE_ARGS, opts.env, opts.signal)
      const combined = `${res.stdout}\n${res.stderr}`
      if (AUTH_ERROR_RE.test(stripAnsi(combined))) {
        return { status: 'auth_expired', message: 'Not logged in' }
      }
      const snapshot = parseKiroV2UsageOutput(res.stdout, now())
      if (snapshot) return { status: 'ok', snapshot }
      return { status: 'error', message: cleanMsg(res.stderr || 'Unable to parse Kiro V2 usage output') }
    } catch (error) {
      return { status: 'error', message: cleanMsg(error) }
    }
  })
}
