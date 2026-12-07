import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonRpcError } from './acp/jsonrpc'
import { probeKiroWhoami } from './kiro'
import {
  fetchKiroUsage,
  isKiroUsageCacheFresh,
  KIRO_USAGE_CACHE_TTL_MS,
  KIRO_V2_USAGE_ARGS,
  normalizeKiroPlanName,
  parseKiroAcpUsage,
  parseKiroResetDate,
  parseKiroV2UsageOutput,
  shouldFallbackToKiroV2,
  stripAnsi
} from './kiroUsage'

describe('normalizeKiroPlanName', () => {
  it('normalizes official Kiro plan names cleanly', () => {
    expect(normalizeKiroPlanName('KIRO PRO')).toBe('Pro')
    expect(normalizeKiroPlanName('KIRO PRO+')).toBe('Pro+')
    expect(normalizeKiroPlanName('KIRO PRO MAX')).toBe('Pro Max')
    expect(normalizeKiroPlanName('KIRO FREE')).toBe('Free')
    expect(normalizeKiroPlanName('KIRO POWER')).toBe('Power')
    expect(normalizeKiroPlanName('  ')).toBeNull()
    expect(normalizeKiroPlanName(null)).toBeNull()
  })
})

describe('parseKiroAcpUsage', () => {
  const now = new Date(2026, 11, 1, 14, 0, 0).getTime()

  it('parses the real kiro-cli 3.8.0 _kiro/account/getUsage payload accurately', () => {
    const raw = {
      success: true,
      message: 'Plan: KIRO PRO | 1 usage breakdowns',
      data: {
        planName: 'KIRO PRO',
        billingCycleReset: '2027-01-01',
        overagesEnabled: false,
        isEnterprise: false,
        usageBreakdowns: [
          {
            resourceType: 'CREDIT',
            displayName: 'Credits',
            used: 12.45,
            limit: 1000,
            percentage: 1.245,
            currentOverages: 0,
            overageRate: 0.04,
            overageCharges: 0,
            currency: 'USD',
            hasLimit: true
          }
        ],
        bonusCredits: [
          {
            name: 'Trial credits',
            used: 10.5,
            total: 500,
            daysUntilExpiry: 364
          }
        ],
        addOnCredits: [],
        overageCapable: true
      }
    }

    const res = parseKiroAcpUsage(raw, now)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.snapshot).toEqual({
      planName: 'Pro',
      usedCredits: 12.45,
      limitCredits: 1000,
      remainingCredits: 987.55,
      usedPercent: 1.25,
      bonusUsed: 10.5,
      bonusLimit: 500,
      bonusLabel: 'Trial credits',
      resetAt: new Date(2027, 0, 1).getTime(),
      fetchedAt: now,
      source: 'acp_v3'
    })
  })

  it('handles zero limit, over-100% usage, and missing optional fields without NaN/Infinity', () => {
    const zeroLimit = parseKiroAcpUsage({
      success: true,
      data: {
        planName: 'KIRO FREE',
        usageBreakdowns: [{ resourceType: 'CREDIT', used: 0, limit: 0 }]
      }
    }, now)
    expect(zeroLimit.ok).toBe(true)
    if (zeroLimit.ok) {
      expect(zeroLimit.snapshot.usedPercent).toBe(0)
      expect(Number.isFinite(zeroLimit.snapshot.usedPercent)).toBe(true)
      expect(zeroLimit.snapshot.remainingCredits).toBe(0)
      expect(zeroLimit.snapshot.bonusUsed).toBeNull()
      expect(zeroLimit.snapshot.bonusLimit).toBeNull()
      expect(zeroLimit.snapshot.resetAt).toBeNull()
    }

    const overLimit = parseKiroAcpUsage({
      success: true,
      data: {
        planName: 'KIRO PRO',
        usageBreakdowns: [{ resourceType: 'CREDIT', used: 1200, limit: 1000, currentOverages: 200 }]
      }
    }, now)
    expect(overLimit.ok).toBe(true)
    if (overLimit.ok) {
      expect(overLimit.snapshot.usedPercent).toBe(100)
      expect(overLimit.snapshot.remainingCredits).toBe(0)
      expect(overLimit.snapshot.overageCredits).toBe(200)
    }
  })

  it('classifies auth failures when success is false', () => {
    const res = parseKiroAcpUsage({ success: false, message: 'Authentication required. Not logged in.' }, now)
    expect(res).toEqual({ ok: false, kind: 'auth_expired', message: 'Authentication required. Not logged in.' })
  })
})

