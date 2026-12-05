import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { normalizeGitCommitQuery } from '@shared/gitCommitMatch'
import type { GitBranch, GitCommitDetail, GitGraphCommit, GitGraphData, GitMutation, GitMutationResult, GitStatus } from '@shared/types'
import { TRAFFIC_LIGHT_SAFE_LEFT_PX } from '../lib/editorLayout'
import { handleTitleBarDoubleClick } from '../lib/titleBarZoom'
import {
  appendGraphPage, getGraphNodes, graphCommits, graphLinePath, layoutGitGraph,
  resolveDefaultSelectedCommitHash, summarizeCommitRefs,
  GRAPH_LANE_GAP, GRAPH_LEFT_PAD, GRAPH_ROW_HEIGHT, WORKTREE_NODE, type GraphRow
} from '../lib/gitGraph'
import {
  clampGitPaneWidth,
  GIT_INSPECTOR_DIFF_MIN_W,
  GIT_INSPECTOR_FILES_DEFAULT_W,
  GIT_INSPECTOR_FILES_MIN_W,
  GIT_INSPECTOR_FILES_WIDTH_KEY
} from '../lib/gitWorkbenchLayout'
import { gitFileStatusTone } from '../lib/ui'
import { useAppActions, useAppLayout, useAppOverlays } from '../state/AppContext'
import { currentLocale, fmtAgo, t } from '../state/i18n'
import { useWindowActive } from '../state/workspaceIoGate'
import { gitErrorDetail, gitErrorTitle, type ProjectGitTools, type RunGit } from '../state/useProjectGit'
import { Counts } from './ChangesPanel'
import { EditorResizeHandle } from './EditorResizeHandle'
import { CreateBranchForm, GitTagForm, MergeBranchSelectForm, StashPushForm } from './GitBranchForms'
import { GitBranchFromCommitForm, GitCommitMenu, type GitMenuSelection } from './GitCommitMenu'
import { GitConflictBar, gitConflictLabel, gitOperationReason } from './GitConflicts'
import { GitDiffViewer } from './GitDiffViewer'
import { GitSidebar, type GitWorkbenchView } from './GitSidebar'
import { GitWorkingCopyView } from './GitWorkingCopyView'
import { SheetCloseButton, WorkspaceSheetModal } from './WorkspaceSheetModal'
import { IconArchive, IconArrowUp, IconBranch, IconCheck, IconCommit, IconCopy, IconDownload, IconFocus, IconPlus, IconRefresh, IconSearch, IconSidebar, IconTag, IconX, Spinner } from './icons'

type CommitDetail = { hash: string; commit?: GitCommitDetail; error?: string }
type RemoteControls = {
  status: Extract<GitStatus, { repo: true }> | null
  disabled: boolean
  pending: GitMutation['kind'] | null
  run: RunGit
  refresh: () => void
}
type RemoteFailure = Extract<GitMutationResult, { ok: false }>

const PAGE_SIZE = 100
const allBranches = '__ALL__'
const columnKey = 'agentswitch.gitGraph.columns'
const defaultWidths = { author: 108, time: 92, hash: 84 }
const minWidths = { author: 70, time: 70, hash: 68 }
type Column = keyof typeof defaultWidths
const columnLabels = { author: 'git.graphAuthor', time: 'git.graphDate', hash: 'git.graphHash' } as const
const adjustableColumns = ['author', 'time', 'hash'] as const
const maxWidth = 400
const clampWidth = (column: Column, width: number) => Math.min(maxWidth, Math.max(minWidths[column], width))
const splitKey = 'agentswitch.gitGraph.inspectorHeightRatio'
const defaultRatio = 0.52
const minRatio = 0.22
const maxRatio = 0.78
const clampRatio = (ratio: number) => Math.min(maxRatio, Math.max(minRatio, ratio))
const iconButton = 'no-drag grid size-7 shrink-0 place-items-center rounded-md text-ink-2 transition-colors hover:bg-(--git-tier-2) hover:text-ink disabled:opacity-40'
const textButton = 'no-drag rounded-md px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:bg-(--git-tier-2) hover:text-ink disabled:opacity-45'
const toolbarButton = 'no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-(--git-tier-2) hover:text-ink disabled:opacity-40'
const laneColor = (color: number) => `var(--git-lane-${color % 6})`
const syncActions = [
  { kind: 'fetch', Icon: IconRefresh, progress: 'git.fetching' },
  { kind: 'pull', Icon: IconDownload, progress: 'git.pulling' },
  { kind: 'push', Icon: IconArrowUp, progress: 'git.pushing' }
] as const
type RemoteAction = typeof syncActions[number]['kind']

function readColumnWidths() {
  const widths = { ...defaultWidths }
  try {
    const saved = JSON.parse(localStorage.getItem(columnKey) ?? 'null')
    for (const column of adjustableColumns) {
      const width = saved?.[column]
      if (typeof width === 'number' && Number.isFinite(width)) widths[column] = clampWidth(column, width)
    }
  } catch { /* Use defaults when storage is unavailable or invalid. */ }
  return widths
}

