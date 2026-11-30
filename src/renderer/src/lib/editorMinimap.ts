import type { GitDiffHunk } from './editorGitDiff'
import type { EditorDockPosition } from './editorLayout'
import type { StorageLike } from './editorPersistence'

export type MinimapDiffIndicatorSide = 'left' | 'right'

export const EDITOR_MINIMAP_STORAGE_KEY = 'agentswitch.editor.minimap'
export const DEFAULT_EDITOR_MINIMAP = true
export const MINIMAP_WIDTH_PX = 80
export const MINIMAP_AUTO_HIDE_EDITOR_WIDTH = 360
export const MINIMAP_LINE_STEP_PX = 3
export const MINIMAP_SLIDER_MIN_HEIGHT = 22

export interface MinimapLayout {
  totalLines: number
  lineStep: number
  containerHeight: number
  contentHeight: number
  renderedHeight: number
  canvasOffsetY: number
  visibleStartLine: number
  visibleEndLine: number
  sliderTop: number
  sliderHeight: number
  sliderMaxTop: number
}

export interface MinimapGitMarker {
  type: GitDiffHunk['type']
  y: number
  height: number
}

export interface MinimapBand {
  y: number
  height: number
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Loads the persisted global editor minimap preference.
 * Defaults to `true` when unset, unavailable, or corrupted.
 */
export function loadEditorMinimap(storage: StorageLike | null = getDefaultStorage()): boolean {
  if (!storage) return DEFAULT_EDITOR_MINIMAP
  try {
    const raw = storage.getItem(EDITOR_MINIMAP_STORAGE_KEY)
    if (raw === null) return DEFAULT_EDITOR_MINIMAP
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === '0') return false
    if (normalized === 'true' || normalized === '1') return true
    return DEFAULT_EDITOR_MINIMAP
  } catch {
    return DEFAULT_EDITOR_MINIMAP
  }
}

/** Persists the global editor minimap preference. */
export function saveEditorMinimap(enabled: boolean, storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(EDITOR_MINIMAP_STORAGE_KEY, enabled ? 'true' : 'false')
  } catch {
    /* Ignore storage quota or security errors. */
  }
}

/** Returns whether the minimap should be visible for the given preference and editor width. */
export function shouldShowMinimap(enabled: boolean, editorWidth: number): boolean {
  return enabled && Number.isFinite(editorWidth) && editorWidth >= MINIMAP_AUTO_HIDE_EDITOR_WIDTH
}

/** Places Git diff indicators on the right edge when docked left, and on the left edge otherwise. */
export function resolveMinimapDiffIndicatorSide(dockPosition: EditorDockPosition): MinimapDiffIndicatorSide {
  return dockPosition === 'left' ? 'right' : 'left'
}

/**
 * Computes proportional minimap canvas slice and viewport slider geometry.
 * Works seamlessly for both short files (1:1 top-aligned) and huge files (VS Code-style proportional window).
 */
export function computeMinimapLayout({
  totalLines,
  containerHeight,
  scrollTop,
  scrollHeight,
  clientHeight,
  lineStep = MINIMAP_LINE_STEP_PX
}: {
  totalLines: number
  containerHeight: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  lineStep?: number
}): MinimapLayout {
  const safeLines = Math.max(1, Math.floor(Number.isFinite(totalLines) ? totalLines : 1))
  const safeStep = Math.max(1, Number.isFinite(lineStep) ? lineStep : MINIMAP_LINE_STEP_PX)
  const safeContainerH = Math.max(0, Number.isFinite(containerHeight) ? containerHeight : 0)
  const safeClientH = Math.max(0, Number.isFinite(clientHeight) ? clientHeight : 0)
  const safeScrollH = Math.max(safeClientH, Number.isFinite(scrollHeight) ? scrollHeight : safeClientH)
  const maxScroll = Math.max(0, safeScrollH - safeClientH)
  const scrollRatio = maxScroll > 0 ? clamp(scrollTop / maxScroll, 0, 1) : 0

  const contentHeight = safeLines * safeStep
  const renderedHeight = Math.min(contentHeight, safeContainerH)
  const maxCanvasOffset = Math.max(0, contentHeight - safeContainerH)
  const canvasOffsetY = scrollRatio * maxCanvasOffset

  const visibleStartLine = safeContainerH > 0
    ? clamp(Math.floor(canvasOffsetY / safeStep) + 1, 1, safeLines)
    : 1
  const visibleEndLine = safeContainerH > 0
    ? clamp(Math.ceil((canvasOffsetY + safeContainerH) / safeStep), visibleStartLine, safeLines)
    : 1

  const rawSliderHeight = safeScrollH > 0 ? (safeClientH / safeScrollH) * renderedHeight : renderedHeight
  const minSlider = Math.min(MINIMAP_SLIDER_MIN_HEIGHT, renderedHeight)
  const sliderHeight = clamp(rawSliderHeight, minSlider, renderedHeight)
  const sliderMaxTop = Math.max(0, renderedHeight - sliderHeight)
  const sliderTop = scrollRatio * sliderMaxTop

  return {
    totalLines: safeLines,
    lineStep: safeStep,
    containerHeight: safeContainerH,
    contentHeight,
    renderedHeight,
    canvasOffsetY,
    visibleStartLine,
    visibleEndLine,
    sliderTop,
    sliderHeight,
    sliderMaxTop
  }
}

