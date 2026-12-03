import { useCallback, useEffect, useRef, useState } from 'react'
import {
  WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES,
  isPreviewableEditorImage,
  type EditorEol,
  type EditorErrorCode,
  type EditorReadResult,
  type EditorSaveResult,
  type EditorStatResult,
  type WorkspaceActiveTabCache,
  type WorkspaceFsChangedEvent,
  type WorkspaceUnsavedDraftCache
} from '@shared/editor'
import { normalizedFilePathKey } from '@shared/fileResolve'
import {
  applyAcceptDiskVersion,
  applyKeepMineSaved,
  enterConflictDiff,
  exitDiffState,
  toggleGitDiffState,
  toggleUnsavedDiffState,
  type EditorDiffMode
} from '../lib/editorDiffState'
import {
  loadWorkspaceEditorState,
  saveWorkspaceEditorState
} from '../lib/editorPersistence'
import { t } from '../state/i18n'
import { useAppActions } from './AppContext'
import {
  evictCleanTabsLru,
  isWorkspacePanelActive,
  MAX_LOADED_CLEAN_TABS,
  normalizeProjectId,
  useWindowFocused,
  useWindowVisible
} from './workspaceIoGate'

export type EditorViewMode = 'source' | 'preview'

export interface EditorTab {
  id: string
  path: string
  realPath: string | null
  workspaceDir: string | null
  name: string
  /** 'unloaded': lightweight metadata only (restored or LRU-evicted); loads on demand when active. */
  status: 'unloaded' | 'loading' | 'ready' | 'image' | 'error'
  viewMode: EditorViewMode
  content: string
  savedContent: string
  mtimeMs: number
  size: number
  eol: EditorEol
  language: string
  syncVersion: number
  saving: boolean
  externalChange: 'modified' | 'deleted' | null
  conflictMtimeMs: number | null
  diffMode: EditorDiffMode
  diskContent: string | null
  loadingDiff: boolean
  lastAccessedAt: number
  allowLarge?: boolean
  /** True while content was hydrated from local persistent SWR cache and awaiting disk stat verification. */
  fromCache?: boolean
  error?: {
    code: EditorErrorCode
    message: string
    size?: number
  }
}

export interface PendingClosePrompt {
  kind: 'tab' | 'panel' | 'workspace'
  tabIds: string[]
  names: string[]
}

export const isTabDirty = (tab: EditorTab): boolean => tab.status === 'ready' && tab.content !== tab.savedContent

function fileNameOf(filePath: string): string {
  const parts = filePath.split(filePath.startsWith('/') ? '/' : /[/\\]/)
  return parts[parts.length - 1] || filePath
}

function makeTab(path: string, workspaceDir: string | null, status: 'unloaded' | 'loading'): EditorTab {
  return {
    id: path,
    path,
    realPath: null,
    workspaceDir,
    name: fileNameOf(path),
    status,
    viewMode: /\.svg$/i.test(path) ? 'preview' : 'source',
    content: '',
    savedContent: '',
    mtimeMs: 0,
    size: 0,
    eol: 'LF',
    language: 'plaintext',
    syncVersion: 0,
    saving: false,
    externalChange: null,
    conflictMtimeMs: null,
    diffMode: 'none',
    diskContent: null,
    loadingDiff: false,
    lastAccessedAt: Date.now()
  }
}

function evictTabBody(tab: EditorTab): EditorTab {
  return {
    ...exitDiffState(tab),
    status: 'unloaded',
    content: '',
    savedContent: '',
    diskContent: null,
    loadingDiff: false,
    fromCache: false
  }
}

function relPathWithin(filePath: string, rootDir: string | null): string | null {
  if (!rootDir) return null
  const normFile = filePath.replace(/\\/g, '/')
  const normRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normFile.startsWith(normRoot + '/')) return null
  return normFile.slice(normRoot.length + 1)
}

