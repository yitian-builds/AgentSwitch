import type { AccountBalance, BalanceInfo } from '@shared/types'

export const DEEPSEEK_OFFICIAL_HOST = 'api.deepseek.com'
export const DEEPSEEK_OFFICIAL_BALANCE_URL = 'https://api.deepseek.com/user/balance'
export const DEEPSEEK_BALANCE_TIMEOUT_MS = 8_000

export interface ResolvedBalanceEndpoint {
  url: string
  isOfficial: boolean
}

export type DeepSeekBalanceFetch = (
  input: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'error' }
) => Promise<{ status: number; text(): Promise<string> }>

export type DeepSeekBalanceResult =
  | { status: 'ok'; balance: AccountBalance }
  | { status: 'unsupported' }
  | { status: 'auth_invalid'; message: string }
  | { status: 'error'; message: string }

/**
 * Resolves the `/user/balance` endpoint from an account's configured baseUrl.
 * Official `api.deepseek.com` URLs (including `/v1`, `/anthropic`, etc.) always normalize to
 * `https://api.deepseek.com/user/balance`. Third-party relays derive `<base>/user/balance` and
 * are flagged as `isOfficial: false` so 404/405/unexpected JSON can degrade silently.
 */
export function resolveDeepSeekBalanceUrl(baseUrl?: string | null): ResolvedBalanceEndpoint | null {
  const raw = (baseUrl ?? '').trim()
  if (!raw) return { url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname.toLowerCase() === DEEPSEEK_OFFICIAL_HOST) {
    return { url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (/\/user\/balance$/i.test(cleanPath)) {
    return { url: `${parsed.origin}${cleanPath}`, isOfficial: false }
  }
  const stripped = cleanPath.replace(/\/(?:anthropic|v1)$/i, '')
  return { url: `${parsed.origin}${stripped}/user/balance`, isOfficial: false }
}

function parseNumericBalance(value: unknown, fallback?: string): string | null {
  if (value === undefined || value === null) return fallback ?? null
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return fallback ?? null
    return Number.isFinite(Number(trimmed)) ? trimmed : null
  }
  return null
}

/**
 * Parses the official DeepSeek `/user/balance` JSON payload into a normalized `AccountBalance`.
 * Returns `null` if the payload does not match the expected schema.
 */
export function parseDeepSeekBalanceResponse(raw: unknown, fetchedAt = Date.now()): AccountBalance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.is_available !== 'boolean' || !Array.isArray(obj.balance_infos)) return null
  const balanceInfos: BalanceInfo[] = []
  for (const entry of obj.balance_infos) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const row = entry as Record<string, unknown>
    const currency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : ''
    const totalBalance = parseNumericBalance(row.total_balance)
    const grantedBalance = parseNumericBalance(row.granted_balance, '0.00')
    const toppedUpBalance = parseNumericBalance(row.topped_up_balance, '0.00')
    if (!currency || totalBalance === null || grantedBalance === null || toppedUpBalance === null) return null
    balanceInfos.push({ currency, totalBalance, grantedBalance, toppedUpBalance })
  }
  return {
    isAvailable: obj.is_available,
    balanceInfos,
    fetchedAt
  }
}

/** Scrubs API keys and `sk-*` tokens before any error message can reach logs or UI. */
export function redactApiKey(text: string, apiKey?: string): string {
  const key = apiKey?.trim() ?? ''
  let out = text
  if (key) out = out.replaceAll(key, '[redacted]')
  return out
    .replace(/\bsk-[a-z0-9_-]+/gi, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

export async function fetchDeepSeekBalance(opts: {
  apiKey: string
  baseUrl?: string | null
  fetchFn: DeepSeekBalanceFetch
  timeoutMs?: number
  signal?: AbortSignal
  now?: number
}): Promise<DeepSeekBalanceResult | null> {
  const key = opts.apiKey.trim()
  if (!key) return null
  const resolved = resolveDeepSeekBalanceUrl(opts.baseUrl)
  if (!resolved) return { status: 'unsupported' }

  const timeoutMs = opts.timeoutMs ?? DEEPSEEK_BALANCE_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal

  let status = 0
  let text = ''
  try {
    const res = await opts.fetchFn(resolved.url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json'
      },
      signal,
      redirect: 'error'
    })
    status = res.status
    text = await res.text()
  } catch (err) {
    if (opts.signal?.aborted) return null
    const isTimeout = timeoutSignal.aborted || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
    const rawMsg = isTimeout ? 'Balance request timed out' : err instanceof Error ? err.message : String(err)
    return { status: 'error', message: redactApiKey(rawMsg || 'Balance request failed', key) }
  }

  if (status === 401 || status === 403) {
    return { status: 'auth_invalid', message: `HTTP ${status}` }
  }
  if (!resolved.isOfficial && (status === 404 || status === 405)) {
    return { status: 'unsupported' }
  }
  if (status < 200 || status >= 300) {
    return { status: 'error', message: `HTTP ${status}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return resolved.isOfficial ? { status: 'error', message: 'Unexpected balance response' } : { status: 'unsupported' }
  }

  const balance = parseDeepSeekBalanceResponse(parsed, opts.now ?? Date.now())
  if (!balance) {
    return resolved.isOfficial ? { status: 'error', message: 'Unexpected balance response' } : { status: 'unsupported' }
  }
  return { status: 'ok', balance }
}
