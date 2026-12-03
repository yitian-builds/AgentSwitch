import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { openSearchPanel } from '@codemirror/search'
import { EditorView } from '@codemirror/view'
import { normalizedFilePathKey } from '@shared/fileResolve'
import type { FileChange, GitFileBaselineResult } from '@shared/types'
import { detectIndentInfo } from '../lib/codeEditorTheme'
import { computeGitDiff, findAdjacentHunk, type GitDiffSummary } from '../lib/editorGitDiff'
import { resolveEditorSafeAreaTarget, TRAFFIC_LIGHT_SAFE_LEFT_PX, type EditorDockPosition, type EditorFileTreePosition } from '../lib/editorLayout'
import { loadEditorMinimap, resolveMinimapDiffIndicatorSide, saveEditorMinimap } from '../lib/editorMinimap'
import { loadEditorWordWrap, saveEditorWordWrap } from '../lib/editorWordWrap'
import { escLayers, useFocusCloseHandler, useEscape } from '../lib/escStack'
import { resolveFileTypeMeta } from '../lib/fileTypeMeta'
import { btnPrimary, btnSecondary } from '../lib/ui'
import { isTabDirty, type EditorTab, type EditorViewMode, type PendingClosePrompt } from '../state/useCodeEditor'
import { t } from '../state/i18n'
import { FileTypeIcon } from './FileTypeIcon'
import { CodeEditor, type EditorCursorStatus, type EditorSelectionRange } from './CodeEditor'

const CodeDiffView = lazy(() => import('./CodeDiffView').then((m) => ({ default: m.CodeDiffView })))
import { EditorFileTree } from './EditorFileTree'
import { EditorLayoutMenu } from './EditorLayoutMenu'
import { EditorResizeHandle } from './EditorResizeHandle'
import { EditorImagePreview, fmtBytes } from './EditorImagePreview'
import { Markdown, MarkdownBase } from './Markdown'
import { Modal } from './common'
import {
  IconAlert,
  IconArrowUp,
  IconCheck,
  IconChevronRight,
  IconDiff,
  IconExternal,
  IconFile,
  IconFolder,
  IconFolderTree,
  IconMaximize,
  IconMinimap,
  IconMinimize,
  IconRefresh,
  IconSidebar,
  IconWrapText,
  IconX,
  Spinner
} from './icons'

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  typescript: 'TypeScript',
  tsx: 'TypeScript JSX',
  javascript: 'JavaScript',
  jsx: 'JavaScript JSX',
  json: 'JSON',
  markdown: 'Markdown',
  html: 'HTML',
  vue: 'Vue',
  svelte: 'Svelte',
  css: 'CSS',
  scss: 'SCSS',
  sass: 'Sass',
  less: 'Less',
  python: 'Python',
  go: 'Go',
  rust: 'Rust',
  java: 'Java',
  kotlin: 'Kotlin',
  swift: 'Swift',
  c: 'C',
  cpp: 'C++',
  shell: 'Shell',
  yaml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  ini: 'INI',
  env: 'Env',
  sql: 'SQL',
  dockerfile: 'Dockerfile',
  makefile: 'Makefile',
  ruby: 'Ruby',
  php: 'PHP',
  plaintext: 'Plain Text'
}

function breadcrumbSegments(filePath: string, projectDir: string | null): string[] {
  const normFile = filePath.replace(/\\/g, '/')
  if (projectDir) {
    const normProj = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normFile.startsWith(normProj + '/')) {
      return normFile.slice(normProj.length + 1).split('/').filter(Boolean)
    }
  }
  const parts = normFile.split('/').filter(Boolean)
  if (parts.length <= 4) return parts
  return ['…', ...parts.slice(-3)]
}

function relativePathForGit(filePath: string, workspaceDir: string | null): string | null {
  if (!workspaceDir) return null
  const normFile = filePath.replace(/\\/g, '/')
  const normProj = workspaceDir.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normFile.startsWith(normProj + '/')) return null
  return normFile.slice(normProj.length + 1) || null
}

const EMPTY_GIT_DIFF: GitDiffSummary = { hunks: [], addedCount: 0, deletedCount: 0 }
const EMPTY_BASELINE: GitFileBaselineResult = { status: 'not-a-repo', baseline: null }

const iconBtn =
  'no-drag grid size-[22px] shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08] disabled:opacity-40'

export interface CodeEditorPanelProps {
  readerMode?: boolean
  onSwitchToDeveloper?: () => void
  tabs: EditorTab[]
  activeTab: EditorTab | null
  projectDir: string | null
  home: string | null
  dockPosition: EditorDockPosition
  fileTreePosition: EditorFileTreePosition
  fileTreeVisible: boolean
  panelWidth: number
  panelHeight: number
  fileTreeWidth: number
  collapsed?: boolean
  panelActive?: boolean
  needsTrafficLightSafeArea: boolean
  showSidebarToggle: boolean
  onShowSidebar: () => void
  onChangeDockPosition: (position: EditorDockPosition) => void
  onChangeFileTreePosition: (position: EditorFileTreePosition | 'hidden') => void
  onToggleFileTree: () => void
  onResizePanelWidth: (width: number) => void
  onResizePanelHeight: (height: number) => void
  onResetPanelSize: () => void
  onResizeTreeWidth: (width: number) => void
  onResetTreeWidth: () => void
  focusToken: number
  searchFocusRequest?: { seq: number; initialQuery?: string } | null
  pendingClose: PendingClosePrompt | null
  changedFiles: readonly FileChange[]
  onRefreshChangedFiles: () => void
  onToggleMaximize: () => void
  onSelectTab: (tabId: string) => void
  onSelectAdjacentTab: (delta: -1 | 1) => void
  onOpenFile: (absPath: string) => void
  onSetTabViewMode: (tabId: string, mode: EditorViewMode) => void
  onCloseTab: (tabId: string) => void
  onClosePanel: () => void
  onChangeContent: (tabId: string, content: string) => void
  onSaveTab: (tabId: string, options?: { force?: boolean }) => void
  onReloadTab: (tabId: string) => void
  onForceLoadLargeTab?: (tabId: string) => void
  onDismissExternalChange: (tabId: string) => void
  onOpenConflictDiff: (tabId: string) => void
  onToggleUnsavedDiff: (tabId: string) => void
  onToggleGitDiff: (tabId: string) => void
  onExitDiff: (tabId: string) => void
  onResolvePendingClose: (action: 'save' | 'discard' | 'cancel') => void
  onReferenceToChat?: (payload: {
    path: string
    realPath: string | null
    workspaceDir: string | null
    lineRange: EditorSelectionRange | null
  }) => void
}