export function GitGraphView({
  dir,
  open,
  onClose,
  onExited,
  onViewChanges,
  remote,
  gitRevision,
  standalone = false,
  initialView = 'history',
  requestedView = null
}: {
  dir: string
  open: boolean
  onClose: () => void
  onExited: () => void
  onViewChanges: () => void
  remote: RemoteControls | null
  gitRevision: number
  standalone?: boolean
  initialView?: GitWorkbenchView
  requestedView?: { view: GitWorkbenchView; seq: number } | null
}) {
  const { toast } = useAppActions()
  const { platform, isFullScreen } = useAppLayout()
  const { confirmState } = useAppOverlays()
  const windowActive = useWindowActive()
  const graphActive = (standalone || open) && windowActive
  const needsTrafficLightSafeArea = platform === 'darwin' && !isFullScreen
  const list = useRef<HTMLDivElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const table = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const workbenchBodyRef = useRef<HTMLDivElement>(null)
  const [workbenchWidth, setWorkbenchWidth] = useState<number | undefined>(undefined)
  const [sidebarOpen, setSidebarOpen] = useState(true)

  useLayoutEffect(() => {
    const el = workbenchBodyRef.current
    if (!el) return
    const measure = () => setWorkbenchWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const [activeView, setActiveView] = useState<GitWorkbenchView>(initialView)
  useEffect(() => {
    if (requestedView) setActiveView(requestedView.view)
  }, [requestedView?.seq, requestedView?.view])
  const [focusCommitSeq, setFocusCommitSeq] = useState(0)
  const [branch, setBranch] = useState(allBranches)
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [query, setQuery] = useState('')
  const [data, setData] = useState<GitGraphData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [detail, setDetail] = useState<CommitDetail | null>(null)
  const [copiedHash, setCopiedHash] = useState<string | null>(null)
  const [focusHash, setFocusHash] = useState<string | null>(null)
  const [remoteError, setRemoteError] = useState<RemoteFailure | null>(null)
  const [menu, setMenu] = useState<GitMenuSelection | null>(null)
  const [form, setForm] = useState<
    | { kind: 'branch' | 'tag'; commit: GitGraphCommit }
    | { kind: 'createBranch' | 'merge' | 'stashPush' | 'createTag' }
    | null
  >(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const lastGitRevision = useRef(gitRevision)
  const [widths, setWidths] = useState(readColumnWidths)
  const savedWidths = useRef(widths)
  const graphRequest = useRef(0)
  const inFlight = useRef(false)
  const nextSkip = useRef<number | null>(null)
  const filters = useRef({ branch: allBranches, query: '' })
  const searchValue = useRef('')
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const composing = useRef(false)
  const mounted = useRef(false)
  const remoteRunning = useRef(false)
  const detailRequest = useRef(0)
  const copyRequest = useRef(0)

  const cancelSearch = useCallback(() => {
    if (searchTimer.current !== null) clearTimeout(searchTimer.current)
    searchTimer.current = null
  }, [])

  const openCommit = useCallback(async (hash: string) => {
    const request = ++detailRequest.current
    setDetail({ hash })
    try {
      const result = await window.agentswitch.git.commitDetail(dir, hash)
      if (request !== detailRequest.current) return
      setDetail(result.ok ? { hash, commit: result.commit } : { hash, error: result.error })
    } catch (error) {
      if (request === detailRequest.current) setDetail({ hash, error: String(error) })
    }
  }, [dir])

  const loadPage = useCallback(async (skip: number, ref: string, query: string) => {
    const request = ++graphRequest.current
    inFlight.current = true
    if (!skip) setData(null)
    setLoading(true)
    setLoadError('')
    try {
      const readPage = (branch: string) => window.agentswitch.git.graph(dir, { branch, skip, limit: PAGE_SIZE, query })
      let result = await readPage(ref)
      if (request !== graphRequest.current) return null
      if (!skip && !result.ok && result.code === 'invalidBranch' && ref !== allBranches) {
        filters.current.branch = allBranches
        setBranch(allBranches)
        result = await readPage(allBranches)
        if (request !== graphRequest.current) return null
      }
      if (!result.ok) {
        setLoadError(result.error)
        return null
      }
      nextSkip.current = result.hasMore ? result.nextSkip : null
      setData((previous) => skip && previous ? appendGraphPage(previous, result) : result)
      setBranches(result.branches)
      return result
    } catch (error) {
      if (request === graphRequest.current) setLoadError(String(error))
      return null
    } finally {
      if (request === graphRequest.current) {
        inFlight.current = false
        setLoading(false)
      }
    }
  }, [dir])

  const resetList = useCallback((ref: string, query: string) => {
    graphRequest.current++
    cancelSearch()
    filters.current = { branch: ref, query }
    nextSkip.current = null
    setBranch(ref)
    detailRequest.current++
    setDetail(null)
    setFocusHash(null)
    list.current?.scrollTo(0, 0)
    return loadPage(0, ref, query)
  }, [cancelSearch, loadPage])

  useEffect(() => {
    mounted.current = true
    let active = true
    queueMicrotask(() => { if (active) void resetList(allBranches, '') })
    return () => {
      active = false
      mounted.current = false
      cancelSearch()
      graphRequest.current++
      inFlight.current = false
      nextSkip.current = null
      detailRequest.current++
      copyRequest.current++
    }
  }, [cancelSearch, resetList])

  const refreshStatus = remote?.refresh
  useEffect(() => {
    if (graphActive) refreshStatus?.()
  }, [graphActive, refreshStatus])

  const currentQuery = () => composing.current ? filters.current.query : normalizeGitCommitQuery(searchValue.current)

  const scheduleSearch = () => {
    cancelSearch()
    graphRequest.current++
    inFlight.current = false
    setLoading(true)
    setLoadError('')
    searchTimer.current = setTimeout(() => {
      void resetList(filters.current.branch, currentQuery())
    }, 250)
  }

  const updateSearch = (value: string) => {
    searchValue.current = value
    setQuery(value)
    if (!composing.current) scheduleSearch()
  }

  const clearSearch = () => {
    searchValue.current = ''
    setQuery('')
    void resetList(filters.current.branch, '')
  }

  const reload = () => resetList(filters.current.branch, currentQuery())

  // Any Git mutation (from this view, the changes panel or a commit menu) bumps the revision.
  // Only reload immediately when the graph sheet is open and window is active.
  const reloadOnRevision = useRef(reload)
  reloadOnRevision.current = reload
  useEffect(() => {
    if (!graphActive || gitRevision === lastGitRevision.current) return
    lastGitRevision.current = gitRevision
    void reloadOnRevision.current()
  }, [graphActive, gitRevision])

  const syncRemote = async (kind: RemoteAction) => {
    if (!remote || remote.disabled || remoteRunning.current) return
    remoteRunning.current = true
    setRemoteError(null)
    try {
      const result = await remote.run({ kind }, { errorToast: false })
      if (!mounted.current) return
      if (!result.ok) setRemoteError(result)
    } finally {
      remoteRunning.current = false
    }
  }

  const saveWidth = (column: Column, width: number) => {
    const next = { ...savedWidths.current, [column]: width }
    savedWidths.current = next
    setWidths(next)
    try { localStorage.setItem(columnKey, JSON.stringify(next)) } catch { /* Keep in-memory widths. */ }
  }

  const copyHash = async (hash: string) => {
    const request = ++copyRequest.current
    try {
      await window.agentswitch.sys.copy(hash)
      if (request === copyRequest.current) setCopiedHash(hash)
    } catch {
      if (request === copyRequest.current) toast({ kind: 'error', title: t('git.copyHashFailed') })
    }
  }

  const commits = useMemo(() => data ? graphCommits(data) : [], [data])
  const byHash = useMemo(() => new Map(commits.map((commit) => [commit.hash, commit])), [commits])

  // Auto-select HEAD (or first commit) whenever entering History view, switching branches, or clearing search.
  useEffect(() => {
    if (activeView !== 'history' || !data) return
    const targetHash = resolveDefaultSelectedCommitHash(commits, data.headHash, detail?.hash)
    if (targetHash && targetHash !== detail?.hash) {
      void openCommit(targetHash)
    }
  }, [activeView, data, commits, detail?.hash, openCommit])

  const topology = useMemo(
    () => layoutGitGraph(getGraphNodes(commits, data?.headHash ?? null, data?.dirty ?? false)),
    [commits, data?.headHash, data?.dirty]
  )
  const graphWidth = GRAPH_LEFT_PAD * 2 + (topology.laneCount - 1) * GRAPH_LANE_GAP
  const columns = `${graphWidth}px minmax(180px, 1fr) var(--col-author) var(--col-time) var(--col-hash)`
  const tableStyle = {
    '--col-author': `${widths.author}px`, '--col-time': `${widths.time}px`, '--col-hash': `${widths.hash}px`,
    minWidth: `calc(${graphWidth}px + 180px + var(--col-author) + var(--col-time) + var(--col-hash))`
  } as CSSProperties
  const tabStop = detail && byHash.has(detail.hash) ? detail.hash : commits[0]?.hash
  const gitTools: ProjectGitTools | null = useMemo(() => remote?.status
    ? { status: remote.status, disabled: remote.disabled, run: remote.run } : null, [remote?.status, remote?.disabled, remote?.run])
  const conflictLabel = gitTools ? gitConflictLabel(gitTools.status.inProgress, gitTools.status.conflicts) : null

  const loadMore = useCallback(() => {
    if (!data?.hasMore || loading || inFlight.current || searchTimer.current !== null || composing.current
      || data.nextSkip !== nextSkip.current) return
    void loadPage(data.nextSkip, filters.current.branch, filters.current.query)
  }, [data, loading, loadPage])

  const pagination = useRef({ loadMore, loadError })
  useLayoutEffect(() => { pagination.current = { loadMore, loadError } }, [loadMore, loadError])
  const canAutoLoad = data?.hasMore && !loading && !loadError
  useLayoutEffect(() => {
    if (!canAutoLoad || !list.current || !sentinel.current || typeof IntersectionObserver === 'undefined') return
    let active = true
    const observer = new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.isIntersecting) && !pagination.current.loadError) pagination.current.loadMore()
    }, { root: list.current, rootMargin: '0px 0px 200px 0px' })
    observer.observe(sentinel.current)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [canAutoLoad, data])

  useLayoutEffect(() => {
    if (!focusHash) return
    const row = list.current?.querySelector<HTMLButtonElement>(`[data-commit="${focusHash}"]`)
    if (!row) return
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    setFocusHash(null)
  }, [focusHash, commits])

  const selectCommit = (hash: string) => {
    if (hash !== detail?.hash) void openCommit(hash)
    setFocusHash(hash)
  }
  const locateHead = async () => {
    if (!data?.headHash) return
    const alreadyLoaded = !composing.current && searchTimer.current === null && !currentQuery()
      && !filters.current.query && byHash.has(data.headHash)
    cancelSearch()
    searchValue.current = ''
    setQuery('')
    if (alreadyLoaded) {
      selectCommit(data.headHash)
      return
    }
    const ref = filters.current.branch === allBranches ? allBranches : 'HEAD'
    const result = await resetList(ref, '')
    if (!result) return
    if (result.headHash && graphCommits(result).some(({ hash }) => hash === result.headHash)) {
      void openCommit(result.headHash)
      setFocusHash(result.headHash)
    } else {
      toast({ kind: 'error', title: t('git.headNotLoaded') })
    }
  }

  const navigateRows = (event: KeyboardEvent) => {
    if (!commits.length || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    if (!(event.target instanceof HTMLElement) || event.target.closest('input,select,textarea,[contenteditable="true"],[role="separator"]')) return
    event.preventDefault()
    const focused = event.target.closest<HTMLElement>('[data-history-row]')?.dataset.historyRow
    const index = commits.findIndex(({ hash }) => hash === (focused ?? detail?.hash))
    const next = index < 0
      ? event.key === 'ArrowDown' ? 0 : commits.length - 1
      : Math.min(commits.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))
    selectCommit(commits[next].hash)
  }

  const repoTitle = dir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || t('git.historyTab')
  const uncommittedCount = remote?.status
    ? remote.status.staged + remote.status.unstaged + remote.status.untracked
    : (data?.uncommittedCount ?? 0)
  const currentBranchName = gitTools?.status.branch ?? null
  const currentBranchRef = currentBranchName ? `refs/heads/${currentBranchName}` : 'HEAD'
  const inProgressReason = gitTools ? gitOperationReason(gitTools.status.inProgress) : undefined
  const branchOpDisabled = !gitTools || gitTools.disabled || !!inProgressReason

  const openWorkingCopy = (focusCommit = false) => {
    if (!gitTools) {
      onViewChanges()
      return
    }
    setActiveView('working-copy')
    if (focusCommit) setFocusCommitSeq((n) => n + 1)
  }

  const selectedRefLabel = branch === allBranches
    ? ''
    : branch.replace(/^refs\/(heads|remotes|tags)\//, '')

  const isInert = !!(form || confirmState)

  const headerNode = (
    <header
      data-git-workbench-header
      onDoubleClick={handleTitleBarDoubleClick}
      className="as-drag-region drag flex h-11 shrink-0 flex-nowrap items-center gap-1 border-b border-hairline bg-(--git-tier-0) pr-3 pl-3 select-none"
      style={needsTrafficLightSafeArea ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}
    >
          <button
            type="button"
            className={iconButton}
            onClick={() => setSidebarOpen((v) => !v)}
            aria-pressed={sidebarOpen}
            aria-label={t('git.sidebarToggle')}
            title={t('git.sidebarToggle')}
          >
            <IconSidebar size={15} />
          </button>
          <h2 id="git-workspace-title" className="drag mr-1 flex min-w-0 max-w-[180px] shrink-0 items-center gap-1.5 text-[13px] font-semibold text-ink">
            <IconBranch size={14} className="shrink-0 text-info" aria-hidden="true" />
            <span className="truncate">{repoTitle}</span>
          </h2>
          <span aria-hidden="true" className="mx-1.5 h-4 w-px shrink-0 bg-hairline" />

          {/* Workflow-grouped top toolbar: 1. Workspace (Commit, Stash) | 2. Remote Sync (Fetch, Pull, Push) | 3. Refs (+ Branch, Merge, Tag) */}
          <div data-git-header-actions className="flex shrink-0 items-center gap-1">
            {gitTools && (
              <>
                <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t('git.sidebarWorkspace')}>
                  <button
                    type="button"
                    className={`${toolbarButton} ${
                      activeView === 'working-copy'
                        ? 'bg-(--git-tier-2) text-ink shadow-[inset_0_0_0_1px_var(--as-border-strong)]'
                        : uncommittedCount > 0
                          ? 'text-ink'
                          : ''
                    }`}
                    onClick={() => openWorkingCopy(true)}
                    title={t('git.commit')}
                  >
                    <IconCommit size={14} className="text-ok" aria-hidden="true" />
                    <span>{t('git.commit')}</span>
                    {uncommittedCount > 0 && (
                      <span className="rounded-full bg-warn-soft px-1.5 py-px text-[10px] font-medium tabular-nums text-warn">
                        {uncommittedCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={toolbarButton}
                    disabled={branchOpDisabled || uncommittedCount === 0}
                    title={inProgressReason ?? t('git.stashNow')}
                    onClick={() => setForm({ kind: 'stashPush' })}
                  >
                    <IconArchive size={14} className="text-info" aria-hidden="true" />
                    <span>{t('git.stashesSection')}</span>
                  </button>
                </div>
                <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-hairline" />
              </>
            )}

            {remote && (
              <>
                <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t('git.remotes')}>
                  <RemoteButtons remote={remote} onRun={(kind) => void syncRemote(kind)} />
                </div>
                {gitTools && <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-hairline" />}
              </>
            )}

            {gitTools && (
              <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t('git.branchManager')}>
                <button
                  type="button"
                  className={toolbarButton}
                  disabled={branchOpDisabled}
                  title={inProgressReason ?? t('git.createBranch')}
                  onClick={() => setForm({ kind: 'createBranch' })}
                >
                  <IconPlus size={13} aria-hidden="true" />
                  <span>{t('git.branchesTab')}</span>
                </button>
                <button
                  type="button"
                  className={toolbarButton}
                  disabled={branchOpDisabled || !currentBranchName}
                  title={inProgressReason ?? t('git.mergeAction')}
                  onClick={() => setForm({ kind: 'merge' })}
                >
                  <IconBranch size={13} aria-hidden="true" />
                  <span>{t('git.mergeAction')}</span>
                </button>
                <button
                  type="button"
                  className={toolbarButton}
                  disabled={gitTools.disabled || !gitTools.status.headCommit}
                  title={t('git.createTag')}
                  onClick={() => setForm({ kind: 'createTag' })}
                >
                  <IconTag size={13} aria-hidden="true" />
                  <span>{t('git.tags')}</span>
                </button>
              </div>
            )}
          </div>

          <div
            data-git-header-drag-spacer
            aria-hidden="true"
            className="drag h-full min-w-4 flex-1"
          />

          <div data-git-header-trailing className="flex shrink-0 items-center gap-1">
            {conflictLabel && <button type="button" className={textButton + ' text-danger!'} onClick={() => openWorkingCopy()}>{conflictLabel}</button>}
            {activeView === 'history' && (
              <button type="button" className={toolbarButton}
                onClick={() => void locateHead()} disabled={!data?.headHash} title={t('git.graphLocateHead')}>
                <IconFocus size={14} aria-hidden="true" />
                <span>{t('git.graphLocateHead')}</span>
              </button>
            )}
            <button type="button" className={iconButton} onClick={() => { refreshStatus?.(); void reload() }}
              aria-label={t('git.refreshGraph')} title={t('git.refreshGraph')}>
              <IconRefresh size={15} />
            </button>
            {!standalone && <SheetCloseButton onClick={onClose} />}
          </div>
    </header>
  )

  const overlayNode = (
    <>
      {menu && <GitCommitMenu dir={dir} tools={gitTools} selection={menu}
        onClose={closeMenu} onCopyHash={(hash) => void copyHash(hash)}
        onBranchForm={() => setForm({ kind: 'branch', commit: menu.commit })}
        onTagForm={() => setForm({ kind: 'tag', commit: menu.commit })} />}
      {gitTools && form?.kind === 'createBranch' && <CreateBranchForm status={gitTools.status}
        run={gitTools.run} disabled={branchOpDisabled} onClose={() => setForm(null)} />}
      {gitTools && form?.kind === 'merge' && <MergeBranchSelectForm status={gitTools.status}
        run={gitTools.run} disabled={branchOpDisabled} onClose={() => setForm(null)} />}
      {gitTools && form?.kind === 'stashPush' && <StashPushForm
        run={gitTools.run} disabled={branchOpDisabled} onClose={() => setForm(null)} />}
      {gitTools && form?.kind === 'createTag' && <GitTagForm
        run={gitTools.run} disabled={gitTools.disabled} onClose={() => setForm(null)} />}
      {gitTools && form?.kind === 'branch' && <GitBranchFromCommitForm commit={form.commit}
        run={gitTools.run} disabled={gitTools.disabled} onClose={() => setForm(null)} />}
      {gitTools && form?.kind === 'tag' && <GitTagForm target={form.commit.hash} run={gitTools.run}
        disabled={gitTools.disabled} onClose={() => setForm(null)} />}
    </>
  )

  const contentNode = (
    <>
      {gitTools && <GitConflictBar tools={gitTools} />}
      {remote && remoteError && <RemoteError result={remoteError} onClose={() => setRemoteError(null)} />}
      <div ref={workbenchBodyRef} className="flex min-h-0 flex-1 overflow-hidden bg-(--git-tier-1)">
        {sidebarOpen && (
          <GitSidebar
            dir={dir}
            activeView={activeView}
            onSelectView={setActiveView}
            allBranchesRef={allBranches}
            selectedRef={branch}
            onSelectRef={(nextRef) => void resetList(nextRef, currentQuery())}
            uncommittedCount={uncommittedCount}
            tools={gitTools}
            gitRevision={gitRevision}
            fallbackBranches={branches}
            containerWidth={workbenchWidth}
          />
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-(--git-tier-1)">
          {activeView === 'working-copy' && gitTools ? (
            <GitWorkingCopyView
              dir={dir}
              tools={gitTools}
              gitRevision={gitRevision}
              focusCommitSeq={focusCommitSeq}
            />
          ) : (
            <>
              {/* Compact History filter & search bar (no auto-focus, no bright blue border) */}
              <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-(--git-tier-0) px-3">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="flex shrink-0 items-center rounded-md border border-hairline bg-(--git-tier-2) p-0.5 text-[11.5px]">
                    <button
                      type="button"
                      aria-pressed={branch === allBranches}
                      onClick={() => void resetList(allBranches, currentQuery())}
                      className={`rounded px-2 py-0.5 transition-colors ${
                        branch === allBranches
                          ? 'bg-(--git-tier-1) font-medium text-ink shadow-xs'
                          : 'text-ink-3 hover:text-ink'
                      }`}
                    >
                      {t('git.graphAllBranches')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={branch === currentBranchRef}
                      onClick={() => void resetList(currentBranchRef, currentQuery())}
                      className={`rounded px-2 py-0.5 transition-colors ${
                        branch === currentBranchRef
                          ? 'bg-(--git-tier-1) font-medium text-ink shadow-xs'
                          : 'text-ink-3 hover:text-ink'
                      }`}
                    >
                      {currentBranchName ?? 'HEAD'}
                    </button>
                  </div>
                  {branch !== allBranches && branch !== currentBranchRef && (
                    <span className="inline-flex max-w-[220px] items-center gap-1 rounded-md border border-hairline bg-(--git-tier-2) px-2 py-0.5 text-[11px] text-ink-2">
                      <span className="truncate">{selectedRefLabel}</span>
                      <button
                        type="button"
                        aria-label={t('common.clear')}
                        onClick={() => void resetList(allBranches, currentQuery())}
                        className="grid size-3.5 shrink-0 place-items-center rounded hover:bg-black/[0.07] hover:text-ink dark:hover:bg-white/[0.08]"
                      >
                        <IconX size={9} />
                      </button>
                    </span>
                  )}
                </div>
                <label className="flex h-7 w-[260px] max-w-full min-w-36 items-center gap-1.5 rounded-md border border-hairline bg-(--git-tier-2) px-2.5 transition-colors focus-within:border-(--as-border-strong)">
                  <IconSearch size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
                  <input
                    ref={search}
                    type="search"
                    className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3"
                    placeholder={t('git.searchCommits')}
                    aria-label={t('git.searchCommits')}
                    value={query}
                    onChange={(event) => updateSearch(event.target.value)}
                    onCompositionStart={() => { composing.current = true; cancelSearch() }}
                    onCompositionEnd={(event) => { composing.current = false; updateSearch(event.currentTarget.value) }}
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label={t('common.clear')}
                      title={t('common.clear')}
                      onClick={() => {
                        clearSearch()
                        search.current?.focus({ preventScroll: true })
                      }}
                      className="grid size-4 shrink-0 place-items-center rounded text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                    >
                      <IconX size={10} />
                    </button>
                  )}
                </label>
              </div>
              <GitHistorySplit inspector={(
                <CommitInspector detail={detail} copiedHash={copiedHash} onCopy={(hash) => void copyHash(hash)} onRetry={(hash) => void openCommit(hash)} />
              )}>
                <div className="flex h-full min-h-0 flex-col overflow-hidden bg-(--git-tier-1)">
                  <div
                    ref={list}
                    className="min-h-0 flex-1 overflow-y-auto overflow-x-auto pb-2 scroll-pt-[32px]"
                    onKeyDown={navigateRows}
                    aria-label={t('git.historyTab')}
                    role="region"
                  >
                    <div ref={table} style={tableStyle}>
                      <div
                        className="sticky top-0 z-10 grid h-[30px] shrink-0 items-center border-b border-hairline bg-(--git-tier-0) text-[11px] font-medium text-ink-2 select-none"
                        style={{ gridTemplateColumns: columns }}
                      >
                        <span className="col-start-2 min-w-0 truncate pl-2">{t('git.graphSubject')}</span>
                        {adjustableColumns.map((column) => (
                          <ColumnHeader key={column} column={column} width={widths[column]} table={table} onResize={saveWidth} />
                        ))}
                      </div>
                      {data?.dirty && !data.headHash && !filters.current.query && <WorktreeRow count={data.uncommittedCount} onClick={() => openWorkingCopy()} />}
                      {topology.rows.map((row) => {
                        const isHead = row.hash === data?.headHash
                        const graph = <GraphRail row={row} head={isHead} width={graphWidth} />
                        const commit = byHash.get(row.hash)
                        if (!commit) return <WorktreeRow key={row.hash} rail={graph} count={data?.uncommittedCount ?? 0} onClick={() => openWorkingCopy()} />
                        return <HistoryRow key={row.hash} commit={commit} rail={graph} head={isHead} columns={columns}
                          selected={detail?.hash === row.hash} tabIndex={tabStop === row.hash ? 0 : -1} copied={copiedHash === row.hash}
                          onSelect={() => selectCommit(row.hash)} onCopy={() => void copyHash(row.hash)}
                          onMenu={(x, y, trigger) => setMenu({ commit, x, y, trigger })} />
                      })}
                      {data && !loading && !commits.length && (
                        <p className="px-4 py-4 text-[12px] text-ink-2">{t(filters.current.query ? 'git.noMatchingCommits' : 'git.noCommits')}</p>
                      )}
                      {loadError && <ReadError text={t('git.historyFailed')} detail={loadError}
                        onRetry={() => { if (data) loadMore(); else void reload() }} />}
                      {!loadError && (loading || data) && (
                        <div className="border-t border-(--git-row-divider) px-3 py-2">
                          {loading
                            ? <p role="status" className="flex items-center gap-2 px-2.5 py-1 text-[12px] text-ink-2"><Spinner size={13} />{t('git.loadingHistory')}</p>
                            : data?.hasMore
                              ? <button type="button" className={textButton} onClick={loadMore}>{t('git.graphMore')}</button>
                              : <p role="status" className="px-2.5 py-1 text-[11.5px] text-ink-3">{t('git.historyAllLoaded')}</p>}
                        </div>
                      )}
                      <div ref={sentinel} className="h-px" aria-hidden="true" />
                    </div>
                  </div>
                </div>
              </GitHistorySplit>
            </>
          )}
        </div>
      </div>
      <span className="sr-only" role="status">{copiedHash && t('common.copied')}</span>
    </>
  )

  if (standalone) {
    return (
      <div
        role="region"
        aria-labelledby="git-workspace-title"
        className="git-workspace relative flex h-screen w-screen flex-col overflow-hidden bg-(--git-tier-1) text-ink"
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" inert={isInert}>
          {headerNode}
          {contentNode}
        </div>
        {overlayNode}
      </div>
    )
  }

  return (
    <WorkspaceSheetModal
      size="workbench"
      open={open}
      onClose={onClose}
      onExited={onExited}
      backdropClose={false}
      ariaLabelledBy="git-workspace-title"
      panelClassName="git-workspace bg-(--git-tier-1)"
      inert={isInert}
      header={headerNode}
      overlayChildren={overlayNode}
    >
      {contentNode}
    </WorkspaceSheetModal>
  )
}

function RemoteButtons({ remote, onRun }: { remote: RemoteControls; onRun: (kind: RemoteAction) => void }) {
  const { status, pending, disabled } = remote
  return (
    <>
      {syncActions.map(({ kind, Icon, progress }) => {
        const active = pending === kind
        const label = t(kind === 'push' && status?.branch && !status.upstream ? 'git.publish' : `git.${kind}`)
        const count = kind === 'pull' && status && status.behind > 0 ? `↓${status.behind}`
          : kind === 'push' && status && status.ahead > 0 ? `↑${status.ahead}` : ''
        let unavailable = ''
        const blocked = kind === 'fetch' ? undefined : gitOperationReason(status?.inProgress ?? null)
        if (blocked) unavailable = blocked
        else if (status && kind !== 'fetch' && !status.branch) unavailable = t('git.detachedNoRemote')
        else if (status && kind === 'pull' && !status.upstream) unavailable = t('git.pullNoUpstream')
        const title = active ? t(progress) : unavailable || [label, count].filter(Boolean).join(' ')
        return (
          <span key={kind} className="no-drag inline-flex" title={title}>
            <button type="button" className={toolbarButton + ' disabled:pointer-events-none' + (active ? ' disabled:opacity-100!' : '')}
              disabled={!status || disabled || !!unavailable} onClick={() => onRun(kind)}>
              {active ? <Spinner size={13} className="text-accent" /> : <Icon size={14} aria-hidden="true" />}
              <span>{active ? t(progress) : label}</span>
              {!active && count && (
                <span className="rounded bg-(--git-tier-2) px-1 py-px font-mono text-[10px] font-medium tabular-nums text-ink-2">
                  {count}
                </span>
              )}
            </button>
          </span>
        )
      })}
    </>
  )
}

function RemoteError({ result, onClose }: { result: RemoteFailure; onClose: () => void }) {
  const detail = gitErrorDetail(result)
  const message = result.code === 'pullConflict' ? detail : detail?.split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('hint:')).slice(0, 4).join('\n').slice(0, 400)
  return (
    <div role="alert" className="flex shrink-0 items-start justify-between gap-2 border-b border-hairline bg-danger/10 px-3 py-2 text-danger">
      <div className="min-w-0">
        <p className="text-[12px] font-medium">{gitErrorTitle(result)}</p>
        {message && <p className="mt-0.5 max-h-36 overflow-y-auto select-text font-mono text-[11px] wrap-anywhere whitespace-pre-wrap">{message}</p>}
      </div>
      <button type="button" className={iconButton} onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>
        <IconX size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function ColumnHeader({ column, width, table, onResize }: {
  column: Column
  width: number
  table: RefObject<HTMLDivElement | null>
  onResize: (column: Column, width: number) => void
}) {
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; width: number } | null>(null)
  const label = t(columnLabels[column])
  const resizeLabel = t('git.resizeColumn')
  const finish = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    drag.current = null
    delete event.currentTarget.dataset.dragging
    onResize(column, active.width)
  }

  return (
    <div className="relative flex h-full min-w-0 items-center">
      <span className="min-w-0 truncate pl-2">{label}</span>
      <div role="separator" aria-orientation="vertical" aria-label={label} title={resizeLabel}
        aria-valuemin={minWidths[column]} aria-valuemax={maxWidth} aria-valuenow={width} tabIndex={0}
        className="group/resize absolute inset-y-0 -left-[3px] z-10 flex w-[6px] touch-none cursor-col-resize items-stretch justify-center focus-visible:outline-none"
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return
          event.preventDefault()
          const handle = event.currentTarget
          handle.focus({ preventScroll: true })
          handle.setPointerCapture(event.pointerId)
          handle.dataset.dragging = 'true'
          drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width, width }
        }}
        onPointerMove={(event) => {
          const active = drag.current
          if (!active || active.pointerId !== event.pointerId) return
          active.width = clampWidth(column, active.startWidth + active.startX - event.clientX)
          table.current?.style.setProperty(`--col-${column}`, `${active.width}px`)
        }}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
        onDoubleClick={() => onResize(column, defaultWidths[column])}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return
          event.preventDefault()
          if (drag.current) return
          const value = event.key === 'Home' ? defaultWidths[column] : clampWidth(column, width + (event.key === 'ArrowLeft' ? 8 : -8))
          onResize(column, value)
        }}>
        <span aria-hidden="true" className="w-px group-hover/resize:bg-accent group-focus-visible/resize:bg-accent group-data-[dragging]/resize:bg-accent" />
      </div>
    </div>
  )
}