function persistEditorSwrCache(
  workspaceDir: string,
  tabList: readonly EditorTab[],
  activeTabId: string | null
): void {
  const saveFn = window.agentswitch.editor.saveWorkspaceEditorCache
  if (typeof saveFn !== 'function') return
  const wsTabs = tabList.filter((tab) => tab.workspaceDir === workspaceDir)
  const active = wsTabs.find((tab) => tab.id === activeTabId) ?? wsTabs[0] ?? null
  let activeCache: WorkspaceActiveTabCache | null = null
  if (active && active.status === 'ready' && active.content.length <= WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES) {
    activeCache = {
      path: active.path,
      realPath: active.realPath,
      content: active.savedContent,
      mtimeMs: active.mtimeMs,
      size: active.size,
      eol: active.eol,
      language: active.language,
      updatedAt: Date.now()
    }
  }
  const unsavedDrafts: Record<string, WorkspaceUnsavedDraftCache> = {}
  for (const tab of wsTabs) {
    if (isTabDirty(tab)) {
      unsavedDrafts[tab.path] = {
        content: tab.content,
        savedContent: tab.savedContent,
        mtimeMs: tab.mtimeMs,
        size: tab.size,
        eol: tab.eol,
        language: tab.language,
        updatedAt: Date.now()
      }
    }
  }
  void saveFn(workspaceDir, activeCache, unsavedDrafts).catch(() => {})
}

