import { describe, expect, it } from 'vitest'
import type { Message, Thread } from '@shared/chat'
import {
  applyVisibleSelection,
  buildExportProjectGroups,
  defaultExportSelection,
  filterExportProjectGroups,
  groupCheckState,
  resolveThreadMessageCount,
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

describe('exportDialogHelpers', () => {
  it('resolves true message counts for both lazy summaries and loaded threads', () => {
    const lazy = makeThread({ id: 'lazy', messages: [], messageCount: 14 })
    const loaded = makeThread({ id: 'loaded', messages: [dummyMsg, dummyMsg], history: [dummyMsg] })
    const emptyLoaded = makeThread({ id: 'empty', messages: [] })

    expect(resolveThreadMessageCount(lazy)).toBe(14)
    expect(resolveThreadMessageCount(loaded)).toBe(3)
    expect(resolveThreadMessageCount(emptyLoaded)).toBe(0)
  })

  it('defaults selection to only the active non-preview thread', () => {
    const threads = [
      makeThread({ id: 'a' }),
      makeThread({ id: 'b' }),
      makeThread({ id: 'p', preview: true })
    ]
    expect([...defaultExportSelection(threads, 'b')]).toEqual(['b'])
    expect([...defaultExportSelection(threads, 'p')]).toEqual([])
    expect([...defaultExportSelection(threads, null)]).toEqual([])
    expect([...defaultExportSelection(threads, 'missing')]).toEqual([])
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

  it('filters by title or project name and scopes select-all/select-none to visible threads', () => {
    const threads = [
      makeThread({ id: 'a1', title: 'Fix login bug', projectDir: '/repos/alpha' }),
      makeThread({ id: 'a2', title: 'Refactor store', projectDir: '/repos/alpha' }),
      makeThread({ id: 'b1', title: 'Login design', projectDir: '/repos/beta' })
    ]
    const groups = buildExportProjectGroups(threads)

    const byTitle = filterExportProjectGroups(groups, 'login', 'No project')
    expect(byTitle.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1', 'b1'])

    const byProject = filterExportProjectGroups(groups, 'alpha', 'No project')
    expect(byProject.flatMap((g) => g.items.map((th) => th.id))).toEqual(['a1', 'a2'])

    // Pre-existing hidden selection ('a2') must be preserved when toggling visible ('a1', 'b1').
    const initial = new Set(['a2'])
    const selectedVisible = applyVisibleSelection(['a1', 'b1'], initial, true)
    expect([...selectedVisible].sort()).toEqual(['a1', 'a2', 'b1'])

    const clearedVisible = applyVisibleSelection(['a1', 'b1'], selectedVisible, false)
    expect([...clearedVisible]).toEqual(['a2'])
  })
})
