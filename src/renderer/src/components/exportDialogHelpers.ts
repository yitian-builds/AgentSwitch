import type { Thread } from '@shared/chat'
import { toPosixPath } from '@shared/fileResolve'

export type CheckState = 'checked' | 'indeterminate' | 'unchecked'
export type ExportTimeFilter = 'all' | 'today' | '7d'

export interface ExportProjectGroup<T extends Pick<Thread, 'id' | 'title' | 'projectDir'>> {
  key: string
  dir: string | null
  /** Clean project basename, or null when the thread has no project folder. */
  name: string | null
  /** Minimal parent folder name shown only when another group shares the same basename. */
  disambiguator: string | null
  items: T[]
}

export function pathSegments(dir: string | null | undefined): string[] {
  if (!dir) return []
  return toPosixPath(dir).split('/').filter(Boolean)
}

export function projectBaseName(dir: string | null | undefined): string | null {
  const segments = pathSegments(dir)
  return segments.length ? segments[segments.length - 1] : null
}

/**
 * Local calendar-day start timestamp (`00:00:00.000` in local timezone) for `daysAgo` days before `now`.
 * Strictly aligned with `sidebarGroups.ts` natural-day boundaries (never UTC midnight or rolling 24h).
 */
export function localDayStart(now: number, daysAgo = 0): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - daysAgo)
  return d.getTime()
}

/** True if `updatedAt` falls on or after local today 00:00:00. */
export function isModifiedToday(updatedAt: number, now = Date.now()): boolean {
  return updatedAt >= localDayStart(now, 0)
}

/** True if `updatedAt` falls within the last 7 local calendar days (today + prior 6 days). */
export function isModifiedInLast7Days(updatedAt: number, now = Date.now()): boolean {
  return updatedAt >= localDayStart(now, 6)
}

export function matchesExportTimeFilter(
  updatedAt: number,
  filter: ExportTimeFilter,
  now = Date.now()
): boolean {
  if (filter === 'all') return true
  if (filter === 'today') return isModifiedToday(updatedAt, now)
  return isModifiedInLast7Days(updatedAt, now)
}

/** Real persisted message count: loaded threads use memory length, lazy summaries use `messageCount`. */
export function resolveThreadMessageCount(th: Pick<Thread, 'messages' | 'history' | 'messageCount'>): number {
  return th.messageCount !== undefined ? th.messageCount : th.messages.length + (th.history?.length ?? 0)
}

/** Non-preview thread IDs modified on the current local calendar day. */
export function todayModifiedIds<T extends Pick<Thread, 'id' | 'preview' | 'updatedAt'>>(
  threads: readonly T[],
  now = Date.now()
): string[] {
  return threads
    .filter((th) => !th.preview && isModifiedToday(th.updatedAt, now))
    .map((th) => th.id)
}

/** Returns a selection set containing strictly today's modified non-preview threads. */
export function selectOnlyToday<T extends Pick<Thread, 'id' | 'preview' | 'updatedAt'>>(
  threads: readonly T[],
  now = Date.now()
): Set<string> {
  return new Set(todayModifiedIds(threads, now))
}

/**
 * Smart default selection when opening Export Dialog:
 * - If any non-preview threads were modified today (local natural day), select ONLY all of today's threads.
 * - Otherwise fall back to selecting only the currently active non-preview thread (or empty if none).
 */
export function defaultExportSelection<T extends Pick<Thread, 'id' | 'preview' | 'updatedAt'>>(
  threads: readonly T[],
  activeId: string | null | undefined,
  now = Date.now()
): Set<string> {
  const todayIds = todayModifiedIds(threads, now)
  if (todayIds.length > 0) return new Set(todayIds)
  if (!activeId) return new Set()
  const hit = threads.find((th) => th.id === activeId && !th.preview)
  return hit ? new Set([hit.id]) : new Set()
}

/**
 * Default collapsed project groups when opening Export Dialog:
 * - When today has modified threads, expand groups containing today's threads and collapse all other groups.
 * - When today has no modified threads, keep all groups expanded.
 */
export function defaultExportCollapsedGroups<
  T extends Pick<Thread, 'id' | 'title' | 'projectDir' | 'updatedAt'>