describe('parseKiroV2UsageOutput & ANSI stripping', () => {
  const now = new Date(2026, 11, 1, 14, 0, 0).getTime()

  it('strips ANSI escapes and parses V2 CLI usage with bonus credits and reset date', () => {
    const raw = [
      '\x1b[1;35mPlan: KIRO PRO+\x1b[0m',
      '\x1b[32m12.45 of 1,000 covered\x1b[0m (resets on 01/01)',
      '\x1b[36mBonus credits: 25 of 500\x1b[0m'
    ].join('\n')
    expect(stripAnsi(raw)).not.toContain('\x1b')
    const snap = parseKiroV2UsageOutput(raw, now)
    expect(snap).not.toBeNull()
    expect(snap).toEqual({
      planName: 'Pro+',
      usedCredits: 12.45,
      limitCredits: 1000,
      remainingCredits: 987.55,
      usedPercent: 1.25,
      bonusUsed: 25,
      bonusLimit: 500,
      resetAt: new Date(2027, 0, 1).getTime(),
      fetchedAt: now,
      source: 'cli_v2'
    })
  })

  it('parses MM/DD reset date into next year when already passed in current year', () => {
    expect(parseKiroResetDate('01/01', new Date(2026, 11, 1).getTime())).toBe(new Date(2027, 0, 1).getTime())
    expect(parseKiroResetDate('12/15', new Date(2026, 11, 1).getTime())).toBe(new Date(2026, 11, 15).getTime())
  })
})

