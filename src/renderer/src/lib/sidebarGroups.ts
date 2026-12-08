import type { ChatSearchHit, Thread } from '@shared/chat'

export const SIDEBAR_THREAD_LIMIT = 5
const COLLAPSED_PROJECTS_KEY = 'agentswitch.sidebar.collapsedProjects.v1'

type SidebarThread = Pick<Thread, 'id' | 'title' | 'projectDir' | 'updatedAt' | 'pinned' | 'preview' | 'archived' | 'archivedAt'>

interface SidebarGroupOptions {
  activeThreadId: string | null
  expandedProjects: ReadonlySet<string>
  collapsedProjects: ReadonlySet<string>
  query: string
  bodyMatches?: ReadonlySet<string>
  searchHits?: ReadonlyMap<string, ChatSearchHit>
}

function tokenizeQuery(query: string): string[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  return q.split(/\s+/).filter(Boolean)
}

function matchesTitleOrDir(title: string, dir: string, terms: readonly string[]): boolean {
  if (!terms.length) return true
  const lowerTitle = title.toLowerCase()
  const lowerDir = dir.toLowerCase()
  return terms.every((term) => lowerTitle.includes(term) || lowerDir.includes(term))
}

function compareThreadsWithSearch<T extends Pick<SidebarThread, 'id' | 'title' | 'updatedAt' | 'pinned'>>(
  a: T,
  b: T,
  terms: readonly string[],
  searchHits?: ReadonlyMap<string, ChatSearchHit>
): number {
  if (terms.length > 0) {
    const aHit = searchHits?.get(a.id)
    const bHit = searchHits?.get(b.id)
    const aTitleAll = terms.every((t) => a.title.toLowerCase().includes(t))
    const bTitleAll = terms.every((t) => b.title.toLowerCase().includes(t))
    if (aTitleAll !== bTitleAll) return aTitleAll ? -1 : 1
    const aTitleAny = aHit?.titleMatch ?? terms.some((t) => a.title.toLowerCase().includes(t))
    const bTitleAny = bHit?.titleMatch ?? terms.some((t) => b.title.toLowerCase().includes(t))
    if (aTitleAny !== bTitleAny) return aTitleAny ? -1 : 1
    const aCount = aHit?.matchCount ?? 0
    const bCount = bHit?.matchCount ?? 0
    if (aCount !== bCount) return bCount - aCount
  }
  return Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt
}

export function getSidebarGroups<T extends SidebarThread>(
  threads: readonly T[],
  { activeThreadId, expandedProjects, collapsedProjects, query, bodyMatches, searchHits }: SidebarGroupOptions
) {
  const q = query.trim().toLowerCase()
  const terms = tokenizeQuery(q)
  const byProject = new Map<string, T[]>()
  const archivedThreads: T[] = []

  // The first thread encountered for each project sets its position in the sidebar.
  for (const thread of [...threads].sort((a, b) => compareThreadsWithSearch(a, b, terms, searchHits))) {
    if (thread.preview) continue
    const dir = thread.projectDir ?? ''
    if (terms.length > 0 && !matchesTitleOrDir(thread.title, dir, terms) && !bodyMatches?.has(thread.id)) continue
    if (thread.archived) {
      archivedThreads.push(thread)
      continue
    }
    const group = byProject.get(dir)
    if (group) group.push(thread)
    else byProject.set(dir, [thread])
  }
  archivedThreads.sort((a, b) =>
    terms.length > 0
      ? compareThreadsWithSearch(a, b, terms, searchHits)
      : (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)
  )

  const groups = Array.from(byProject, ([dir, threads]) => {
    const collapsed = !q && collapsedProjects.has(dir)
    const extraThreadCount = q || collapsed ? 0 : Math.max(0, threads.length - SIDEBAR_THREAD_LIMIT)
    const expanded = extraThreadCount > 0 && expandedProjects.has(dir)
    let visibleThreads = collapsed ? [] : threads
    if (extraThreadCount > 0 && !expanded) {
      visibleThreads = threads.slice(0, SIDEBAR_THREAD_LIMIT)
      // Keep the selected chat visible within the limit, including after async restore.
      const selected = threads.find((thread, index) => index >= SIDEBAR_THREAD_LIMIT && thread.id === activeThreadId)
      if (selected) visibleThreads[SIDEBAR_THREAD_LIMIT - 1] = selected
    }
    return { dir, collapsed, expanded, extraThreadCount, visibleThreads }
  })

  return { groups, archivedThreads }
}