>(groups: readonly ExportProjectGroup<T>[], now = Date.now()): Set<string> {
  const hasAnyToday = groups.some((g) => g.items.some((th) => isModifiedToday(th.updatedAt, now)))
  if (!hasAnyToday) return new Set()
  const collapsed = new Set<string>()
  for (const g of groups) {
    if (!g.items.some((th) => isModifiedToday(th.updatedAt, now))) {
      collapsed.add(g.key)
    }
  }
  return collapsed
}

/**
 * Groups threads by `projectDir` (preserving input order) and computes minimal parent-folder
 * disambiguators only when two or more distinct directories share the same basename.
 */
export function buildExportProjectGroups<T extends Pick<Thread, 'id' | 'title' | 'projectDir'>>(
  threads: readonly T[]
): ExportProjectGroup<T>[] {
  const map = new Map<string, { dir: string | null; name: string | null; items: T[] }>()
  for (const th of threads) {
    const dir = th.projectDir ?? null
    const key = dir ?? ''
    const existing = map.get(key)
    if (existing) existing.items.push(th)
    else map.set(key, { dir, name: projectBaseName(dir), items: [th] })
  }

  const nameCounts = new Map<string, number>()
  for (const group of map.values()) {
    if (!group.name) continue
    nameCounts.set(group.name, (nameCounts.get(group.name) ?? 0) + 1)
  }

  return [...map.entries()].map(([key, group]) => {
    let disambiguator: string | null = null
    if (group.name && (nameCounts.get(group.name) ?? 0) > 1 && group.dir) {
      const segments = pathSegments(group.dir)
      if (segments.length >= 2) {
        disambiguator = segments[segments.length - 2]
      }
    }
    return {
      key,
      dir: group.dir,
      name: group.name,
      disambiguator,
      items: group.items
    }
  })
}

/**
 * Filters project groups by time range and search query (matching thread title or project name,
 * case-insensitive), automatically dropping groups that become empty.
 */
export function filterExportProjectGroups<
  T extends Pick<Thread, 'id' | 'title' | 'projectDir' | 'updatedAt'>
>(
  groups: readonly ExportProjectGroup<T>[],
  query: string,
  noProjectLabel: string,
  timeFilter: ExportTimeFilter = 'all',
  now = Date.now()
): ExportProjectGroup<T>[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length && timeFilter === 'all') return [...groups]

  const result: ExportProjectGroup<T>[] = []
  for (const group of groups) {
    const projectLabel = (group.name ?? noProjectLabel).toLowerCase()
    const disambiguator = (group.disambiguator ?? '').toLowerCase()
    const projectHaystack = `${projectLabel} ${disambiguator}`
    const items = group.items.filter((th) => {
      if (!matchesExportTimeFilter(th.updatedAt, timeFilter, now)) return false
      if (!terms.length) return true
      const title = th.title.toLowerCase()
      return terms.every((term) => title.includes(term) || projectHaystack.includes(term))
    })
    if (items.length) result.push({ ...group, items })
  }
  return result
}

/** Tri-state checkbox calculation for a group of items. */
export function groupCheckState(itemIds: readonly string[], selected: ReadonlySet<string>): CheckState {
  if (!itemIds.length) return 'unchecked'
  let checked = 0
  for (const id of itemIds) {
    if (selected.has(id)) checked++
  }
  if (checked === 0) return 'unchecked'
  if (checked === itemIds.length) return 'checked'
  return 'indeterminate'
}

/** Toggles all items in a group: checked -> uncheck all, unchecked/indeterminate -> check all. */
export function toggleGroupSelection(itemIds: readonly string[], selected: ReadonlySet<string>): Set<string> {
  const state = groupCheckState(itemIds, selected)
  const next = new Set(selected)
  if (state === 'checked') {
    for (const id of itemIds) next.delete(id)
  } else {
    for (const id of itemIds) next.add(id)
  }
  return next
}

/**
 * Selects or deselects only the currently visible (filtered) thread IDs,
 * preserving selection state of threads outside the current filter/search.
 */
export function applyVisibleSelection(
  visibleIds: readonly string[],
  selected: ReadonlySet<string>,
  select: boolean
): Set<string> {
  const next = new Set(selected)
  for (const id of visibleIds) {
    if (select) next.add(id)
    else next.delete(id)
  }
  return next
}
