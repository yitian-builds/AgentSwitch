import { describe, expect, it } from 'vitest'
import type { Message, Thread } from '@shared/chat'
import {
  applyVisibleSelection,
  buildExportProjectGroups,
  defaultExportCollapsedGroups,
  defaultExportSelection,
  filterExportProjectGroups,
  groupCheckState,
  isModifiedInLast7Days,
  isModifiedToday,
  localDayStart,
  resolveThreadMessageCount,
  selectOnlyToday,
  toggleGroupSelection
} from './exportDialogHelpers'

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    title: overrides.id,
    projectDir: null,
    workdir: null,
    messages: [],
    participants: [],
    driver: { profileId: null, model: null },
    activeTurn: null,
    pause: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  }
}

const dummyMsg = { role: 'system', id: 'm1', turnId: '', kind: 'compact', createdAt: 1 } as Message

// Fixed local-time anchor: 2026-06-15 14:30:00.000 in the current machine's local timezone.
const NOW = new Date(2026, 5, 15, 14, 30, 0, 0).getTime()
const TODAY_START = new Date(2026, 5, 15, 0, 0, 0, 0).getTime()
const YESTERDAY_END = new Date(2026, 5, 14, 23, 59, 59, 999).getTime()
const SIX_DAYS_AGO_START = new Date(2026, 5, 9, 0, 0, 0, 0).getTime()
const SEVEN_DAYS_AGO_END = new Date(2026, 5, 8, 23, 59, 59, 999).getTime()

