import { describe, expect, it } from 'vitest'
import {
  clampFileTreeWidth,
  clampPanelHeight,
  clampPanelWidth,
  defaultPanelWidth,
  EDITOR_CHAT_MIN_W,
  EDITOR_LAYOUT_STORAGE_KEY,
  EDITOR_PANEL_DEFAULT_RATIO,
  EDITOR_PANEL_DEFAULT_W,
  EDITOR_PANEL_MIN_W,
  EDITOR_PANEL_RESET_RATIO,
  EDITOR_SIDEBAR_AUTOCOLLAPSE_THRESHOLD,
  EDITOR_TREE_DEFAULT_W,
  loadEditorLayoutPrefs,
  maxPanelWidth,
  resolveEditorSafeAreaTarget,
  resolveTrafficLightOwner,
  saveEditorLayoutPrefs,
  setEditorDockPosition,
  shouldAutoCollapseSidebar,
  toggleEditorMaximized,
  type EditorDockPosition,
  type EditorFileTreePosition,
  type TrafficLightOwner
} from './editorLayout'

const cases: Array<[boolean, boolean, EditorDockPosition, TrafficLightOwner]> = [
  [true, false, 'maximized', 'sidebar'],
  [true, true, 'right', 'sidebar'],
  [true, true, 'left', 'sidebar'],
  [true, true, 'bottom', 'sidebar'],
  [true, true, 'maximized', 'editor'],
  [false, false, 'left', 'chat'],
  [false, true, 'right', 'chat'],
  [false, true, 'left', 'editor'],
  [false, true, 'bottom', 'chat'],
  [false, true, 'maximized', 'editor']
]

describe('resolveTrafficLightOwner', () => {
  it.each(cases)('sidebar=%s editor=%s dock=%s gives the safe area to %s', (sidebarOpen, editorOpen, dockPosition, expected) => {
    const placement = { sidebarOpen, editorOpen, dockPosition }
    expect(resolveTrafficLightOwner({ ...placement, platform: 'darwin', isFullScreen: false })).toBe(expected)
    expect(resolveTrafficLightOwner({ ...placement, platform: 'darwin', isFullScreen: true })).toBe('none')
    expect(resolveTrafficLightOwner({ ...placement, platform: 'win32', isFullScreen: false })).toBe('none')
    expect(resolveTrafficLightOwner({ ...placement, platform: 'linux', isFullScreen: false })).toBe('none')
  })
})

describe('resolveEditorSafeAreaTarget', () => {
  it.each(cases)('routes the safe area within the editor for sidebar=%s, editor=%s, dock=%s', (sidebarOpen, editorOpen, dockPosition, owner) => {
    for (const treeOpen of [false, true]) {
      for (const fileTreePosition of ['left', 'right'] as const satisfies readonly EditorFileTreePosition[]) {
        const placement = { treeOpen, fileTreePosition }
        const needsTrafficLightSafeArea = owner === 'editor'
        expect(resolveEditorSafeAreaTarget({ ...placement, needsTrafficLightSafeArea })).toBe(
          owner !== 'editor' ? 'none' : treeOpen && fileTreePosition === 'left' ? 'tree' : 'editor'
        )
        expect(resolveEditorSafeAreaTarget({ ...placement, needsTrafficLightSafeArea: false })).toBe('none')
      }
    }
  })
})