function GitHistorySplit({ children, inspector }: { children: React.ReactNode; inspector: React.ReactNode }) {
  const [ratio, setRatio] = useState(() => {
    try {
      return clampRatio(Number(localStorage.getItem(splitKey)) || defaultRatio)
    } catch {
      return defaultRatio
    }
  })
  const [dragging, setDragging] = useState(false)
  const split = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLElement>(null)
  const dragCleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanup.current?.(), [])
  const save = (value: number) => {
    try { localStorage.setItem(splitKey, String(value)) } catch { /* Keep the in-memory height. */ }
  }
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const height = split.current?.clientHeight
    if (event.button !== 0 || !height || !pane.current || dragCleanup.current) return
    event.preventDefault()
    const handle = event.currentTarget
    const { pointerId, clientY } = event
    const startRatio = pane.current.getBoundingClientRect().height / height
    const body = document.body.style
    const previousCursor = body.cursor
    const previousUserSelect = body.userSelect
    body.cursor = 'row-resize'
    body.userSelect = 'none'
    handle.dataset.dragging = 'true'
    let value = ratio
    let rafId = 0
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      value = clampRatio(startRatio + (clientY - pointer.clientY) / height)
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0
          setRatio(value)
        })
      }
    }
    const finish = () => {
      dragCleanup.current?.()
      save(value)
      setDragging(false)
    }
    const endPointer = (pointer: PointerEvent) => {
      if (pointer.pointerId === pointerId) finish()
    }
    handle.setPointerCapture(pointerId)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', endPointer)
    window.addEventListener('pointercancel', endPointer)
    window.addEventListener('blur', finish)
    dragCleanup.current = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
        setRatio(value)
      }
      delete handle.dataset.dragging
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', endPointer)
      window.removeEventListener('pointercancel', endPointer)
      window.removeEventListener('blur', finish)
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      body.cursor = previousCursor
      body.userSelect = previousUserSelect
      dragCleanup.current = null
    }
    setDragging(true)
  }

  return (
    <div ref={split} className={`flex min-h-0 flex-1 flex-col ${dragging ? 'cursor-row-resize select-none' : ''}`}>
      <div className="min-h-[160px] flex-1 overflow-hidden">{children}</div>
      <aside
        ref={pane}
        className="relative min-h-[180px] shrink-0 overflow-hidden border-t border-hairline bg-(--git-tier-1)"
        style={{ height: `clamp(180px, ${ratio * 100}%, 78%)` }}
      >
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('git.graphResize')}
          title={t('git.graphResize')}
          aria-valuemin={Math.round(minRatio * 100)}
          aria-valuemax={Math.round(maxRatio * 100)}
          aria-valuenow={Math.round(ratio * 100)}
          tabIndex={0}
          className="group/splitter absolute inset-x-0 -top-[4px] z-20 flex h-[8px] touch-none cursor-row-resize items-center justify-center select-none focus:outline-none"
          onPointerDown={startDrag}
          onDoubleClick={() => { setRatio(defaultRatio); save(defaultRatio) }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Home') return
            event.preventDefault()
            const value = event.key === 'Home' ? defaultRatio : clampRatio(ratio + (event.key === 'ArrowUp' ? 0.03 : -0.03))
            setRatio(value)
            save(value)
          }}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 bg-transparent transition-colors duration-150 group-hover/splitter:bg-ink-3/35 group-focus-visible/splitter:bg-accent group-data-[dragging]/splitter:bg-accent/75"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none relative h-[3px] w-7 rounded-full bg-ink-3/25 transition-colors duration-150 group-hover/splitter:bg-ink-3/65 group-focus-visible/splitter:bg-accent group-data-[dragging]/splitter:bg-accent"
          />
        </div>
        {inspector}
      </aside>
    </div>
  )
}

