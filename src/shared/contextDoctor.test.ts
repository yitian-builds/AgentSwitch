import { describe, expect, it } from 'vitest'
import { diagnoseContext, type DoctorInput, type DoctorMessage } from './contextDoctor'
import type { Usage } from './types'

const agent = (profileId = 'claude-a', model: string | null = 'model-a') =>
  ({ profileId, name: profileId, kind: 'claude' as const, model })

let clock = 0
function reply(usage: Usage, options: { profileId?: string; model?: string; gapMs?: number; turnId?: string } = {}): DoctorMessage {
  clock += options.gapMs ?? 10_000
  return {
    role: 'assistant', turnId: options.turnId ?? `turn-${clock}`, agent: agent(options.profileId, options.model ?? 'model-a'),
    actualModel: options.model ?? 'model-a', usage, startedAt: clock, endedAt: clock + 1000
  }
}
const warm = (context: number): Usage => ({ input: 1_000, cacheRead: context - 2_000, cacheWrite: 1_000, context, contextWindow: 1_000_000 })

function input(messages: DoctorMessage[], overrides: Partial<DoctorInput> = {}): DoctorInput {
  return { threadId: 'thread', messages, payloadSizes: [], enabledMcp: [], rulesBytes: 0, now: clock + 5_000, healthyAlternatives: [], ...overrides }
}

