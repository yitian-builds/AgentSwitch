import { describe, expect, it } from 'vitest'
import { Compartment, EditorState } from '@codemirror/state'
import { buildMinimapExtension, reconfigureMinimap } from './codeEditorMinimap'
import type { GitDiffHunk } from './editorGitDiff'
import {
  computeMinimapLayout,
  DEFAULT_EDITOR_MINIMAP,
  EDITOR_MINIMAP_STORAGE_KEY,
  loadEditorMinimap,
  mapGitHunksToMinimapMarkers,
  mapLineRangeToMinimapBand,
  MINIMAP_AUTO_HIDE_EDITOR_WIDTH,
  MINIMAP_SLIDER_MIN_HEIGHT,
  minimapDragDeltaToScrollTop,
  minimapYToScrollTop,
  resolveMinimapDiffIndicatorSide,
  saveEditorMinimap,
  shouldShowMinimap
} from './editorMinimap'
import type { StorageLike } from './editorPersistence'

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) }
  }
}

describe('editorMinimap persistence & auto-hide', () => {
  it('defaults to true and falls back safely on invalid or failing storage', () => {
    const storage = createMemoryStorage()
    expect(DEFAULT_EDITOR_MINIMAP).toBe(true)
    expect(loadEditorMinimap(storage)).toBe(true)
    expect(loadEditorMinimap(null)).toBe(true)

    storage.setItem(EDITOR_MINIMAP_STORAGE_KEY, 'corrupt')
    expect(loadEditorMinimap(storage)).toBe(true)

    const throwing: StorageLike = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') }
    }
    expect(loadEditorMinimap(throwing)).toBe(true)
    expect(() => saveEditorMinimap(false, throwing)).not.toThrow()
  })

  it('persists and restores boolean preference', () => {
    const storage = createMemoryStorage()
    saveEditorMinimap(false, storage)
    expect(storage.getItem(EDITOR_MINIMAP_STORAGE_KEY)).toBe('false')
    expect(loadEditorMinimap(storage)).toBe(false)

    saveEditorMinimap(true, storage)
    expect(storage.getItem(EDITOR_MINIMAP_STORAGE_KEY)).toBe('true')
    expect(loadEditorMinimap(storage)).toBe(true)
  })

  it('auto-hides minimap below editor width threshold and shows when wide enough', () => {
    expect(shouldShowMinimap(true, MINIMAP_AUTO_HIDE_EDITOR_WIDTH - 1)).toBe(false)
    expect(shouldShowMinimap(true, MINIMAP_AUTO_HIDE_EDITOR_WIDTH)).toBe(true)
    expect(shouldShowMinimap(true, 720)).toBe(true)
    expect(shouldShowMinimap(false, 720)).toBe(false)
    expect(shouldShowMinimap(true, NaN)).toBe(false)
  })

  it('places diff indicators on the right when docked left and on the left otherwise', () => {
    expect(resolveMinimapDiffIndicatorSide('left')).toBe('right')
    expect(resolveMinimapDiffIndicatorSide('right')).toBe('left')
    expect(resolveMinimapDiffIndicatorSide('bottom')).toBe('left')
    expect(resolveMinimapDiffIndicatorSide('maximized')).toBe('left')
  })
})

