import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { EditorDirEntry, WorkspaceFsChangedEvent, WorkspaceSearchFileGroup, WorkspaceSearchMatch, WorkspaceSearchResponse } from '@shared/editor'
import type { FileChange } from '@shared/types'
import { normalizedFilePathKey } from '@shared/fileResolve'
import { useEscape } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { gitFileStatusTone } from '../lib/ui'
import { resolveFileTypeMeta } from '../lib/fileTypeMeta'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import {
  clearProjectDirty,
  isProjectDirty,
  normalizeProjectId,
  runWithConcurrency,
  TREE_RESCAN_CONCURRENCY,
  useProjectDirtyVersion
} from '../state/workspaceIoGate'
import { EDITOR_TREE_MIN_W, TRAFFIC_LIGHT_SAFE_LEFT_PX, type EditorFileTreePosition } from '../lib/editorLayout'
import { EditorResizeHandle } from './EditorResizeHandle'
import { FileTypeIcon, FolderIcon } from './FileTypeIcon'
import { IconChevronRight, IconCopy, IconExternal, IconFolder, IconFolderTree, IconRefresh, IconSearch, IconSidebar, IconX, Spinner } from './icons'

export interface EditorFileTreeProps {
  projectDir: string | null
  panelActive?: boolean
  activeFilePath: string | null
  activeRealPath?: string | null
  dirtyPaths: ReadonlySet<string>
  changedFiles: readonly FileChange[]
  width: number
  position: EditorFileTreePosition
  toolbarHeight: string
  draggableToolbar: boolean
  needsTrafficLightSafeArea: boolean
  searchFocusRequest?: { seq: number; initialQuery?: string } | null
  onShowSidebar?: () => void
  onHideTree: () => void
  onRefreshChangedFiles: () => void
  onResetWidth: () => void
  onResizeWidth: (width: number) => void
  onOpenFile: (absPath: string) => void
  onOpenSearchMatch?: (payload: { path: string; line: number; column: number; length: number }) => void
}

type TreeMenu = { entry: EditorDirEntry; x: number; y: number; trigger: HTMLElement }
type TreeMode = 'all' | 'modified' | 'search'

const MAX_SEARCH_RESULTS = 2000
const SEARCH_DEBOUNCE_MS = 150

const rowClass = 'no-drag flex h-[27px] min-w-0 flex-1 items-center gap-1.5 rounded-md pr-1 text-left text-[12.5px]'
const rowGroup = 'group relative mx-1.5 flex items-center rounded-md'
const rowHover = 'text-ink-2 transition-colors hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
const toolbarButton = 'no-drag grid size-[24px] shrink-0 place-items-center rounded-md text-ink-2 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'
const menuItem = 'flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12px] text-ink hover:bg-fill focus:bg-fill focus:outline-none'
const modeToggleBtn =
  'no-drag grid h-[20px] min-w-[20px] shrink-0 place-items-center rounded px-1 font-mono text-[10.5px] font-medium transition-colors'

function renderHighlightedPreview(match: WorkspaceSearchMatch): ReactNode {
  const { preview, matchStart, matchEnd } = match
  if (matchEnd <= matchStart || matchStart < 0 || matchEnd > preview.length) {
    return preview
  }
  return (
    <>
      {preview.slice(0, matchStart)}
      <mark className="rounded-[2px] bg-accent/20 px-px font-medium text-ink">{preview.slice(matchStart, matchEnd)}</mark>
      {preview.slice(matchEnd)}
    </>
  )
}

type CachedTreeState = {
  entriesByDir: Map<string, EditorDirEntry[]>
  expandedDirs: Set<string>
  rootRealDir: string | null
}

