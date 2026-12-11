import type { ModelOption, ProfileKind } from './types'
import { effortRank, joinSpec, splitSpec } from './modelSpec'

export const AUTO_MODEL_ID = 'auto'

export type ModelTier = 'fast' | 'balanced' | 'deep'

export type ModelRouteReason =
  | 'deep_reasoning'
  | 'lightweight_task'
  | 'readonly_subtask'
  | 'standard_dev'
  | 'fallback'

export interface AutoRouteMeta {
  tier: ModelTier
  reason: ModelRouteReason
}

export interface RouteDecision {
  tier: ModelTier
  model: string | null
  reason: ModelRouteReason
  auto: boolean
  locked: boolean
}

export const isAutoModel = (spec: string | null | undefined): boolean =>
  typeof spec === 'string' && spec.trim().toLowerCase() === AUTO_MODEL_ID

function pickEffort(efforts: readonly string[] | undefined, tier: ModelTier, defaultEffort?: string): string | null {
  if (!efforts?.length) return null
  const sorted = [...efforts].sort((a, b) => effortRank(a) - effortRank(b))
  if (tier === 'fast') {
    for (const candidate of ['low', 'minimal', 'disabled', 'none']) {
      if (sorted.includes(candidate)) return candidate
    }
    return sorted[0]
  }
  if (tier === 'deep') {
    for (const candidate of ['high', 'xhigh', 'max', 'ultra']) {
      if (sorted.includes(candidate)) return candidate
    }
    return sorted[sorted.length - 1]
  }
  // balanced
  if (sorted.includes('medium')) return 'medium'
  if (defaultEffort && sorted.includes(defaultEffort)) return defaultEffort
  return sorted[Math.floor(sorted.length / 2)] ?? sorted[0]
}

function findFamily(
  models: readonly ModelOption[],
  family: RegExp,
  preferConcrete = true
): ModelOption | undefined {
  const main = models.filter((m) => m.group === 'main')
  const pools = [main, models]
  for (const pool of pools) {
    const matches = pool.filter((m) => family.test(m.id))
    if (!matches.length) continue
    if (preferConcrete) {
      const concrete = matches.find((m) => m.id.includes('-') || /\d/.test(m.id))
      if (concrete) return concrete
    }
    return matches[0]
  }
  return undefined
}

export interface PickModelForTierOptions {
  /** When true, Claude/Kiro fast tier floors at Sonnet to protect code/structured edits. */
  codeEdit?: boolean
  defaultModel?: string | null
}

/**
 * Resolves an abstract tier (`fast` | `balanced` | `deep`) against an account's available models.
 * Returns a normalized `model` or `model:effort` string, or `null` to fall back to the account/CLI default.
 */
