import { describe, expect, it, vi } from 'vitest'
import {
  GEMINI_OFFICIAL_MODELS_URL,
  checkGeminiApiKey,
  redactGeminiApiKey,
  resolveGeminiKeyCheckEndpoints,
  type GeminiKeyCheckFetch
} from './geminiKeyCheck'

describe('resolveGeminiKeyCheckEndpoints', () => {
  it('normalizes empty and official generativelanguage.googleapis.com URLs to v1beta/models?pageSize=1', () => {
    expect(resolveGeminiKeyCheckEndpoints(undefined)).toEqual({ urls: [GEMINI_OFFICIAL_MODELS_URL], isOfficial: true })
    expect(resolveGeminiKeyCheckEndpoints('')).toEqual({ urls: [GEMINI_OFFICIAL_MODELS_URL], isOfficial: true })
    expect(resolveGeminiKeyCheckEndpoints('https://generativelanguage.googleapis.com')).toEqual({
      urls: [GEMINI_OFFICIAL_MODELS_URL],
      isOfficial: true
    })
    expect(resolveGeminiKeyCheckEndpoints('https://generativelanguage.googleapis.com/v1beta/')).toEqual({
      urls: [GEMINI_OFFICIAL_MODELS_URL],
      isOfficial: true
    })
  })

  it('derives v1beta/models and /models fallback for third-party relays', () => {
    expect(resolveGeminiKeyCheckEndpoints('https://relay.example.com')).toEqual({
      urls: ['https://relay.example.com/v1beta/models?pageSize=1', 'https://relay.example.com/models'],
      isOfficial: false
    })
    expect(resolveGeminiKeyCheckEndpoints('https://relay.example.com/gemini/v1beta/')).toEqual({
      urls: ['https://relay.example.com/gemini/v1beta/models?pageSize=1', 'https://relay.example.com/gemini/models'],
      isOfficial: false
    })
  })

  it('returns null for invalid or non-HTTP URLs', () => {
    expect(resolveGeminiKeyCheckEndpoints('not-a-url')).toBeNull()
    expect(resolveGeminiKeyCheckEndpoints('ftp://relay.example.com')).toBeNull()
  })
})

describe('checkGeminiApiKey', () => {
  const now = 1_800_000_000_000
  const secretKey = 'AIzaSyDemoSecretKeyForUnitTest12345'

  it('returns valid on 200 OK and sends x-goog-api-key header without putting the key in the URL', async () => {
    const fetchOk = vi.fn<GeminiKeyCheckFetch>(async () => ({
      status: 200,
      text: async () => JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] })
    }))

    const res = await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetchOk, now })
    expect(res).toEqual({
      status: 'valid',
      checkedAt: now,
      isOfficial: true,
      lastValidAt: now,
      error: null
    })
    expect(fetchOk).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchOk.mock.calls[0]
    expect(calledUrl).toBe(GEMINI_OFFICIAL_MODELS_URL)
    expect(calledUrl).not.toContain(secretKey)
    expect(calledUrl).not.toMatch(/[?&]key=/i)
    expect(calledInit.method).toBe('GET')
    expect(calledInit.headers['x-goog-api-key']).toBe(secretKey)
    expect(calledInit.redirect).toBe('error')
  })

  it('classifies 400 API_KEY_INVALID, 401, and 403 as invalid', async () => {
    const fetch400 = vi.fn<GeminiKeyCheckFetch>(async () => ({
      status: 400,
      text: async () => JSON.stringify({
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [{ reason: 'API_KEY_INVALID' }]
        }
      })
    }))
    expect(await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetch400, now })).toEqual({
      status: 'invalid',
      checkedAt: now,
      isOfficial: true,
      lastValidAt: null,
      error: null
    })

    for (const status of [401, 403]) {
      const fetchAuth = vi.fn<GeminiKeyCheckFetch>(async () => ({ status, text: async () => '' }))
      expect(await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetchAuth, now })).toEqual({
        status: 'invalid',
        checkedAt: now,
        isOfficial: true,
        lastValidAt: null,
        error: null
      })
    }
  })

  it('classifies timeout, network errors, and 5xx as network_error and redacts any leaked key', async () => {
    const fetchTimeout = vi.fn<GeminiKeyCheckFetch>(async () => {
      const err = new Error('Timed out')
      err.name = 'TimeoutError'
      throw err
    })
    expect(await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetchTimeout, now })).toEqual({
      status: 'network_error',
      checkedAt: now,
      isOfficial: true,
      error: 'Key check timed out'
    })

    const fetchLeak = vi.fn<GeminiKeyCheckFetch>(async () => {
      throw new Error(`connect ECONNREFUSED ?key=${secretKey} x-goog-api-key: ${secretKey}`)
    })
    const leakRes = await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetchLeak, now })
    expect(leakRes?.status).toBe('network_error')
    expect(leakRes?.error).not.toContain(secretKey)
    expect(leakRes?.error).toContain('[redacted]')

    const fetch503 = vi.fn<GeminiKeyCheckFetch>(async () => ({ status: 503, text: async () => 'Service Unavailable' }))
    expect(await checkGeminiApiKey({ apiKey: secretKey, fetchFn: fetch503, now })).toEqual({
      status: 'network_error',
      checkedAt: now,
      isOfficial: true,
      error: 'HTTP 503'
    })
  })

  it('degrades gracefully to unsupported on third-party gateway 404/405 after probing fallback', async () => {
    const fetch404 = vi.fn<GeminiKeyCheckFetch>(async () => ({ status: 404, text: async () => 'Not Found' }))
    const res = await checkGeminiApiKey({
      apiKey: secretKey,
      baseUrl: 'https://relay.example.com',
      fetchFn: fetch404,
      now
    })
    expect(res).toEqual({
      status: 'unsupported',
      checkedAt: now,
      isOfficial: false,
      lastValidAt: null,
      error: null
    })
    expect(fetch404).toHaveBeenCalledTimes(2)
    expect(fetch404.mock.calls[0][0]).toBe('https://relay.example.com/v1beta/models?pageSize=1')
    expect(fetch404.mock.calls[1][0]).toBe('https://relay.example.com/models')
    expect(fetch404.mock.calls[0][0]).not.toContain(secretKey)
    expect(fetch404.mock.calls[1][0]).not.toContain(secretKey)
  })

  it('redacts Gemini API keys in arbitrary error strings', () => {
    expect(redactGeminiApiKey(`Failed with ${secretKey}`, secretKey)).toBe('Failed with [redacted]')
    expect(redactGeminiApiKey('GET https://host/v1?key=AIzaSy1234567890abcd')).toBe('GET https://host/v1?key=[redacted]')
  })
})