describe('diagnoseContext', () => {
  it('reports nothing for empty, short, or small conversations even with suspicious inputs', () => {
    const noisy = { payloadSizes: [{ messageId: 'm', turnId: 't', index: 0, kind: 'activity' as const, tool: 'Bash', bytes: 900_000 }],
      enabledMcp: ['one', 'two', 'three', 'four'], rulesBytes: 900_000, healthyAlternatives: ['codex-a'] }
    expect(diagnoseContext(input([], noisy))).toMatchObject({ health: 'healthy', causes: [], actions: [] })
    expect(diagnoseContext(input([{ role: 'user' }, reply(warm(200_000)), reply(warm(200_000))], noisy)))
      .toMatchObject({ health: 'healthy', causes: [], actions: [] })
    expect(diagnoseContext(input([reply(warm(9_000)), reply(warm(9_000)), reply(warm(19_000))], noisy)))
      .toMatchObject({ health: 'healthy', causes: [], actions: [] })
  })

  it('stays healthy for a long but well-cached conversation', () => {
    const result = diagnoseContext(input([reply(warm(60_000)), reply(warm(61_000)), reply(warm(62_000))]))
    expect(result.health).toBe('healthy')
    expect(result.causes).toEqual([])
    expect(result.cacheHitRate).toBeGreaterThan(0.9)
  })

  it('detects a cache cliff and names an account switch as its cause', () => {
    const result = diagnoseContext(input([
      reply(warm(70_000)), reply(warm(71_000)),
      reply({ input: 2_000, cacheRead: 0, cacheWrite: 70_000, context: 72_000, contextWindow: 1_000_000 }, { profileId: 'claude-b' })
    ]))
    expect(result.causes[0]).toMatchObject({ kind: 'cache_cliff', severity: 'critical', impactTokens: 70_000, label: { key: 'doctor.cacheAccount' } })
    expect(result.health).toBe('critical')
    expect(result.actions).toContainEqual({ type: 'relay-new-thread', label: { key: 'doctor.relay' } })
  })

  it('labels a cliff after a long pause and ignores a cliff that never was', () => {
    const paused = diagnoseContext(input([
      reply(warm(40_000)), reply(warm(41_000)),
      reply({ input: 1_000, cacheRead: 0, cacheWrite: 40_000, context: 41_000, contextWindow: 1_000_000 }, { gapMs: 600_000 })
    ]))
    expect(paused.causes[0]?.label.key).toBe('doctor.cacheGap')
    const alwaysCold = diagnoseContext(input([
      reply({ input: 30_000, cacheRead: 0, cacheWrite: 0, context: 30_000 }),
      reply({ input: 30_000, cacheRead: 0, cacheWrite: 0, context: 30_000 }),
      reply({ input: 30_000, cacheRead: 0, cacheWrite: 0, context: 30_000 })
    ]))
    expect(alwaysCold.causes.some((cause) => cause.kind === 'cache_cliff')).toBe(false)
  })

  it('points at the largest tool payload only once it is big enough', () => {
    const messages = [reply(warm(60_000)), reply(warm(61_000)), reply(warm(62_000))]
    const sizes = [
      { messageId: 'a', turnId: 'turn-a', index: 0, kind: 'activity' as const, tool: 'Read', bytes: 20_000 },
      { messageId: 'b', turnId: 'turn-b', index: 1, kind: 'activity' as const, tool: 'Bash', bytes: 240_000 }
    ]
    const hit = diagnoseContext(input(messages, { payloadSizes: sizes }))
    expect(hit.causes[0]).toMatchObject({ kind: 'tool_bloat', impactTokens: 60_000, turnId: 'turn-b',
      label: { key: 'doctor.toolBloat', vars: { tool: 'Bash' } }, simpleLabel: { key: 'doctor.simpleTool' } })
    expect(hit.actions[0]).toEqual({ type: 'trim-tool-logs', label: { key: 'doctor.trim' } })
    const miss = diagnoseContext(input(messages, { payloadSizes: [sizes[0]] }))
    expect(miss.causes.some((cause) => cause.kind === 'tool_bloat')).toBe(false)
  })

  it('counts only connectors this conversation never used as idle', () => {
    const messages = [reply(warm(60_000)), reply(warm(61_000)), reply(warm(62_000))]
    const used = [
      { messageId: 'a', turnId: 't', index: 0, kind: 'activity' as const, tool: 'mcp__alpha__search', bytes: 100 },
      { messageId: 'a', turnId: 't', index: 1, kind: 'activity' as const, tool: 'beta.fetch', bytes: 100 },
      { messageId: 'a', turnId: 't', index: 2, kind: 'activity' as const, tool: 'gamma/list', bytes: 100 }
    ]
    const enabledMcp = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa']
    const hit = diagnoseContext(input(messages, { payloadSizes: used, enabledMcp }))
    expect(hit.causes).toContainEqual(expect.objectContaining({ kind: 'fixed_tax', impactTokens: 14_000,
      label: { key: 'doctor.fixedTax', vars: { count: 7 } } }))
    expect(hit.actions).toContainEqual({ type: 'manage-mcp', idleCount: 7 })
    const miss = diagnoseContext(input(messages, { payloadSizes: used, enabledMcp: ['alpha', 'beta', 'gamma', 'delta'] }))
    expect(miss.causes.some((cause) => cause.kind === 'fixed_tax')).toBe(false)
  })

  it('flags a history tail near the window but not a moderate one', () => {
    const near = (context: number): Usage => ({ ...warm(context), contextWindow: 200_000 })
    const hit = diagnoseContext(input([reply(near(110_000)), reply(near(118_000)), reply(near(125_000))]))
    expect(hit.causes).toEqual([expect.objectContaining({ kind: 'history_tail', impactTokens: 125_000, severity: 'critical' })])
    const miss = diagnoseContext(input([reply(near(60_000)), reply(near(62_000)), reply(near(64_000))]))
    expect(miss.causes).toEqual([])
  })

  it('keeps the top three causes by impact and at most two actions', () => {
    const near = (context: number): Usage => ({ ...warm(context), contextWindow: 200_000 })
    const result = diagnoseContext(input([
      reply(near(150_000)), reply(near(151_000)),
      reply({ input: 2_000, cacheRead: 0, cacheWrite: 150_000, context: 152_000, contextWindow: 200_000 }, { profileId: 'claude-b' })
    ], {
      payloadSizes: [{ messageId: 'b', turnId: 't', index: 0, kind: 'activity', tool: 'Bash', bytes: 80_000 }],
      enabledMcp: ['one', 'two', 'three', 'four'],
      healthyAlternatives: ['codex-a']
    }))
    expect(result.causes.map((cause) => cause.kind)).toEqual(['history_tail', 'cache_cliff', 'tool_bloat'])
    expect(result.causes.map((cause) => cause.impactTokens)).toEqual([152_000, 150_000, 20_000])
    expect(result.actions).toHaveLength(2)
    expect(result.actions.map((action) => action.type)).toEqual(['trim-tool-logs', 'relay-new-thread'])
  })

  it('offers a healthy alternative account only when there is something to fix', () => {
    const messages = [reply(warm(60_000)), reply(warm(61_000)), reply(warm(62_000))]
    expect(diagnoseContext(input(messages, { healthyAlternatives: ['codex-a'] })).actions).toEqual([])
    const near = (context: number): Usage => ({ ...warm(context), contextWindow: 100_000 })
    const result = diagnoseContext(input([reply(near(70_000)), reply(near(71_000)), reply(near(72_000))],
      { healthyAlternatives: ['claude-a', 'codex-a'] }))
    expect(result.actions).toContainEqual({ type: 'switch-account', targetProfileId: 'codex-a' })
  })
})
