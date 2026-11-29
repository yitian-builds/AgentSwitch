import { describe, expect, it, vi } from 'vitest'
import {
  DEEPSEEK_OFFICIAL_BALANCE_URL,
  fetchDeepSeekBalance,
  parseDeepSeekBalanceResponse,
  redactApiKey,
  resolveDeepSeekBalanceUrl,
  type DeepSeekBalanceFetch
} from './deepseekBalance'

describe('resolveDeepSeekBalanceUrl', () => {
  it('normalizes official api.deepseek.com base URLs to /user/balance', () => {
    expect(resolveDeepSeekBalanceUrl(undefined)).toEqual({ url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true })
    expect(resolveDeepSeekBalanceUrl('')).toEqual({ url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true })
    expect(resolveDeepSeekBalanceUrl('https://api.deepseek.com')).toEqual({ url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true })
    expect(resolveDeepSeekBalanceUrl('https://api.deepseek.com/v1')).toEqual({ url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true })
    expect(resolveDeepSeekBalanceUrl('https://api.deepseek.com/anthropic/')).toEqual({ url: DEEPSEEK_OFFICIAL_BALANCE_URL, isOfficial: true })
  })

  it('derives /user/balance for third-party relays and marks them non-official', () => {
    expect(resolveDeepSeekBalanceUrl('https://relay.test/v1')).toEqual({ url: 'https://relay.test/user/balance', isOfficial: false })
    expect(resolveDeepSeekBalanceUrl('https://relay.test/anthropic')).toEqual({ url: 'https://relay.test/user/balance', isOfficial: false })
    expect(resolveDeepSeekBalanceUrl('https://relay.test/ds/v1/')).toEqual({ url: 'https://relay.test/ds/user/balance', isOfficial: false })
  })

  it('returns null for invalid or non-HTTP URLs', () => {
    expect(resolveDeepSeekBalanceUrl('not-a-url')).toBeNull()
    expect(resolveDeepSeekBalanceUrl('ftp://relay.test')).toBeNull()
  })
})

describe('parseDeepSeekBalanceResponse', () => {
  const now = 1_800_000_000_000

  it('parses single CNY, single USD, dual currency, and is_available: false responses', () => {
    expect(parseDeepSeekBalanceResponse({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }]
    }, now)).toEqual({
      isAvailable: true,
      balanceInfos: [{ currency: 'CNY', totalBalance: '110.00', grantedBalance: '10.00', toppedUpBalance: '100.00' }],
      fetchedAt: now
    })

    expect(parseDeepSeekBalanceResponse({
      is_available: true,
      balance_infos: [{ currency: 'usd', total_balance: '15.20', granted_balance: '0.00', topped_up_balance: '15.20' }]
    }, now)).toEqual({
      isAvailable: true,
      balanceInfos: [{ currency: 'USD', totalBalance: '15.20', grantedBalance: '0.00', toppedUpBalance: '15.20' }],
      fetchedAt: now
    })

    const dual = parseDeepSeekBalanceResponse({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
        { currency: 'USD', total_balance: '15.20', granted_balance: '0.00', topped_up_balance: '15.20' }
      ]
    }, now)
    expect(dual?.balanceInfos).toHaveLength(2)

    expect(parseDeepSeekBalanceResponse({
      is_available: false,
      balance_infos: [{ currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }]
    }, now)?.isAvailable).toBe(false)

    expect(parseDeepSeekBalanceResponse({ ok: true })).toBeNull()
    expect(parseDeepSeekBalanceResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: 'bad' }] })).toBeNull()
  })
})

describe('fetchDeepSeekBalance', () => {
  const now = 1_800_000_000_000

  it('fetches official balance and degrades silently on third-party 404/405/non-JSON', async () => {
    const fetchOk = vi.fn<DeepSeekBalanceFetch>(async () => ({
      status: 200,
      text: async () => JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }]
      })
    }))
    const ok = await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', baseUrl: 'https://api.deepseek.com/anthropic', fetchFn: fetchOk, now })
    expect(fetchOk).toHaveBeenCalledWith(DEEPSEEK_OFFICIAL_BALANCE_URL, expect.objectContaining({
      method: 'GET',
      headers: { Authorization: 'Bearer ds-key-demo', Accept: 'application/json' }
    }))
    expect(ok?.status).toBe('ok')

    for (const status of [404, 405]) {
      const fetchRelay = vi.fn<DeepSeekBalanceFetch>(async () => ({ status, text: async () => 'Not Found' }))
      expect(await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', baseUrl: 'https://relay.test/v1', fetchFn: fetchRelay, now }))
        .toEqual({ status: 'unsupported' })
    }
    const fetchNonJson = vi.fn<DeepSeekBalanceFetch>(async () => ({ status: 200, text: async () => 'plain text' }))
    expect(await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', baseUrl: 'https://relay.test/v1', fetchFn: fetchNonJson, now }))
      .toEqual({ status: 'unsupported' })
  })

  it('returns auth_invalid on 401/403 and handles timeout and redaction', async () => {
    for (const status of [401, 403]) {
      const fetchAuth = vi.fn<DeepSeekBalanceFetch>(async () => ({ status, text: async () => '' }))
      expect(await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', baseUrl: 'https://api.deepseek.com/v1', fetchFn: fetchAuth, now }))
        .toEqual({ status: 'auth_invalid', message: `HTTP ${status}` })
    }

    const fetchTimeout = vi.fn<DeepSeekBalanceFetch>(async () => {
      const err = new Error('Timed out')
      err.name = 'TimeoutError'
      throw err
    })
    expect(await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', fetchFn: fetchTimeout, now }))
      .toEqual({ status: 'error', message: 'Balance request timed out' })

    const fetchErr = vi.fn<DeepSeekBalanceFetch>(async () => {
      throw new Error('Request failed for ds-key-demo')
    })
    const res = await fetchDeepSeekBalance({ apiKey: 'ds-key-demo', fetchFn: fetchErr, now })
    expect(res).toEqual({ status: 'error', message: 'Request failed for [redacted]' })
    expect(redactApiKey('err ds-key-demo', 'ds-key-demo')).toBe('err [redacted]')
  })
})