function GraphRail({ row, head, width }: { row: GraphRow; head: boolean; width: number }) {
  const x = GRAPH_LEFT_PAD + row.lane * GRAPH_LANE_GAP
  const y = GRAPH_ROW_HEIGHT / 2
  const worktree = row.hash === WORKTREE_NODE
  const color = laneColor(row.color)
  return (
    <svg aria-hidden="true" width={width} height={GRAPH_ROW_HEIGHT} className="block shrink-0">
      {row.lines.map((line, index) => (
        <path key={index} d={graphLinePath(line)} fill="none" stroke={laneColor(line.color)} strokeWidth={2}
          strokeDasharray={line.dashed ? '3 2' : undefined} />
      ))}
      {head && <circle cx={x} cy={y} r={6.25} fill="var(--git-tier-1)" stroke={color} strokeWidth={1.25} />}
      <circle cx={x} cy={y} r={worktree ? 4.25 : 3.4} fill={worktree ? 'var(--git-tier-1)' : color}
        stroke={worktree ? color : undefined} strokeWidth={worktree ? 1.5 : undefined} strokeDasharray={worktree ? '2.5 1.5' : undefined} />
    </svg>
  )
}

function WorktreeRow({ rail, count, onClick }: { rail?: React.ReactNode; count: number; onClick: () => void }) {
  return (
    <button type="button" data-history-row={WORKTREE_NODE} onClick={onClick}
      className="flex h-[32px] w-full min-w-0 items-center gap-2 border-b border-(--git-row-divider) text-left text-[12px] hover:bg-black/[0.04] focus-visible:ring-2 focus-visible:ring-accent/55 focus-visible:ring-inset focus-visible:outline-none dark:hover:bg-white/[0.04]">
      {rail ?? <span className="w-6 shrink-0" />}
      <span className="shrink-0 font-medium text-ink">{t('git.uncommittedChanges')}</span>
      <span className="min-w-0 truncate text-[11px] tabular-nums text-ink-2">{t('chg.nFiles', { n: count })}</span>
    </button>
  )
}