describe('workspace split sizes', () => {
  it.each([
    { clamp: clampPanelHeight, min: 200, max: 900, defaultSize: 340, reserve: 220 },
    { clamp: clampFileTreeWidth, min: 160, max: 360, defaultSize: EDITOR_TREE_DEFAULT_W, reserve: 180 }
  ])('clamps to [$min, $max] and reserves $reserve when space is limited', ({ clamp, min, max, defaultSize, reserve }) => {
    expect(clamp(-100)).toBe(min)
    expect(clamp(3000)).toBe(max)
    expect(clamp(NaN)).toBe(defaultSize)
    expect(clamp(Infinity)).toBe(defaultSize)
    expect(clamp(max, reserve + min + 15)).toBe(min + 15)
    expect(clamp(defaultSize, reserve + min - 15)).toBe(min - 15)
    expect(clamp(defaultSize, reserve - 10)).toBe(0)
  })

  it.each([
    { containerWidth: 1280, expectedDefault: Math.round(1280 * EDITOR_PANEL_DEFAULT_RATIO), expectedReset: Math.round(1280 * EDITOR_PANEL_RESET_RATIO), expectedMax: 1280 - EDITOR_CHAT_MIN_W },
    { containerWidth: 1440, expectedDefault: Math.round(1440 * EDITOR_PANEL_DEFAULT_RATIO), expectedReset: Math.round(1440 * EDITOR_PANEL_RESET_RATIO), expectedMax: 1440 - EDITOR_CHAT_MIN_W },
    { containerWidth: 1920, expectedDefault: Math.round(1920 * EDITOR_PANEL_DEFAULT_RATIO), expectedReset: Math.round(1920 * EDITOR_PANEL_RESET_RATIO), expectedMax: 1920 - EDITOR_CHAT_MIN_W }
  ])('uses 55%–60% default split and keeps chat >= 380px guardrail at $containerWidth px', ({
    containerWidth, expectedDefault, expectedReset, expectedMax
  }) => {
    expect(EDITOR_CHAT_MIN_W).toBe(380)
    expect(EDITOR_PANEL_DEFAULT_RATIO).toBeGreaterThanOrEqual(0.55)
    expect(EDITOR_PANEL_DEFAULT_RATIO).toBeLessThanOrEqual(0.6)
    expect(defaultPanelWidth(containerWidth)).toBe(expectedDefault)
    expect(defaultPanelWidth(containerWidth, EDITOR_PANEL_RESET_RATIO)).toBe(expectedReset)
    expect(maxPanelWidth(containerWidth)).toBe(expectedMax)
    const draggedMax = clampPanelWidth(3000, containerWidth)
    expect(draggedMax).toBe(expectedMax)
    expect(containerWidth - draggedMax).toBeGreaterThanOrEqual(EDITOR_CHAT_MIN_W)
  })

  it('auto-collapses project sidebar only when opening side-docked editor on narrow workspaces', () => {
    expect(shouldAutoCollapseSidebar({ layoutWidth: EDITOR_SIDEBAR_AUTOCOLLAPSE_THRESHOLD - 1, sidebarOpen: true, dockPosition: 'right' })).toBe(true)
    expect(shouldAutoCollapseSidebar({ layoutWidth: EDITOR_SIDEBAR_AUTOCOLLAPSE_THRESHOLD - 1, sidebarOpen: true, dockPosition: 'left' })).toBe(true)
    expect(shouldAutoCollapseSidebar({ layoutWidth: EDITOR_SIDEBAR_AUTOCOLLAPSE_THRESHOLD, sidebarOpen: true, dockPosition: 'right' })).toBe(false)
    expect(shouldAutoCollapseSidebar({ layoutWidth: 700, sidebarOpen: false, dockPosition: 'right' })).toBe(false)
    expect(shouldAutoCollapseSidebar({ layoutWidth: 700, sidebarOpen: true, dockPosition: 'bottom' })).toBe(false)
    expect(shouldAutoCollapseSidebar({ layoutWidth: 700, sidebarOpen: true, dockPosition: 'maximized' })).toBe(false)
  })

  it('clamps panelWidth safely when window shrinks or inputs are invalid', () => {
    expect(defaultPanelWidth()).toBe(EDITOR_PANEL_DEFAULT_W)
    expect(clampPanelWidth(-100)).toBe(EDITOR_PANEL_MIN_W)
    expect(clampPanelWidth(NaN)).toBe(EDITOR_PANEL_DEFAULT_W)
    expect(clampPanelWidth(Infinity)).toBe(EDITOR_PANEL_DEFAULT_W)
    // Wide saved preference survives load without containerWidth and clamps cleanly on narrow windows
    expect(clampPanelWidth(1500)).toBe(1500)
    for (const shrunkWidth of [1440, 1280, 960, 720, EDITOR_CHAT_MIN_W + EDITOR_PANEL_MIN_W - 20, EDITOR_CHAT_MIN_W]) {
      const clamped = clampPanelWidth(1500, shrunkWidth)
      expect(clamped).toBe(shrunkWidth - EDITOR_CHAT_MIN_W)
      expect(shrunkWidth - clamped).toBeGreaterThanOrEqual(EDITOR_CHAT_MIN_W)
    }
    expect(clampPanelWidth(640, EDITOR_CHAT_MIN_W + EDITOR_PANEL_MIN_W - 20)).toBe(EDITOR_PANEL_MIN_W - 20)
    expect(clampPanelWidth(640, EDITOR_CHAT_MIN_W - 10)).toBe(0)
  })
})

function makeStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }
  }
}

describe('editor layout preferences', () => {
  it.each(['left', 'right', 'bottom'] as const)('restores %s after maximizing', (dock) => {
    const prefs = setEditorDockPosition(loadEditorLayoutPrefs(makeStorage()), dock)
    const maximized = toggleEditorMaximized(prefs)
    expect(maximized).toMatchObject({ dockPosition: 'maximized', previousDockPosition: dock })
    expect(setEditorDockPosition(maximized, 'maximized')).toBe(maximized)
    expect(toggleEditorMaximized(maximized)).toEqual(prefs)
    expect(setEditorDockPosition(maximized, 'bottom').previousDockPosition).toBe('bottom')
  })

  it('round trips all layout preferences and restores the saved position after maximizing', () => {
    const storage = makeStorage()
    const prefs = {
      ...loadEditorLayoutPrefs(storage),
      dockPosition: 'maximized',
      previousDockPosition: 'bottom',
      fileTreePosition: 'right',
      fileTreeVisible: false,
      panelWidth: 1320,
      panelHeight: 260,
      fileTreeWidth: 280
    } as const
    saveEditorLayoutPrefs(prefs, storage)
    expect(loadEditorLayoutPrefs(storage)).toEqual(prefs)
    expect(toggleEditorMaximized(loadEditorLayoutPrefs(storage)).dockPosition).toBe('bottom')
  })

  it('loads the old width only when the new key is absent and defaults unset panelWidth to null', () => {
    const storage = makeStorage({ 'agentswitch.editorWidth': '620' })
    expect(loadEditorLayoutPrefs(storage).panelWidth).toBe(620)
    storage.setItem(EDITOR_LAYOUT_STORAGE_KEY, '{}')
    expect(loadEditorLayoutPrefs(storage).panelWidth).toBeNull()
  })

  it('clamps oversized cached localStorage widths to preserve chat min width', () => {
    const legacyStorage = makeStorage({ 'agentswitch.editorWidth': '1100' })
    const legacyLoaded = loadEditorLayoutPrefs(legacyStorage, 1280)
    expect(legacyLoaded.panelWidth).toBe(1280 - EDITOR_CHAT_MIN_W)
    expect(1280 - (legacyLoaded.panelWidth ?? 0)).toBeGreaterThanOrEqual(EDITOR_CHAT_MIN_W)

    const v1Storage = makeStorage({
      [EDITOR_LAYOUT_STORAGE_KEY]: JSON.stringify({ dockPosition: 'right', panelWidth: 980 })
    })
    const v1Loaded = loadEditorLayoutPrefs(v1Storage, 1280)
    expect(v1Loaded.panelWidth).toBe(1280 - EDITOR_CHAT_MIN_W)
    expect(clampPanelWidth(loadEditorLayoutPrefs(v1Storage).panelWidth!, 960)).toBe(960 - EDITOR_CHAT_MIN_W)
  })

  it('handles malformed JSON, invalid fields and storage errors', () => {
    const defaults = loadEditorLayoutPrefs(makeStorage())
    expect(defaults.panelWidth).toBeNull()
    expect(defaults.fileTreeWidth).toBe(EDITOR_TREE_DEFAULT_W)
    expect(loadEditorLayoutPrefs(makeStorage({ [EDITOR_LAYOUT_STORAGE_KEY]: '{broken' }))).toEqual(defaults)
    expect(loadEditorLayoutPrefs(makeStorage({ [EDITOR_LAYOUT_STORAGE_KEY]: 'null' }))).toEqual(defaults)
    expect(loadEditorLayoutPrefs(makeStorage({ [EDITOR_LAYOUT_STORAGE_KEY]: JSON.stringify({
      dockPosition: 'top', previousDockPosition: 'maximized', fileTreePosition: 'bottom', fileTreeVisible: 0,
      panelWidth: 8, panelHeight: 1000, fileTreeWidth: '220'
    }) }))).toEqual({ ...defaults, panelWidth: EDITOR_PANEL_MIN_W, panelHeight: 900 })
    const fail = () => { throw new Error('unavailable') }
    const storage = { getItem: fail, setItem: fail }
    expect(loadEditorLayoutPrefs(storage)).toEqual(defaults)
    expect(() => saveEditorLayoutPrefs(defaults, storage)).not.toThrow()
  })
})
