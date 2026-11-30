import type { GeminiKeyCheck } from '@shared/types'

export const GEMINI_OFFICIAL_HOST = 'generativelanguage.googleapis.com'
export const GEMINI_OFFICIAL_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1'
export const GEMINI_KEY_CHECK_TIMEOUT_MS = 8_000

export interface ResolvedGeminiKeyEndpoints {
  urls: string[]
  isOfficial: boolean
}

export type GeminiKeyCheckFetch = (
  input: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'error' }
) => Promise<{ status: number; text(): Promise<string> }>

/**
 * Resolves the zero-token models-list endpoint(s) from a Gemini account's optional baseUrl.
 * Official `generativelanguage.googleapis.com` URLs always normalize to
 * `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1`.
 * Third-party relays probe `<base>/v1beta/models?pageSize=1` and fall back to `<base>/models`
 * so unsupported 404/405 gateways can degrade gracefully.
 */
export function resolveGeminiKeyCheckEndpoints(baseUrl?: string | null): ResolvedGeminiKeyEndpoints | null {
  const raw = (baseUrl ?? '').trim()
  if (!raw) return { urls: [GEMINI_OFFICIAL_MODELS_URL], isOfficial: true }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname.toLowerCase() === GEMINI_OFFICIAL_HOST) {
    return { urls: [GEMINI_OFFICIAL_MODELS_URL], isOfficial: true }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (/\/(?:v1beta|v1)\/models$/i.test(cleanPath) || /\/models$/i.test(cleanPath)) {
    return { urls: [`${parsed.origin}${cleanPath}?pageSize=1`], isOfficial: false }
  }
  const urls: string[] = []
  const pushUnique = (u: string): void => {
    if (!urls.includes(u)) urls.push(u)
  }
  if (/\/(?:v1beta|v1)$/i.test(cleanPath)) {
    pushUnique(`${parsed.origin}${cleanPath}/models?pageSize=1`)
    const rootPath = cleanPath.replace(/\/(?:v1beta|v1)$/i, '')
    pushUnique(`${parsed.origin}${rootPath}/models`)
  } else {
    pushUnique(`${parsed.origin}${cleanPath}/v1beta/models?pageSize=1`)
    pushUnique(`${parsed.origin}${cleanPath}/models`)
  }
  return { urls, isOfficial: false }
}

/** Scrubs Gemini API keys (`AIza...`, query `?key=`, header values, exact key) from error text. */
export function redactGeminiApiKey(text: string, apiKey?: string): string {
  const key = apiKey?.trim() ?? ''
  let out = text
  if (key) out = out.replaceAll(key, '[redacted]')
  return out
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]')
    .replace(/(x-goog-api-key\s*:\s*)\S+/gi, '$1[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

const GEMINI_INVALID_KEY_RE = /API_KEY_INVALID|API key not valid|invalid[_ ]api[_ ]key|invalid x-goog-api-key|api key expired/i

function isBadKey400(body: string, isOfficial: boolean): boolean {
  if (GEMINI_INVALID_KEY_RE.test(body)) return true
  try {
    const parsed = JSON.parse(body) as { error?: { status?: string; message?: string; details?: Array<{ reason?: string }> } }
    const err = parsed?.error
    if (err?.details?.some((d) => typeof d?.reason === 'string' && /API_KEY/i.test(d.reason))) return true
    if (typeof err?.message === 'string' && GEMINI_INVALID_KEY_RE.test(err.message)) return true
    if (isOfficial && err?.status === 'INVALID_ARGUMENT') return true
  } catch {
    /* non-JSON body */
  }
  return isOfficial
}

/**
 * Performs a zero-token Gemini API key connectivity check via `GET .../v1beta/models?pageSize=1`
 * using the `x-goog-api-key` header (never URL query params).
 * Returns `null` only if the caller's abort signal fired or the API key is empty.
 */
export async function checkGeminiApiKey(opts: {
  apiKey: string
  baseUrl?: string | null
  fetchFn: GeminiKeyCheckFetch
  timeoutMs?: number
  signal?: AbortSignal
  now?: number
}): Promise<GeminiKeyCheck | null> {
  const key = opts.apiKey.trim()
  if (!key) return null
  const checkedAt = opts.now ?? Date.now()
  const resolved = resolveGeminiKeyCheckEndpoints(opts.baseUrl)
  if (!resolved) {
    return { status: 'unsupported', checkedAt, isOfficial: false, error: null }
  }

  const timeoutMs = opts.timeoutMs ?? GEMINI_KEY_CHECK_TIMEOUT_MS

  for (let i = 0; i < resolved.urls.length; i++) {
    const url = resolved.urls[i]
    const hasFallback = i + 1 < resolved.urls.length
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal

    let status = 0
    let body = ''
    try {
      const res = await opts.fetchFn(url, {
        method: 'GET',
        headers: {
          'x-goog-api-key': key,
          Accept: 'application/json'
        },
        signal,
        redirect: 'error'
      })
      status = res.status
      body = await res.text()
    } catch (err) {
      if (opts.signal?.aborted) return null
      const isTimeout =
        timeoutSignal.aborted || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
      const rawMsg = isTimeout ? 'Key check timed out' : err instanceof Error ? err.message : String(err)
      return {
        status: 'network_error',
        checkedAt,
        isOfficial: resolved.isOfficial,
        error: redactGeminiApiKey(rawMsg || 'Key check failed', key)
      }
    }

    if (status >= 200 && status < 300) {
      return { status: 'valid', checkedAt, isOfficial: resolved.isOfficial, lastValidAt: checkedAt, error: null }
    }
    if (status === 401 || status === 403) {
      return { status: 'invalid', checkedAt, isOfficial: resolved.isOfficial, lastValidAt: null, error: null }
    }
    if (status === 400 && isBadKey400(body, resolved.isOfficial)) {
      return { status: 'invalid', checkedAt, isOfficial: resolved.isOfficial, lastValidAt: null, error: null }
    }
    if (!resolved.isOfficial && (status === 404 || status === 405)) {
      if (hasFallback) continue
      return { status: 'unsupported', checkedAt, isOfficial: false, lastValidAt: null, error: null }
    }
    return {
      status: 'network_error',
      checkedAt,
      isOfficial: resolved.isOfficial,
      error: `HTTP ${status}`
    }
  }

  return { status: 'unsupported', checkedAt, isOfficial: false, lastValidAt: null, error: null }
}
