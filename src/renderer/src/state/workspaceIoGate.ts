import { useSyncExternalStore } from 'react'

export const TREE_RESCAN_CONCURRENCY = 4
export const MAX_LOADED_CLEAN_TABS = 10
const MAX_DIRTY_PATHS = 200

export interface ProjectDirtyState {
  dirty: boolean
  dirtyAt: number
  version: number
  changedPaths: Set<string>
}

export function normalizeProjectId(projectDir: string | null | undefined): string | null {
  if (!projectDir) return null
  const normalized = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized || projectDir
}

/**
 * Unified workspace panel I/O gate.
 * UI-side disk I/O (directory tree scans, single-active watcher, active tab stat/read)
 * is ONLY permitted when all conditions hold simultaneously:
 * 1. The application window is visible (`!document.hidden`, NOT `document.hasFocus()`,
 *    so cold-start loads are never aborted when focus is transiently false)
 * 2. `projectId` matches the currently focused project (`activeProjectId`)
 * 3. The workspace file-tree + editor panel is expanded and visible (`panelOpen === true`)
 */
export function isWorkspacePanelActive(
  projectId: string | null | undefined,
  activeProjectId: string | null | undefined,
  panelOpen: boolean,
  windowVisible: boolean
): boolean {
  if (!windowVisible || !panelOpen) return false
  const normTarget = normalizeProjectId(projectId)
  const normActive = normalizeProjectId(activeProjectId)
  return Boolean(normTarget && normActive && normTarget === normActive)
}

// ---- Window visibility vs focus store --------------------------------------------------------

function readWindowVisible(): boolean {
  if (typeof document === 'undefined') return true
  return !document.hidden && document.visibilityState !== 'hidden'
}

function readWindowFocused(): boolean {
  if (typeof document === 'undefined') return true
  if (document.hidden || document.visibilityState === 'hidden') return false
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true
}

let windowVisibleSnapshot = readWindowVisible()
let windowFocusedSnapshot = readWindowFocused()
const windowVisibleListeners = new Set<() => void>()
const windowFocusedListeners = new Set<() => void>()
let windowHooksInstalled = false

function updateWindowState(): void {
  const nextVisible = readWindowVisible()
  if (nextVisible !== windowVisibleSnapshot) {
    windowVisibleSnapshot = nextVisible
    for (const listener of windowVisibleListeners) listener()
  }
  const nextFocused = readWindowFocused()
  if (nextFocused !== windowFocusedSnapshot) {
    windowFocusedSnapshot = nextFocused
    for (const listener of windowFocusedListeners) listener()
  }
}

function ensureWindowHooks(): void {
  if (windowHooksInstalled || typeof window === 'undefined' || typeof document === 'undefined') return
  windowHooksInstalled = true
  window.addEventListener('focus', updateWindowState)
  window.addEventListener('blur', updateWindowState)
  document.addEventListener('visibilitychange', updateWindowState)
}

export function isWindowVisible(): boolean {
  ensureWindowHooks()
  return windowVisibleSnapshot
}

export function useWindowVisible(): boolean {
  ensureWindowHooks()
  return useSyncExternalStore(
    (listener) => {
      windowVisibleListeners.add(listener)
      return () => { windowVisibleListeners.delete(listener) }
    },
    () => windowVisibleSnapshot,
    () => true
  )
}

export function isWindowFocused(): boolean {
  ensureWindowHooks()
  return windowFocusedSnapshot
}

export function useWindowFocused(): boolean {
  ensureWindowHooks()
  return useSyncExternalStore(
    (listener) => {
      windowFocusedListeners.add(listener)
      return () => { windowFocusedListeners.delete(listener) }
    },
    () => windowFocusedSnapshot,
    () => true
  )
}

/** Backwards-compatible alias: active means visible (`!document.hidden`), never killed by transient cold-start blur. */
export const isWindowActive = isWindowVisible
export const useWindowActive = useWindowVisible

// ---- Per-project in-memory dirty registry (zero disk I/O) ------------------------------------

export const projectDirtyMap = new Map<string, ProjectDirtyState>()
const projectSearchDirtySet = new Set<string>()
const dirtyListeners = new Set<() => void>()

