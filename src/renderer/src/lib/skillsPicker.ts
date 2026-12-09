import type { Locale } from '@shared/i18n'
import type { ExtOverview, SkillItem } from '@shared/types'
import {
  buildCommandMenuView, extensionPack, extensionPackLabel,
  type CommandMenuGroup, type CommandMenuView, type QuickCapabilityItem
} from './slashTrigger'

/**
 * View model of the composer `+ → 添加技能 (Skills)` picker. Unlike the `/` panel it lists only
 * skills of the global library (enabled ones, plus the open project's) — never built-in quick
 * actions such as `/compact` — and can be narrowed with filter chips (pinned, project, packs).
 */

export const SKILL_CHIP_ALL = 'all'
export const SKILL_CHIP_PINNED = 'pinned'
/** Same id `catalogToOverview` gives project skills, so it also works as a pack filter. */
export const SKILL_CHIP_PROJECT = 'project'

export interface SkillChip {
  id: string
  label: string
  count: number
}

type SkillEntry = Extract<QuickCapabilityItem, { type: 'skills' }>

const packIdOf = (item: SkillItem): string => extensionPack(item).id

/** Filter chips: all, pinned, current project (when present), then packs by size. */
export function skillPickerChips(overview: ExtOverview | null, pins: readonly string[], locale: Locale, labels: { all: string; pinned: string; project: string }): SkillChip[] {
  const skills = overview?.skills ?? []
  const pinned = new Set(pins)
  const chips: SkillChip[] = [
    { id: SKILL_CHIP_ALL, label: labels.all, count: skills.length },
    { id: SKILL_CHIP_PINNED, label: labels.pinned, count: skills.filter((item) => pinned.has(item.name)).length }
  ]
  const packs = new Map<string, SkillChip>()
  let project = 0
  for (const item of skills) {
    const pack = extensionPack(item)
    if (pack.id === SKILL_CHIP_PROJECT) {
      project++
      continue
    }
    const chip = packs.get(pack.id) ?? { id: pack.id, label: extensionPackLabel(pack, locale), count: 0 }
    chip.count++
    packs.set(pack.id, chip)
  }
  if (project) chips.push({ id: SKILL_CHIP_PROJECT, label: labels.project, count: project })
  chips.push(...[...packs.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, locale)))
  return chips
}

function chipMatches(entry: QuickCapabilityItem, chip: string, pinned: ReadonlySet<string>): entry is SkillEntry {
  if (entry.type !== 'skills') return false
  if (chip === SKILL_CHIP_ALL) return true
  if (chip === SKILL_CHIP_PINNED) return pinned.has(entry.item.name)
  return packIdOf(entry.item) === chip
}

/** Grouped + flat entries of the picker for the query and chip. */
export function skillsPickerView(overview: ExtOverview | null, options: {
  query: string
  chip: string
  pins: string[]
  recentIds?: string[]
  locale: Locale
}): CommandMenuView {
  const { query, chip, pins, recentIds = [], locale } = options
  // No built-ins: `/compact` belongs to the `/` panel only.
  const view = buildCommandMenuView(overview, [], { query, pinned: pins, recentIds, locale, category: 'skills' })
  const pinned = new Set(pins)
  const groups: CommandMenuGroup[] = []
  for (const group of view.groups) {
    const items = group.items.filter((entry) => chipMatches(entry, chip, pinned))
    if (items.length) groups.push({ ...group, items })
  }
  return { ...view, groups, flat: groups.flatMap((group) => group.items) }
}
