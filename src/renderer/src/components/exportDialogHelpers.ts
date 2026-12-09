import type { Thread } from '@shared/chat'
import { toPosixPath } from '@shared/fileResolve'

export type CheckState = 'checked' | 'indeterminate' | 'unchecked'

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

/** Real persisted message count: loaded threads use memory length, lazy summaries use `messageCount`. */
export function resolveThreadMessageCount(th: Pick<Thread, 'messages' | 'history' | 'messageCount'>): number {
  return th.messageCount !== undefined ? th.messageCount : th.messages.length + (th.history?.length ?? 0)
}

/** Default selection when opening Export Dialog: only the currently active non-preview thread, else empty. */
export function defaultExportSelection<T extends Pick<Thread, 'id' | 'preview'>>(
  threads: readonly T[],
  activeId: string | null | undefined
): Set<string> {
  if (!activeId) return new Set()
  const hit = threads.find((th) => th.id === activeId && !th.preview)
  return hit ? new Set([hit.id]) : new Set()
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

/** Filters project groups by search query matching thread title or project name (case-insensitive). */
export function filterExportProjectGroups<T extends Pick<Thread, 'id' | 'title' | 'projectDir'>>(
  groups: readonly ExportProjectGroup<T>[],
  query: string,
  noProjectLabel: string
): ExportProjectGroup<T>[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return [...groups]

  const result: ExportProjectGroup<T>[] = []
  for (const group of groups) {
    const projectLabel = (group.name ?? noProjectLabel).toLowerCase()
    const disambiguator = (group.disambiguator ?? '').toLowerCase()
    const projectHaystack = `${projectLabel} ${disambiguator}`
    const items = group.items.filter((th) => {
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
 * preserving selection state of threads outside the current search filter.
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