describe('fetchKiroUsage protocol & fallback safety', () => {
  const baseOpts = {
    bin: '/usr/local/bin/kiro-cli',
    env: { KIRO_HOME: '/tmp/kiro-profile-a' },
    cwd: '/tmp',
    version: '1.0.0',
    now: () => 1_700_000_000_000
  }

  it('reuses a healthy borrowed V3 ACP connection without spawning a new process', async () => {
    const release = vi.fn()
    const request = vi.fn().mockResolvedValue({
      success: true,
      data: {
        planName: 'KIRO PRO',
        billingCycleReset: '2027-01-01',
        usageBreakdowns: [{ resourceType: 'CREDIT', used: 50, limit: 1000 }]
      }
    })
    const spawnAcp = vi.fn()
    const runV2Cli = vi.fn()

    const res = await fetchKiroUsage({
      ...baseOpts,
      borrowConnection: () => ({ rpc: { request }, release }),
      spawnAcp,
      runV2Cli
    })

    expect(res.status).toBe('ok')
    expect(request).toHaveBeenCalledWith('_kiro/account/getUsage', {}, expect.any(Number))
    expect(release).toHaveBeenCalledTimes(1)
    expect(spawnAcp).not.toHaveBeenCalled()
    expect(runV2Cli).not.toHaveBeenCalled()
  })

  it('spawns short-lived V3 ACP and terminates cleanly when no warm connection exists', async () => {
    const terminate = vi.fn()
    const request = vi.fn().mockResolvedValue({
      success: true,
      data: {
        planName: 'KIRO FREE',
        usageBreakdowns: [{ resourceType: 'CREDIT', used: 10, limit: 50 }]
      }
    })
    const spawnAcp = vi.fn().mockResolvedValue({ rpc: { request }, terminate })

    const res = await fetchKiroUsage({
      ...baseOpts,
      borrowConnection: () => null,
      spawnAcp
    })

    expect(res.status).toBe('ok')
    expect(spawnAcp).toHaveBeenCalledWith(['acp', '--agent-engine=v3'], expect.any(AbortSignal))
    expect(terminate).toHaveBeenCalledTimes(1)
  })

  it('falls back to explicit --v2 CLI on JSON-RPC -32601 and NEVER invokes chat without --v2', async () => {
    const terminate = vi.fn()
    const request = vi.fn().mockRejectedValue(new JsonRpcError(-32601, 'Method not found'))
    const spawnAcp = vi.fn().mockResolvedValue({ rpc: { request }, terminate })
    const runV2Cli = vi.fn().mockResolvedValue({
      ok: true,
      stdout: '\x1b[35mPlan: KIRO PRO\x1b[0m\n120 of 1,000 covered (resets on 01/01)\n',
      stderr: ''
    })

    const res = await fetchKiroUsage({
      ...baseOpts,
      borrowConnection: () => null,
      spawnAcp,
      runV2Cli
    })

    expect(runV2Cli).toHaveBeenCalledTimes(1)
    const calledArgs = runV2Cli.mock.calls[0][1] as readonly string[]
    expect(calledArgs).toEqual(KIRO_V2_USAGE_ARGS)
    // Hard safety invariant: --v2 MUST always be present when calling `chat --no-interactive /usage`.
    expect(calledArgs).toContain('--v2')
    expect(res.status).toBe('ok')
    if (res.status === 'ok') {
      expect(res.snapshot.source).toBe('cli_v2')
      expect(res.snapshot.planName).toBe('Pro')
      expect(res.snapshot.usedCredits).toBe(120)
      expect(res.snapshot.limitCredits).toBe(1000)
      expect(res.snapshot.remainingCredits).toBe(880)
    }
    expect(terminate).toHaveBeenCalledTimes(1)
  })

  it('does NOT fall back to V2 CLI on authentication errors or timeouts', async () => {
    const runV2Cli = vi.fn()
    const authErr = new JsonRpcError(-32000, 'Authentication required. Not logged in.')
    expect(shouldFallbackToKiroV2(authErr)).toBe(false)

    const authRes = await fetchKiroUsage({
      ...baseOpts,
      borrowConnection: () => ({
        rpc: { request: vi.fn().mockRejectedValue(authErr) },
        release: vi.fn()
      }),
      runV2Cli
    })
    expect(authRes.status).toBe('auth_expired')
    expect(runV2Cli).not.toHaveBeenCalled()

    const timeoutRes = await fetchKiroUsage({
      ...baseOpts,
      borrowConnection: () => ({
        rpc: { request: vi.fn().mockRejectedValue(new Error('Kiro usage request timed out')) },
        release: vi.fn()
      }),
      runV2Cli
    })
    expect(timeoutRes.status).toBe('error')
    expect(runV2Cli).not.toHaveBeenCalled()
  })

  it('redacts KIRO_API_KEY from error messages', async () => {
    const secret = 'ksk_super_secret_key_12345'
    const res = await fetchKiroUsage({
      ...baseOpts,
      env: { KIRO_API_KEY: secret },
      borrowConnection: () => ({
        rpc: { request: vi.fn().mockRejectedValue(new Error(`Rejected token ${secret}`)) },
        release: vi.fn()
      })
    })
    expect(res.status).toBe('error')
    if (res.status === 'error') {
      expect(res.message).not.toContain(secret)
      expect(res.message).toContain('[redacted]')
    }
  })

  it('serializes fetchKiroUsage and probeKiroWhoami on the same KIRO_HOME to prevent SQLite contention', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentswitch-kiro-usage-lock-'))
    try {
      const env = { KIRO_HOME: dir }
      let active = 0
      let maxActive = 0
      const trace: string[] = []

      const whoamiTask = probeKiroWhoami('/usr/local/bin/kiro-cli', env, {
        runCommand: async () => {
          active++
          maxActive = Math.max(maxActive, active)
          trace.push('whoami:start')
          await new Promise((r) => setTimeout(r, 30))
          trace.push('whoami:end')
          active--
          return { ok: true, code: 0, stdout: '{"account":{"email":"lock@example.test"}}', stderr: '' }
        }
      })

      const usageTask = fetchKiroUsage({
        ...baseOpts,
        env,
        borrowConnection: () => ({
          rpc: {
            request: async <T,>() => {
              active++
              maxActive = Math.max(maxActive, active)
              trace.push('usage:start')
              await new Promise((r) => setTimeout(r, 20))
              trace.push('usage:end')
              active--
              return {
                success: true,
                data: {
                  planName: 'KIRO PRO',
                  usageBreakdowns: [{ resourceType: 'CREDIT', used: 10, limit: 100 }]
                }
              } as T
            }
          },
          release: vi.fn()
        })
      })

      const [identity, usage] = await Promise.all([whoamiTask, usageTask])
      expect(identity?.loggedIn).toBe(true)
      expect(usage.status).toBe('ok')
      expect(maxActive).toBe(1)
      expect(trace).toEqual(['whoami:start', 'whoami:end', 'usage:start', 'usage:end'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('5-minute cache freshness & force refresh policy', () => {
  const sample = {
    planName: 'Pro',
    usedCredits: 10,
    limitCredits: 1000,
    remainingCredits: 990,
    usedPercent: 1,
    bonusUsed: null,
    bonusLimit: null,
    resetAt: null,
    fetchedAt: 1_000_000,
    source: 'acp_v3' as const
  }

  it('treats snapshots under 5 minutes as fresh and expires at/after 5 minutes', () => {
    expect(KIRO_USAGE_CACHE_TTL_MS).toBe(5 * 60_000)
    expect(isKiroUsageCacheFresh(sample, 1_000_000 + KIRO_USAGE_CACHE_TTL_MS - 1)).toBe(true)
    expect(isKiroUsageCacheFresh(sample, 1_000_000 + KIRO_USAGE_CACHE_TTL_MS)).toBe(false)
    expect(isKiroUsageCacheFresh(null, 1_000_000)).toBe(false)
  })
})