describe('editorMinimap layout & scroll mapping', () => {
  it('maps short files 1:1 from top and aligns slider endpoints precisely', () => {
    const topLayout = computeMinimapLayout({
      totalLines: 60,
      containerHeight: 500,
      scrollTop: 0,
      scrollHeight: 1200,
      clientHeight: 500
    })
    expect(topLayout.contentHeight).toBe(180)
    expect(topLayout.renderedHeight).toBe(180)
    expect(topLayout.canvasOffsetY).toBe(0)
    expect(topLayout.visibleStartLine).toBe(1)
    expect(topLayout.visibleEndLine).toBe(60)
    expect(topLayout.sliderTop).toBe(0)
    expect(topLayout.sliderHeight).toBeCloseTo((500 / 1200) * 180, 5)

    const bottomLayout = computeMinimapLayout({
      totalLines: 60,
      containerHeight: 500,
      scrollTop: 700,
      scrollHeight: 1200,
      clientHeight: 500
    })
    expect(bottomLayout.canvasOffsetY).toBe(0)
    expect(bottomLayout.sliderTop).toBeCloseTo(bottomLayout.renderedHeight - bottomLayout.sliderHeight, 5)
  })

  it('uses proportional sliding window for large files (>5000 lines) and maps click/drag accurately', () => {
    const totalLines = 8000
    const containerHeight = 600
    const scrollHeight = 160_000
    const clientHeight = 600
    const maxScroll = scrollHeight - clientHeight

    const start = computeMinimapLayout({ totalLines, containerHeight, scrollTop: 0, scrollHeight, clientHeight })
    expect(start.visibleStartLine).toBe(1)
    expect(start.visibleEndLine).toBe(200)
    expect(start.sliderHeight).toBe(MINIMAP_SLIDER_MIN_HEIGHT)
    expect(start.sliderTop).toBe(0)

    const mid = computeMinimapLayout({ totalLines, containerHeight, scrollTop: maxScroll / 2, scrollHeight, clientHeight })
    expect(mid.visibleStartLine).toBeGreaterThan(3800)
    expect(mid.visibleEndLine - mid.visibleStartLine).toBeLessThanOrEqual(205)
    expect(mid.sliderTop).toBeCloseTo(mid.sliderMaxTop / 2, 3)

    const end = computeMinimapLayout({ totalLines, containerHeight, scrollTop: maxScroll, scrollHeight, clientHeight })
    expect(end.visibleEndLine).toBe(totalLines)
    expect(end.sliderTop).toBeCloseTo(end.sliderMaxTop, 3)

    // Clicking middle of minimap jumps to middle of document
    const midTarget = minimapYToScrollTop(containerHeight / 2, start, scrollHeight, clientHeight)
    expect(midTarget).toBeCloseTo(maxScroll / 2, 0)

    // Dragging down by half the slider track advances scrollTop by half maxScroll
    const dragged = minimapDragDeltaToScrollTop(0, start.sliderMaxTop / 2, start, scrollHeight, clientHeight)
    expect(dragged).toBeCloseTo(maxScroll / 2, 0)
    // Clamps safely at boundaries
    expect(minimapDragDeltaToScrollTop(0, -500, start, scrollHeight, clientHeight)).toBe(0)
    expect(minimapDragDeltaToScrollTop(maxScroll, 500, end, scrollHeight, clientHeight)).toBe(maxScroll)
  })
})

describe('editorMinimap Git diff & cursor projection', () => {
  it('projects added, modified, and deleted Git diff hunks into visible minimap coordinates', () => {
    const layout = computeMinimapLayout({
      totalLines: 100,
      containerHeight: 400,
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 400
    })
    const hunks: GitDiffHunk[] = [
      { id: '1', type: 'added', startLine: 5, endLine: 10, oldLines: [], newLines: [] },
      { id: '2', type: 'modified', startLine: 20, endLine: 20, oldLines: ['a'], newLines: ['b'] },
      { id: '3', type: 'deleted', startLine: 30, endLine: 30, oldLines: ['x', 'y'], newLines: [] }
    ]

    const markers = mapGitHunksToMinimapMarkers(hunks, layout)
    expect(markers).toHaveLength(3)
    expect(markers[0]).toEqual({ type: 'added', y: 12, height: 18 })
    expect(markers[1]).toEqual({ type: 'modified', y: 57, height: 3 })
    expect(markers[2]).toEqual({ type: 'deleted', y: 89, height: 2 })

    const cursorBand = mapLineRangeToMinimapBand(10, 12, layout)
    expect(cursorBand).toEqual({ y: 27, height: 9 })
  })

  it('toggles minimapCompartment dynamically without losing document content or selection', () => {
    const minimapCompartment = new Compartment()
    const doc = 'export const hello = "world"\n'.repeat(10)
    let state = EditorState.create({
      doc,
      selection: { anchor: 7, head: 18 },
      extensions: [minimapCompartment.of(buildMinimapExtension({ dark: false, enabled: true }))]
    })

    expect(minimapCompartment.get(state)).not.toEqual([])

    state = state.update({ effects: reconfigureMinimap(minimapCompartment, { dark: false, enabled: false }) }).state
    expect(minimapCompartment.get(state)).toEqual([])
    expect(state.doc.toString()).toBe(doc)
    expect(state.selection.main.anchor).toBe(7)
    expect(state.selection.main.head).toBe(18)

    state = state.update({ effects: reconfigureMinimap(minimapCompartment, { dark: true, enabled: true }) }).state
    expect(minimapCompartment.get(state)).not.toEqual([])
    expect(state.doc.toString()).toBe(doc)
    expect(state.selection.main.anchor).toBe(7)
    expect(state.selection.main.head).toBe(18)
  })
})