function HistoryRow({ commit, rail, head, columns, selected, tabIndex, copied, onSelect, onCopy, onMenu }: {
  commit: GitGraphCommit
  rail: React.ReactNode
  head: boolean
  columns: string
  selected: boolean
  tabIndex: number
  copied: boolean
  onSelect: () => void
  onCopy: () => void
  onMenu: (x: number, y: number, trigger: HTMLElement) => void
}) {
  const subject = commit.subject || t('git.noCommitSubject')
  const { visibleRefs, hiddenRefs, hiddenTooltip } = summarizeCommitRefs(commit.refs)
  const branch = commit.refs.find((ref) => ref.kind === 'branch')
  const date = new Date(commit.timestamp).toLocaleString(currentLocale())
  return (
    <div
      data-history-row={commit.hash}
      style={{ gridTemplateColumns: columns, height: GRAPH_ROW_HEIGHT }}
      onContextMenu={(event) => {
        event.preventDefault()
        const trigger = event.currentTarget.querySelector<HTMLElement>('[data-commit]')
        if (trigger) onMenu(event.clientX, event.clientY, trigger)
      }}
      className={`group relative grid h-[32px] items-center border-b border-(--git-row-divider) text-[12px] transition-colors ${
        selected
          ? 'bg-(--git-row-selected) font-medium text-ink shadow-[inset_2px_0_0_var(--accent)]'
          : 'hover:bg-black/[0.035] dark:hover:bg-white/[0.04]'
      }`}
    >
      <button
        type="button"
        data-commit={commit.hash}
        aria-pressed={selected}
        aria-haspopup="menu"
        tabIndex={tabIndex}
        onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          onMenu(rect.left + 16, rect.bottom, event.currentTarget)
        }}
        className="col-span-4 grid h-full min-w-0 grid-cols-subgrid items-center overflow-hidden text-left focus-visible:ring-2 focus-visible:ring-accent/55 focus-visible:ring-inset focus-visible:outline-none"
        title={[subject, ...commit.refs.map((ref) => ref.name)].join('\n')}
        onClick={onSelect}
      >
        {rail}
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap pl-2 pr-1">
          {visibleRefs.map((ref) => (
            <span
              key={ref.kind + ':' + ref.name}
              title={ref.name}
              className={`inline-flex max-w-[28%] shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium ${
                head && (ref === branch || ref.kind === 'head')
                  ? 'bg-info-soft text-info'
                  : 'border border-hairline bg-(--git-tier-2) text-ink-2'
              }`}
            >
              {ref.kind === 'tag'
                ? <IconTag size={10} className="shrink-0" aria-hidden="true" />
                : <IconBranch size={10} className="shrink-0" aria-hidden="true" />}
              <span className="truncate tabular-nums">{ref.name}</span>
            </span>
          ))}
          {hiddenRefs.length > 0 && (
            <span
              data-ref-overflow
              title={hiddenTooltip}
              aria-label={hiddenTooltip}
              className="inline-flex shrink-0 items-center rounded border border-hairline bg-(--git-tier-2) px-1.5 py-0.5 font-mono text-[10px] leading-3.5 font-medium tabular-nums text-ink-3 hover:text-ink-2"
            >
              +{hiddenRefs.length}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-ink">{subject}</span>
        </span>
        <span className="min-w-0 truncate px-2 text-[11.5px] text-ink-2" title={commit.author}>{commit.author}</span>
        <time
          className="min-w-0 truncate px-2 font-mono text-[11px] tabular-nums text-ink-3"
          title={date}
          dateTime={new Date(commit.timestamp).toISOString()}
        >
          {fmtAgo(commit.timestamp)}
        </time>
      </button>
      <HashButton hash={commit.hash} copied={copied} onCopy={onCopy} className="max-w-full min-w-0 justify-self-start overflow-hidden" tabIndex={tabIndex} />
    </div>
  )
}