/** Converts a pointer Y coordinate (relative to minimap top) into a target `scrollTop` centering the slider. */
export function minimapYToScrollTop(
  y: number,
  layout: MinimapLayout,
  scrollHeight: number,
  clientHeight: number
): number {
  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  if (maxScroll <= 0 || layout.sliderMaxTop <= 0) return 0
  const targetSliderTop = clamp(y - layout.sliderHeight / 2, 0, layout.sliderMaxTop)
  return (targetSliderTop / layout.sliderMaxTop) * maxScroll
}

/** Converts a relative vertical drag delta on the minimap slider into a clamped target `scrollTop`. */
export function minimapDragDeltaToScrollTop(
  startScrollTop: number,
  deltaY: number,
  layout: MinimapLayout,
  scrollHeight: number,
  clientHeight: number
): number {
  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  if (maxScroll <= 0 || layout.sliderMaxTop <= 0) return 0
  const scrollDelta = (deltaY / layout.sliderMaxTop) * maxScroll
  return clamp(startScrollTop + scrollDelta, 0, maxScroll)
}

/** Maps a 1-based line range `[startLine, endLine]` into minimap Y coordinates if visible in the current slice. */
export function mapLineRangeToMinimapBand(
  startLine: number,
  endLine: number,
  layout: MinimapLayout
): MinimapBand | null {
  if (layout.containerHeight <= 0) return null
  const lo = clamp(Math.min(startLine, endLine), 1, layout.totalLines)
  const hi = clamp(Math.max(startLine, endLine), lo, layout.totalLines)
  if (hi < layout.visibleStartLine || lo > layout.visibleEndLine) return null

  const rawTop = (lo - 1) * layout.lineStep - layout.canvasOffsetY
  const rawBottom = hi * layout.lineStep - layout.canvasOffsetY
  const y = clamp(rawTop, 0, layout.containerHeight)
  const bottom = clamp(rawBottom, y, layout.containerHeight)
  return {
    y,
    height: Math.max(2, bottom - y)
  }
}

/** Projects Git diff hunks onto minimap pixel coordinates for the currently visible canvas slice. */
export function mapGitHunksToMinimapMarkers(
  hunks: readonly GitDiffHunk[],
  layout: MinimapLayout
): MinimapGitMarker[] {
  if (!hunks.length || layout.containerHeight <= 0) return []
  const markers: MinimapGitMarker[] = []
  for (const hunk of hunks) {
    if (hunk.type === 'deleted') {
      const anchor = clamp(hunk.startLine, 1, layout.totalLines)
      if (anchor < layout.visibleStartLine || anchor > layout.visibleEndLine) continue
      const baseY = (anchor - (hunk.deletedAtTop ? 1 : 0)) * layout.lineStep - layout.canvasOffsetY
      const y = clamp(baseY - 1, 0, Math.max(0, layout.containerHeight - 2))
      markers.push({ type: 'deleted', y, height: 2 })
      continue
    }
    const band = mapLineRangeToMinimapBand(hunk.startLine, hunk.endLine, layout)
    if (!band) continue
    markers.push({ type: hunk.type, y: band.y, height: band.height })
  }
  return markers
}
