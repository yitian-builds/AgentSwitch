import { describe, expect, it } from 'vitest'
import { DISPATCH_LIMITS, DispatchGuard, dispatchCapText } from './dispatchGuard'

const tool = (id?: string, status: 'running' | 'done' = 'running') => ({ t: 'activity' as const, id, type: 'run' as const, target: 'ls', status })

describe('DispatchGuard', () => {
  it('counts each tool call once across its running and done events', () => {
    const guard = new DispatchGuard(DISPATCH_LIMITS.read)
    for (let i = 0; i < 34; i++) {
      expect(guard.observe(tool(`t${i}`))).toBeNull()
      expect(guard.observe(tool(`t${i}`, 'done'))).toBeNull()
    }
    expect(guard.tools).toBe(34)
    expect(guard.observe(tool('t34'))).toMatchObject({ reason: 'tools', tools: 35, limit: 35 })
    expect(guard.observe(tool('t35'))).toBeNull()
  })

  it('caps write steps at 150k context from usage or per-request usage', () => {
    const guard = new DispatchGuard(DISPATCH_LIMITS.write)
    expect(guard.observe({ t: 'usage', usage: { context: 149_999 } })).toBeNull()
    const cap = guard.observe({ t: 'request_usage', usage: { input: 1_000, cacheRead: 148_000, cacheWrite: 2_000 } } as never)
    expect(cap).toMatchObject({ reason: 'context', context: 151_000, limit: 150_000 })
    expect(dispatchCapText(cap!)).toBe('上下文达到 151k（上限 150k）')
  })

  it('has the agreed ceilings', () => {
    expect(DISPATCH_LIMITS).toEqual({ read: { tools: 35, context: 120_000 }, write: { tools: 60, context: 150_000 } })
  })
})