function CommitInspector({ detail, copiedHash, onCopy, onRetry }: {
  detail: CommitDetail | null
  copiedHash: string | null
  onCopy: (hash: string) => void
  onRetry: (hash: string) => void
}) {
  const commit = detail?.commit
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [filesWidth, setFilesWidth] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem(GIT_INSPECTOR_FILES_WIDTH_KEY))
      if (Number.isFinite(n) && n >= GIT_INSPECTOR_FILES_MIN_W) return Math.round(n)
    } catch { /* ignore */ }
    return GIT_INSPECTOR_FILES_DEFAULT_W
  })
  const [inspectorWidth, setInspectorWidth] = useState<number | undefined>(undefined)
  const inspectorRef = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    const el = inspectorRef.current
    if (!el) return
    const measure = () => setInspectorWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const effectiveFilesWidth = clampGitPaneWidth(filesWidth, {
    min: GIT_INSPECTOR_FILES_MIN_W,
    fallback: GIT_INSPECTOR_FILES_DEFAULT_W,
    minSibling: GIT_INSPECTOR_DIFF_MIN_W,
    containerWidth: inspectorWidth
  })

  const resizeFiles = (next: number) => {
    const clamped = clampGitPaneWidth(next, {
      min: GIT_INSPECTOR_FILES_MIN_W,
      fallback: GIT_INSPECTOR_FILES_DEFAULT_W,
      minSibling: GIT_INSPECTOR_DIFF_MIN_W,
      containerWidth: inspectorWidth
    })
    setFilesWidth(clamped)
    try { localStorage.setItem(GIT_INSPECTOR_FILES_WIDTH_KEY, String(clamped)) } catch { /* ignore */ }
  }

  const activeFile = useMemo(() => {
    if (!commit?.files.length) return null
    return commit.files.find((f) => f.path === selectedPath) ?? commit.files[0]
  }, [commit, selectedPath])

  return (
    <section ref={inspectorRef} aria-label={t('git.commitDetail')} className="flex h-full min-h-0 flex-col bg-(--git-tier-1)">
      {!detail && (
        <div className="flex flex-1 items-center justify-center px-4 text-[12px] text-ink-3">
          {t('git.graphSelectCommit')}
        </div>
      )}
      {detail && !commit && !detail.error && (
        <p role="status" className="flex flex-1 items-center justify-center gap-2 px-4 text-[12px] text-ink-2">
          <Spinner size={13} />{t('git.loadingCommitDetail')}
        </p>
      )}
      {detail?.error && (
        <ReadError text={t('git.commitDetailFailed')} detail={detail.error} onRetry={() => onRetry(detail.hash)} />
      )}
      {commit && (
        <div key={commit.hash} className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left: Resizable commit summary + changed files list */}
          <div
            style={{ width: effectiveFilesWidth }}
            className="relative flex shrink-0 flex-col border-r border-hairline bg-(--git-tier-1)"
          >
            <EditorResizeHandle
              edge="right"
              size={effectiveFilesWidth}
              onResize={resizeFiles}
              onReset={() => resizeFiles(GIT_INSPECTOR_FILES_DEFAULT_W)}
            />
            <div className="shrink-0 space-y-1.5 border-b border-hairline bg-(--git-tier-2) px-3 py-2.5">
              <h4 className="text-[13px] leading-snug font-semibold text-ink wrap-anywhere">
                {commit.subject || t('git.noCommitSubject')}
              </h4>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-2">
                <span className="font-medium text-ink" title={commit.email}>{commit.author}</span>
                <time className="font-mono tabular-nums text-ink-3" dateTime={new Date(commit.timestamp).toISOString()}>
                  {new Date(commit.timestamp).toLocaleString(currentLocale())} · {fmtAgo(commit.timestamp)}
                </time>
                <HashButton hash={commit.hash} onCopy={() => onCopy(commit.hash)} copied={copiedHash === commit.hash}
                  className="border border-hairline bg-(--git-tier-1)" />
              </div>
              {commit.body && (
                <p className="max-h-20 overflow-y-auto select-text text-[11.5px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink-2">
                  {commit.body}
                </p>
              )}
            </div>
            <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-(--git-tier-0) px-3 text-[11px] text-ink-2">
              <span className="font-medium tabular-nums">{t('chg.nFiles', { n: commit.files.length + (commit.more ?? 0) })}</span>
              <Counts added={commit.added} removed={commit.removed} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1 pb-2">
              {commit.files.map((file) => {
                const isSelected = activeFile?.path === file.path
                const slash = file.path.lastIndexOf('/')
                const name = file.path.slice(slash + 1)
                const parent = slash >= 0 ? file.path.slice(0, slash) : ''
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                    className={`flex h-[27px] w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[12px] transition-colors ${
                      isSelected
                        ? 'bg-(--git-row-selected) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
                        : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <span className={`w-3.5 shrink-0 text-center font-mono text-[11px] font-semibold tabular-nums ${gitFileStatusTone[file.status]}`}>
                      {file.status}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className={`text-ink ${file.status === 'D' ? 'line-through opacity-70' : ''}`}>{name}</span>
                      {parent && <span className="ml-1.5 text-[11px] text-ink-3">{parent}</span>}
                    </span>
                    <Counts added={file.added} removed={file.removed} />
                  </button>
                )
              })}
              {!commit.files.length && <p className="px-2 py-2 text-[12px] text-ink-3">{t('git.noCommitFiles')}</p>}
              {!!commit.more && <p className="px-2 py-2 text-[11.5px] tabular-nums text-ink-3">{t('chg.more', { n: commit.more })}</p>}
            </div>
          </div>
          {/* Right (~65%): Wide code Diff preview */}
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden bg-(--git-tier-1)">
            <GitDiffViewer
              path={activeFile?.path ?? null}
              oldPath={activeFile?.oldPath}
              diff={activeFile?.diff ?? ''}
              binary={activeFile?.binary}
              truncated={activeFile?.truncated}
            />
          </div>
        </div>
      )}
    </section>
  )
}

function HashButton({ hash, copied, onCopy, className, tabIndex }: {
  hash: string; copied: boolean; onCopy: () => void; className: string; tabIndex?: number
}) {
  const shortHash = hash.slice(0, 7)
  const label = t('git.copyHash', { hash: shortHash })
  const Icon = copied ? IconCheck : IconCopy
  return (
    <button
      type="button"
      className={`group/hash inline-flex h-6 items-center gap-1 rounded-md px-1.5 font-mono text-[11px] tabular-nums text-ink-3 transition-colors hover:bg-(--git-tier-2) hover:text-ink ${className}`}
      title={copied ? t('common.copied') : `${label} (${hash})`}
      aria-label={label}
      tabIndex={tabIndex}
      onClick={onCopy}
    >
      <span className="truncate">{shortHash}</span>
      <Icon size={11} className={copied ? 'shrink-0 text-accent' : 'shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover/hash:opacity-100 group-focus-visible/hash:opacity-100'} aria-hidden="true" />
    </button>
  )
}

function ReadError({ text, detail, onRetry }: { text: string; detail: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-3 text-[12px]">
      <p role="status" className="text-ink-2" title={detail}>{text}</p>
      <button type="button" className={textButton} onClick={onRetry}>{t('git.retryHistory')}</button>
    </div>
  )
}
