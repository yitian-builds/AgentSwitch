import { describe, expect, it } from 'vitest'
import type { StorageLike } from './editorPersistence'
import {
  clampGitPaneWidth,
  clampGitSidebarWidth,
  GIT_MAIN_MIN_W,
  GIT_SIDEBAR_DEFAULT_W,
  GIT_SIDEBAR_MAX_RATIO,
  GIT_SIDEBAR_MIN_W,
  GIT_SIDEBAR_WIDTH_KEY,
  LEGACY_GIT_SIDEBAR_WIDTH_KEY,
  loadGitSidebarWidth,
  maxGitSidebarWidth,
  saveGitSidebarWidth
} from './gitWorkbenchLayout'

function createMemoryStorage(entries: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(entries))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) }
  }
}

describe('gitWorkbenchLayout sidebar width bounds', () => {
  it.each([
    { containerWidth: 960, expectedMax: Math.floor(Math.min(960 * GIT_SIDEBAR_MAX_RATIO, 960 - GIT_MAIN_MIN_W)) },
    { containerWidth: 1280, expectedMax: Math.floor(Math.min(1280 * GIT_SIDEBAR_MAX_RATIO, 1280 - GIT_MAIN_MIN_W)) },
    { containerWidth: 1600, expectedMax: Math.floor(Math.min(1600 * GIT_SIDEBAR_MAX_RATIO, 1600 - GIT_MAIN_MIN_W)) }
  ])('computes dynamic max width ($expectedMax px) at $containerWidth px container width', ({
    containerWidth, expectedMax
  }) => {
    expect(maxGitSidebarWidth(containerWidth)).toBe(expectedMax)
    expect(expectedMax).toBeGreaterThan(500)
    expect(clampGitSidebarWidth(2000, containerWidth)).toBe(expectedMax)
    expect(clampGitSidebarWidth(80, containerWidth)).toBe(GIT_SIDEBAR_MIN_W)
  })

  it('clamps safely when window shrinks and reserves main pane width', () => {
    expect(maxGitSidebarWidth(760)).toBe(760 - GIT_MAIN_MIN_W)
    expect(clampGitSidebarWidth(620, 760)).toBe(340)
    expect(clampGitSidebarWidth(620, 560)).toBe(140)
    expect(clampGitSidebarWidth(NaN, 1280)).toBe(GIT_SIDEBAR_DEFAULT_W)
    expect(clampGitSidebarWidth(620)).toBe(620)
  })

  it('persists, restores, migrates legacy key, and survives corrupt storage', () => {
    const empty = createMemoryStorage()
    expect(loadGitSidebarWidth(empty)).toBe(GIT_SIDEBAR_DEFAULT_W)

    saveGitSidebarWidth(540, empty)
    expect(empty.getItem(GIT_SIDEBAR_WIDTH_KEY)).toBe('540')
    expect(loadGitSidebarWidth(empty)).toBe(540)

    const legacy = createMemoryStorage({ [LEGACY_GIT_SIDEBAR_WIDTH_KEY]: '310' })
    expect(loadGitSidebarWidth(legacy)).toBe(310)

    const corrupt = createMemoryStorage({ [GIT_SIDEBAR_WIDTH_KEY]: 'invalid' })
    expect(loadGitSidebarWidth(corrupt)).toBe(GIT_SIDEBAR_DEFAULT_W)

    const throwing: StorageLike = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') }
    }
    expect(loadGitSidebarWidth(throwing)).toBe(GIT_SIDEBAR_DEFAULT_W)
    expect(() => saveGitSidebarWidth(480, throwing)).not.toThrow()
  })

  it('clamps secondary Git workbench panes dynamically without fixed pixel ceilings', () => {
    expect(clampGitPaneWidth(900, { min: 220, fallback: 320, minSibling: 360, containerWidth: 1400 })).toBe(770)
    expect(clampGitPaneWidth(100, { min: 220, fallback: 320, minSibling: 360, containerWidth: 1400 })).toBe(220)
    expect(clampGitPaneWidth(600, { min: 220, fallback: 320, minSibling: 360, containerWidth: 700 })).toBe(340)
  })
})
