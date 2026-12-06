import { describe, expect, it } from 'vitest'
import { resolveKiroCreditsState } from './kiroCredits'

describe('resolveKiroCreditsState', () => {
  const baseSnapshot = {
    planName: 'KIRO PRO',
    resetAt: null,
    fetchedAt: 1_800_000_000_000,
    source: 'acp_v3' as const
  }

  it('returns normal when base credits are healthy', () => {
    const state = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 400,
      limitCredits: 1000,
      remainingCredits: 600,
      usedPercent: 40,
      bonusUsed: null,
      bonusLimit: null
    })
    expect(state.health).toBe('normal')
    expect(state.mode).toBe('base')
    expect(state.baseRemaining).toBe(600)
    expect(state.bonusRemaining).toBe(0)
    expect(state.totalRemaining).toBe(600)
  })

  it('returns normal (bonus mode) when base is 0 and bonus remaining > 20%', () => {
    const state = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 1000,
      limitCredits: 1000,
      remainingCredits: 0,
      usedPercent: 100,
      bonusUsed: 102.61,
      bonusLimit: 500
    })
    expect(state.health).toBe('normal')
    expect(state.mode).toBe('bonus')
    expect(state.baseRemaining).toBe(0)
    expect(state.bonusRemaining).toBe(397.39)
    expect(state.totalRemaining).toBe(397.39)
    expect(state.hasBonus).toBe(true)
    expect(state.bonusRemainingPct).toBeCloseTo(79.48, 2)
  })

  it('returns warning (bonus mode) when base is 0 and bonus remaining <= 20%', () => {
    const state = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 1000,
      limitCredits: 1000,
      remainingCredits: 0,
      usedPercent: 100,
      bonusUsed: 400,
      bonusLimit: 500
    })
    expect(state.health).toBe('warning')
    expect(state.mode).toBe('bonus')
    expect(state.bonusRemaining).toBe(100)
    expect(state.bonusRemainingPct).toBe(20)
  })

  it('returns exhausted ONLY when both base and bonus remaining are 0', () => {
    const noBonus = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 1000,
      limitCredits: 1000,
      remainingCredits: 0,
      usedPercent: 100,
      bonusUsed: null,
      bonusLimit: null
    })
    expect(noBonus.health).toBe('exhausted')
    expect(noBonus.mode).toBe('exhausted')
    expect(noBonus.totalRemaining).toBe(0)

    const bonusAlsoZero = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 1000,
      limitCredits: 1000,
      remainingCredits: 0,
      usedPercent: 100,
      bonusUsed: 500,
      bonusLimit: 500
    })
    expect(bonusAlsoZero.health).toBe('exhausted')
    expect(bonusAlsoZero.mode).toBe('exhausted')
    expect(bonusAlsoZero.totalRemaining).toBe(0)
  })

  it('cushions low base credits with plentiful bonus credits to avoid premature warning', () => {
    const state = resolveKiroCreditsState({
      ...baseSnapshot,
      usedCredits: 950,
      limitCredits: 1000,
      remainingCredits: 50,
      usedPercent: 95,
      bonusUsed: 0,
      bonusLimit: 500
    })
    expect(state.health).toBe('normal')
    expect(state.mode).toBe('base')
    expect(state.totalRemaining).toBe(550)
  })
})