export type TimeGroupPeriod = 'today' | 'yesterday' | 'week' | 'month'

export interface TimeGroup<T> {
  /** Stable id used to remember the collapsed state: a period name or `m:YYYY-MM`. */
  key: string
  /** `calendar` groups are older than 30 days and bucketed by month. */
  period: TimeGroupPeriod | 'calendar'
  /** Local timestamp of the first day of the month, for `calendar` groups. */
  monthStart?: number
  threads: T[]
}

const TIME_GROUPS_KEY = 'agentswitch.sidebar.timeGroups.v1'

/** Recent periods start open; month buckets start folded so long histories stay compact. */
export function isTimeGroupCollapsed(key: string, overrides: Readonly<Record<string, boolean>>): boolean {
  return overrides[key] ?? key.startsWith('m:')
}

export function getTimeGroupedThreads<T extends Omit<SidebarThread, 'projectDir'>>(
  threads: readonly T[],
  query: string,
  now: number,
  bodyMatches?: ReadonlySet<string>,
  searchHits?: ReadonlyMap<string, ChatSearchHit>
): TimeGroup<T>[] {
  const q = query.trim().toLowerCase()
  const terms = tokenizeQuery(q)
  const dayStart = (daysAgo: number) => {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() - daysAgo)
    return d.getTime()
  }
  const recent: Array<{ period: TimeGroupPeriod; since: number }> = [
    { period: 'today', since: dayStart(0) },
    { period: 'yesterday', since: dayStart(1) },
    { period: 'week', since: dayStart(6) },
    { period: 'month', since: dayStart(29) }
  ]
  const matching = threads.filter(
    (thread) =>
      !thread.archived &&
      !thread.preview &&
      (matchesTitleOrDir(thread.title, '', terms) || bodyMatches?.has(thread.id))
  )
  matching.sort((a, b) => compareThreadsWithSearch(a, b, terms, searchHits))

  const groups = new Map<string, TimeGroup<T>>()
  for (const thread of matching) {
    const bucket = recent.find(({ since }) => thread.updatedAt >= since)
    let key: string
    let group: TimeGroup<T>
    if (bucket) {
      key = bucket.period
      group = { key, period: bucket.period, threads: [] }
    } else {
      const d = new Date(thread.updatedAt)
      key = `m:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      group = { key, period: 'calendar', monthStart: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), threads: [] }
    }
    const existing = groups.get(key)
    if (existing) existing.threads.push(thread)
    else groups.set(key, { ...group, threads: [thread] })
  }
  const order = (g: TimeGroup<T>) =>
    g.period === 'calendar' ? -(g.monthStart ?? 0) : recent.findIndex((r) => r.period === g.period) - 1e15
  return [...groups.values()].sort((a, b) => order(a) - order(b))
}

export function loadTimeGroupState(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TIME_GROUPS_KEY) ?? '{}')
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      return Object.fromEntries(Object.entries(saved).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'))
    }
  } catch {
    // Fall back to the defaults if storage is unavailable or invalid.
  }
  return {}
}

export function saveTimeGroupState(state: Readonly<Record<string, boolean>>): void {
  try {
    localStorage.setItem(TIME_GROUPS_KEY, JSON.stringify(state))
  } catch {
    // Keep the current sidebar usable when storage is unavailable.
  }
}

export function loadCollapsedProjects(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]')
    if (Array.isArray(saved)) return new Set(saved.filter((dir): dir is string => typeof dir === 'string'))
  } catch {
    // Start with all projects open if storage is unavailable or invalid.
  }
  return new Set()
}

export function saveCollapsedProjects(projects: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...projects]))
  } catch {
    // Keep the current sidebar usable when storage is unavailable.
  }
}