export function CodeEditorPanel(props: CodeEditorPanelProps) {
  return props.readerMode ? <DocumentReader {...props} /> : <DeveloperEditorPanel {...props} />
}

function DocumentReader({
  activeTab: tab, projectDir, home, dockPosition, panelHeight, panelWidth, onClosePanel, onOpenFile,
  onSwitchToDeveloper, onForceLoadLargeTab
}: CodeEditorPanelProps) {
  const reader = useRef<HTMLElement>(null)
  useEffect(() => reader.current?.focus({ preventScroll: true }), [tab?.id])
  useEscape(onClosePanel)
  const bottom = dockPosition === 'bottom'
  const path = tab?.realPath ?? tab?.path ?? ''
  const baseDir = path.slice(0, path.lastIndexOf('/')) || '/'
  const openExternal = () => {
    if (tab) void window.agentswitch.editor.openExternal({ path: tab.path, workspaceDir: tab.workspaceDir ?? projectDir })
  }
  const reveal = () => {
    if (tab) void window.agentswitch.editor.revealInFinder({ path: tab.path, workspaceDir: tab.workspaceDir ?? projectDir })
  }
  return (
    <aside ref={reader} tabIndex={-1} aria-label={t('mode.reader')} data-editor-panel
      className={`order-1 flex min-h-0 min-w-0 shrink-0 flex-col border-editor-hairline bg-editor-canvas outline-none ${bottom ? 'border-t' : 'border-l'}`}
      style={bottom ? { height: panelHeight } : { width: panelWidth }}>
      <header className="flex min-h-10 shrink-0 items-center gap-2 border-b border-editor-hairline bg-editor-chrome px-3">
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{tab?.name ?? t('mode.reader')}</h2>
        <button type="button" onClick={onSwitchToDeveloper}
          className="mode-segment shrink-0 rounded-md bg-surface-2 px-2 py-1 text-[12px] whitespace-nowrap text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent">
          {t('mode.edit')}
        </button>
        <button type="button" className={iconBtn} onClick={onClosePanel} aria-label={t('common.close')} title={t('common.close')}>
          <IconX size={14} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {tab?.status === 'image' || (tab?.status === 'ready' && /\.svg$/i.test(tab.name)) ? (
          <EditorImagePreview key={tab.id} path={tab.path} realPath={tab.realPath} name={tab.name}
            size={tab.size} syncVersion={tab.syncVersion} onReveal={reveal} onOpenExternal={openExternal} />
        ) : tab?.status === 'ready' ? (
          <div className="mx-auto w-full max-w-[1040px] px-5 py-4 text-[13px] select-text">
            {tab.language === 'markdown' ? (
              <MarkdownBase.Provider value={{ baseDir, home, projectDir, onOpenEditorFile: onOpenFile }}>
                <Markdown text={tab.content} />
              </MarkdownBase.Provider>
            ) : <div className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">{tab.content}</div>}
          </div>
        ) : tab?.status === 'error' ? (
          <EditorBlockedState tab={tab} canExternalAction onReveal={reveal} onOpenExternal={openExternal}
            onForceLoadLarge={onForceLoadLargeTab ? () => onForceLoadLargeTab(tab.id) : undefined} />
        ) : <div role="status" className="flex items-center gap-2 p-4 text-[13px] text-ink-2"><Spinner size={13} />{t('ext.loading')}</div>}
      </div>
    </aside>
  )
}

function DeveloperEditorPanel({
  tabs,
  activeTab,
  projectDir,
  home,
  dockPosition,
  fileTreePosition,
  fileTreeVisible,
  panelWidth,
  panelHeight,
  fileTreeWidth,
  collapsed = false,
  panelActive = true,
  needsTrafficLightSafeArea,
  showSidebarToggle,
  onShowSidebar,
  onChangeDockPosition,
  onChangeFileTreePosition,
  onToggleFileTree,
  onResizePanelWidth,
  onResizePanelHeight,
  onResetPanelSize,
  onResizeTreeWidth,
  onResetTreeWidth,
  focusToken,
  searchFocusRequest = null,
  pendingClose,
  changedFiles,
  onRefreshChangedFiles,
  onToggleMaximize,
  onSelectTab,
  onSelectAdjacentTab,
  onOpenFile,
  onSetTabViewMode,
  onCloseTab,
  onClosePanel,
  onChangeContent,
  onSaveTab,
  onReloadTab,
  onForceLoadLargeTab,
  onDismissExternalChange,
  onOpenConflictDiff,
  onToggleUnsavedDiff,
  onToggleGitDiff,
  onExitDiff,
  onResolvePendingClose,
  onReferenceToChat
}: CodeEditorPanelProps) {
  const panelRef = useRef<HTMLElement>(null)
  const maximized = dockPosition === 'maximized'
  const dockedBottom = dockPosition === 'bottom'
  const treeOpen = fileTreeVisible && !!projectDir && fileTreeWidth > 0
  const safeAreaTarget = resolveEditorSafeAreaTarget({ needsTrafficLightSafeArea, treeOpen, fileTreePosition })
  const sidebarToggleInTree = showSidebarToggle && treeOpen && fileTreePosition === 'left'
  const editorOwnsSafeArea = safeAreaTarget === 'editor'
  const toolbarHeight = 'h-[var(--workbench-header-height)]'
  const [wordWrap, setWordWrap] = useState<boolean>(() => loadEditorWordWrap())
  const [minimap, setMinimap] = useState<boolean>(() => loadEditorMinimap())
  const [cursor, setCursor] = useState<EditorCursorStatus>({ line: 1, col: 1, selectedLines: 0, selectedChars: 0 })
  const [gitBaseline, setGitBaseline] = useState<{ tabId: string; result: GitFileBaselineResult }>({ tabId: '', result: EMPTY_BASELINE })
  const [gitDiff, setGitDiff] = useState<GitDiffSummary>(EMPTY_GIT_DIFF)
  const [jumpToLineRequest, setJumpToLineRequest] = useState<{ line: number; column?: number; length?: number; seq: number } | null>(null)
  const pendingSearchJumpRef = useRef<{ path: string; line: number; column: number; length: number } | null>(null)

  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev
      saveEditorWordWrap(next)
      return next
    })
  }, [])

  const toggleMinimap = useCallback(() => {
    setMinimap((prev) => {
      const next = !prev
      saveEditorMinimap(next)
      return next
    })
  }, [])
  const baselineSeqRef = useRef(0)
  const cursorLineRef = useRef(1)
  cursorLineRef.current = cursor.line

  // Reset cursor readout when switching tabs (preserve pending search jump target).
  useEffect(() => {
    setCursor({ line: 1, col: 1, selectedLines: 0, selectedChars: 0 })
    if (!pendingSearchJumpRef.current) {
      setJumpToLineRequest(null)
    }
  }, [activeTab?.id])

  // Complete a deferred jump once a newly opened search-result file finishes loading.
  useEffect(() => {
    const pending = pendingSearchJumpRef.current
    if (!pending || !activeTab || activeTab.status !== 'ready') return
    const targetKey = normalizedFilePathKey(pending.path)
    const matchesTab = normalizedFilePathKey(activeTab.path) === targetKey ||
      (activeTab.realPath ? normalizedFilePathKey(activeTab.realPath) === targetKey : false)
    if (!matchesTab) return
    pendingSearchJumpRef.current = null
    if (activeTab.viewMode === 'preview') onSetTabViewMode(activeTab.id, 'source')
    if (activeTab.diffMode !== 'none') onExitDiff(activeTab.id)
    const raf = requestAnimationFrame(() => {
      setJumpToLineRequest((prev) => ({
        line: pending.line,
        column: pending.column,
        length: pending.length,
        seq: (prev?.seq ?? 0) + 1
      }))
    })
    return () => cancelAnimationFrame(raf)
  }, [activeTab?.id, activeTab?.path, activeTab?.realPath, activeTab?.status, activeTab?.viewMode, activeTab?.diffMode, onSetTabViewMode, onExitDiff])

  const handleOpenSearchMatch = useCallback((payload: { path: string; line: number; column: number; length: number }) => {
    const targetKey = normalizedFilePathKey(payload.path)
    const alreadyActive = activeTab && activeTab.status === 'ready' && (
      normalizedFilePathKey(activeTab.path) === targetKey ||
      (activeTab.realPath ? normalizedFilePathKey(activeTab.realPath) === targetKey : false)
    )
    if (alreadyActive && activeTab) {
      pendingSearchJumpRef.current = null
      if (activeTab.viewMode === 'preview') onSetTabViewMode(activeTab.id, 'source')
      if (activeTab.diffMode !== 'none') onExitDiff(activeTab.id)
      setJumpToLineRequest((prev) => ({
        line: payload.line,
        column: payload.column,
        length: payload.length,
        seq: (prev?.seq ?? 0) + 1
      }))
      return
    }
    pendingSearchJumpRef.current = payload
    onOpenFile(payload.path)
  }, [activeTab, onOpenFile, onSetTabViewMode, onExitDiff])

  // Fetch HEAD baseline for the active file on open, save, external reload, or Git refresh.
  const activeWorkspace = activeTab?.workspaceDir ?? projectDir
  const activeRelPath = activeTab?.status === 'ready'
    ? relativePathForGit(activeTab.realPath ?? activeTab.path, activeWorkspace)
    : null

  useEffect(() => {
    const tabId = activeTab?.id ?? ''
    if (!panelActive || collapsed || !activeTab || activeTab.status !== 'ready' || !activeWorkspace || !activeRelPath) {
      if (!activeTab || activeTab.status !== 'ready') setGitBaseline({ tabId, result: EMPTY_BASELINE })
      return
    }
    const seq = ++baselineSeqRef.current
    const fn = window.agentswitch.git?.getFileBaseline
    if (!fn) {
      setGitBaseline({ tabId, result: EMPTY_BASELINE })
      return
    }
    void fn(activeWorkspace, activeRelPath)
      .then((result) => {
        if (baselineSeqRef.current === seq) setGitBaseline({ tabId, result })
      })
      .catch(() => {
        if (baselineSeqRef.current === seq) setGitBaseline({ tabId, result: EMPTY_BASELINE })
      })
  }, [panelActive, collapsed, activeTab?.id, activeTab?.status, activeTab?.syncVersion, activeTab?.mtimeMs, activeWorkspace, activeRelPath, changedFiles])

  // Debounced line-level Git diff calculation (180ms while typing, immediate on baseline/reload).
  const activeBaseline = activeTab && gitBaseline.tabId === activeTab.id ? gitBaseline.result : EMPTY_BASELINE
  const lastImmediateKeyRef = useRef('')
  useEffect(() => {
    if (!activeTab || activeTab.status !== 'ready') {
      setGitDiff(EMPTY_GIT_DIFF)
      return
    }
    const immediateKey = `${activeTab.id}:${activeTab.syncVersion}:${activeTab.mtimeMs}:${activeBaseline.status}:${activeBaseline.baseline?.length ?? -1}`
    const run = () => setGitDiff(computeGitDiff(activeBaseline.baseline, activeTab.content, activeBaseline.status))
    if (lastImmediateKeyRef.current !== immediateKey) {
      lastImmediateKeyRef.current = immediateKey
      run()
      return
    }
    const timer = window.setTimeout(run, 180)
    return () => window.clearTimeout(timer)
  }, [activeTab?.id, activeTab?.status, activeTab?.content, activeTab?.syncVersion, activeTab?.mtimeMs, activeBaseline])

  const navigateHunk = useCallback(
    (direction: 'prev' | 'next') => {
      const target = findAdjacentHunk(gitDiff.hunks, cursorLineRef.current, direction)
      if (!target) return
      setJumpToLineRequest((prev) => ({ line: target.startLine, seq: (prev?.seq ?? 0) + 1 }))
    },
    [gitDiff.hunks]
  )

  const gitGutterLabels = useMemo(
    () => ({
      beforeChange: t('editor.gitBeforeChange'),
      revertHunk: t('editor.gitRevertHunk'),
      close: t('common.close'),
      addedOnlyHint: t('editor.gitAddedOnlyHint')
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeTab?.id]
  )

  const closeActive = () => {
    if (activeTab) onCloseTab(activeTab.id)
    else onClosePanel()
  }

  useFocusCloseHandler(() => {
    const panel = panelRef.current
    const activeEl = document.activeElement
    if (!panel || !activeEl || !panel.contains(activeEl)) return false
    closeActive()
    return true
  })

  // Keep focus in the panel when changing views removes the focused control.
  useEffect(() => {
    if (document.activeElement === document.body) {
      panelRef.current?.focus({ preventScroll: true })
    }
  }, [activeTab?.id, activeTab?.status, activeTab?.viewMode, activeTab?.diffMode])

  useEffect(() => {
    const panel = panelRef.current
    if (focusToken && panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true })
  }, [focusToken])

  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target
    if (event.defaultPrevented || event.nativeEvent.isComposing || !(target instanceof HTMLElement) ||
        !event.currentTarget.contains(target) || escLayers() > 0) return

    const key = event.key.toLowerCase()
    const mod = event.metaKey || event.ctrlKey
    const textInput = target.closest('input, textarea, select, [contenteditable="true"]')
    const inCodeMirror = target.closest('.cm-editor')
    if (key === 'escape') {
      event.stopPropagation()
      if (activeTab && activeTab.diffMode !== 'none') {
        event.preventDefault()
        onExitDiff(activeTab.id)
      }
      return
    }
    if (event.altKey && !mod && !event.shiftKey && event.code === 'KeyZ' && !textInput) {
      if (activeTab?.status === 'ready' && !showingImage && !showingPreview) {
        event.preventDefault()
        event.stopPropagation()
        toggleWordWrap()
      }
      return
    }
    if (!mod || event.shiftKey) return
    if (event.altKey) {
      if (tabs.length > 1 && (key === 'arrowleft' || key === 'arrowright')) {
        event.preventDefault()
        event.stopPropagation()
        onSelectAdjacentTab(key === 'arrowleft' ? -1 : 1)
      }
      return
    }
    if ((key === 'a' && (inCodeMirror || textInput)) || (key === 'f' && inCodeMirror)) return
    if (!['a', 'b', 'f', 's', 'w'].includes(key)) return
    event.preventDefault()
    event.stopPropagation()
    switch (key) {
      case 'a': {
        const preview = target.closest('[data-editor-markdown-preview]')
        const selection = window.getSelection()
        if (preview && selection) {
          const range = document.createRange()
          range.selectNodeContents(preview)
          selection.removeAllRanges()
          selection.addRange(range)
        }
        break
      }
      case 'b': {
        if (!projectDir) break
        if (treeOpen && target.closest('[data-editor-file-tree]')) panelRef.current?.focus()
        onToggleFileTree()
        break
      }
      case 'f': {
        const editor = panelRef.current?.querySelector<HTMLElement>('.cm-agentswitch-host')
        const view = !textInput && editor && EditorView.findFromDOM(editor)
        if (view) {
          view.focus()
          openSearchPanel(view)
        }
        break
      }
      case 's':
        if (activeTab?.status === 'ready') onSaveTab(activeTab.id)
        break
      case 'w':
        closeActive()
        break
    }
  }

  const dirty = activeTab ? isTabDirty(activeTab) : false
  const dirtyPaths = useMemo(() => {
    const set = new Set<string>()
    for (const tab of tabs) {
      if (isTabDirty(tab)) {
        set.add(tab.path)
        if (tab.realPath) set.add(tab.realPath)
      }
    }
    return set
  }, [tabs])

  const indentInfo = useMemo(
    () => (activeTab?.status === 'ready' ? detectIndentInfo(activeTab.content) : null),
    // Re-evaluate indent style when switching files or reloading from disk rather than every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeTab?.id, activeTab?.status, activeTab?.syncVersion]
  )

  const canExternalAction =
    !!activeTab &&
    activeTab.error?.code !== 'OUT_OF_BOUNDS' &&
    activeTab.error?.code !== 'NOT_FOUND'
  const crumbs = activeTab ? breadcrumbSegments(activeTab.realPath ?? activeTab.path, activeTab.workspaceDir ?? projectDir) : []
  const showingDiff = activeTab?.status === 'ready' && activeTab.diffMode !== 'none'
  const isSvg = !!activeTab && /\.svg$/i.test(activeTab.realPath ?? activeTab.path)
  const isMarkdown = activeTab?.language === 'markdown'
  const canSwitchView = activeTab?.status === 'ready' && !showingDiff && (isSvg || isMarkdown)
  const showingPreview = canSwitchView && activeTab.viewMode === 'preview'
  const showingImage = activeTab?.status === 'image' || (showingPreview && isSvg)
  const markdownPath = activeTab?.realPath ?? activeTab?.path ?? ''
  const markdownPosix = markdownPath.startsWith('/') ? markdownPath : markdownPath.replace(/\\/g, '/')
  const markdownDir = markdownPosix.slice(0, markdownPosix.lastIndexOf('/')) || '/'

  const revealInFinder = () => {
    if (!activeTab) return
    void window.agentswitch.editor.revealInFinder({
      path: activeTab.path,
      workspaceDir: activeTab.workspaceDir ?? projectDir
    })
  }

  const openExternal = () => {
    if (!activeTab) return
    void window.agentswitch.editor.openExternal({
      path: activeTab.path,
      workspaceDir: activeTab.workspaceDir ?? projectDir
    })
  }

  return (
    <aside
      ref={panelRef}
      data-editor-panel
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
      className={`relative min-h-0 min-w-0 flex-col border-editor-hairline bg-editor-canvas outline-none ${collapsed ? 'hidden' : 'flex'} ${{
        left: 'shrink-0 border-r',
        right: 'shrink-0 border-l',
        bottom: 'order-1 shrink-0 border-t',
        maximized: 'flex-1'
      }[dockPosition]}`}
      style={maximized ? undefined : dockedBottom ? { height: panelHeight } : { width: panelWidth }}
    >
      {!maximized && (
        <EditorResizeHandle
          edge={dockedBottom ? 'top' : dockPosition === 'left' ? 'right' : 'left'}
          size={dockedBottom ? panelHeight : panelWidth}
          onResize={dockedBottom ? onResizePanelHeight : onResizePanelWidth}
          onReset={onResetPanelSize}
        />
      )}

      <div className="flex min-h-0 flex-1">
        {treeOpen && (
          <EditorFileTree
            projectDir={projectDir}
            panelActive={panelActive && !collapsed}
            activeFilePath={activeTab?.path ?? null}
            activeRealPath={activeTab?.realPath ?? null}
            dirtyPaths={dirtyPaths}
            changedFiles={changedFiles}
            width={fileTreeWidth}
            position={fileTreePosition}
            onResizeWidth={onResizeTreeWidth}
            onResetWidth={onResetTreeWidth}
            onOpenFile={onOpenFile}
            onOpenSearchMatch={handleOpenSearchMatch}
            searchFocusRequest={searchFocusRequest}
            toolbarHeight={toolbarHeight}
            draggableToolbar={!dockedBottom}
            needsTrafficLightSafeArea={safeAreaTarget === 'tree'}
            onShowSidebar={sidebarToggleInTree ? onShowSidebar : undefined}
            onHideTree={() => {
              panelRef.current?.focus({ preventScroll: true })
              onToggleFileTree()
            }}
            onRefreshChangedFiles={onRefreshChangedFiles}
          />
        )}
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-editor-canvas">
          <div data-editor-toolbar className={`relative grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center border-b border-editor-hairline bg-editor-chrome ${toolbarHeight} ${dockedBottom ? '' : 'drag'} ${editorOwnsSafeArea && tabs.length > 0 ? '@max-[260px]:h-auto @max-[260px]:grid-rows-[var(--workbench-header-height)_36px]' : ''}`}>
            <div className="col-start-1 row-start-1 flex items-center gap-0.5"
              style={editorOwnsSafeArea ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}>
              {showSidebarToggle && !sidebarToggleInTree && (
                <button type="button" onClick={onShowSidebar} className={iconBtn}
                  title={t('nav.showSidebar')} aria-label={t('nav.showSidebar')}>
                  <IconSidebar size={15} strokeWidth={1.7} />
                </button>
              )}
              {!treeOpen && projectDir && (
                <button type="button" onClick={onToggleFileTree} className={`${iconBtn} ml-1`}
                  title={`${t('editor.showTree')} (⌘B)`} aria-label={t('editor.showTree')}>
                  <IconFolderTree size={15} />
                </button>
              )}
            </div>

            {tabs.length > 0 && (
              <div className={`col-start-2 row-start-1 flex h-full min-w-0 ${editorOwnsSafeArea ? '@max-[260px]:col-span-3 @max-[260px]:col-start-1 @max-[260px]:row-start-2 @max-[260px]:border-t @max-[260px]:border-editor-hairline' : ''}`}>
                <div className="no-drag flex h-full min-w-0 max-w-full overflow-x-auto overflow-y-hidden">
                  {tabs.map((tab) => {
                    const selected = activeTab?.id === tab.id
                    const tabDirty = isTabDirty(tab)
                    const meta = resolveFileTypeMeta(tab.name)
                    return (
                      <div
                        key={tab.id}
                        title={tab.path}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault()
                            onCloseTab(tab.id)
                          }
                        }}
                        className={`group flex h-full max-w-[180px] shrink-0 items-center gap-1.5 border-r border-editor-hairline pr-1 pl-2 text-[12.5px] ${
                          selected
                            ? 'bg-editor-canvas font-medium text-ink'
                            : 'text-ink-2 transition-colors hover:bg-black/[0.04] hover:text-ink dark:hover:bg-white/[0.06]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectTab(tab.id)}
                          aria-current={selected || undefined}
                          className="no-drag flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <FileTypeIcon meta={meta} size={14} />
                          <span className="truncate">{tab.name}</span>
                          {tabDirty && <span className="sr-only">{t('editor.unsaved')}</span>}
                        </button>
                        <div className="group/close relative grid size-[20px] shrink-0 place-items-center">
                          {tabDirty && (
                            <span
                              className="pointer-events-none absolute size-[5px] rounded-full bg-muted-dot group-hover:opacity-0 group-focus-within/close:opacity-0"
                              title={t('editor.unsaved')}
                            />
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              onCloseTab(tab.id)
                            }}
                            title={t('common.close')}
                            aria-label={t('common.close')}
                            className={`no-drag grid size-[20px] place-items-center rounded text-ink-3 transition-opacity hover:bg-black/[0.08] hover:text-ink dark:hover:bg-white/[0.12] ${selected && !tabDirty ? 'opacity-60' : 'opacity-0'} group-hover:opacity-100 focus-visible:opacity-100`}
                          >
                            <IconX size={11} />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <div className="no-drag col-start-3 row-start-1 flex items-center gap-0.5 px-1">
              <EditorLayoutMenu dockPosition={dockPosition}
                treePosition={fileTreeVisible ? fileTreePosition : 'hidden'}
                onDock={onChangeDockPosition} onTree={onChangeFileTreePosition} />
              <button type="button" onClick={onToggleMaximize} className={iconBtn}
                title={t(maximized ? 'editor.restore' : 'editor.maximize')}
                aria-label={t(maximized ? 'editor.restore' : 'editor.maximize')}>
                {maximized ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
              </button>
              <button type="button" onClick={onClosePanel} className={iconBtn} title={t('common.close')} aria-label={t('common.close')}>
                <IconX size={14} />
              </button>
            </div>
          </div>

          {/* Relative Path Breadcrumbs */}
          {activeTab && (
            <div className="flex min-h-[28px] shrink-0 flex-wrap items-center gap-x-1 border-b border-editor-hairline bg-editor-canvas px-2 text-[11.5px] text-ink-3">
              <div className="flex min-w-[32px] flex-1 items-center gap-0.5 overflow-hidden font-mono" title={activeTab.realPath ?? activeTab.path}>
                {crumbs.map((seg, i) => (
                  <Fragment key={`${i}:${seg}`}>
                    {i > 0 && <IconChevronRight size={10} className="shrink-0 opacity-55" />}
                    <span className={`truncate ${i === crumbs.length - 1 ? 'font-medium text-ink-2' : ''}`}>{seg}</span>
                  </Fragment>
                ))}
              </div>
              {activeTab?.status === 'ready' && !showingImage && !showingPreview && (gitDiff.hunks.length > 0 || activeTab.diffMode === 'git') && (
                <div className="flex shrink-0 items-center gap-1 pr-1">
                  {gitDiff.hunks.length > 0 && (
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium tabular-nums select-none">
                      {gitDiff.addedCount > 0 && <span className="text-ok">+{gitDiff.addedCount}</span>}
                      {gitDiff.deletedCount > 0 && <span className="text-danger">-{gitDiff.deletedCount}</span>}
                    </span>
                  )}
                  {gitDiff.hunks.length > 0 && activeTab.diffMode !== 'git' && (
                    <div className="flex items-center">
                      <button
                        type="button"
                        onClick={() => navigateHunk('prev')}
                        className={iconBtn}
                        title={`${t('editor.gitPrevChange')} (⇧F7)`}
                        aria-label={t('editor.gitPrevChange')}
                      >
                        <IconArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => navigateHunk('next')}
                        className={iconBtn}
                        title={`${t('editor.gitNextChange')} (F7)`}
                        aria-label={t('editor.gitNextChange')}
                      >
                        <IconArrowUp size={12} className="rotate-180" />
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => onToggleGitDiff(activeTab.id)}
                    aria-pressed={activeTab.diffMode === 'git'}
                    title={t(activeTab.diffMode === 'git' ? 'editor.gitDiffExit' : 'editor.gitDiffToggle')}
                    className={`no-drag inline-flex h-[22px] shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors ${
                      activeTab.diffMode === 'git'
                        ? 'border-accent/40 bg-accent/12 text-accent'
                        : 'border-editor-hairline bg-editor-chrome text-ink-2 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]'
                    }`}
                  >
                    <IconDiff size={12} />
                    <span>{t(activeTab.diffMode === 'git' ? 'editor.gitDiffExit' : 'editor.gitDiffToggle')}</span>
                  </button>
                  <span className="mx-0.5 h-3.5 w-px bg-editor-hairline" aria-hidden />
                </div>
              )}
              {activeTab?.status === 'ready' && (
                <button
                  type="button"
                  onClick={() => onSaveTab(activeTab.id)}
                  disabled={activeTab.saving || (!dirty && !activeTab.conflictMtimeMs)}
                  title={`${t('common.save')} (⌘S)`}
                  aria-label={t('common.save')}
                  className={`${iconBtn} ${
                    dirty || activeTab.conflictMtimeMs
                      ? 'bg-accent-solid text-white hover:bg-accent-solid-hover disabled:opacity-50'
                      : 'text-ink-3 disabled:opacity-45'
                  }`}
                >
                  {activeTab.saving ? <Spinner size={12} /> : <IconCheck size={12} />}
                </button>
              )}
              {activeTab?.status === 'ready' && (dirty || activeTab.diffMode === 'unsaved') && (
                <button
                  type="button"
                  onClick={() => onToggleUnsavedDiff(activeTab.id)}
                  className={`${iconBtn} ${activeTab.diffMode === 'unsaved' ? 'bg-black/[0.06] text-accent dark:bg-white/[0.08]' : ''}`}
                  title={t('editor.compareSaved')}
                  aria-label={t('editor.compareSaved')}
                  aria-pressed={activeTab.diffMode === 'unsaved'}
                >
                  <IconDiff size={14} />
                </button>
              )}
              {activeTab?.status === 'ready' && !showingImage && !showingPreview && (
                <>
                  <button
                    type="button"
                    onClick={toggleWordWrap}
                    aria-pressed={wordWrap}
                    title={`${t(wordWrap ? 'editor.wordWrapDisable' : 'editor.wordWrapEnable')} (${window.agentswitch.sys.platform === 'darwin' ? '⌥Z' : 'Alt+Z'})`}
                    aria-label={t(wordWrap ? 'editor.wordWrapDisable' : 'editor.wordWrapEnable')}
                    className={`${iconBtn} ${wordWrap ? 'bg-accent/12 text-accent' : ''}`}
                  >
                    <IconWrapText size={14} />
                  </button>
                  {!showingDiff && (
                    <button
                      type="button"
                      onClick={toggleMinimap}
                      aria-pressed={minimap}
                      title={t(minimap ? 'editor.minimapHide' : 'editor.minimapShow')}
                      aria-label={t(minimap ? 'editor.minimapHide' : 'editor.minimapShow')}
                      className={`${iconBtn} ${minimap ? 'bg-accent/12 text-accent' : ''}`}
                    >
                      <IconMinimap size={14} />
                    </button>
                  )}
                </>
              )}
              {canExternalAction && !showingImage && (
                <>
                  <button type="button" onClick={revealInFinder} className={iconBtn} title={t('common.showInFinder')} aria-label={t('common.showInFinder')}>
                    <IconFolder size={14} />
                  </button>
                  <button type="button" onClick={openExternal} className={iconBtn} title={t('editor.openExternal')} aria-label={t('editor.openExternal')}>
                    <IconExternal size={14} />
                  </button>
                </>
              )}
              {canSwitchView && (
                <div className="flex shrink-0 gap-0.5 rounded-md bg-fill p-0.5">
                  {(['source', 'preview'] as const).map((mode) => (
                    <button key={mode} type="button" aria-pressed={activeTab.viewMode === mode}
                      onClick={() => onSetTabViewMode(activeTab.id, mode)}
                      className={`rounded px-2 text-[11px] ${activeTab.viewMode === mode ? 'bg-editor-canvas font-medium text-ink shadow-sm' : 'text-ink-3 hover:text-ink'}`}>
                      {t(mode === 'source' ? 'editor.modeSource' : 'editor.modePreview')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Save Conflict Banner */}
          {activeTab?.conflictMtimeMs !== null && activeTab?.status === 'ready' && activeTab.diffMode !== 'conflict' && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-editor-hairline bg-danger-soft px-3 py-2 text-[12px] text-danger">
              <IconAlert size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 font-medium">{t('editor.conflictBanner')}</span>
              <button
                type="button"
                disabled={activeTab.loadingDiff}
                onClick={() => onOpenConflictDiff(activeTab.id)}
                className="inline-flex items-center gap-1 rounded-md bg-editor-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-[0_0_0_1px_var(--editor-hairline)] hover:bg-editor-chrome disabled:opacity-50"
              >
                {activeTab.loadingDiff ? <Spinner size={11} /> : <IconDiff size={12} />}
                {t('editor.viewDiff')}
              </button>
              <button
                type="button"
                onClick={() => onReloadTab(activeTab.id)}
                className="rounded-md bg-editor-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-[0_0_0_1px_var(--editor-hairline)] hover:bg-editor-chrome"
              >
                {t('editor.loadDisk')}
              </button>
              <button
                type="button"
                onClick={() => onSaveTab(activeTab.id, { force: true })}
                className="rounded-md bg-danger px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90"
              >
                {t('editor.forceOverwrite')}
              </button>
            </div>
          )}

          {/* External Modification / Deletion Banner */}
          {activeTab && activeTab.conflictMtimeMs === null && activeTab.externalChange && activeTab.status === 'ready' && activeTab.diffMode !== 'conflict' && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-editor-hairline bg-warn-soft px-3 py-2 text-[12px] text-warn">
              <IconAlert size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 font-medium">
                {t(activeTab.externalChange === 'deleted' ? 'editor.externalDeleted' : 'editor.externalModified')}
              </span>
              {activeTab.externalChange === 'modified' && (
                <>
                  <button
                    type="button"
                    disabled={activeTab.loadingDiff}
                    onClick={() => onOpenConflictDiff(activeTab.id)}
                    className="inline-flex items-center gap-1 rounded-md bg-editor-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-[0_0_0_1px_var(--editor-hairline)] hover:bg-editor-chrome disabled:opacity-50"
                  >
                    {activeTab.loadingDiff ? <Spinner size={11} /> : <IconDiff size={12} />}
                    {t('editor.viewDiff')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onReloadTab(activeTab.id)}
                    className="flex items-center gap-1 rounded-md bg-editor-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-[0_0_0_1px_var(--editor-hairline)] hover:bg-editor-chrome"
                  >
                    <IconRefresh size={11} />
                    {t('editor.reload')}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => onDismissExternalChange(activeTab.id)}
                className="rounded-md px-2 py-1 text-[11.5px] font-medium text-warn hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              >
                {t('editor.keepMine')}
              </button>
            </div>
          )}

          <div className="min-h-0 min-w-0 flex-1 overflow-hidden bg-editor-canvas">
            {!activeTab ? (
              <div className="flex h-full flex-col overflow-auto px-3 py-3">
                <div className="m-auto flex max-w-full flex-col items-center gap-2 text-center">
                  <div className="grid size-11 place-items-center rounded-xl bg-engine-gemini-soft text-engine-gemini">
                    <IconFile size={18} aria-hidden />
                  </div>
                  <p className="text-[13px] font-medium text-ink">{t(projectDir ? 'editor.empty' : 'editor.treeNoWorkspace')}</p>
                  {projectDir && (
                    <ul className="grid max-w-full gap-1.5 text-left text-[11.5px] text-ink-2">
                      {([
                        ['P', 'editor.emptyQuickOpen'],
                        ['B', treeOpen ? 'editor.emptyPickFromTree' : 'editor.emptyShowTree'],
                        ['S', 'editor.emptySave']
                      ] as const).map(([key, label]) => (
                        <li key={key} className="flex items-start gap-2 leading-5">
                          <kbd className="min-w-[29px] shrink-0 rounded border border-editor-hairline bg-editor-chrome px-1 text-center font-mono text-[11px]">
                            {window.agentswitch.sys.platform === 'darwin' ? '⌘' : 'Ctrl+'}{key}
                          </kbd>
                          <span>{t(label)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : activeTab.status === 'loading' || activeTab.status === 'unloaded' ? (
              <div className="flex h-full items-center justify-center gap-2 text-[13px] text-ink-3">
                <Spinner size={16} />
                <span>{t('ext.loading')}</span>
              </div>
            ) : activeTab.status === 'error' ? (
              <EditorBlockedState
                tab={activeTab}
                canExternalAction={canExternalAction}
                onReveal={revealInFinder}
                onOpenExternal={openExternal}
                onForceLoadLarge={onForceLoadLargeTab ? () => onForceLoadLargeTab(activeTab.id) : undefined}
              />
            ) : showingDiff ? (
              <Suspense fallback={null}>
              <CodeDiffView
                mode={activeTab.diffMode === 'conflict' ? 'conflict' : activeTab.diffMode === 'git' ? 'git' : 'unsaved'}
                original={
                  activeTab.diffMode === 'conflict'
                    ? (activeTab.diskContent ?? activeTab.savedContent)
                    : activeTab.diffMode === 'git'
                      ? (activeBaseline.baseline ?? '')
                      : activeTab.savedContent
                }
                modified={activeTab.content}
                language={activeTab.language}
                wordWrap={wordWrap}
                saving={activeTab.saving}
                onAcceptDisk={activeTab.diffMode === 'conflict' ? () => onReloadTab(activeTab.id) : undefined}
                onKeepMineAndSave={activeTab.diffMode === 'conflict' ? () => onSaveTab(activeTab.id, { force: true }) : undefined}
                onExit={() => onExitDiff(activeTab.id)}
              />
              </Suspense>
            ) : showingImage ? (
              <EditorImagePreview
                key={activeTab.id}
                path={activeTab.path}
                realPath={activeTab.realPath}
                name={activeTab.name}
                size={activeTab.size}
                syncVersion={activeTab.syncVersion}
                onReveal={revealInFinder}
                onOpenExternal={openExternal}
              />
            ) : showingPreview ? (
              <div data-editor-markdown-preview tabIndex={0} className="h-full overflow-auto p-4 text-[13px] outline-none select-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">
                <MarkdownBase.Provider value={{ baseDir: markdownDir, home, projectDir, onOpenEditorFile: onOpenFile }}>
                  <Markdown text={activeTab.content} />
                </MarkdownBase.Provider>
              </div>
            ) : (
              <CodeEditor
                fileKey={activeTab.id}
                value={activeTab.content}
                language={activeTab.language}
                syncVersion={activeTab.syncVersion}
                focusToken={focusToken}
                wordWrap={wordWrap}
                minimap={minimap}
                minimapDiffIndicatorSide={resolveMinimapDiffIndicatorSide(dockPosition)}
                onToggleWordWrap={toggleWordWrap}
                onChange={(next) => onChangeContent(activeTab.id, next)}
                onSave={() => onSaveTab(activeTab.id)}
                onCursorChange={setCursor}
                addToChatLabel={t('editor.addToChat')}
                gitHunks={gitDiff.hunks}
                gitGutterLabels={gitGutterLabels}
                jumpToLineRequest={jumpToLineRequest}
                onNavigateHunk={navigateHunk}
                onReferenceToChat={onReferenceToChat && ((lineRange) => onReferenceToChat({
                  path: activeTab.path,
                  realPath: activeTab.realPath,
                  workspaceDir: activeTab.workspaceDir,
                  lineRange
                }))}
              />
            )}
          </div>

          {/* Compact Single-Row Bottom Status Bar (25px) */}
          {activeTab?.status === 'ready' && !showingImage && (
            <div className="flex h-[25px] shrink-0 items-center justify-between overflow-hidden tabular-nums gap-3 border-t border-editor-hairline bg-editor-chrome px-3 text-[11px] text-ink-3 select-none">
              <div className="flex min-w-0 items-center gap-2">
                {!showingDiff && !showingPreview && (
                  <>
                    <span className="truncate">{t('editor.statusCursor', { line: cursor.line, col: cursor.col })}</span>
                    {cursor.selectedChars > 0 && (
                      <span className="truncate text-ink-2">
                        · {t('editor.statusSelection', { lines: cursor.selectedLines, chars: cursor.selectedChars })}
                      </span>
                    )}
                  </>
                )}
                {showingDiff && (
                  <span className="truncate font-medium text-accent">{t('editor.statusDiff')}</span>
                )}
              </div>
              <div className="flex min-w-0 items-center justify-end gap-2.5 whitespace-nowrap">
                {activeTab.conflictMtimeMs !== null && (
                  <span className="rounded bg-danger-soft px-1.5 py-px font-medium text-danger">{t('editor.statusConflict')}</span>
                )}
                {activeTab.conflictMtimeMs === null && activeTab.externalChange && (
                  <span className="rounded bg-warn-soft px-1.5 py-px font-medium text-warn">{t('editor.statusModified')}</span>
                )}
                {(showingDiff || showingPreview) && (
                  <span className="rounded bg-fill px-1.5 py-px text-ink-2">{t('editor.statusReadOnly')}</span>
                )}
                <span className="truncate">{LANGUAGE_LABELS[activeTab.language] ?? activeTab.language}</span>
                {indentInfo && (
                  <span className="hidden @min-[250px]:inline">{indentInfo.kind === 'tabs' ? `Tabs: ${indentInfo.size}` : `Spaces: ${indentInfo.size}`}</span>
                )}
                <span>{activeTab.eol}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Unsaved Changes Confirmation Modal */}
      {pendingClose && (
        <Modal role="alertdialog" label={t('editor.unsavedTitle')} onClose={() => onResolvePendingClose('cancel')} width={420}>
          <div className="space-y-4 p-6">
            <div className="space-y-1.5">
              <h2 className="text-[15px] font-semibold text-ink">{t('editor.unsavedTitle')}</h2>
              <p className="text-[13px] leading-relaxed text-ink-2">
                {pendingClose.names.length === 1
                  ? t('editor.unsavedSingle', { name: pendingClose.names[0] })
                  : t('editor.unsavedMulti', { n: pendingClose.names.length })}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" className={btnSecondary} onClick={() => onResolvePendingClose('cancel')}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="h-9 rounded-xl px-3.5 text-[13px] font-medium text-danger transition-colors hover:bg-danger-soft"
                onClick={() => onResolvePendingClose('discard')}
              >
                {t('editor.discardChanges')}
              </button>
              <button type="button" autoFocus className={btnPrimary} onClick={() => onResolvePendingClose('save')}>
                {t('editor.saveAndClose')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </aside>
  )
}

function EditorBlockedState({
  tab,
  canExternalAction,
  onReveal,
  onOpenExternal,
  onForceLoadLarge
}: {
  tab: EditorTab
  canExternalAction: boolean
  onReveal: () => void
  onOpenExternal: () => void
  onForceLoadLarge?: () => void
}) {
  const code = tab.error?.code
  const title =
    code === 'FILE_TOO_LARGE'
      ? t('editor.errTooLargeTitle')
      : code === 'BINARY_FILE'
        ? t('editor.errBinaryTitle')
        : code === 'OUT_OF_BOUNDS'
          ? t('editor.errOutOfBoundsTitle')
          : code === 'NOT_FOUND'
            ? t('editor.errNotFoundTitle')
            : t('editor.errGenericTitle')

  const desc =
    code === 'FILE_TOO_LARGE'
      ? t('editor.errTooLargeDesc', { size: tab.error?.size ? fmtBytes(tab.error.size) : '> 2 MB' })
      : code === 'BINARY_FILE'
        ? tab.error?.size !== undefined
          ? t('editor.errBinaryDescWithSize', { size: fmtBytes(tab.error.size) })
          : t('editor.errBinaryDesc')
        : code === 'OUT_OF_BOUNDS'
          ? t('editor.errOutOfBoundsDesc')
          : code === 'NOT_FOUND'
            ? t('editor.errNotFoundDesc')
            : tab.error?.message || t('editor.errGenericDesc')

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
      <div className="grid h-11 w-11 place-items-center rounded-2xl bg-fill text-ink-2">
        <IconFile size={22} />
      </div>
      <div className="max-w-[340px] space-y-1">
        <div className="text-[14px] font-semibold text-ink">{title}</div>
        <p className="text-[12.5px] leading-relaxed text-ink-3">{desc}</p>
      </div>
      {canExternalAction && (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {code === 'FILE_TOO_LARGE' && onForceLoadLarge && (
            <button type="button" onClick={onForceLoadLarge} className={btnSecondary + ' flex items-center gap-1.5'}>
              {t('editor.loadLargeAnyway')}
            </button>
          )}
          <button type="button" onClick={onOpenExternal} className={btnPrimary + ' flex items-center gap-1.5'}>
            <IconExternal size={13} />
            {t('editor.openExternal')}
          </button>
          <button type="button" onClick={onReveal} className={btnSecondary + ' flex items-center gap-1.5'}>
            <IconFolder size={13} />
            {t('common.showInFinder')}
          </button>
        </div>
      )}
    </div>
  )
}