describe('exportDialogHelpers', () => {
  it('resolves true message counts for both lazy summaries and loaded threads', () => {
    const lazy = makeThread({ id: 'lazy', messages: [], messageCount: 14 })
    const loaded = makeThread({ id: 'loaded', messages: [dummyMsg, dummyMsg], history: [dummyMsg] })
    const emptyLoaded = makeThread({ id: 'empty', messages: [] })

    expect(resolveThreadMessageCount(lazy)).toBe(14)
    expect(resolveThreadMessageCount(loaded)).toBe(3)
    expect(resolveThreadMessageCount(emptyLoaded)).toBe(0)
  })

  it('uses local natural-day boundaries (00:00:00 today vs 23:59:59.999 yesterday) rather than rolling 24h', () => {
    expect(localDayStart(NOW, 0)).toBe(TODAY_START)
    expect(isModifiedToday(TODAY_START, NOW)).toBe(true)
    expect(isModifiedToday(NOW, NOW)).toBe(true)
    // Yesterday 23:59:59.999 is within rolling 24h of 14:30 today, but MUST NOT count as today.
    expect(isModifiedToday(YESTERDAY_END, NOW)).toBe(false)

    // 7-day window matches sidebar: today + previous 6 local calendar days.
    expect(isModifiedInLast7Days(SIX_DAYS_AGO_START, NOW)).toBe(true)
    expect(isModifiedInLast7Days(SEVEN_DAYS_AGO_END, NOW)).toBe(false)
  })

  it('defaults selection to all today-modified threads when present, else falls back to active non-preview thread', () => {
    const withToday = [
      makeThread({ id: 't1', updatedAt: TODAY_START }),
      makeThread({ id: 't2', updatedAt: NOW - 1000 }),
      makeThread({ id: 'p-today', preview: true, updatedAt: NOW }),
      makeThread({ id: 'old-active', updatedAt: YESTERDAY_END })
    ]
    expect([...defaultExportSelection(withToday, 'old-active', NOW)]).toEqual(['t1', 't2'])
    expect([...selectOnlyToday(withToday, NOW)]).toEqual(['t1', 't2'])

    const withoutToday = [
      makeThread({ id: 'a', updatedAt: YESTERDAY_END }),
      makeThread({ id: 'b', updatedAt: SEVEN_DAYS_AGO_END }),
      makeThread({ id: 'p', preview: true, updatedAt: YESTERDAY_END })
    ]
    expect([...defaultExportSelection(withoutToday, 'b', NOW)]).toEqual(['b'])
    expect([...defaultExportSelection(withoutToday, 'p', NOW)]).toEqual([])
    expect([...defaultExportSelection(withoutToday, null, NOW)]).toEqual([])
    expect([...defaultExportSelection(withoutToday, 'missing', NOW)]).toEqual([])
    expect([...selectOnlyToday(withoutToday, NOW)]).toEqual([])
  })

  it('defaults collapsed groups to hide only projects with zero today-modified threads when today has activity', () => {
    const groupsWithToday = buildExportProjectGroups([
      makeThread({ id: 'a1', projectDir: '/repos/alpha', updatedAt: NOW }),
      makeThread({ id: 'a2', projectDir: '/repos/alpha', updatedAt: YESTERDAY_END }),
      makeThread({ id: 'b1', projectDir: '/repos/beta', updatedAt: YESTERDAY_END }),
      makeThread({ id: 'n1', projectDir: null, updatedAt: SEVEN_DAYS_AGO_END })
    ])
    expect([...defaultExportCollapsedGroups(groupsWithToday, NOW)].sort()).toEqual(['', '/repos/beta'])

    const groupsWithoutToday = buildExportProjectGroups([
      makeThread({ id: 'a1', projectDir: '/repos/alpha', updatedAt: YESTERDAY_END }),
      makeThread({ id: 'b1', projectDir: '/repos/beta', updatedAt: SEVEN_DAYS_AGO_END })
    ])
    expect([...defaultExportCollapsedGroups(groupsWithoutToday, NOW)]).toEqual([])
  })

  it('computes tri-state project group checkbox and toggles group selection accurately', () => {
    const groupIds = ['t1', 't2', 't3']
    const base = new Set(['other'])

    expect(groupCheckState(groupIds, base)).toBe('unchecked')

    const allChecked = toggleGroupSelection(groupIds, base)
    expect(groupCheckState(groupIds, allChecked)).toBe('checked')
    expect([...allChecked].sort()).toEqual(['other', 't1', 't2', 't3'])

    const partial = new Set(['other', 't2'])
    expect(groupCheckState(groupIds, partial)).toBe('indeterminate')

    const fromPartial = toggleGroupSelection(groupIds, partial)
    expect(groupCheckState(groupIds, fromPartial)).toBe('checked')
    expect([...fromPartial].sort()).toEqual(['other', 't1', 't2', 't3'])

    const unchecked = toggleGroupSelection(groupIds, allChecked)
    expect(groupCheckState(groupIds, unchecked)).toBe('unchecked')
    expect([...unchecked]).toEqual(['other'])
  })

  it('builds clean project names and adds parent disambiguator only for duplicate basenames', () => {
    const threads = [
      makeThread({ id: '1', projectDir: '/repos/work/app' }),
      makeThread({ id: '2', projectDir: '/repos/personal/app' }),
      makeThread({ id: '3', projectDir: '/repos/work/docs' }),
      makeThread({ id: '4', projectDir: null })
    ]
    const groups = buildExportProjectGroups(threads)
    expect(groups.map((g) => ({ name: g.name, disambiguator: g.disambiguator }))).toEqual([
      { name: 'app', disambiguator: 'work' },
      { name: 'app', disambiguator: 'personal' },
      { name: 'docs', disambiguator: null },
      { name: null, disambiguator: null }
    ])
  })

  it('combines time filter + search query, hides empty projects, and scopes select-all/none to visible threads', () => {
    const threads = [
      makeThread({ id: 'a1', title: 'Fix login bug', projectDir: '/repos/alpha', updatedAt: NOW }),
      makeThread({ id: 'a2', title: 'Refactor store', projectDir: '/repos/alpha', updatedAt: YESTERDAY_END }),
      makeThread({ id: 'b1', title: 'Login design', projectDir: '/repos/beta', updatedAt: SIX_DAYS_AGO_START }),
      makeThread({ id: 'c1', title: 'Archive login', projectDir: '/repos/gamma', updatedAt: SEVEN_DAYS_AGO_END })
    ]
    const groups = buildExportProjectGroups(threads)

    const todayOnly = filterExportProjectGroups(groups, '', 'No project', 'today', NOW)
    expect(todayOnly.map((g) => g.name)).toEqual(['alpha'])
    expect(todayOnly.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1'])

    const last7dOnly = filterExportProjectGroups(groups, '', 'No project', '7d', NOW)
    expect(last7dOnly.map((g) => g.name)).toEqual(['alpha', 'beta'])
    expect(last7dOnly.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1', 'a2', 'b1'])

    const last7dSearch = filterExportProjectGroups(groups, 'login', 'No project', '7d', NOW)
    expect(last7dSearch.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1', 'b1'])

    const byProject = filterExportProjectGroups(groups, 'alpha', 'No project', 'all', NOW)
    expect(byProject.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1', 'a2'])

    // Pre-existing hidden selection ('c1') must be preserved when toggling visible ('a1', 'b1').
    const initial = new Set(['c1'])
    const selectedVisible = applyVisibleSelection(['a1', 'b1'], initial, true)
    expect([...selectedVisible].sort()).toEqual(['a1', 'b1', 'c1'])

    const clearedVisible = applyVisibleSelection(['a1', 'b1'], selectedVisible, false)
    expect([...clearedVisible]).toEqual(['c1'])
  })
})
