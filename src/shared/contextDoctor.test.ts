import { describe, expect, it } from 'vitest'
import { diagnoseContext, type DoctorInput, type DoctorMessage } from './contextDoctor'
import type { Usage } from './types'

const agent = (profileId = 'claude-a', model: string | null = 'model-a') =>
  ({ profileId, name: profileId, kind: 'claude' as const, model })

let clock = 0
function reply(usage: Usage, options: { profileId?: string; model?: string; gapMs?: number; turnId?: string; toolCalls?: number } = {}): DoctorMessage {
  clock += options.gapMs ?? 10_000
  return {
    role: 'assistant', turnId: options.turnId ?? `turn-${clock}`, agent: agent(options.profileId, options.model ?? 'model-a'),
    actualModel: options.model ?? 'model-a', usage, startedAt: clock, endedAt: clock + 1000, toolCalls: options.toolCalls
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
    expect(diagnoseContext(input([{ role: 'user' }, reply(warm(148_000)), reply(warm(149_999))], noisy)))
      .toMatchObject({ health: 'healthy', causes: [], actions: [] })
    expect(diagnoseContext(input([reply(warm(9_000)), reply(warm(9_000)), reply(warm(19_000))], noisy)))
      .toMatchObject({ health: 'healthy', causes: [], actions: [] })
  })

  it('stays healthy for a long but well-cached conversation', () => {
    const result = diagnoseContext(input([reply(warm(148_000)), reply(warm(149_000)), reply(warm(149_999))]))
    expect(result.health).toBe('healthy')
    expect(result.causes).toEqual([])
    expect(result.cacheHitRate).toBeGreaterThan(0.9)
  })

  it.each([
    [150_000, 'warn', 'doctor.redlineWarn'],
    [199_999, 'warn', 'doctor.redlineWarn'],
    [200_000, 'critical', 'doctor.redlineCritical'],
    [205_000, 'critical', 'doctor.redlineCritical']
  ])('applies the context redline at %i after a single reply', (context, health, key) => {
    const result = diagnoseContext(input([reply(warm(context))]))
    expect(result.health).toBe(health)
    expect(result.causes).toEqual([expect.objectContaining({ kind: 'context_redline', severity: health,
      label: { key }, simpleLabel: { key: 'doctor.simpleRedline' } })])
    expect(result.step).toEqual({ context, remaining: Math.max(0, 200_000 - context), cacheWrite: 1_000, toolCalls: 0 })
    expect(result.actions[0]).toEqual({ type: 'relay-new-thread', label: { key: 'doctor.relay' } })
  })

  it('warns at 50 tool calls even when the context is small', () => {
    const diagnose = (toolCalls: number) => diagnoseContext(input([reply(warm(9_000), { toolCalls })]))
    expect(diagnose(49).health).toBe('healthy')
    const result = diagnose(50)
    expect(result.health).toBe('warn')
    expect(result.causes).toEqual([expect.objectContaining({ kind: 'tool_churn', severity: 'warn',
      label: { key: 'doctor.toolChurn', vars: { count: 50 } } })])
    expect(result.step.toolCalls).toBe(50)
  })

  it('warns when a large context and cache write reach the rebuild thresholds together', () => {
    const diagnose = (context: number, cacheWrite: number) => diagnoseContext(input([reply({ context, cacheWrite })]))
    expect(diagnose(119_999, 100_000).health).toBe('healthy')
    expect(diagnose(120_000, 99_999).health).toBe('healthy')
    const result = diagnose(120_000, 100_000)
    expect(result.health).toBe('warn')
    expect(result.causes).toEqual([expect.objectContaining({ kind: 'cache_rebuild', severity: 'warn',
      label: { key: 'doctor.cacheRebuild', vars: { tokens: 100_000 } } })])
  })

  it('keeps tool churn visible and drops the generic cliff when a large rebuild explains it', () => {
    const rebuilt = { input: 2_000, cacheRead: 14_000, cacheWrite: 220_000, context: 236_000, contextWindow: 1_000_000 }
    const result = diagnoseContext(input([reply(warm(150_000)), reply(warm(190_000)), reply(rebuilt, { toolCalls: 68 })], {
      payloadSizes: [{ messageId: 'm', turnId: 't', index: 0, kind: 'activity', tool: 'Bash', bytes: 400_000 }]
    }))
    expect(result.health).toBe('critical')
    expect(result.causes.map((cause) => cause.kind)).toEqual(['context_redline', 'tool_bloat', 'tool_churn'])
    expect(result.causes.some((cause) => cause.kind === 'cache_cliff')).toBe(false)
  })

  it('treats equivalent Gemini effort formats as the same model during a cache cliff', () => {
    const diagnose = (model: string) => diagnoseContext(input([
      reply(warm(60_000), { model: 'gemini-4-neon-medium' }),
      reply(warm(61_000), { model: 'gemini-4-neon-medium' }),
      reply({ input: 1_000, cacheWrite: 60_000, context: 61_000 }, { model })
    ]))
    expect(diagnose('gemini-4-neon:medium').causes[0]?.label.key).toBe('doctor.cacheCliff')
    expect(diagnose('gemini-4-neon:high').causes[0]?.label.key).toBe('doctor.cacheModel')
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
    expect(hit.actions).toContainEqual({ type: 'set-mcp-profile', profile: 'minimal', idleCount: 7 })
    expect(hit.actions).toContainEqual({ type: 'manage-mcp', idleCount: 7 })
    const fromAll = diagnoseContext(input(messages, { payloadSizes: used, enabledMcp, mcpProfile: 'all' }))
    expect(fromAll.actions).toContainEqual({ type: 'set-mcp-profile', profile: 'project', idleCount: 7 })
    const fromMinimal = diagnoseContext(input(messages, { payloadSizes: used, enabledMcp, mcpProfile: 'minimal' }))
    expect(fromMinimal.actions.some((a) => a.type === 'set-mcp-profile')).toBe(false)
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

  it('ranks critical causes ahead of impact and puts the redline relay first', () => {
    const result = diagnoseContext(input([
      reply(warm(150_000)), reply(warm(151_000)),
      reply({ input: 2_000, cacheRead: 0, cacheWrite: 150_000, context: 152_000 }, { profileId: 'claude-b' })
    ], {
      payloadSizes: [{ messageId: 'b', turnId: 't', index: 0, kind: 'activity', tool: 'Bash', bytes: 240_000 }],
      enabledMcp: ['one', 'two', 'three', 'four'],
      healthyAlternatives: ['codex-a']
    }))
    expect(result.health).toBe('critical')
    expect(result.causes.map((cause) => cause.kind)).toEqual(['cache_cliff', 'tool_bloat', 'context_redline'])
    expect(result.causes.map((cause) => cause.impactTokens)).toEqual([150_000, 60_000, 152_000])
    expect(result.actions.map((action) => action.type)).toEqual(['relay-new-thread', 'trim-tool-logs'])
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
