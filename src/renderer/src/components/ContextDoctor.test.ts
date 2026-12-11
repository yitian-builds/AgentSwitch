import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  Object.assign(globalThis, {
    document: { documentElement: { lang: '' } },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }), agentswitch: { i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: () => () => {} } } }
  })
})
import type { ContextDiagnosis } from '@shared/contextDoctor'
import { CTX_COST_REDISPLAY_TURNS } from '../lib/compactCommand'
import { showCompactAction, showContextCost } from './ContextDoctor'

const diagnosis = (health: ContextDiagnosis['health']): ContextDiagnosis =>
  ({ threadId: 't', health, latestContext: 120_000, cacheHitRate: 0.4,
    step: { context: 120_000, remaining: 80_000, cacheWrite: 0, toolCalls: 0 }, causes: [], actions: [] })

describe('showContextCost', () => {
  it('shows the simple-mode bar only for a critical diagnosis', () => {
    expect(showContextCost(diagnosis('critical'), false, true, undefined, 'm1', 5)).toBe(true)
    expect(showContextCost(diagnosis('warn'), true, true, undefined, 'm1', 5)).toBe(false)
    expect(showContextCost(diagnosis('healthy'), true, true, undefined, 'm1', 5)).toBe(false)
    expect(showContextCost(diagnosis('critical'), true, false, undefined, 'm1', 5)).toBe(false)
  })

  it('keeps the legacy fallback in developer mode when no diagnosis is available', () => {
    expect(showContextCost(null, true, true, undefined, 'm1', 5)).toBe(false)
    expect(showContextCost(null, true, false, undefined, 'm1', 5)).toBe(true)
    expect(showContextCost(null, false, false, undefined, 'm1', 5)).toBe(false)
  })

  it('respects a persisted contextCostDismissed until enough new turns pass', () => {
    const dismissed = { messageId: 'm1', userTurns: 5 }
    expect(showContextCost(diagnosis('critical'), true, true, dismissed, 'm1', 5)).toBe(false)
    expect(showContextCost(diagnosis('critical'), true, true, dismissed, 'm2', 5 + CTX_COST_REDISPLAY_TURNS - 1)).toBe(false)
    expect(showContextCost(diagnosis('critical'), true, true, dismissed, 'm2', 5 + CTX_COST_REDISPLAY_TURNS)).toBe(true)
  })
})

describe('showCompactAction', () => {
  const withActions = (actions: ContextDiagnosis['actions']): ContextDiagnosis => ({ ...diagnosis('critical'), actions })
  it('keeps compaction available next to other prescriptions', () => {
    expect(showCompactAction(null, true)).toBe(true)
    expect(showCompactAction(diagnosis('healthy'), true)).toBe(true)
    expect(showCompactAction(withActions([
      { type: 'relay-new-thread', label: { key: 'doctor.action.relay' } },
      { type: 'manage-mcp', idleCount: 8 }
    ] as unknown as ContextDiagnosis['actions']), true)).toBe(true)
  })

  it('hides it when compaction is unavailable or a trim action already compacts', () => {
    expect(showCompactAction(diagnosis('critical'), false)).toBe(false)
    expect(showCompactAction(withActions([{ type: 'trim-tool-logs', label: { key: 'doctor.action.trim' } }] as unknown as ContextDiagnosis['actions']), true)).toBe(false)
  })
})
