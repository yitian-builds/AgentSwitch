import type { StorageLike } from './editorPersistence'

export const GIT_SIDEBAR_WIDTH_KEY = 'agentswitch.gitWorkbench.sidebarWidth'
export const LEGACY_GIT_SIDEBAR_WIDTH_KEY = 'agentswitch.gitGraph.sidebarWidth'

export const GIT_SIDEBAR_MIN_W = 180
export const GIT_SIDEBAR_DEFAULT_W = 260
export const GIT_MAIN_MIN_W = 420
export const GIT_SIDEBAR_MAX_RATIO = 0.55

export const GIT_WORKING_LIST_WIDTH_KEY = 'agentswitch.gitWorkingCopy.listWidth'
export const GIT_WORKING_LIST_MIN_W = 220
export const GIT_WORKING_LIST_DEFAULT_W = 320
export const GIT_WORKING_DIFF_MIN_W = 360

export const GIT_INSPECTOR_FILES_WIDTH_KEY = 'agentswitch.gitGraph.inspectorFilesWidth'
export const GIT_INSPECTOR_FILES_MIN_W = 220
export const GIT_INSPECTOR_FILES_DEFAULT_W = 340
export const GIT_INSPECTOR_DIFF_MIN_W = 320

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * Computes the dynamic maximum width for the Git workbench left sidebar:
 * `Math.min(containerWidth * 0.55, containerWidth - 420)`.
 */
export function maxGitSidebarWidth(containerWidth?: number): number {
  if (containerWidth !== undefined && Number.isFinite(containerWidth)) {
    return Math.max(0, Math.floor(Math.min(containerWidth * GIT_SIDEBAR_MAX_RATIO, containerWidth - GIT_MAIN_MIN_W)))
  }
  return Number.POSITIVE_INFINITY
}

/** Clamps the Git workbench sidebar width within `[180, maxGitSidebarWidth(containerWidth)]`. */
export function clampGitSidebarWidth(raw: number, containerWidth?: number): number {
  const value = Number.isFinite(raw) ? Math.round(raw) : GIT_SIDEBAR_DEFAULT_W
  const max = maxGitSidebarWidth(containerWidth)
  const min = Math.min(GIT_SIDEBAR_MIN_W, max)
  return Math.min(max, Math.max(min, value))
}

/** Loads persisted Git workbench sidebar width (migrating from the legacy key if present). */
export function loadGitSidebarWidth(storage: StorageLike | null = getDefaultStorage()): number {
  if (!storage) return GIT_SIDEBAR_DEFAULT_W
  try {
    const raw = storage.getItem(GIT_SIDEBAR_WIDTH_KEY) ?? storage.getItem(LEGACY_GIT_SIDEBAR_WIDTH_KEY)
    if (raw === null || !raw.trim()) return GIT_SIDEBAR_DEFAULT_W
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return GIT_SIDEBAR_DEFAULT_W
    return clampGitSidebarWidth(parsed)
  } catch {
    return GIT_SIDEBAR_DEFAULT_W
  }
}

/** Persists Git workbench sidebar width to storage. */
export function saveGitSidebarWidth(width: number, storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage || !Number.isFinite(width)) return
  try {
    storage.setItem(GIT_SIDEBAR_WIDTH_KEY, String(Math.round(width)))
  } catch {
    /* Ignore storage quota or security errors. */
  }
}

/** Dynamic width clamp helper for secondary split panes inside the Git workbench. */
export function clampGitPaneWidth(
  raw: number,
  options: {
    min: number
    fallback: number
    maxRatio?: number
    minSibling: number
    containerWidth?: number
  }
): number {
  const { min, fallback, maxRatio = 0.55, minSibling, containerWidth } = options
  const value = Number.isFinite(raw) ? Math.round(raw) : fallback
  if (containerWidth !== undefined && Number.isFinite(containerWidth)) {
    const max = Math.max(0, Math.floor(Math.min(containerWidth * maxRatio, containerWidth - minSibling)))
    const effectiveMin = Math.min(min, max)
    return Math.min(max, Math.max(effectiveMin, value))
  }
  return Math.max(min, value)
}