export function EditorFileTree({
  projectDir,
  panelActive = true,
  activeFilePath,
  activeRealPath,
  dirtyPaths,
  changedFiles,
  width,
  position,
  toolbarHeight,
  draggableToolbar,
  needsTrafficLightSafeArea,
  searchFocusRequest = null,
  onShowSidebar,
  onHideTree,
  onRefreshChangedFiles,
  onResetWidth,
  onResizeWidth,
  onOpenFile,
  onOpenSearchMatch
}: EditorFileTreeProps) {
  const { toast } = useAppActions()
  const dirtyVersion = useProjectDirtyVersion(projectDir)
  const [entriesByDir, setEntriesByDir] = useState<Map<string, EditorDirEntry[]>>(() => new Map())
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set())
  const [rootRealDir, setRootRealDir] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [mode, setMode] = useState<TreeMode>('all')
  const [menu, setMenu] = useState<TreeMenu | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const treeCacheRef = useRef(new Map<string, CachedTreeState>())
  const prevProjectDirRef = useRef<string | null | undefined>(undefined)
  const entriesRef = useRef(entriesByDir)
  entriesRef.current = entriesByDir
  const expandedRef = useRef(expandedDirs)
  expandedRef.current = expandedDirs
  const rootRealDirRef = useRef(rootRealDir)
  rootRealDirRef.current = rootRealDir
  const panelActiveRef = useRef(panelActive)
  panelActiveRef.current = panelActive

  // Global text search state
  const [searchQuery, setSearchQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regex, setRegex] = useState(false)
  const [useDefaultExcludes, setUseDefaultExcludes] = useState(true)
  const [includeGlobs, setIncludeGlobs] = useState('')
  const [excludeGlobs, setExcludeGlobs] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchResult, setSearchResult] = useState<WorkspaceSearchResponse | null>(null)
  const [collapsedSearchFiles, setCollapsedSearchFiles] = useState<Set<string>>(() => new Set())
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchReqIdRef = useRef(0)
  const lastSearchFocusSeqRef = useRef(0)

  const closeMenu = useCallback((restoreFocus = true) => {
    if (restoreFocus) menu?.trigger.focus({ preventScroll: true })
    setMenu(null)
  }, [menu])
  useEscape(() => closeMenu(), menu !== null)

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!menu || !el) return
    const pos = clampMenuPosition({
      anchorX: menu.x,
      anchorY: menu.y,
      menuWidth: el.offsetWidth,
      menuHeight: el.offsetHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      margin: 8
    })
    el.style.left = `${pos.left}px`
    el.style.top = `${pos.top}px`
    el.querySelector('button')?.focus({ preventScroll: true })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const outside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !menu.trigger.contains(event.target)) closeMenu(false)
    }
    const off = () => closeMenu()
    window.addEventListener('pointerdown', outside)
    window.addEventListener('resize', off)
    window.addEventListener('blur', off)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', off)
      window.removeEventListener('blur', off)
    }
  }, [menu, closeMenu])

  // Respond to Cmd+Shift+F / Ctrl+Shift+F from WorkbenchPage.
  useEffect(() => {
    if (!searchFocusRequest || searchFocusRequest.seq === lastSearchFocusSeqRef.current) return
    lastSearchFocusSeqRef.current = searchFocusRequest.seq
    setMode('search')
    if (searchFocusRequest.initialQuery) {
      setSearchQuery(searchFocusRequest.initialQuery)
    }
    const raf = requestAnimationFrame(() => {
      const input = searchInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
    return () => cancelAnimationFrame(raf)
  }, [searchFocusRequest])

  // Focus search input when user clicks the "搜索" tab directly.
  const selectMode = useCallback((nextMode: TreeMode) => {
    setMode(nextMode)
    if (nextMode === 'search') {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus()
      })
    }
  }, [])

  // Debounced workspace text search with stale-request protection.
  const triggerSearch = useCallback(
    (immediate = false) => {
      if (!projectDir) return
      const q = searchQuery
      if (!q.length) {
        searchReqIdRef.current += 1
        void window.agentswitch.editor.cancelSearchText().catch(() => {})
        setSearchLoading(false)
        setSearchError(null)
        setSearchResult(null)
        return
      }
      const run = () => {
        const reqId = ++searchReqIdRef.current
        setSearchLoading(true)
        setSearchError(null)
        void window.agentswitch.editor
          .searchText({
            requestId: reqId,
            workspaceDir: projectDir,
            query: q,
            caseSensitive,
            wholeWord,
            regex,
            useDefaultExcludes,
            includeGlobs,
            excludeGlobs,
            maxResults: MAX_SEARCH_RESULTS
          })
          .then((res) => {
            if (searchReqIdRef.current !== reqId) return
            if (!res.ok) {
              setSearchLoading(false)
              setSearchError(res.error)
              return
            }
            if (res.cancelled) return
            setSearchLoading(false)
            setSearchError(null)
            setSearchResult(res)
            setCollapsedSearchFiles(new Set())
          })
          .catch((err: unknown) => {
            if (searchReqIdRef.current !== reqId) return
            setSearchLoading(false)
            setSearchError(err instanceof Error ? err.message : String(err))
          })
      }
      if (immediate) {
        run()
        return undefined
      }
      const timer = window.setTimeout(run, SEARCH_DEBOUNCE_MS)
      return () => window.clearTimeout(timer)
    },
    [projectDir, searchQuery, caseSensitive, wholeWord, regex, useDefaultExcludes, includeGlobs, excludeGlobs]
  )

  useEffect(() => {
    if (mode !== 'search') return
    return triggerSearch(false)
  }, [mode, triggerSearch])

  // Cancel any in-flight search on unmount or workspace switch.
  useEffect(() => {
    return () => {
      searchReqIdRef.current += 1
      void window.agentswitch.editor.cancelSearchText?.().catch(() => {})
    }
  }, [projectDir])

  const runMenuAction = async (action: 'copy' | 'revealInFinder' | 'openExternal') => {
    if (!menu || !projectDir) return
    const { entry } = menu
    closeMenu()
    try {
      if (action === 'copy') {
        await window.agentswitch.sys.copy(entry.relPath)
        toast({ kind: 'success', title: t('common.copied') })
      } else {
        const result = await window.agentswitch.editor[action]({ path: entry.path, workspaceDir: projectDir })
        if (!result.ok) toast({ kind: 'error', title: t('editor.fileActionFailed'), desc: result.message })
      }
    } catch (error) {
      toast({ kind: 'error', title: t('editor.fileActionFailed'), desc: String(error) })
    }
  }

  const openContextMenu = (event: MouseEvent<HTMLDivElement>, entry: EditorDirEntry) => {
    event.preventDefault()
    const trigger = event.currentTarget.querySelector('button')
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    setMenu({ entry, trigger, x: event.clientX || rect.left, y: event.clientY || rect.bottom })
  }

  const menuButton = (entry: EditorDirEntry) => (
    <button
      type="button" aria-haspopup="menu" aria-label={t('editor.fileActions')} title={t('editor.fileActions')}
      className="no-drag mr-1 grid size-[20px] shrink-0 place-items-center rounded text-ink-3 opacity-0 group-hover:opacity-100 hover:bg-fill focus-visible:opacity-100"
      onClick={(event) => {
        const trigger = event.currentTarget
        const r = trigger.getBoundingClientRect()
        if (menu?.trigger === trigger) closeMenu()
        else setMenu({ entry, trigger, x: r.left, y: r.bottom })
      }}
    >
      <span aria-hidden="true">⋯</span>
    </button>
  )

  const loadDir = useCallback(async (dirPath: string | null, expectedSeq: number, signal?: AbortSignal) => {
    if (!projectDir || !panelActiveRef.current || signal?.aborted) return
    const key = dirPath ?? projectDir
    setLoadingDirs((prev) => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
    try {
      const res = await window.agentswitch.editor.listDir({
        workspaceDir: projectDir,
        dirPath: dirPath ?? undefined
      })
      if (seqRef.current !== expectedSeq || signal?.aborted || !panelActiveRef.current) return
      if (!res.ok) {
        if (!dirPath || dirPath === projectDir) setError(res.message)
        return
      }
      setError(null)
      if (!dirPath || dirPath === projectDir) {
        rootRealDirRef.current = res.dirPath
        setRootRealDir(res.dirPath)
      }
      setEntriesByDir((prev) => {
        const next = new Map(prev)
        next.set(res.dirPath, res.entries)
        if (dirPath && dirPath !== res.dirPath) next.set(dirPath, res.entries)
        entriesRef.current = next
        return next
      })
    } catch (err) {
      if (seqRef.current !== expectedSeq || signal?.aborted) return
      if (!dirPath || dirPath === projectDir) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (seqRef.current === expectedSeq) {
        setLoadingDirs((prev) => {
          if (!prev.has(key)) return prev
          const next = new Set(prev)
          next.delete(key)
          return next
        })
      }
    }
  }, [projectDir])

  const startBatch = useCallback(() => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++seqRef.current
    return { seq, signal: controller.signal }
  }, [])

  const rescanExpandedDirs = useCallback(async (dirs: readonly (string | null)[]) => {
    if (!projectDir || !panelActiveRef.current || !dirs.length) return
    const { seq, signal } = startBatch()
    await runWithConcurrency(
      dirs,
      TREE_RESCAN_CONCURRENCY,
      async (dir, runSignal) => {
        if (seqRef.current !== seq || runSignal.aborted) return
        await loadDir(dir, seq, runSignal)
      },
      signal
    )
  }, [projectDir, loadDir, startBatch])

  // Abort in-flight directory scans immediately when panel becomes inactive or unmounts.
  useEffect(() => {
    if (!panelActive) {
      abortRef.current?.abort()
      abortRef.current = null
      seqRef.current += 1
      setLoadingDirs(new Set())
    }
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [panelActive])

  // Preserve per-project tree cache on project switch; zero disk I/O if panelActive is false.
  useEffect(() => {
    const prev = prevProjectDirRef.current
    if (prev === projectDir) return
    prevProjectDirRef.current = projectDir

    abortRef.current?.abort()
    abortRef.current = null
    seqRef.current += 1

    if (prev) {
      const prevKey = normalizeProjectId(prev)
      if (prevKey) {
        treeCacheRef.current.set(prevKey, {
          entriesByDir: entriesRef.current,
          expandedDirs: expandedRef.current,
          rootRealDir: rootRealDirRef.current
        })
      }
    }

    setLoadingDirs(new Set())
    setError(null)
    setFilter('')
    setSearchQuery('')
    setSearchResult(null)
    setSearchError(null)
    setSearchLoading(false)
    setCollapsedSearchFiles(new Set())
    setMode('all')
    setMenu(null)

    if (!projectDir) {
      entriesRef.current = new Map()
      expandedRef.current = new Set()
      rootRealDirRef.current = null
      setEntriesByDir(new Map())
      setExpandedDirs(new Set())
      setRootRealDir(null)
      return
    }

    const nextKey = normalizeProjectId(projectDir)
    const cached = nextKey ? treeCacheRef.current.get(nextKey) : undefined
    if (cached) {
      entriesRef.current = cached.entriesByDir
      expandedRef.current = cached.expandedDirs
      rootRealDirRef.current = cached.rootRealDir
      setEntriesByDir(cached.entriesByDir)
      setExpandedDirs(cached.expandedDirs)
      setRootRealDir(cached.rootRealDir)
    } else {
      entriesRef.current = new Map()
      expandedRef.current = new Set()
      rootRealDirRef.current = null
      setEntriesByDir(new Map())
      setExpandedDirs(new Set())
      setRootRealDir(null)
    }
  }, [projectDir])

  // When panel is active: load root (1 level) if uncached, or rescan ONLY root + expandedDirs if dirty.
  useEffect(() => {
    if (!panelActive || !projectDir) return
    const rootKeyNow = rootRealDirRef.current ?? projectDir
    const hasRoot = entriesRef.current.has(rootKeyNow)
    const dirty = isProjectDirty(projectDir)

    if (!hasRoot) {
      const dirs: (string | null)[] = [null, ...expandedRef.current]
      void rescanExpandedDirs(dirs).then(() => {
        if (panelActiveRef.current) clearProjectDirty(projectDir)
      })
      return
    }

    if (dirty) {
      const dirs: (string | null)[] = [null, ...expandedRef.current]
      void rescanExpandedDirs(dirs).then(() => {
        if (panelActiveRef.current) clearProjectDirty(projectDir)
      })
    }
  }, [panelActive, projectDir, dirtyVersion, rescanExpandedDirs])

  // Incremental refresh on debounced single-active workspace watcher events (expanded parent dirs ONLY).
  useEffect(() => {
    if (!panelActive || !projectDir) return
    const onWorkspaceChanged = window.agentswitch.editor.onWorkspaceChanged
    if (typeof onWorkspaceChanged !== 'function') return

    return onWorkspaceChanged((event: WorkspaceFsChangedEvent) => {
      if (!panelActiveRef.current) return
      if (normalizeProjectId(event.workspaceDir) !== normalizeProjectId(projectDir)) return

      if (event.coarse) {
        void rescanExpandedDirs([null, ...expandedRef.current])
        return
      }

      const baseRoot = (rootRealDirRef.current ?? event.realWorkspaceDir ?? projectDir).replace(/\/+$/, '')
      const targets: (string | null)[] = []
      const seen = new Set<string>()
      for (const relDir of event.changedParentDirs) {
        if (!relDir) {
          if (!seen.has('')) {
            seen.add('')
            targets.push(null)
          }
          continue
        }
        const absDir = `${baseRoot}/${relDir}`
        const expandedMatch = expandedRef.current.has(absDir)
          ? absDir
          : Array.from(expandedRef.current).find((d) => normalizedFilePathKey(d) === normalizedFilePathKey(absDir))
        if (expandedMatch && !seen.has(expandedMatch)) {
          seen.add(expandedMatch)
          targets.push(expandedMatch)
        }
      }
      if (targets.length) {
        void rescanExpandedDirs(targets)
      }
    })
  }, [panelActive, projectDir, rescanExpandedDirs])

  const refreshTree = useCallback(() => {
    if (!projectDir || !panelActiveRef.current) return
    void rescanExpandedDirs([null, ...expandedRef.current]).then(() => {
      if (panelActiveRef.current) clearProjectDirty(projectDir)
    })
  }, [projectDir, rescanExpandedDirs])

  const toggleDir = useCallback((dirPath: string) => {
    const next = new Set(expandedRef.current)
    if (next.has(dirPath)) next.delete(dirPath)
    else {
      next.add(dirPath)
      if (panelActiveRef.current && !entriesByDir.has(dirPath) && !loadingDirs.has(dirPath)) {
        void loadDir(dirPath, seqRef.current, abortRef.current?.signal)
      }
    }
    expandedRef.current = next
    setExpandedDirs(next)
  }, [entriesByDir, loadingDirs, loadDir])

  const toggleSearchFile = useCallback((relPath: string) => {
    setCollapsedSearchFiles((prev) => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else next.add(relPath)
      return next
    })
  }, [])

  const rootKey = rootRealDir ?? projectDir ?? ''
  const rootEntries = rootKey ? (entriesByDir.get(rootKey) ?? []) : []
  const query = filter.trim().toLowerCase()

  const normActive = activeFilePath ? normalizedFilePathKey(activeFilePath) : null
  const normActiveReal = activeRealPath ? normalizedFilePathKey(activeRealPath) : null

  const normalizedDirty = useMemo(() => {
    return new Set(Array.from(dirtyPaths, normalizedFilePathKey))
  }, [dirtyPaths])

  const gitStatusByRelPath = useMemo(() => new Map(changedFiles.map((file) => [file.path, file.status])), [changedFiles])
  const dirHasGitChange = useMemo(() => {
    const set = new Set<string>()
    for (const rel of gitStatusByRelPath.keys()) {
      const parts = rel.split('/')
      for (let i = 1; i < parts.length; i++) {
        set.add(parts.slice(0, i).join('/'))
      }
    }
    return set
  }, [gitStatusByRelPath])

  const matchesFilter = (entry: EditorDirEntry, parents: readonly string[]): boolean => {
    if (!query) return true
    if (entry.name.toLowerCase().includes(query) || entry.relPath.toLowerCase().includes(query)) return true
    if (!entry.isDirectory || parents.includes(entry.path)) return false
    const children = entriesByDir.get(entry.path)
    return !!children?.some((child) => matchesFilter(child, [...parents, entry.path]))
  }

  const fileRow = (entry: EditorDirEntry, depth: number, parentDir?: string, gitStatus = gitStatusByRelPath.get(entry.relPath)) => {
    const normEntry = normalizedFilePathKey(entry.path)
    const isActive = normEntry === normActive || normEntry === normActiveReal
    const meta = resolveFileTypeMeta(entry.name)
    return (
      <div key={entry.relPath} className={`${rowGroup} ${isActive ? 'bg-black/[0.07] font-medium text-ink dark:bg-white/[0.10]' : rowHover}`} onContextMenu={(event) => openContextMenu(event, entry)}>
        <button
          type="button" onClick={() => onOpenFile(entry.path)} title={entry.relPath}
          style={{ paddingLeft: (parentDir === undefined ? 23 : 6) + depth * 14 }}
          className={rowClass}
          aria-current={isActive || undefined}
        >
          <FileTypeIcon meta={meta} size={14} />
          <span className="min-w-0 truncate">{entry.name}</span>
          {parentDir && <span className="min-w-0 truncate text-[10.5px] text-ink-3">{parentDir}</span>}
          <span className="flex-1" />
          {normalizedDirty.has(normEntry) && (
            <span className="size-[5px] shrink-0 rounded-full bg-muted-dot" title={t('editor.unsaved')} />
          )}
          {gitStatus && <span className={`shrink-0 font-mono text-[11px] font-medium tabular-nums ${gitFileStatusTone[gitStatus]}`}>{gitStatus}</span>}
        </button>
        {menuButton(entry)}
      </div>
    )
  }

  const renderNodes = (entries: EditorDirEntry[], parents: readonly string[]): ReactNode => {
    const visible = query ? entries.filter((entry) => matchesFilter(entry, parents)) : entries
    const depth = parents.length
    return visible.map((entry) => {
      if (entry.isDirectory) {
        const cycle = parents.includes(entry.path)
        const expanded = !cycle && (expandedDirs.has(entry.path) || (!!query && entriesByDir.has(entry.path)))
        const loading = loadingDirs.has(entry.path)
        const children = entriesByDir.get(entry.path) ?? []
        const hasChanges = dirHasGitChange.has(entry.relPath)
        return (
          <div key={entry.path}>
            <div className={`${rowGroup} ${rowHover}`} onContextMenu={(event) => openContextMenu(event, entry)}>
              <button
                type="button"
                onClick={() => toggleDir(entry.path)}
                style={{ paddingLeft: 6 + depth * 14 }}
                className={rowClass}
                title={entry.relPath}
                disabled={cycle}
                aria-expanded={expanded}
              >
                {loading ? (
                  <Spinner size={11} className="shrink-0 text-ink-3" />
                ) : (
                  <IconChevronRight
                    size={11}
                    className={`shrink-0 text-ink-3 transition-transform duration-100 ${expanded ? 'rotate-90' : ''}`}
                  />
                )}
                <FolderIcon expanded={expanded} />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {hasChanges && <span className="size-[5px] shrink-0 rounded-full bg-amber-600/65 dark:bg-amber-400/60" />}
              </button>
              {menuButton(entry)}
            </div>
            {expanded && children.length > 0 && (
              <div className="relative">
                <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px bg-black/[0.06] dark:bg-white/[0.06]"
                  style={{ left: 16 + depth * 14 }} />
                {renderNodes(children, [...parents, entry.path])}
              </div>
            )}
          </div>
        )
      }

      return fileRow(entry, depth)
    })
  }

  const renderSearchGroup = (group: WorkspaceSearchFileGroup) => {
    const collapsed = collapsedSearchFiles.has(group.relPath)
    const meta = resolveFileTypeMeta(group.name)
    return (
      <div key={group.relPath} className="mb-1">
        <button
          type="button"
          onClick={() => toggleSearchFile(group.relPath)}
          aria-expanded={!collapsed}
          title={group.relPath}
          className="no-drag mx-1.5 flex h-[26px] w-[calc(100%-12px)] items-center gap-1.5 rounded-md px-1.5 text-left text-[12px] text-ink transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.06]"
        >
          <IconChevronRight
            size={11}
            className={`shrink-0 text-ink-3 transition-transform duration-100 ${collapsed ? '' : 'rotate-90'}`}
          />
          <FileTypeIcon meta={meta} size={13} />
          <span className="shrink-0 truncate font-medium text-ink">{group.name}</span>
          {group.dir && <span className="min-w-0 flex-1 truncate text-[10.5px] text-ink-3">{group.dir}</span>}
          {!group.dir && <span className="flex-1" />}
          <span className="shrink-0 rounded-full bg-black/[0.06] px-1.5 py-px text-[10.5px] font-medium text-ink-2 tabular-nums dark:bg-white/[0.08]">
            {group.matches.length}
          </span>
        </button>
        {!collapsed && (
          <div className="mt-0.5 space-y-px">
            {group.matches.map((match, idx) => (
              <button
                key={`${match.line}:${match.column}:${idx}`}
                type="button"
                title={`${group.relPath}:${match.line}:${match.column}\n${match.preview}`}
                onClick={() => {
                  if (onOpenSearchMatch) {
                    onOpenSearchMatch({
                      path: group.path,
                      line: match.line,
                      column: match.column,
                      length: match.length
                    })
                  } else {
                    onOpenFile(group.path)
                  }
                }}
                className="no-drag mx-1.5 flex h-[24px] w-[calc(100%-12px)] items-center gap-2 rounded-md pr-2 pl-5 text-left transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span className="w-7 shrink-0 text-right font-mono text-[10.5px] text-ink-3 tabular-nums">
                  {match.line}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-2">
                  {renderHighlightedPreview(match)}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  const rootLoading = !!projectDir && loadingDirs.has(projectDir) && rootEntries.length === 0
  const modifiedFiles = mode === 'modified' ? changedFiles.filter((file) => file.path.toLowerCase().includes(query)) : []
  const hasCustomFilters = !useDefaultExcludes || includeGlobs.trim().length > 0 || excludeGlobs.trim().length > 0

  const compact = width < EDITOR_TREE_MIN_W
  const toolbarActions = (
    <div className="flex shrink-0 items-center gap-0.5">
      <button type="button" className={toolbarButton} title={t('editor.treeRefresh')} aria-label={t('editor.treeRefresh')}
        onClick={() => {
          if (mode === 'search') triggerSearch(true)
          else if (mode === 'all') refreshTree()
          onRefreshChangedFiles()
        }}>
        <IconRefresh size={13} />
      </button>
      <button type="button" className={toolbarButton} title={`${t('editor.treeHide')} (⌘B)`}
        aria-label={t('editor.treeHide')} onClick={onHideTree}>
        <IconFolderTree size={14} />
      </button>
    </div>
  )

  const tabs = (
    <div className="flex h-full min-w-0 flex-1 items-stretch gap-2.5">
      {(['all', 'modified', 'search'] as const).map((item) => {
        const label = t(
          item === 'all' ? 'editor.treeAll' : item === 'modified' ? 'editor.treeModified' : 'editor.treeSearch'
        )
        const active = mode === item
        return (
          <button
            key={item}
            type="button"
            onClick={() => selectMode(item)}
            title={item === 'search' ? `${label} (${window.agentswitch.sys.platform === 'darwin' ? '⌘⇧F' : 'Ctrl+Shift+F'})` : label}
            aria-pressed={active}
            className={`no-drag relative -mb-px flex min-w-0 items-center gap-1 border-b-[2px] text-[13px] font-medium leading-none transition-colors ${
              active
                ? 'border-ink-2 text-ink'
                : 'border-transparent text-ink-2 hover:text-ink'
            }`}
          >
            <span className="truncate">{label}</span>
            {item === 'modified' && changedFiles.length > 0 && (
              <span className="shrink-0 text-[11.5px] font-normal text-ink-2 tabular-nums">{changedFiles.length}</span>
            )}
          </button>
        )
      })}
    </div>
  )

  return (
    <div
      data-editor-file-tree
      className={`relative flex min-w-0 shrink-0 flex-col border-editor-hairline bg-editor-chrome select-none ${position === 'left' ? 'border-r' : 'order-1 border-l'}`}
      style={{ width }}
    >
      <div data-editor-tree-toolbar className={`flex shrink-0 items-center justify-between gap-1 border-b border-editor-hairline px-2.5 ${toolbarHeight} ${draggableToolbar ? 'drag' : ''}`}
        style={needsTrafficLightSafeArea ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX, paddingRight: 4 } : undefined}>
        {onShowSidebar && (
          <button type="button" className={toolbarButton} title={t('nav.showSidebar')} aria-label={t('nav.showSidebar')}
            onClick={onShowSidebar}>
            <IconSidebar size={15} strokeWidth={1.7} />
          </button>
        )}
        {!needsTrafficLightSafeArea && tabs}
        {!compact && toolbarActions}
      </div>
      {needsTrafficLightSafeArea && <div className="flex h-[34px] shrink-0 border-b border-editor-hairline px-2.5">{tabs}</div>}

      {mode === 'search' ? (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-editor-hairline px-2 py-2">
          <div className="flex items-center gap-1">
            <div className="no-drag flex h-[28px] min-w-0 flex-1 items-center gap-1 rounded-md bg-black/[0.04] pr-1 pl-2 focus-within:ring-1 focus-within:ring-accent/45 dark:bg-white/[0.05]">
              <IconSearch size={12} className="shrink-0 text-ink-2" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    triggerSearch(true)
                  } else if (e.key === 'Escape' && searchQuery) {
                    e.preventDefault()
                    e.stopPropagation()
                    setSearchQuery('')
                  }
                }}
                placeholder={t('editor.searchPlaceholder')}
                aria-label={t('editor.searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                  className="no-drag grid size-[16px] shrink-0 place-items-center rounded text-ink-3 hover:text-ink"
                  aria-label={t('common.clear')}
                >
                  <IconX size={10} />
                </button>
              )}
              <button
                type="button"
                aria-pressed={caseSensitive}
                title={t('editor.searchCaseSensitive')}
                aria-label={t('editor.searchCaseSensitive')}
                onClick={() => setCaseSensitive((v) => !v)}
                className={`${modeToggleBtn} ${caseSensitive ? 'bg-accent/15 text-accent' : 'text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'}`}
              >
                Aa
              </button>
              <button
                type="button"
                aria-pressed={wholeWord}
                title={t('editor.searchWholeWord')}
                aria-label={t('editor.searchWholeWord')}
                onClick={() => setWholeWord((v) => !v)}
                className={`${modeToggleBtn} ${wholeWord ? 'bg-accent/15 text-accent' : 'text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'}`}
              >
                ab
              </button>
              <button
                type="button"
                aria-pressed={regex}
                title={t('editor.searchRegex')}
                aria-label={t('editor.searchRegex')}
                onClick={() => setRegex((v) => !v)}
                className={`${modeToggleBtn} ${regex ? 'bg-accent/15 text-accent' : 'text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'}`}
              >
                .*
              </button>
            </div>
            <button
              type="button"
              aria-expanded={filtersOpen}
              title={t('editor.searchToggleFilters')}
              aria-label={t('editor.searchToggleFilters')}
              onClick={() => setFiltersOpen((v) => !v)}
              className={`no-drag relative grid size-[26px] shrink-0 place-items-center rounded-md text-[12px] transition-colors ${
                filtersOpen
                  ? 'bg-accent/12 text-accent'
                  : 'text-ink-2 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'
              }`}
            >
              <span aria-hidden="true">⋯</span>
              {hasCustomFilters && <span className="absolute top-1 right-1 size-[5px] rounded-full bg-accent" />}
            </button>
          </div>

          {filtersOpen && (
            <div className="no-drag space-y-1.5 rounded-md border border-editor-hairline bg-editor-canvas p-2 text-[11.5px]">
              <label className="flex cursor-pointer items-start gap-1.5 text-ink">
                <input
                  type="checkbox"
                  checked={useDefaultExcludes}
                  onChange={(e) => setUseDefaultExcludes(e.target.checked)}
                  className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]"
                />
                <span className="min-w-0 leading-tight">
                  <span className="block font-medium">{t('editor.searchUseDefaultExcludes')}</span>
                  <span className="mt-0.5 block text-[10.5px] leading-snug text-ink-3">
                    {t('editor.searchDefaultExcludesHint')}
                  </span>
                </span>
              </label>
              <input
                type="text"
                value={includeGlobs}
                onChange={(e) => setIncludeGlobs(e.target.value)}
                placeholder={t('editor.searchIncludePlaceholder')}
                aria-label={t('editor.searchIncludePlaceholder')}
                className="h-[26px] w-full rounded bg-black/[0.04] px-2 font-mono text-[11px] text-ink outline-none placeholder:font-sans placeholder:text-ink-3 focus:ring-1 focus:ring-accent/45 dark:bg-white/[0.05]"
              />
              <input
                type="text"
                value={excludeGlobs}
                onChange={(e) => setExcludeGlobs(e.target.value)}
                placeholder={t('editor.searchExcludePlaceholder')}
                aria-label={t('editor.searchExcludePlaceholder')}
                className="h-[26px] w-full rounded bg-black/[0.04] px-2 font-mono text-[11px] text-ink outline-none placeholder:font-sans placeholder:text-ink-3 focus:ring-1 focus:ring-accent/45 dark:bg-white/[0.05]"
              />
            </div>
          )}

          {(searchLoading || searchResult) && searchQuery.length > 0 && (
            <div className="flex items-center justify-between gap-1.5 px-0.5 text-[11px] text-ink-3 tabular-nums">
              {searchLoading ? (
                <span className="flex items-center gap-1.5">
                  <Spinner size={11} />
                  <span>{t('editor.searchSearching')}</span>
                </span>
              ) : searchResult ? (
                <span>
                  {t('editor.searchSummary', {
                    files: searchResult.totalFiles,
                    matches: searchResult.totalMatches
                  })}
                </span>
              ) : null}
            </div>
          )}

          {searchResult?.truncated && !searchLoading && (
            <div className="rounded-md bg-warn-soft px-2 py-1 text-[11px] leading-snug text-warn tabular-nums">
              {t('editor.searchTruncated', { max: MAX_SEARCH_RESULTS })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1 px-2 py-1.5">
          <div className="no-drag flex h-[28px] min-w-0 flex-1 items-center gap-1.5 rounded-md bg-black/[0.04] px-2 focus-within:ring-1 focus-within:ring-accent/45 dark:bg-white/[0.05]">
            <IconSearch size={12} className="shrink-0 text-ink-2" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t('editor.treeFilterPlaceholder')}
              aria-label={t('editor.treeFilterPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[11.5px] text-ink outline-none placeholder:text-ink-2"
            />
            {filter && (
              <button type="button" onClick={() => setFilter('')}
                className="no-drag grid size-[16px] shrink-0 place-items-center rounded text-ink-2 hover:text-ink"
                aria-label={t('common.close')}>
                <IconX size={10} />
              </button>
            )}
          </div>
          {compact && toolbarActions}
        </div>
      )}

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-1">
        {!projectDir ? (
          <div className="px-2.5 py-6 text-center text-[11.5px] text-ink-3">{t('editor.treeNoWorkspace')}</div>
        ) : mode === 'search' ? (
          !searchQuery.length ? (
            <div className="px-3 py-6 text-center text-[11.5px] leading-relaxed text-ink-3">
              {t('editor.searchEmptyHint')}
            </div>
          ) : searchError ? (
            <div className="px-3 py-4 text-[11.5px] break-words text-danger">{searchError}</div>
          ) : searchLoading && !searchResult ? (
            <div className="flex items-center justify-center gap-1.5 py-6 text-[11.5px] text-ink-3">
              <Spinner size={12} />
              <span>{t('editor.searchSearching')}</span>
            </div>
          ) : searchResult && searchResult.files.length > 0 ? (
            searchResult.files.map(renderSearchGroup)
          ) : !searchLoading ? (
            <div className="px-3 py-6 text-center text-[11.5px] text-ink-3">{t('editor.searchNoResults')}</div>
          ) : null
        ) : mode === 'modified' ? (
          modifiedFiles.length ? modifiedFiles.map((file) => {
            const split = file.path.lastIndexOf('/')
            return fileRow({ path: file.abs, relPath: file.path, name: file.path.slice(split + 1), isDirectory: false },
              0, split < 0 ? '' : file.path.slice(0, split), file.status)
          }) : (
            <div className="px-2.5 py-6 text-center text-[11.5px] text-ink-3">
              {t(query && changedFiles.length ? 'editor.treeNoMatches' : 'editor.treeModifiedEmpty')}
            </div>
          )
        ) : rootLoading ? (
          <div className="flex items-center justify-center gap-1.5 py-6 text-[11.5px] text-ink-3">
            <Spinner size={12} />
            <span>{t('ext.loading')}</span>
          </div>
        ) : error ? (
          <div className="px-2.5 py-4 text-[11.5px] text-danger">{error}</div>
        ) : rootEntries.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-[11.5px] text-ink-3">{t('editor.treeEmpty')}</div>
        ) : (
          renderNodes(rootEntries, [])
        )}
      </div>

      <EditorResizeHandle edge={position === 'left' ? 'right' : 'left'} size={width}
        onResize={onResizeWidth} onReset={onResetWidth} />
      {menu && createPortal(
        <div ref={menuRef} role="menu" aria-label={t('editor.fileActions')} data-editor-panel
          className="no-drag fixed z-[80] w-fit min-w-[180px] max-w-[min(480px,calc(100vw-24px))] rounded-lg border border-editor-hairline bg-editor-elevated p-1 shadow-[0_8px_24px_rgba(0,0,0,0.16)]"
          onContextMenu={(event) => event.preventDefault()}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) closeMenu(false)
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && ['a', 'f', 's'].includes(event.key.toLowerCase())) {
              event.preventDefault()
              event.stopPropagation()
              return
            }
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            const items = Array.from(event.currentTarget.querySelectorAll('button'))
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            items[(index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus()
          }}
        >
          <button type="button" role="menuitem" title={t('editor.copyRelPath')} className={menuItem + ' whitespace-nowrap'} onClick={() => void runMenuAction('copy')}>
            <IconCopy size={13} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{t('editor.copyRelPath')}</span>
          </button>
          <button type="button" role="menuitem" title={t('common.showInFinder')} className={menuItem + ' whitespace-nowrap'} onClick={() => void runMenuAction('revealInFinder')}>
            <IconFolder size={13} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{t('common.showInFinder')}</span>
          </button>
          {!menu.entry.isDirectory && <button type="button" role="menuitem" title={t('editor.openExternal')} className={menuItem + ' whitespace-nowrap'} onClick={() => void runMenuAction('openExternal')}>
            <IconExternal size={13} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{t('editor.openExternal')}</span>
          </button>}
        </div>,
        document.body
      )}
    </div>
  )
}
