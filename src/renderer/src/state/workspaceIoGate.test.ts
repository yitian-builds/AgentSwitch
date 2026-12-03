import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearProjectDirty,
  consumeProjectSearchDirty,
  evictCleanTabsLru,
  getProjectDirtyVersion,
  isProjectDirty,
  isWorkspacePanelActive,
  markProjectDirty,
  projectDirtyMap,
  resetWorkspaceIoGateForTest,
  runWithConcurrency
} from './workspaceIoGate'

beforeEach(() => {
  resetWorkspaceIoGateForTest()
})

describe('isWorkspacePanelActive gate', () => {
  it('returns true only when window is active, project matches active project, and panel is open', () => {
    expect(isWorkspacePanelActive('/proj/a', '/proj/a', true, true)).toBe(true)
    expect(isWorkspacePanelActive('/proj/a/', '/proj/a', true, true)).toBe(true)
    // Window unfocused or hidden -> false
    expect(isWorkspacePanelActive('/proj/a', '/proj/a', true, false)).toBe(false)
    // Panel collapsed -> false
    expect(isWorkspacePanelActive('/proj/a', '/proj/a', false, true)).toBe(false)
    // Background project -> false
    expect(isWorkspacePanelActive('/proj/a', '/proj/b', true, true)).toBe(false)
    // Missing project -> false
    expect(isWorkspacePanelActive(null, '/proj/a', true, true)).toBe(false)
  })
})

describe('projectDirtyMap & search dirty tracking (Scenario A & C)', () => {
  it('records dirty state and changed paths in memory without side effects and tracks search invalidation independently', () => {
    markProjectDirty('/proj/a/', 'src/index.ts')
    expect(isProjectDirty('/proj/a')).toBe(true)
    expect(getProjectDirtyVersion('/proj/a')).toBe(1)
    expect(projectDirtyMap.get('/proj/a')?.changedPaths.has('src/index.ts')).toBe(true)

    // Clearing tree dirty flag does not swallow the # search dirty flag.
    clearProjectDirty('/proj/a')
    expect(isProjectDirty('/proj/a')).toBe(false)
    expect(consumeProjectSearchDirty('/proj/a')).toBe(true)
    expect(consumeProjectSearchDirty('/proj/a')).toBe(false)
  })
})

describe('runWithConcurrency (Scenario B & E)', () => {
  it('limits in-flight directory scans to the concurrency cap and aborts cleanly on rapid switch', async () => {
    let active = 0
    let maxActive = 0
    const completed: number[] = []

    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      completed.push(item)
      active--
    })

    expect(maxActive).toBeLessThanOrEqual(3)
    expect(completed).toHaveLength(7)

    // Abort mid-batch (simulating rapid project switch / panel collapse)
    const controller = new AbortController()
    const startedAfterAbort: number[] = []
    await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item, signal) => {
      if (signal.aborted) return
      startedAfterAbort.push(item)
      if (item === 2) controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 15))
    }, controller.signal)

    expect(startedAfterAbort.length).toBeLessThan(6)
  })
})

describe('evictCleanTabsLru (Scenario B & D)', () => {
  interface MockTab {
    id: string
    status: 'ready' | 'unloaded'
    content: string
    savedContent: string
    lastAccessedAt: number
  }

  const isDirty = (tab: MockTab) => tab.status === 'ready' && tab.content !== tab.savedContent
  const evict = (tab: MockTab): MockTab => ({ ...tab, status: 'unloaded', content: '', savedContent: '' })

  it('evicts oldest non-active clean tabs beyond maxLoaded while protecting active and unsaved tabs', () => {
    const tabs: MockTab[] = Array.from({ length: 13 }, (_, i) => ({
      id: `tab-${i}`,
      status: 'ready',
      content: i === 0 ? 'unsaved draft' : `body-${i}`,
      savedContent: `body-${i}`,
      lastAccessedAt: 1000 + i
    }))

    // tab-0 is oldest AND unsaved (must NOT be evicted)
    // tab-1 is active (must NOT be evicted)
    // 12 clean ready tabs total -> excess is 2 -> tab-2 and tab-3 should be evicted
    const next = evictCleanTabsLru(tabs, 'tab-1', isDirty, evict, 10)
    expect(next.find((t) => t.id === 'tab-0')?.status).toBe('ready')
    expect(next.find((t) => t.id === 'tab-0')?.content).toBe('unsaved draft')
    expect(next.find((t) => t.id === 'tab-1')?.status).toBe('ready')
    expect(next.find((t) => t.id === 'tab-2')?.status).toBe('unloaded')
    expect(next.find((t) => t.id === 'tab-3')?.status).toBe('unloaded')
    expect(next.filter((t) => t.status === 'ready' && !isDirty(t))).toHaveLength(10)
  })
})
