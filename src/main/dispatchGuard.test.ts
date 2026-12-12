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

  it('ignores cumulative input + cacheRead when usage.context is absent or below ceiling', () => {
    const readGuard = new DispatchGuard(DISPATCH_LIMITS.read)
    // Simulates codex exec turn.completed cumulative totals (53k + 350k = 403k, 90.3k + 1310k = 1398k)
    expect(readGuard.observe({ t: 'request_usage', usage: { input: 53_000, cacheRead: 350_000, output: 1_200 } } as never)).toBeNull()
    expect(readGuard.observe({ t: 'usage', usage: { input: 90_300, cacheRead: 1_310_000, output: 2_500 } })).toBeNull()
    expect(readGuard.context).toBe(0)
    // Latest single-request context stays at 62k despite 403k cumulative input+cacheRead
    expect(readGuard.observe({ t: 'request_usage', usage: { input: 53_000, cacheRead: 350_000, context: 62_000 } } as never)).toBeNull()
    expect(readGuard.context).toBe(62_000)
    expect(readGuard.trip).toBeNull()
  })

  it('tracks the latest single-request context and caps read at 180k / write at 200k', () => {
    const readGuard = new DispatchGuard(DISPATCH_LIMITS.read)
    expect(readGuard.observe({ t: 'usage', usage: { context: 145_000 } })).toBeNull()
    // Engine auto-compaction brings single-request context back down
    expect(readGuard.observe({ t: 'usage', usage: { context: 48_000 } })).toBeNull()
    expect(readGuard.context).toBe(48_000)
    expect(readGuard.observe({ t: 'usage', usage: { context: 179_999 } })).toBeNull()
    const readCap = readGuard.observe({ t: 'request_usage', usage: { input: 5_000, cacheRead: 175_000, context: 180_000 } } as never)
    expect(readCap).toMatchObject({ reason: 'context', context: 180_000, limit: 180_000 })
    expect(dispatchCapText(readCap!)).toBe('上下文达到 180k（上限 180k）')

    const writeGuard = new DispatchGuard(DISPATCH_LIMITS.write)
    expect(writeGuard.observe({ t: 'usage', usage: { context: 199_999 } })).toBeNull()
    const writeCap = writeGuard.observe({ t: 'request_usage', usage: { input: 1_000, cacheRead: 199_000, context: 201_000 } } as never)
    expect(writeCap).toMatchObject({ reason: 'context', context: 201_000, limit: 200_000 })
    expect(dispatchCapText(writeCap!)).toBe('上下文达到 201k（上限 200k）')
  })

  it('has the agreed ceilings', () => {
    expect(DISPATCH_LIMITS).toEqual({ read: { tools: 35, context: 180_000 }, write: { tools: 60, context: 200_000 } })
  })
})
