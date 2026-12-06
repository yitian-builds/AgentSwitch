import type { KiroUsageSnapshot } from './types'

export type KiroCreditsHealth = 'normal' | 'warning' | 'exhausted'
export type KiroCreditsPoolMode = 'base' | 'bonus' | 'exhausted'

export interface KiroCreditsState {
  baseUsed: number
  baseLimit: number
  baseRemaining: number
  baseUsedPct: number
  hasBonus: boolean
  bonusUsed: number
  bonusLimit: number
  bonusRemaining: number
  bonusUsedPct: number
  bonusRemainingPct: number
  totalLimit: number
  totalRemaining: number
  totalRemainingPct: number
  mode: KiroCreditsPoolMode
  health: KiroCreditsHealth
}

const roundCredits = (v: number): number => {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.round((v + Number.EPSILON) * 100) / 100
}

const clampPct = (v: number): number => {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.min(100, Math.round((v + Number.EPSILON) * 100) / 100)
}

/**
 * Single source of truth for Kiro effective available credits and health status across
 * Mac Usage cards, Mac composer QuotaDot, Mac remoteServer snapshots, and iOS.
 *
 * Rules:
 * - `exhausted` ONLY when `baseRemaining <= 0 && bonusRemaining <= 0` (total available credits truly depleted).
 * - When `baseRemaining <= 0 && bonusRemaining > 0`:
 *   - `bonusRemainingPct > 20` -> `normal` (green, using bonus credits)
 *   - `bonusRemainingPct <= 20` -> `warning` (amber, low bonus credits)
 * - When `baseRemaining > 0`:
 *   - Evaluated against combined remaining ratio (`totalRemaining / totalLimit`) so active bonus credits
 *     cushion low base credits and prevent premature red alerts.
 */
export function resolveKiroCreditsState(
  kiro: Pick<KiroUsageSnapshot, 'usedCredits' | 'limitCredits' | 'remainingCredits' | 'usedPercent' | 'bonusUsed' | 'bonusLimit'>
): KiroCreditsState {
  const baseLimit = roundCredits(kiro.limitCredits)
  const baseUsed = roundCredits(kiro.usedCredits)
  const baseRemaining = roundCredits(
    Number.isFinite(kiro.remainingCredits) ? kiro.remainingCredits : Math.max(0, baseLimit - baseUsed)
  )
  const baseUsedPct = clampPct(
    baseLimit > 0 ? (baseUsed / baseLimit) * 100 : (Number.isFinite(kiro.usedPercent) ? kiro.usedPercent : 0)
  )

  const hasBonus = kiro.bonusLimit !== null && Number.isFinite(kiro.bonusLimit) && kiro.bonusLimit > 0
  const bonusLimit = hasBonus ? roundCredits(kiro.bonusLimit!) : 0
  const bonusUsed = hasBonus ? roundCredits(kiro.bonusUsed ?? 0) : 0
  const bonusRemaining = hasBonus ? roundCredits(Math.max(0, bonusLimit - bonusUsed)) : 0
  const bonusUsedPct = hasBonus && bonusLimit > 0 ? clampPct((bonusUsed / bonusLimit) * 100) : 0
  const bonusRemainingPct = hasBonus && bonusLimit > 0 ? clampPct((bonusRemaining / bonusLimit) * 100) : 0

  const totalLimit = roundCredits(baseLimit + bonusLimit)
  const totalRemaining = roundCredits(baseRemaining + bonusRemaining)
  const totalRemainingPct = totalLimit > 0 ? clampPct((totalRemaining / totalLimit) * 100) : 0

  if (baseRemaining <= 0 && bonusRemaining <= 0) {
    return {
      baseUsed,
      baseLimit,
      baseRemaining,
      baseUsedPct,
      hasBonus,
      bonusUsed,
      bonusLimit,
      bonusRemaining,
      bonusUsedPct,
      bonusRemainingPct,
      totalLimit,
      totalRemaining,
      totalRemainingPct,
      mode: 'exhausted',
      health: 'exhausted'
    }
  }

  if (baseRemaining <= 0 && bonusRemaining > 0) {
    return {
      baseUsed,
      baseLimit,
      baseRemaining,
      baseUsedPct,
      hasBonus,
      bonusUsed,
      bonusLimit,
      bonusRemaining,
      bonusUsedPct,
      bonusRemainingPct,
      totalLimit,
      totalRemaining,
      totalRemainingPct,
      mode: 'bonus',
      health: bonusRemainingPct > 20 ? 'normal' : 'warning'
    }
  }

  // Base credits still available: evaluate combined remaining ratio (<= 20% warns, never prematurely exhausted)
  const health: KiroCreditsHealth = totalRemainingPct <= 20 ? 'warning' : 'normal'
  return {
    baseUsed,
    baseLimit,
    baseRemaining,
    baseUsedPct,
    hasBonus,
    bonusUsed,
    bonusLimit,
    bonusRemaining,
    bonusUsedPct,
    bonusRemainingPct,
    totalLimit,
    totalRemaining,
    totalRemainingPct,
    mode: 'base',
    health
  }
}