function notifyDirtyListeners(): void {
  for (const listener of dirtyListeners) listener()
}

export function markProjectDirty(projectDir: string | null | undefined, changedRelPath?: string): void {
  const key = normalizeProjectId(projectDir)
  if (!key) return
  const prev = projectDirtyMap.get(key)
  const changedPaths = prev?.changedPaths ?? new Set<string>()
  if (changedRelPath && changedPaths.size < MAX_DIRTY_PATHS) {
    changedPaths.add(changedRelPath.replace(/\\/g, '/').replace(/^\/+/, ''))
  }
  projectDirtyMap.set(key, {
    dirty: true,
    dirtyAt: Date.now(),
    version: (prev?.version ?? 0) + 1,
    changedPaths
  })
  projectSearchDirtySet.add(key)
  notifyDirtyListeners()
}

export function isProjectDirty(projectDir: string | null | undefined): boolean {
  const key = normalizeProjectId(projectDir)
  if (!key) return false
  return projectDirtyMap.get(key)?.dirty === true
}

export function getProjectDirtyVersion(projectDir: string | null | undefined): number {
  const key = normalizeProjectId(projectDir)
  if (!key) return 0
  return projectDirtyMap.get(key)?.version ?? 0
}

export function clearProjectDirty(projectDir: string | null | undefined): void {
  const key = normalizeProjectId(projectDir)
  if (!key) return
  const prev = projectDirtyMap.get(key)
  if (!prev || !prev.dirty) return
  projectDirtyMap.set(key, {
    dirty: false,
    dirtyAt: prev.dirtyAt,
    version: prev.version,
    changedPaths: new Set<string>()
  })
  notifyDirtyListeners()
}

/**
 * Returns true if the project was dirtied since the last `#` file search, and clears the search dirty flag.
 */
export function consumeProjectSearchDirty(projectDir: string | null | undefined): boolean {
  const key = normalizeProjectId(projectDir)
  if (!key) return false
  return projectSearchDirtySet.delete(key)
}

export function useProjectDirtyVersion(projectDir: string | null | undefined): number {
  const key = normalizeProjectId(projectDir)
  return useSyncExternalStore(
    (listener) => {
      dirtyListeners.add(listener)
      return () => { dirtyListeners.delete(listener) }
    },
    () => (key ? projectDirtyMap.get(key)?.version ?? 0 : 0),
    () => 0
  )
}

export function resetWorkspaceIoGateForTest(): void {
  projectDirtyMap.clear()
  projectSearchDirtySet.clear()
  windowVisibleSnapshot = readWindowVisible()
  windowFocusedSnapshot = readWindowFocused()
}

// ---- Controlled concurrency helper -----------------------------------------------------------

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
  externalSignal?: AbortSignal
): Promise<void> {
  if (!items.length || externalSignal?.aborted) return
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  const maxWorkers = Math.max(1, Math.min(limit, items.length))
  let index = 0

  const runWorker = async () => {
    while (!controller.signal.aborted) {
      const current = index++
      if (current >= items.length) return
      await worker(items[current], controller.signal)
    }
  }

  try {
    await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()))
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

// ---- Clean Tab LRU memory reclamation --------------------------------------------------------

/**
 * Keeps at most `maxLoaded` non-unsaved loaded tabs in memory.
 * Active tab and any tab with unsaved local edits (`isDirty(tab) === true`) are never evicted.
 */
export function evictCleanTabsLru<T extends { id: string; status: string; lastAccessedAt: number }>(
  tabs: T[],
  activeId: string | null,
  isDirty: (tab: T) => boolean,
  evict: (tab: T) => T,
  maxLoaded = MAX_LOADED_CLEAN_TABS
): T[] {
  const loadedClean = tabs.filter((tab) => tab.status === 'ready' && !isDirty(tab))
  if (loadedClean.length <= maxLoaded) return tabs

  const candidates = loadedClean
    .filter((tab) => tab.id !== activeId)
    .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)

  const excess = loadedClean.length - maxLoaded
  const toEvict = new Set(candidates.slice(0, excess).map((tab) => tab.id))
  if (!toEvict.size) return tabs

  return tabs.map((tab) => (toEvict.has(tab.id) ? evict(tab) : tab))
}