export function pickModelForTier(
  kind: ProfileKind,
  rawModels: readonly ModelOption[],
  tier: ModelTier,
  opts: PickModelForTierOptions = {}
): string | null {
  const models = rawModels.filter((m) => m.id && !isAutoModel(m.id))
  if (!models.length) return null

  const main = models.filter((m) => m.group === 'main')
  const pool = main.length ? main : models

  switch (kind) {
    case 'claude':
    case 'kiro': {
      const effectiveTier: ModelTier = tier === 'fast' && opts.codeEdit ? 'balanced' : tier
      const opus = findFamily(models, /(?:^|-)opus(?:$|-)/i)
      const sonnet = findFamily(models, /(?:^|-)sonnet(?:$|-)/i)
      const haiku = findFamily(models, /(?:^|-)haiku(?:$|-)/i)
      const chosen =
        effectiveTier === 'deep'
          ? opus ?? sonnet ?? pool[0]
          : effectiveTier === 'fast'
            ? haiku ?? sonnet ?? pool[0]
            : sonnet ?? opus ?? pool[0]
      if (!chosen) return null
      // If the account only has a single concrete model without effort variation, fall back safely.
      if (!supportsAutoRouting(kind, models)) return null
      return chosen.id
    }

    case 'codex': {
      const primary =
        pool.find((m) => !/(?:^|-)(?:mini|nano)(?:$|-)/i.test(m.id)) ??
        pool[0]
      if (!primary) return null
      if (primary.efforts && primary.efforts.length > 1) {
        const effort = pickEffort(primary.efforts, tier, primary.defaultEffort)
        return joinSpec(primary.id, effort)
      }
      if (tier === 'fast') {
        const mini = findFamily(models, /(?:^|-)(?:mini|nano|flash)(?:$|-)/i)
        if (mini) return mini.id
      }
      // Even when efforts are not listed in a minimal static list, Codex supports low/medium/high effort.
      if (models.length === 1 && !primary.efforts?.length) {
        const defaultEffort = tier === 'fast' ? 'low' : tier === 'deep' ? 'high' : 'medium'
        return joinSpec(primary.id, defaultEffort)
      }
      return primary.id
    }

    case 'gemini': {
      const flash = findFamily(models, /(?:^|-)flash(?:$|-)/i)
      const primary =
        pool.find((m) => /^gemini-/i.test(m.id) && !/(?:^|-)flash(?:$|-)/i.test(m.id)) ??
        pool.find((m) => /^gemini-/i.test(m.id)) ??
        pool[0]
      if (!primary && !flash) return null
      if (tier === 'fast') {
        if (flash) {
          const effort = flash.efforts && flash.efforts.length > 1 ? pickEffort(flash.efforts, 'fast', flash.defaultEffort) : null
          return joinSpec(flash.id, effort)
        }
        if (primary) {
          const effort = primary.efforts && primary.efforts.length > 1 ? pickEffort(primary.efforts, 'fast', primary.defaultEffort) : null
          return joinSpec(primary.id, effort)
        }
      }
      const target = primary ?? flash!
      if (!supportsAutoRouting(kind, models)) return null
      const effort = target.efforts && target.efforts.length > 1 ? pickEffort(target.efforts, tier, target.defaultEffort) : null
      return joinSpec(target.id, effort)
    }

    case 'reasonix': {
      if (!supportsAutoRouting(kind, models)) return null
      const fastModel = findFamily(models, /(?:^|-)(?:flash|mini|fast|lite|chat)(?:$|-)/i)
      const deepModel = findFamily(models, /(?:^|-)(?:pro|reasoner|r1|max|ultra)(?:$|-)/i)
      const defId = splitSpec(opts.defaultModel, 'reasonix').model
      const defModel = defId ? models.find((m) => m.id === defId) : undefined
      const chosen =
        tier === 'fast'
          ? fastModel ?? pool[0]
          : tier === 'deep'
            ? deepModel ?? pool[pool.length - 1]
            : defModel ?? fastModel ?? pool[0]
      if (!chosen) return null
      const effort = chosen.efforts && chosen.efforts.length > 1 ? pickEffort(chosen.efforts, tier, chosen.defaultEffort) : null
      return joinSpec(chosen.id, effort)
    }
  }
}

/**
 * Returns true when an account has enough distinct models or reasoning-effort levels
 * for Auto routing to provide meaningful tier differentiation.
 */
export function supportsAutoRouting(kind: ProfileKind, rawModels: readonly ModelOption[]): boolean {
  const models = rawModels.filter((m) => m.id && !isAutoModel(m.id))
  if (!models.length) return false
  if (models.some((m) => (m.efforts?.length ?? 0) > 1)) return true
  if (kind === 'codex') return true
  const uniqueIds = new Set(
    models.map((m) => {
      // Collapse Claude family aliases with their concrete versioned counterparts when counting diversity.
      if (kind === 'claude' || kind === 'kiro') {
        if (/(?:^|-)opus(?:$|-)/i.test(m.id)) return 'opus'
        if (/(?:^|-)sonnet(?:$|-)/i.test(m.id)) return 'sonnet'
        if (/(?:^|-)haiku(?:$|-)/i.test(m.id)) return 'haiku'
      }
      return m.id
    })
  )
  return uniqueIds.size >= 2
}