export function useCodeEditor(projectDir: string | null, visible = true) {
  const { toast } = useAppActions()
  const windowVisible = useWindowVisible()
  const windowFocused = useWindowFocused()
  const [tabs, setTabs] = useState<EditorTab[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [focusToken, setFocusToken] = useState(0)
  const [pendingClose, setPendingClose] = useState<PendingClosePrompt | null>(null)

  // Panel active uses window visibility (`!document.hidden`), never killed by transient cold-start blur.
  const panelActive = isWorkspacePanelActive(projectDir, projectDir, open && visible, windowVisible)

  const tabsRef = useRef<EditorTab[]>(tabs)
  tabsRef.current = tabs
  const activeIdRef = useRef<string | null>(activeId)
  activeIdRef.current = activeId
  const openRef = useRef<boolean>(open)
  openRef.current = open
  const panelActiveRef = useRef<boolean>(panelActive)
  panelActiveRef.current = panelActive
  const windowFocusedRef = useRef<boolean>(windowFocused)
  windowFocusedRef.current = windowFocused
  const projectDirRef = useRef<string | null>(projectDir)
  projectDirRef.current = projectDir

  const generationIdRef = useRef(0)
  const readsByTab = useRef(new Map<string, symbol>())
  const prevProjectDirRef = useRef<string | null | undefined>(undefined)
  const restoredWorkspaceRef = useRef<string | null>(null)
  const workspaceCacheRef = useRef(new Map<string, { tabs: EditorTab[]; activeId: string | null }>())
  const pendingWatcherCheckRef = useRef(false)
  const cacheHydrateSeqRef = useRef(0)

  const removeTabsNow = useCallback((ids: string[], closePanelWhenEmpty = false) => {
    const removeSet = new Set(ids)
    const current = tabsRef.current
    for (const tab of current) {
      if (removeSet.has(tab.id)) {
        readsByTab.current.delete(tab.id)
      }
    }
    const next = current.filter((tab) => !removeSet.has(tab.id))
    setTabs(next)
    if (!next.length) {
      setActiveId(null)
      if (closePanelWhenEmpty) {
        setOpen(false)
      }
      return
    }
    if (activeIdRef.current && removeSet.has(activeIdRef.current)) {
      const closedIdx = current.findIndex((tab) => tab.id === activeIdRef.current)
      const fallback = next[Math.min(Math.max(closedIdx, 0), next.length - 1)]
      setActiveId(fallback?.id ?? null)
    }
  }, [])

  const applyLru = useCallback((list: EditorTab[], currentActiveId: string | null): EditorTab[] => {
    return evictCleanTabsLru(list, currentActiveId, isTabDirty, evictTabBody, MAX_LOADED_CLEAN_TABS)
  }, [])

  /**
   * Stat-first on-demand loader for the currently active tab ONLY.
   * 1. Calls `editor.statFile` first (cheap metadata check).
   * 2. Enforces 2MB size guard unless `allowLarge` is explicitly confirmed by the user.
   * 3. If content is already loaded (live or SWR cache) and `{ mtimeMs, size }` match, skips `readFile` completely!
   * 4. If the tab has unsaved local edits (`isTabDirty`) — including edits typed during SWR revalidation —
   *    and disk changed, surfaces a non-blocking conflict banner instead of overwriting the user's draft.
   */
  const syncTabFromDisk = useCallback(async (
    tabId: string,
    opts: { forceRead?: boolean; allowLarge?: boolean; silentReload?: boolean; skipIfMissing?: boolean } = {}
  ) => {
    const tab = tabsRef.current.find((item) => item.id === tabId)
    if (!tab) return
    if (!panelActiveRef.current && !opts.forceRead) return
    if (activeIdRef.current && activeIdRef.current !== tabId && !opts.forceRead) return

    const expectedGen = generationIdRef.current
    const request = Symbol()
    readsByTab.current.set(tabId, request)
    const isStale = () => generationIdRef.current !== expectedGen || readsByTab.current.get(tabId) !== request

    const allowLarge = opts.allowLarge ?? tab.allowLarge ?? false

    // Step 1: Cheap `fs.stat` pre-check
    const statFn = window.agentswitch.editor.statFile
    if (typeof statFn === 'function') {
      const statRes: EditorStatResult = await statFn({ path: tab.path, workspaceDir: tab.workspaceDir }).catch((err: unknown): EditorStatResult => ({
        ok: false,
        code: 'IO_ERROR',
        message: err instanceof Error ? err.message : String(err)
      }))
      if (isStale()) return

      if (!statRes.ok) {
        const failed = statRes
        readsByTab.current.delete(tabId)
        if (opts.skipIfMissing && (failed.code === 'NOT_FOUND' || failed.code === 'OUT_OF_BOUNDS')) {
          removeTabsNow([tabId], false)
          return
        }
        const deleted = failed.code === 'NOT_FOUND'
        setTabs((prev) => prev.map((item) => {
          if (item.id !== tabId) return item
          if ((opts.silentReload || item.status === 'ready' || item.status === 'image') && deleted) {
            return {
              ...item,
              fromCache: false,
              externalChange: 'deleted',
              syncVersion: item.viewMode === 'preview' ? item.syncVersion + 1 : item.syncVersion
            }
          }
          return {
            ...item,
            realPath: failed.realPath ?? item.realPath,
            status: 'error',
            fromCache: false,
            externalChange: null,
            conflictMtimeMs: null,
            diffMode: 'none',
            diskContent: null,
            loadingDiff: false,
            error: { code: failed.code, message: failed.message, size: failed.size }
          }
        }))
        return
      }

      const st = statRes

      if (st.isBinary && isPreviewableEditorImage(st.realPath)) {
        readsByTab.current.delete(tabId)
        setTabs((prev) => applyLru(prev.map((item) => {
          if (item.id !== tabId) return item
          const changed = item.status !== 'image' || item.mtimeMs !== st.mtimeMs || item.size !== st.size
          return {
            ...exitDiffState(item),
            status: 'image',
            viewMode: 'preview',
            realPath: st.realPath,
            mtimeMs: st.mtimeMs,
            size: st.size,
            fromCache: false,
            syncVersion: changed ? item.syncVersion + 1 : item.syncVersion,
            externalChange: null,
            conflictMtimeMs: null,
            loadingDiff: false,
            lastAccessedAt: Date.now(),
            error: undefined
          }
        }), activeIdRef.current))
        return
      }

      if (st.tooLarge && !allowLarge) {
        readsByTab.current.delete(tabId)
        setTabs((prev) => prev.map((item) => {
          if (item.id !== tabId) return item
          return {
            ...item,
            realPath: st.realPath,
            status: 'error',
            mtimeMs: st.mtimeMs,
            size: st.size,
            fromCache: false,
            externalChange: null,
            conflictMtimeMs: null,
            diffMode: 'none',
            diskContent: null,
            loadingDiff: false,
            lastAccessedAt: Date.now(),
            error: { code: 'FILE_TOO_LARGE', message: 'File exceeds the editor size limit', size: st.size }
          }
        }))
        return
      }

      if (st.isBinary) {
        readsByTab.current.delete(tabId)
        setTabs((prev) => prev.map((item) => {
          if (item.id !== tabId) return item
          return {
            ...item,
            realPath: st.realPath,
            status: 'error',
            size: st.size,
            fromCache: false,
            externalChange: null,
            conflictMtimeMs: null,
            diffMode: 'none',
            diskContent: null,
            loadingDiff: false,
            lastAccessedAt: Date.now(),
            error: { code: 'BINARY_FILE', message: 'File is binary', size: st.size }
          }
        }))
        return
      }

      const latest = tabsRef.current.find((item) => item.id === tabId)
      if (!latest) return

      // SWR / warm fast path: already loaded (or hydrated from local cache) and mtimeMs + size match -> skip readFile!
      if (!opts.forceRead && latest.status === 'ready' && latest.mtimeMs === st.mtimeMs && latest.size === st.size) {
        readsByTab.current.delete(tabId)
        setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, fromCache: false, lastAccessedAt: Date.now() } : item)))
        return
      }

      // Unsaved edit protection (including edits made during SWR revalidation): never overwrite silently!
      if (!opts.forceRead && (isTabDirty(latest) || latest.saving)) {
        readsByTab.current.delete(tabId)
        setTabs((prev) => prev.map((item) => (item.id === tabId ? {
          ...item,
          fromCache: false,
          externalChange: 'modified',
          conflictMtimeMs: st.mtimeMs
        } : item)))
        return
      }
    }

    if (tab.status === 'unloaded' || tab.status === 'error') {
      setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, status: 'loading', error: undefined } : item)))
    }

    // Step 2: Read file content from disk
    const res: EditorReadResult = await window.agentswitch.editor.readFile({
      path: tab.path,
      workspaceDir: tab.workspaceDir,
      allowLarge
    }).catch((err: unknown): EditorReadResult => ({
      ok: false,
      code: 'IO_ERROR',
      message: err instanceof Error ? err.message : String(err)
    }))
    if (isStale()) return
    readsByTab.current.delete(tabId)

    const image = !res.ok && res.code === 'BINARY_FILE' && isPreviewableEditorImage(res.realPath ?? tab.path)
    if (!res.ok && !image) {
      if (opts.skipIfMissing && (res.code === 'NOT_FOUND' || res.code === 'OUT_OF_BOUNDS')) {
        removeTabsNow([tabId], false)
        return
      }
      const deleted = res.code === 'NOT_FOUND'
      setTabs((prev) => prev.map((item) => {
        if (item.id !== tabId) return item
        if (opts.silentReload && (deleted || isTabDirty(item) || item.saving)) {
          return {
            ...item,
            fromCache: false,
            externalChange: deleted ? 'deleted' : 'modified',
            syncVersion: deleted && item.viewMode === 'preview' ? item.syncVersion + 1 : item.syncVersion
          }
        }
        return {
          ...item,
          realPath: res.realPath ?? item.realPath,
          status: 'error',
          fromCache: false,
          externalChange: null,
          conflictMtimeMs: null,
          diffMode: 'none',
          diskContent: null,
          loadingDiff: false,
          error: { code: res.code, message: res.message, size: res.size }
        }
      }))
      return
    }

    const existingDuplicate = res.realPath && tabsRef.current.find((item) => item.id !== tabId && item.realPath === res.realPath)
    if (existingDuplicate) {
      setTabs((prev) => prev.filter((item) => item.id !== tabId))
      if (activeIdRef.current === tabId) {
        setActiveId(existingDuplicate.id)
        setFocusToken((n) => n + 1)
      }
      return
    }

    setTabs((prev) => applyLru(prev.map((item) => {
      if (item.id !== tabId) return item
      // If user started typing while readFile was in flight, preserve their draft and surface conflict banner!
      if (!opts.forceRead && (isTabDirty(item) || item.saving)) {
        return { ...item, fromCache: false, externalChange: 'modified', conflictMtimeMs: res.ok ? res.mtimeMs : item.conflictMtimeMs }
      }
      if (!res.ok) {
        return {
          ...exitDiffState(item),
          status: 'image',
          viewMode: 'preview',
          realPath: res.realPath ?? null,
          size: res.size ?? 0,
          fromCache: false,
          syncVersion: item.syncVersion + 1,
          externalChange: null,
          conflictMtimeMs: null,
          loadingDiff: false,
          lastAccessedAt: Date.now(),
          error: undefined
        }
      }
      return {
        ...applyAcceptDiskVersion(item, {
          content: res.content,
          mtimeMs: res.mtimeMs,
          size: res.size
        }),
        realPath: res.realPath,
        fromCache: false,
        viewMode: item.status === 'loading' || item.status === 'unloaded' || item.status === 'image'
          ? (/\.svg$/i.test(res.realPath) ? 'preview' : 'source')
          : item.viewMode,
        eol: res.eol,
        language: res.language,
        loadingDiff: false,
        lastAccessedAt: Date.now(),
        allowLarge,
        error: undefined
      }
    }), activeIdRef.current))
  }, [applyLru, removeTabsNow])

  // Global single-active native workspace watcher: mounted ONLY when panelActive && projectDir.
  useEffect(() => {
    const gen = ++generationIdRef.current
    readsByTab.current.clear()
    pendingWatcherCheckRef.current = false

    if (!panelActive || !projectDir) {
      void window.agentswitch.editor.unwatchWorkspace?.(gen).catch(() => {})
      return
    }

    void window.agentswitch.editor.watchWorkspace?.({ workspaceDir: projectDir, generationId: gen }).catch(() => {})
    return () => {
      const nextGen = ++generationIdRef.current
      readsByTab.current.clear()
      void window.agentswitch.editor.unwatchWorkspace?.(nextGen).catch(() => {})
    }
  }, [panelActive, projectDir])

  // When panel becomes active or active tab changes, stat-check ONLY the single active tab.
  const activeTabId = activeId ?? tabs[0]?.id ?? null
  useEffect(() => {
    if (!panelActive || !activeTabId) return
    const tab = tabsRef.current.find((item) => item.id === activeTabId)
    if (!tab) return
    void syncTabFromDisk(tab.id, {
      silentReload: tab.status === 'ready' || tab.status === 'image',
      skipIfMissing: tab.status === 'unloaded'
    })
  }, [panelActive, activeTabId, projectDir, syncTabFromDisk])

  // When window regains focus after a paused watcher hit, coalesce and stat-check the active tab once.
  useEffect(() => {
    if (!windowFocused || !panelActive || !pendingWatcherCheckRef.current) return
    pendingWatcherCheckRef.current = false
    const currentActiveId = activeIdRef.current
    if (!currentActiveId) return
    void syncTabFromDisk(currentActiveId, { silentReload: true })
  }, [windowFocused, panelActive, syncTabFromDisk])

  // Subscribe to single-active workspace watcher events for the active tab ONLY.
  useEffect(() => {
    if (!panelActive || !projectDir) return
    const onWorkspaceChanged = window.agentswitch.editor.onWorkspaceChanged
    if (typeof onWorkspaceChanged !== 'function') return

    return onWorkspaceChanged((event: WorkspaceFsChangedEvent) => {
      if (!panelActiveRef.current) return
      if (event.generationId !== generationIdRef.current) return
      if (normalizeProjectId(event.workspaceDir) !== normalizeProjectId(projectDirRef.current)) return

      const currentActiveId = activeIdRef.current
      if (!currentActiveId) return
      const active = tabsRef.current.find((tab) => tab.id === currentActiveId)
      if (!active || active.status === 'unloaded') return

      const rel = relPathWithin(active.realPath ?? active.path, event.realWorkspaceDir)
        ?? relPathWithin(active.path, event.workspaceDir)
      const hit = event.coarse || (rel !== null && event.changedRelPaths.some(
        (changed) => normalizedFilePathKey(changed) === normalizedFilePathKey(rel)
      ))
      if (!hit) return

      // Pause Watcher-triggered UI refreshes while unfocused; coalesce on refocus.
      if (!windowFocusedRef.current) {
        pendingWatcherCheckRef.current = true
        return
      }

      void syncTabFromDisk(active.id, { silentReload: true })
    })
  }, [panelActive, projectDir, syncTabFromDisk])

  const openFile = useCallback((path: string, workspaceOverride?: string | null) => {
    if (!path.trim()) return
    const ws = workspaceOverride !== undefined ? workspaceOverride : projectDir

    const existing = tabsRef.current.find((tab) => tab.path === path || tab.realPath === path)
    if (existing) {
      setOpen(true)
      setActiveId(existing.id)
      setFocusToken((n) => n + 1)
      if (panelActiveRef.current && (existing.status === 'error' || existing.status === 'unloaded')) {
        void syncTabFromDisk(existing.id)
      }
      return
    }

    const newTab = makeTab(path, ws, 'unloaded')
    setTabs((prev) => [...prev, newTab])
    setActiveId(newTab.id)
    setOpen(true)
    setFocusToken((n) => n + 1)
  }, [projectDir, syncTabFromDisk])

  const updateContent = useCallback((tabId: string, nextContent: string) => {
    setTabs((prev) => prev.map((tab) => {
      if (tab.id !== tabId || tab.content === nextContent) return tab
      return { ...tab, content: nextContent, lastAccessedAt: Date.now() }
    }))
  }, [])

  const saveTab = useCallback(async (tabId: string, options?: { force?: boolean }): Promise<boolean> => {
    const tab = tabsRef.current.find((item) => item.id === tabId)
    if (!tab || tab.status !== 'ready' || tab.saving) return false
    if (!options?.force && !isTabDirty(tab) && !tab.conflictMtimeMs && !tab.externalChange) return true

    const contentToSave = tab.content
    setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, saving: true } : item)))

    const res: EditorSaveResult = await window.agentswitch.editor.saveFile({
      path: tab.path,
      workspaceDir: tab.workspaceDir,
      content: contentToSave,
      expectedMtimeMs: tab.mtimeMs,
      eol: tab.eol,
      force: options?.force === true
    }).catch((err: unknown): EditorSaveResult => ({
      ok: false,
      code: 'IO_ERROR',
      message: err instanceof Error ? err.message : String(err)
    }))

    if (!res.ok) {
      if (res.code === 'CONFLICT') {
        setTabs((prev) => prev.map((item) => (item.id === tabId ? {
          ...item,
          saving: false,
          conflictMtimeMs: res.currentMtimeMs ?? Date.now()
        } : item)))
        return false
      }
      setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, saving: false } : item)))
      toast({ kind: 'error', title: t('editor.saveFailed'), desc: res.message })
      return false
    }

    setTabs((prev) => prev.map((item) => {
      if (item.id !== tabId) return item
      return {
        ...applyKeepMineSaved(item, {
          content: contentToSave,
          mtimeMs: res.mtimeMs,
          size: res.size
        }),
        saving: false,
        fromCache: false,
        lastAccessedAt: Date.now(),
        syncVersion: /\.svg$/i.test(item.realPath ?? item.path) ? item.syncVersion + 1 : item.syncVersion
      }
    }))
    return true
  }, [toast])

  const reloadTab = useCallback((tabId: string) => {
    void syncTabFromDisk(tabId, { forceRead: true })
  }, [syncTabFromDisk])

  const forceLoadLargeTab = useCallback((tabId: string) => {
    void syncTabFromDisk(tabId, { forceRead: true, allowLarge: true })
  }, [syncTabFromDisk])

  const setTabViewMode = useCallback((tabId: string, viewMode: EditorViewMode) => {
    setTabs((prev) => prev.map((tab) => tab.id === tabId && tab.status === 'ready' ? { ...tab, viewMode } : tab))
  }, [])

  const dismissExternalChange = useCallback((tabId: string) => {
    setTabs((prev) => prev.map((item) => (item.id === tabId ? {
      ...item,
      externalChange: null,
      conflictMtimeMs: null
    } : item)))
  }, [])

  const openConflictDiff = useCallback(async (tabId: string) => {
    const tab = tabsRef.current.find((item) => item.id === tabId)
    if (!tab || tab.status !== 'ready' || tab.loadingDiff) return
    setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, loadingDiff: true } : item)))
    const res: EditorReadResult = await window.agentswitch.editor.readFile({
      path: tab.path,
      workspaceDir: tab.workspaceDir,
      allowLarge: tab.allowLarge
    }).catch((err: unknown): EditorReadResult => ({
      ok: false,
      code: 'IO_ERROR',
      message: err instanceof Error ? err.message : String(err)
    }))

    if (!res.ok) {
      setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, loadingDiff: false } : item)))
      toast({ kind: 'error', title: t('editor.diffLoadFailed'), desc: res.message })
      return
    }
    setTabs((prev) => prev.map((item) => {
      if (item.id !== tabId) return item
      return {
        ...enterConflictDiff(item, res.content),
        loadingDiff: false
      }
    }))
  }, [toast])

  const toggleUnsavedDiff = useCallback((tabId: string) => {
    setTabs((prev) => prev.map((item) => (item.id === tabId ? toggleUnsavedDiffState(item) : item)))
  }, [])

  const toggleGitDiff = useCallback((tabId: string) => {
    setTabs((prev) => prev.map((item) => (item.id === tabId ? toggleGitDiffState(item) : item)))
  }, [])

  const exitDiff = useCallback((tabId: string) => {
    setTabs((prev) => prev.map((item) => (item.id === tabId ? exitDiffState(item) : item)))
    setFocusToken((n) => n + 1)
  }, [])

  const selectAdjacentTab = useCallback((delta: -1 | 1) => {
    const list = tabsRef.current
    if (list.length <= 1) return
    const curIdx = list.findIndex((item) => item.id === activeIdRef.current)
    const base = curIdx < 0 ? 0 : curIdx
    const next = list[(base + delta + list.length) % list.length]
    if (next) {
      setActiveId(next.id)
      setFocusToken((n) => n + 1)
    }
  }, [])

  // Handle workspace switching with zero background disk I/O + SWR local cache hydration:
  useEffect(() => {
    const prev = prevProjectDirRef.current
    if (prev === projectDir) return
    prevProjectDirRef.current = projectDir

    generationIdRef.current += 1
    readsByTab.current.clear()
    pendingWatcherCheckRef.current = false
    const hydrateSeq = ++cacheHydrateSeqRef.current

    if (prev && restoredWorkspaceRef.current === prev) {
      const prevKey = normalizeProjectId(prev)
      const prevTabs = tabsRef.current.filter((tab) => tab.workspaceDir === prev)
      const prevActive = prevTabs.find((tab) => tab.id === activeIdRef.current)
      if (prevKey) {
        workspaceCacheRef.current.set(prevKey, {
          tabs: prevTabs,
          activeId: prevActive?.id ?? prevTabs[0]?.id ?? null
        })
      }
      saveWorkspaceEditorState(prev, {
        tabs: prevTabs.map((tab) => tab.path),
        activePath: prevActive?.path ?? prevTabs[0]?.path ?? null,
        open: openRef.current
      })
      persistEditorSwrCache(prev, prevTabs, prevActive?.id ?? prevTabs[0]?.id ?? null)
    }

    restoredWorkspaceRef.current = null
    setPendingClose(null)

    if (!projectDir) {
      setTabs([])
      setActiveId(null)
      setOpen(false)
      return
    }

    const nextKey = normalizeProjectId(projectDir)
    const cached = nextKey ? workspaceCacheRef.current.get(nextKey) : undefined
    const saved = loadWorkspaceEditorState(projectDir)
    restoredWorkspaceRef.current = projectDir

    if (cached) {
      setTabs(cached.tabs)
      setActiveId(cached.activeId ?? cached.tabs[0]?.id ?? null)
      setOpen(saved?.open ?? openRef.current)
      return
    }

    if (!saved || !saved.tabs.length) {
      setTabs([])
      setActiveId(null)
      setOpen(saved?.open === true)
      return
    }

    const restoredTabs = saved.tabs.map((p) => makeTab(p, projectDir, 'unloaded'))
    const restoredActive = saved.activePath && saved.tabs.includes(saved.activePath)
      ? saved.activePath
      : restoredTabs[0]?.id ?? null
    setTabs(restoredTabs)
    setActiveId(restoredActive)
    setOpen(saved.open)

    // SWR hydration from local app data (0 project-disk I/O): instantly display cached active tab + unsaved drafts.
    const getCacheFn = window.agentswitch.editor.getWorkspaceCache
    if (typeof getCacheFn === 'function') {
      void getCacheFn(projectDir)
        .then((snapshot) => {
          if (cacheHydrateSeqRef.current !== hydrateSeq || !snapshot) return
          const { activeTab: cachedActive, unsavedDrafts } = snapshot
          if (!cachedActive && !Object.keys(unsavedDrafts ?? {}).length) return
          setTabs((prevTabs) => prevTabs.map((tab) => {
            // Never overwrite a tab that has already loaded live from disk or been edited.
            if (tab.status === 'ready' || tab.status === 'image') return tab
            const draft = unsavedDrafts?.[tab.path]
            if (draft) {
              return {
                ...tab,
                status: 'ready',
                content: draft.content,
                savedContent: draft.savedContent,
                mtimeMs: draft.mtimeMs,
                size: draft.size,
                eol: draft.eol,
                language: draft.language,
                fromCache: true,
                syncVersion: tab.syncVersion + 1
              }
            }
            if (cachedActive && tab.path === cachedActive.path && tab.id === restoredActive) {
              return {
                ...tab,
                status: 'ready',
                realPath: cachedActive.realPath,
                content: cachedActive.content,
                savedContent: cachedActive.content,
                mtimeMs: cachedActive.mtimeMs,
                size: cachedActive.size,
                eol: cachedActive.eol,
                language: cachedActive.language,
                fromCache: true,
                syncVersion: tab.syncVersion + 1
              }
            }
            return tab
          }))
        })
        .catch(() => {})
    }
  }, [projectDir])

  // Persist current workspace's tabs & open state whenever they change.
  useEffect(() => {
    if (!projectDir || restoredWorkspaceRef.current !== projectDir) return
    const wsTabs = tabs.filter((tab) => tab.workspaceDir === projectDir)
    const active = wsTabs.find((tab) => tab.id === activeId)
    saveWorkspaceEditorState(projectDir, {
      tabs: wsTabs.map((tab) => tab.path),
      activePath: active?.path ?? wsTabs[0]?.path ?? null,
      open
    })
  }, [projectDir, tabs, activeId, open])

  // Debounced SWR persistence of active tab (<512KB) & unsaved drafts to local Application Support cache.
  useEffect(() => {
    if (!projectDir || restoredWorkspaceRef.current !== projectDir) return
    const timer = window.setTimeout(() => {
      persistEditorSwrCache(projectDir, tabsRef.current, activeIdRef.current)
    }, 500)
    return () => window.clearTimeout(timer)
  }, [projectDir, tabs, activeId])

  // Flush SWR cache on unmount.
  useEffect(() => {
    return () => {
      const dir = projectDirRef.current
      if (dir && restoredWorkspaceRef.current === dir) {
        persistEditorSwrCache(dir, tabsRef.current, activeIdRef.current)
      }
    }
  }, [])

  const requestCloseTab = useCallback((tabId: string) => {
    const tab = tabsRef.current.find((item) => item.id === tabId)
    if (!tab) return
    if (isTabDirty(tab)) {
      setPendingClose({ kind: 'tab', tabIds: [tab.id], names: [tab.name] })
      return
    }
    removeTabsNow([tab.id])
  }, [removeTabsNow])

  const requestClosePanel = useCallback(() => {
    const dirtyTabs = tabsRef.current.filter(isTabDirty)
    if (dirtyTabs.length) {
      setPendingClose({
        kind: 'panel',
        tabIds: tabsRef.current.map((tab) => tab.id),
        names: dirtyTabs.map((tab) => tab.name)
      })
      return
    }
    removeTabsNow(tabsRef.current.map((tab) => tab.id), true)
    setOpen(false)
  }, [removeTabsNow])

  const togglePanel = useCallback(() => {
    if (openRef.current) {
      setOpen(false)
    } else {
      setOpen(true)
      setFocusToken((n) => n + 1)
    }
  }, [])

  const resolvePendingClose = useCallback(async (action: 'save' | 'discard' | 'cancel') => {
    const prompt = pendingClose
    if (!prompt) return
    if (action === 'cancel') {
      setPendingClose(null)
      return
    }
    if (action === 'save') {
      for (const id of prompt.tabIds) {
        const tab = tabsRef.current.find((item) => item.id === id)
        if (tab && isTabDirty(tab)) {
          const ok = await saveTab(id)
          if (!ok) {
            setActiveId(id)
            setPendingClose(null)
            return
          }
        }
      }
    }
    setPendingClose(null)
    removeTabsNow(prompt.tabIds, prompt.kind !== 'tab')
    if (prompt.kind === 'panel') {
      setOpen(false)
    }
  }, [pendingClose, saveTab, removeTabsNow])

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs[0] ?? null

  return {
    tabs,
    activeTab,
    open,
    panelActive,
    focusToken,
    pendingClose,
    setOpen,
    selectTab: (tabId: string) => {
      setActiveId(tabId)
      setFocusToken((n) => n + 1)
    },
    selectAdjacentTab,
    openFile,
    updateContent,
    saveTab,
    reloadTab,
    forceLoadLargeTab,
    dismissExternalChange,
    openConflictDiff,
    toggleUnsavedDiff,
    toggleGitDiff,
    exitDiff,
    setTabViewMode,
    togglePanel,
    requestCloseTab,
    requestClosePanel,
    resolvePendingClose
  }
}
