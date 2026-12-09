import { usePopoverLayer } from './common'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { FileChange, FileChanges, GitCommitFile, GitStashDetail, GitStashEntry, GitStatus } from '@shared/types'
import { buildChangesTree, splitStagedUnstaged, type ChangesTreeNode, type ChangesViewMode } from '../lib/changesTree'
import { resolveFileTypeMeta } from '../lib/fileTypeMeta'
import { useEscape } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { EDITOR_CHAT_MIN_W } from '../lib/editorLayout'
import type { Thread } from '../state/chat'
import { fmtAgo, t } from '../state/i18n'
import { useAppActions } from '../state/AppContext'
import type { ProjectGitTools, RunGit } from '../state/useProjectGit'
import { gitBranchLabel, gitInput } from './GitBranchMenu'
import { GitCommandLogDrawer } from './GitCommandLogDrawer'
import { GitConflictBar, GitConflictList, GitConflictModal } from './GitConflicts'
import { desktopToolbarButton, gitFileStatusTone, menuItemCls, menuSepCls, menuSurface, underlineTab } from '../lib/ui'
import { EditorResizeHandle } from './EditorResizeHandle'
import { FileTypeIcon, FolderIcon } from './FileTypeIcon'
import { DiffView } from './Process'
import { ReviewDiff, ReviewNotesContext } from './ReviewDiff'
import { isSafeNotePath, noteRangeLabel } from '@shared/reviewNotes'
import { clearReviewNotes, removeReviewNote, setReviewNotesAttached, useReviewNotes } from '../state/reviewNotes'
import { loadPrReviews, usePrReviews } from '../state/prReviews'
import { GitHubReviewThread, useSendGithubThreads } from './GitHubReviewThread'
import { IconBranch, IconChat, IconCheck, IconChevronDown, IconChevronRight, IconEdit, IconExternal, IconFile, IconFolder, IconMinus, IconPlus, IconRefresh, IconUndo, IconX, Spinner } from './icons'

/**
 * 文件修改 panel (right of the chat): the project's working-tree changes from git, or — when
 * the folder isn't a repo — the files the chat's replies wrote (from their activity diffs).
 */

const EMPTY: FileChanges = { repo: false, files: [], added: 0, removed: 0 }

const countDiff = (diff: string) => {
  let added = 0
  let removed = 0
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue
    if (l.startsWith('+')) added++
    else if (l.startsWith('-')) removed++
  }
  return { added, removed }
}

/** Not a git repo: what this chat's replies wrote, newest diff last. */
function fromActivity(thread: Thread | null, dir: string | null): FileChanges {
  if (!thread) return EMPTY
  const by = new Map<string, FileChange>()
  for (const m of thread.messages) {
    if (m.role !== 'assistant') continue
    for (const a of m.activity) {
      if (a.type !== 'write' || a.status === 'error') continue
      const abs = a.target.startsWith('/') ? a.target : dir ? `${dir.replace(/\/$/, '')}/${a.target}` : a.target
      const path = dir && abs.startsWith(dir.replace(/\/$/, '') + '/') ? abs.slice(dir.replace(/\/$/, '').length + 1) : a.target
      const diff = a.detail?.diff ?? ''
      const c = countDiff(diff)
      const prev = by.get(abs)
      const isNew = /^--- \/dev\/null/m.test(diff)
      by.set(abs, {
        path,
        abs,
        status: prev ? prev.status : isNew ? 'A' : 'M',
        added: (prev?.added ?? 0) + c.added,
        removed: (prev?.removed ?? 0) + c.removed,
        diff: [prev?.diff, diff].filter(Boolean).join('\n')
      })
    }
  }
  const files = [...by.values()].sort((a, b) => a.path.localeCompare(b.path))
  return {
    repo: false,
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0)
  }
}

/**
 * Live changes of the chat's project folder: strictly gated by panel visibility (`enabled`)
 * so closed panels or unfocused windows never trigger background `git status` / `git diff` I/O.
 */
export function useFileChanges(thread: Thread | null, dir: string | null, busy: boolean, split: boolean, enabled = true) {
  const { toast } = useAppActions()
  const [snapshot, setSnapshot] = useState<{ dir: string; changes: FileChanges } | null>(null)
  const [loading, setLoading] = useState(false)
  const [failedDir, setFailedDir] = useState<string | null>(null)
  const seq = useRef(0)
  const dirtyRef = useRef(false)
  const lastFetchedDirRef = useRef<string | null>(null)

  const refresh = useCallback(() => {
    const n = ++seq.current
    setFailedDir(null)
    dirtyRef.current = false
    if (!dir) {
      lastFetchedDirRef.current = null
      setSnapshot(null)
      setLoading(false)
      return
    }
    lastFetchedDirRef.current = dir
    setLoading(true)
    window.agentswitch.git
      .changes(dir, split)
      .then((r) => n === seq.current && setSnapshot({ dir, changes: r }))
      .catch((error) => {
        if (n !== seq.current) return
        toast({ kind: 'error', title: t('git.failed'), desc: String(error) })
        setFailedDir(dir)
      })
      .finally(() => n === seq.current && setLoading(false))
  }, [dir, split, toast])

  useEffect(() => {
    if (!dir) {
      lastFetchedDirRef.current = null
      setSnapshot(null)
      setLoading(false)
      return
    }
    if (!enabled) {
      seq.current++
      setLoading(false)
      if (lastFetchedDirRef.current !== dir) dirtyRef.current = true
      return
    }
    if (lastFetchedDirRef.current !== dir || dirtyRef.current) {
      refresh()
    }
    return () => {
      seq.current++
    }
  }, [dir, enabled, refresh])

  // A turn just finished: refresh immediately only if visible, otherwise mark dirty.
  const wasBusy = useRef(busy)
  useEffect(() => {
    if (wasBusy.current && !busy) {
      if (enabled) refresh()
      else dirtyRef.current = true
    }
    wasBusy.current = busy
  }, [busy, enabled, refresh])

  const git = snapshot?.dir === dir ? snapshot.changes : null
  const changes = !dir ? EMPTY : git?.repo ? git : git ? fromActivity(thread, dir) : null
  return { changes, loading, refresh, readFailed: failedDir !== null && failedDir === dir }
}

export function Counts({ added, removed, className = '' }: { added: number; removed: number; className?: string }) {
  return (
    <span className={`shrink-0 font-mono tabular-nums ${className}`}>
      <span className="text-ok">+{added}</span> <span className="text-danger">-{removed}</span>
    </span>
  )
}

const WIDTH_KEY = 'agentswitch.changesWidth'
const CHANGES_VIEW_KEY = 'agentswitch.changesViewMode'
export const CHANGES_PANEL_MIN_W = 300
const MAX_W = 760
type GitTools = ProjectGitTools

function readChangesViewMode(): ChangesViewMode {
  try {
    return localStorage.getItem(CHANGES_VIEW_KEY) === 'list' ? 'list' : 'tree'
  } catch {
    return 'tree'
  }
}

export function ChangesPanel({
  changes,
  loading,
  readFailed,
  dir,
  onRefresh,
  onClose,
  onViewHistory,
  onEditFile,
  gitTools,
  gitRevision,
  overlay,
  threadId = null,
  prUrl = null
}: {
  changes: FileChanges | null
  loading: boolean
  readFailed: boolean
  dir: string | null
  onRefresh: () => void
  onClose: () => void
  onViewHistory: () => void
  onEditFile?: (absPath: string) => void
  gitTools: GitTools | null
  gitRevision: number
  overlay: boolean
  /** The chat: diff line comments are available in git repos. */
  threadId?: string | null
  /** The chat's linked PR: its unresolved GitHub review threads are shown with the diff. */
  prUrl?: string | null
}) {
  const tools = dir ? gitTools : null
  const [tab, setTab] = useState<'changes' | 'stashes'>('changes')
  const [viewMode, setViewMode] = useState<ChangesViewMode>(readChangesViewMode)
  const [conflictPath, setConflictPath] = useState<string | null>(null)
  const [width, setWidth] = useState(() => Math.min(MAX_W, Math.max(CHANGES_PANEL_MIN_W, Number(localStorage.getItem(WIDTH_KEY)) || 400)))
  const setViewModePersisted = (mode: ChangesViewMode) => {
    setViewMode(mode)
    try { localStorage.setItem(CHANGES_VIEW_KEY, mode) } catch { /* ignore */ }
  }
  const resize = (next: number) => {
    const bounded = Math.min(MAX_W, Math.max(CHANGES_PANEL_MIN_W, next))
    setWidth(bounded)
    localStorage.setItem(WIDTH_KEY, String(bounded))
  }

  const files = changes?.files ?? []
  const conflictFiles = tools ? files.filter((file) => file.conflicted) : []
  const canShowHistory = !!dir && (!!gitTools || !!changes?.repo)
  const reviewThread = threadId && dir && changes?.repo ? threadId : null
  const reviewContext = useMemo(() => (reviewThread ? { threadId: reviewThread, prUrl } : null), [reviewThread, prUrl])
  return (
    <ReviewNotesContext.Provider value={reviewContext}>
    <aside
      className={`flex min-h-0 shrink-0 flex-col border-editor-hairline ${overlay
        ? 'absolute top-[52px] right-0 bottom-0 z-20 border bg-editor-elevated shadow-[-10px_8px_28px_rgba(0,0,0,0.13)]'
        : 'relative h-full border-l bg-editor-chrome'}`}
      style={{ width, maxWidth: overlay ? '100%' : `calc(100% - ${EDITOR_CHAT_MIN_W}px)` }}
    >
      <EditorResizeHandle edge="left" onResize={resize} onReset={() => resize(400)} />
      <div className="drag flex h-[52px] shrink-0 items-center gap-2 border-b border-editor-hairline px-3">
        <span className="text-[14px] font-semibold text-ink">{t('chg.title')}</span>
        {files.length > 0 && (
          <span className="min-w-0 truncate text-[12px] text-ink-3 tabular-nums">
            {t('chg.nFiles', { n: files.length + (changes?.more ?? 0) })} · <Counts added={changes!.added} removed={changes!.removed} />
          </span>
        )}
        <div className="flex-1" />
        {changes && !changes.repo && files.length > 0 && <span className="text-[11px] text-ink-3">{t('chg.fromChat')}</span>}
        {tab === 'changes' && files.length > 0 && (
          <div className="no-drag flex shrink-0 items-center rounded-md bg-black/[0.05] p-0.5 text-[11px] dark:bg-white/[0.07]">
            <button
              type="button"
              aria-pressed={viewMode === 'tree'}
              onClick={() => setViewModePersisted('tree')}
              className={`rounded px-1.5 py-0.5 transition-colors ${viewMode === 'tree' ? 'bg-editor-canvas font-medium text-ink shadow-xs' : 'text-ink-3 hover:text-ink'}`}
            >
              {t('git.viewTree')}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewModePersisted('list')}
              className={`rounded px-1.5 py-0.5 transition-colors ${viewMode === 'list' ? 'bg-editor-canvas font-medium text-ink shadow-xs' : 'text-ink-3 hover:text-ink'}`}
            >
              {t('git.viewList')}
            </button>
          </div>
        )}
        <button
          type="button"
          className={`${desktopToolbarButton} w-7 justify-center`}
          onClick={onRefresh}
          disabled={!dir}
          title={t('common.refresh')}
          aria-label={t('common.refresh')}
        >
          {loading ? <Spinner size={13} /> : <IconRefresh size={14} />}
        </button>
        <button type="button" className={`${desktopToolbarButton} w-7 justify-center`} onClick={onClose} title={t('common.close')} aria-label={t('common.close')}>
          <IconX size={14} />
        </button>
      </div>

      {(canShowHistory || tools) && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 border-b border-editor-hairline px-3">
          {tools && (
            <div className="flex h-8 items-stretch gap-2.5">
              <button type="button" className={underlineTab(tab === 'changes')} aria-pressed={tab === 'changes'}
                onClick={() => setTab('changes')}>{t('chg.short')}</button>
              <button type="button" className={`${underlineTab(tab === 'stashes')} tabular-nums`} aria-pressed={tab === 'stashes'}
                onClick={() => setTab('stashes')}>{t('git.stashesTab', { n: tools.status.stashCount })}</button>
            </div>
          )}

          {canShowHistory && (
            <button type="button" onClick={onViewHistory}
              className={`${desktopToolbarButton} ml-auto gap-1 px-1.5`}>
              <IconBranch size={13} aria-hidden="true" />
              {t('git.historyTab')}
            </button>
          )}
        </div>
      )}
      {reviewThread && <ReviewNotesBar threadId={reviewThread} />}
      {reviewThread && prUrl && <GitHubReviewsBar threadId={reviewThread} prUrl={prUrl} />}
      {tools && <GitConflictBar tools={tools} />}
      {tools && <div hidden={tab === 'stashes' || !!tools.status.inProgress || !!tools.status.conflicts}>
        <CommitSection key={dir} git={tools.status} disabled={tools.disabled} run={tools.run} />
      </div>}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {tools && <GitConflictList files={conflictFiles} count={tools.status.conflicts} resolve={setConflictPath} />}
        {tools && dir && tab === 'stashes' ? (
          <StashPanel key={dir} dir={dir} tools={tools} />
        ) : !dir ? (
          <Empty text={t('chg.noProject')} />
        ) : changes === null && readFailed ? (
          <Empty text={t('git.failed')} />
        ) : changes === null ? (
          <div className="flex justify-center py-10 text-ink-3">
            <Spinner size={16} />
          </div>
        ) : tools?.status.dirty ? (
          (() => {
            const { staged, unstaged } = splitStagedUnstaged(files)
            return (
              <>
                {!tools.status.atRoot && <p className="px-2 pb-2 text-[11px] text-ink-3">{t('git.repoScope')}</p>}
                <ChangeGroup key={dir + ':staged'} name="staged" group={staged} viewMode={viewMode} tools={tools} onEditFile={onEditFile} />
                <ChangeGroup key={dir + ':unstaged'} name="unstaged" group={unstaged} viewMode={viewMode} tools={tools} onEditFile={onEditFile} />
              </>
            )
          })()
        ) : files.length === 0 ? (
          <Empty text={changes.repo ? t('chg.clean') : t('chg.notRepo')} />
        ) : (
          files.map((f) => <FileRow key={f.abs + ':' + f.status} f={f} onEditFile={onEditFile} />)
        )}
        {(!tools || tab === 'changes') && !!changes?.more && <div className="px-2 py-2 text-[12px] text-ink-3">{t('chg.more', { n: changes.more })}</div>}
        {reviewThread && (!tools || tab === 'changes') && <UnplacedReviewNotes threadId={reviewThread} files={files} split={!!tools?.status.dirty} />}
        {reviewThread && prUrl && (!tools || tab === 'changes') && <GitHubReviewList threadId={reviewThread} prUrl={prUrl} />}
      </div>
      {tools && dir && <GitCommandLogDrawer key={dir} dir={dir} revision={gitRevision} />}
      {tools && dir && conflictPath && <GitConflictModal key={dir + conflictPath} dir={dir} path={conflictPath}
        run={tools.run} disabled={tools.disabled} onClose={() => setConflictPath(null)} />}
    </aside>
    </ReviewNotesContext.Provider>
  )
}

function canReviewDiff(file: FileChange) {
  return !!file.diff && !file.binary && file.status !== 'D' && isSafeNotePath(file.path)
}

/** Keep pending notes accessible when a file leaves the diff (for example after deletion). */
function UnplacedReviewNotes({ threadId, files, split }: { threadId: string; files: readonly FileChange[]; split: boolean }) {
  const { notes } = useReviewNotes(threadId)
  if (!notes.length) return null
  const diffs = split ? splitStagedUnstaged(files) : null
  const visiblePaths = new Set((diffs ? [...diffs.staged, ...diffs.unstaged] : files).filter(canReviewDiff).map((file) => file.path))
  const local = notes.filter((note) => note.source === 'local')
  const unplaced = [...new Set(local.map((note) => note.path))].filter((path) => !visiblePaths.has(path))
  // CI checks and GitHub threads are not line comments the user wrote: list them for removal only.
  const evidence = notes.filter((note) => note.source !== 'local')
  return (
    <>
      {unplaced.map((path) => (
        <section key={path} className="mt-2 min-w-0">
          <div className="truncate px-2 py-1 font-mono text-[11px] text-ink-2" title={path}>{path}</div>
          <ReviewDiff diff="" path={path} threadId={threadId} />
        </section>
      ))}
      {evidence.length > 0 && (
        <section className="mt-2 min-w-0">
          <div className="px-2 py-1 text-[11px] font-medium text-ink-3">{t('ghr.evidence')}</div>
          {evidence.map((note) => (
            <div key={note.id} className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-[12px]">
              <span className="shrink-0 rounded bg-black/[0.06] px-1 text-[10.5px] font-medium text-ink-2 dark:bg-white/[0.08]">{note.source === 'ci' ? 'CI' : 'GitHub'}</span>
              <span className="min-w-0 flex-1 truncate text-ink-2 tabular-nums" title={note.ci?.name ?? note.path}>
                {note.ci?.name ?? `${note.path} ${noteRangeLabel(note.startLine, note.endLine)}`}
              </span>
              <button type="button" className="grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-(--as-hover-bg) hover:text-danger focus-visible:outline-2 focus-visible:outline-accent"
                title={t('review.delete')} aria-label={t('review.delete')} onClick={() => removeReviewNote(threadId, note.id)}><IconX size={12} /></button>
            </div>
          ))}
        </section>
      )}
    </>
  )
}

/** The PR's unresolved review threads: count, refresh, attach all to the next message. */
function GitHubReviewsBar({ threadId, prUrl }: { threadId: string; prUrl: string }) {
  const { loading, data, error } = usePrReviews(threadId, prUrl)
  const send = useSendGithubThreads(threadId)
  const open = data?.threads.filter((thread) => !thread.outdated) ?? []
  const all = data?.threads ?? []
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-editor-hairline px-3 text-[12px]">
      <span className="shrink-0 rounded bg-black/[0.06] px-1 text-[10.5px] font-medium text-ink-2 dark:bg-white/[0.08]">GitHub</span>
      <span className={`min-w-0 flex-1 truncate tabular-nums ${error ? 'text-danger' : 'text-ink-2'}`} title={error ?? undefined}>
        {error ? t('ghr.failed') : data ? t('ghr.count', { n: open.length, outdated: all.length - open.length }) : t('ghr.loading')}
      </span>
      <button type="button" className={`${desktopToolbarButton} w-7 justify-center`} disabled={loading}
        title={t('ghr.refresh')} aria-label={t('ghr.refresh')} onClick={() => void loadPrReviews(threadId)}>
        {loading ? <Spinner size={13} /> : <IconRefresh size={14} />}
      </button>
      {all.length > 0 && (
        <button type="button" className={`${desktopToolbarButton} whitespace-nowrap text-accent`}
          onClick={() => void send(all)}>{t('ghr.sendAll')}</button>
      )}
    </div>
  )
}

/** All unresolved threads (jump-free list); outdated ones folded away. */
function GitHubReviewList({ threadId, prUrl }: { threadId: string; prUrl: string }) {
  const { data } = usePrReviews(threadId, prUrl)
  const [showOutdated, setShowOutdated] = useState(false)
  if (!data?.threads.length) return null
  const current = data.threads.filter((thread) => !thread.outdated)
  const outdated = data.threads.filter((thread) => thread.outdated)
  return (
    <section className="mt-3 min-w-0">
      <div className="px-2 py-1 text-[11px] font-medium text-ink-3 tabular-nums">{t('ghr.title', { n: current.length })}</div>
      {current.map((thread) => <GitHubReviewThread key={thread.id} threadId={threadId} thread={thread} showPath />)}
      {outdated.length > 0 && (
        <>
          <button type="button" aria-expanded={showOutdated} onClick={() => setShowOutdated(!showOutdated)}
            className="mt-1 flex w-full min-w-0 items-center gap-1 rounded px-2 py-1 text-left text-[11px] font-medium text-ink-3 tabular-nums hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">
            {showOutdated ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span className="min-w-0 truncate">{t('ghr.outdated', { n: outdated.length })}</span>
          </button>
          {showOutdated && outdated.map((thread) => <GitHubReviewThread key={thread.id} threadId={threadId} thread={thread} showPath />)}
        </>
      )}
    </section>
  )
}

/** Pending diff comments of the chat: count, attach to the next message, clear. */
function ReviewNotesBar({ threadId }: { threadId: string }) {
  const { confirm } = useAppActions()
  const { notes, attached } = useReviewNotes(threadId)
  if (!notes.length) return null
  const files = new Set(notes.map((n) => n.path)).size
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-editor-hairline px-3 text-[12px]">
      <span className="min-w-0 flex-1 truncate text-ink-2 tabular-nums">{t('review.pending', { n: notes.length, files })}</span>
      <button type="button" className={`${desktopToolbarButton} enabled:hover:text-danger!`}
        onClick={() => void confirm({ title: t('review.clear'), message: t('review.clearConfirm', { n: notes.length }), confirmLabel: t('review.clear'), destructive: true })
          .then((ok) => { if (ok) clearReviewNotes(threadId) })}>{t('review.clear')}</button>
      {attached ? (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-ok"><IconCheck size={12} aria-hidden="true" />{t('review.attached')}</span>
      ) : (
        <button type="button" className="inline-flex h-7 shrink-0 items-center rounded-md bg-(--as-primary-btn-bg) px-2.5 text-[12px] font-medium whitespace-nowrap text-(--as-primary-btn-fg) hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          onClick={() => setReviewNotesAttached(threadId, true)}>{t('review.attach')}</button>
      )}
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-14 text-center text-[13px] leading-relaxed text-ink-3">
      <IconFile size={22} className="opacity-60" />
      {text}
    </div>
  )
}

const gitButton = 'rounded-md px-2 py-1 text-[11.5px] text-ink-2 hover:bg-black/[0.05] dark:hover:bg-white/[0.07] disabled:opacity-45'
const rowAction = 'grid h-6 w-6 place-items-center rounded text-ink-3 hover:bg-black/[0.06] dark:hover:bg-white/[0.07] hover:text-ink disabled:opacity-45'

function ChangeGroup({ name, group, viewMode, tools, onEditFile }: {
  name: 'staged' | 'unstaged'
  group: FileChange[]
  viewMode: ChangesViewMode
  tools: GitTools
  onEditFile?: (absPath: string) => void
}) {
  const { confirm } = useAppActions()
  const { run, disabled } = tools
  const [expanded, setExpanded] = useState(true)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const staged = name === 'staged'
  const tree = useMemo(() => (viewMode === 'tree' ? buildChangesTree(group) : []), [viewMode, group])
  if (!group.length) return null
  const title = t(staged ? 'git.stagedGroup' : 'git.unstagedGroup', { n: group.length })
  const bulkLabel = t(staged ? 'git.unstageAll' : 'git.stageAll')
  const blockedBulk = tools.status.conflicts > 0
  const actionLabel = t(staged ? 'git.unstage' : 'git.stage')
  const dirActionLabel = t(staged ? 'git.unstageDir' : 'git.stageDir')
  const hasTrackedUnstaged = !staged && group.some((f) => f.status !== 'U')
  const hasUntracked = !staged && group.some((f) => f.status === 'U')
  const bulkDiscardLabel = t(hasTrackedUnstaged ? 'git.discardAll' : 'git.cleanAll')

  const discardFile = async (file: FileChange) => {
    const isUntracked = file.status === 'U'
    const label = t(isUntracked ? 'git.cleanFile' : 'git.discard')
    const message = t(isUntracked ? 'git.deleteConfirm' : 'git.restoreConfirm', { path: file.path })
    if (await confirm({ title: label, message, confirmLabel: label, destructive: true })) {
      await run({ kind: 'discard', path: file.path, untracked: isUntracked })
    }
  }

  const discardAll = async () => {
    const message = t(hasTrackedUnstaged ? 'git.discardAllConfirm' : 'git.cleanAllConfirm')
    if (!(await confirm({ title: bulkDiscardLabel, message, confirmLabel: bulkDiscardLabel, destructive: true }))) return
    if (hasTrackedUnstaged) await run({ kind: 'discardAll' })
    if (!hasTrackedUnstaged && hasUntracked) await run({ kind: 'cleanAll' })
  }

  const toggleDir = (path: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const renderFile = (file: FileChange, depth = 0, hideParent = false) => {
    const stage = () => void run({ kind: staged ? 'unstage' : 'stage', path: file.path })
    const ignore = (mode: 'file' | 'dir' | 'ext') => () => void run({ kind: 'ignore', path: file.path, mode })
    const filename = file.path.split('/').at(-1) ?? ''
    const fileDiscardLabel = t(file.status === 'U' ? 'git.cleanFile' : 'git.discard')
    return (
      <div key={file.abs} style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}>
        <FileRow f={file} hideParent={hideParent} onEditFile={onEditFile} menu={disabled ? undefined : [
          ...(onEditFile && file.status !== 'D' ? [{ label: t('editor.editFile'), run: () => onEditFile(file.abs) }] : []),
          { label: actionLabel, run: stage },
          ...(staged ? [] : [{ label: fileDiscardLabel, run: () => void discardFile(file), destructive: true }]),
          { label: t('git.ignoreFile'), run: ignore('file') },
          ...(file.path.includes('/') || !tools.status.atRoot ? [{ label: t('git.ignoreDir'), run: ignore('dir') }] : []),
          ...(filename.lastIndexOf('.') > 0 ? [{ label: t('git.ignoreExt'), run: ignore('ext') }] : [])
        ]}>
          <button className={rowAction} disabled={disabled} aria-label={actionLabel} title={actionLabel} onClick={stage}>
            {staged ? <IconMinus size={14} /> : <IconPlus size={14} />}
          </button>
          {!staged && <button className={rowAction + ' enabled:hover:text-danger!'} disabled={disabled} aria-label={fileDiscardLabel}
            title={fileDiscardLabel} onClick={() => void discardFile(file)}><IconUndo size={14} /></button>}
        </FileRow>
      </div>
    )
  }

  const renderTree = (nodes: readonly ChangesTreeNode[], depth = 0): ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'file') return renderFile(node.file, depth, true)
      const open = !collapsedDirs.has(node.path)
      return (
        <div key={node.path}>
          <div
            style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}
            className="group flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
          >
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggleDir(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] text-ink-2 hover:text-ink"
              title={node.path}
            >
              <IconChevronDown size={11} className={`shrink-0 text-ink-3 transition-transform ${open ? '' : '-rotate-90'}`} />
              <FolderIcon expanded={open} />
              <span className="min-w-0 truncate font-medium">{node.name}</span>
              <span className="shrink-0 text-[10.5px] tabular-nums text-ink-3">{node.fileCount}</span>
            </button>
            <button
              type="button"
              className={rowAction + ' opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100'}
              disabled={disabled || blockedBulk}
              aria-label={dirActionLabel}
              title={dirActionLabel}
              onClick={() => void run({ kind: staged ? 'unstagePaths' : 'stagePaths', paths: node.files.map((f) => f.path) })}
            >
              {staged ? <IconMinus size={13} /> : <IconPlus size={13} />}
            </button>
          </div>
          {open && renderTree(node.children, depth + 1)}
        </div>
      )
    })

  return (
    <section className="mb-2 min-w-0" aria-label={title}>
      <div className="flex items-center gap-1 rounded-lg bg-black/[0.035] px-1 dark:bg-white/[0.045]">
        <button className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-1.5 text-left text-[12px] font-semibold text-ink tabular-nums"
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <IconChevronDown size={12} className={`shrink-0 text-ink-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
          <span className="truncate">{title}</span>
        </button>
        <button className={gitButton + ' shrink-0'} disabled={disabled || blockedBulk} title={blockedBulk ? t('git.continueResolveFirst') : bulkLabel}
          onClick={() => void run({ kind: staged ? 'unstageAll' : 'stageAll' })}>{bulkLabel}</button>
        {!staged && <button className={gitButton + ' shrink-0 enabled:hover:text-danger!'} disabled={disabled || blockedBulk}
          title={blockedBulk ? t('git.continueResolveFirst') : bulkDiscardLabel}
          onClick={() => void discardAll()}>{bulkDiscardLabel}</button>}
      </div>
      {expanded && (viewMode === 'tree' ? renderTree(tree) : group.map((file) => renderFile(file)))}
    </section>
  )
}

function FileNoteCount({ threadId, path }: { threadId: string; path: string }) {
  const { notes } = useReviewNotes(threadId)
  const n = notes.filter((note) => note.path === path && note.source === 'local').length
  if (!n) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-medium text-accent tabular-nums" title={t('review.fileCount', { n })}>
      <IconChat size={11} aria-hidden="true" />{n}
    </span>
  )
}

type FileMenuAction = { label: string; run: () => void; destructive?: boolean }

export function FileRow({ f, children, menu, onEditFile, hideParent = false }: { f: FileChange | GitCommitFile; children?: ReactNode; menu?: FileMenuAction[]; onEditFile?: (absPath: string) => void; hideParent?: boolean }) {
  const [open, setOpen] = useState(false)
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null)
  const review = useContext(ReviewNotesContext)
  const slash = f.path.lastIndexOf('/')
  const name = f.path.slice(slash + 1)
  const parent = slash >= 0 ? f.path.slice(0, slash) : ''
  const openablePath = 'abs' in f && f.status !== 'D' ? f.abs : null
  const showActions = !!children || !!openablePath
  const pathTitle = 'oldPath' in f && f.oldPath ? `${f.oldPath} → ${f.path}` : f.path
  const openMenu = menu && ((e: MouseEvent) => {
    e.preventDefault()
    const row = e.currentTarget.getBoundingClientRect()
    setMenuPoint({
      x: Math.max(4, Math.min(e.clientX || row.left, window.innerWidth - 244)),
      y: Math.max(4, Math.min(e.clientY || row.bottom, window.innerHeight - menu.length * 30 - 12))
    })
  })
  return (
    <div className="min-w-0 rounded-lg">
      <div className="group flex h-8 min-w-0 items-center gap-1 rounded-lg px-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.05]" onContextMenu={openMenu}>
        <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open} title={pathTitle}>
          <IconChevronDown size={12} className={`shrink-0 text-ink-3 transition-transform ${open ? '' : '-rotate-90'}`} />
          <span className={`grid size-[18px] shrink-0 place-items-center font-mono text-[11px] font-medium tabular-nums ${gitFileStatusTone[f.status]}`}
            title={t(`chg.st.${f.status}`)}>{f.status}</span>
          <FileTypeIcon meta={resolveFileTypeMeta(name)} />
          {'conflicted' in f && f.conflicted && <span className="shrink-0 text-[10.5px] font-medium text-danger">{t('git.conflictTag')}</span>}
          {review && 'abs' in f && <FileNoteCount threadId={review.threadId} path={f.path} />}
          <span className="min-w-0 flex-1 truncate text-[12.5px]">
            <span className={`text-ink ${f.status === 'D' ? 'line-through opacity-70' : ''}`}>{name}</span>
            {!hideParent && parent && <span className="ml-1.5 text-ink-3">{parent}</span>}
          </span>
        </button>
        <div className="relative flex shrink-0 items-center">
          {showActions && <span className="pointer-events-none absolute right-0 flex items-center gap-0.5 opacity-0 group-hover:pointer-events-auto group-hover:static group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:static group-focus-within:opacity-100">
            {children}
            {openablePath && (
              <>
                {onEditFile && (
                  <button className={rowAction} onClick={() => onEditFile(openablePath)}
                    title={t('editor.editFile')} aria-label={t('editor.editFile')}><IconEdit size={13} /></button>
                )}
                <button className={rowAction} onClick={() => void window.agentswitch.sys.showInFolder(openablePath)}
                  title={t('common.showInFinder')} aria-label={t('common.showInFinder')}><IconFolder size={13} /></button>
                <button className={rowAction} onClick={() => void window.agentswitch.sys.openPath(openablePath).catch(() => {})}
                  title={t('att.open')} aria-label={t('att.open')}><IconExternal size={13} /></button>
              </>
            )}
          </span>}
          <Counts added={f.added} removed={f.removed} className={`text-[11.5px] ${showActions ? 'group-hover:hidden group-focus-within:hidden' : ''}`} />
        </div>
      </div>
      {menu && menuPoint && <FileContextMenu actions={menu} point={menuPoint} close={() => setMenuPoint(null)} />}
      {open && (
        <div className={`mt-0.5 mb-2 ${'abs' in f ? 'ml-6' : 'git-diff-reveal'}`}>
          {f.binary ? (
            <div className="px-2 py-1.5 text-[12px] text-ink-3">{t('chg.binary')}</div>
          ) : review && 'abs' in f && canReviewDiff(f) ? (
            <ReviewDiff key={review.threadId} diff={f.diff} path={f.path} threadId={review.threadId} />
          ) : f.diff ? (
            <DiffView diff={f.diff} />
          ) : (
            <div className="px-2 py-1.5 text-[12px] text-ink-3">{t(f.truncated ? 'git.diffTooLarge' : 'chg.noDiff')}</div>
          )}
        </div>
      )}
    </div>
  )
}

function FileContextMenu({ actions, point, close }: {
  actions: FileMenuAction[]
  point: { x: number; y: number }
  close: () => void
}) {
  const menuLayer = usePopoverLayer('contextMenu')
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useEscape(close, true)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => {
      setPos(
        clampMenuPosition({
          anchorX: point.x,
          anchorY: point.y,
          menuWidth: el.offsetWidth,
          menuHeight: el.offsetHeight,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: 8
        })
      )
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    window.addEventListener('resize', fit)
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [point.x, point.y, actions.length])
  return createPortal(
    <div className={`fixed inset-0 ${menuLayer}`} onMouseDown={close} onContextMenu={(e) => { e.preventDefault(); close() }}>
      <div
        ref={ref}
        role="menu"
        className={`${menuSurface} ${menuLayer}`}
        style={{ left: pos?.left ?? point.x, top: pos?.top ?? point.y, visibility: pos ? 'visible' : 'hidden' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {actions.map(({ label, run, destructive }, index) => (
          <div key={label}>
            {destructive && index > 0 && !actions[index - 1].destructive && <div role="separator" className={menuSepCls} />}
            <button type="button" role="menuitem" autoFocus={index === 0} title={label}
              className={menuItemCls(destructive)} onClick={() => { close(); run() }}>
              <span className="min-w-0 flex-1 truncate">{label}</span>
            </button>
          </div>
        ))}
      </div>
    </div>,
    document.body
  )
}

function StashPanel({ dir, tools }: { dir: string; tools: GitTools }) {
  const { toast, confirm } = useAppActions()
  const { status, disabled, run } = tools
  const [stashes, setStashes] = useState<GitStashEntry[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(false)
  const [keepIndex, setKeepIndex] = useState(false)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const result = await window.agentswitch.git.stashes(dir)
        if (!active) return
        if (!result.ok) throw new Error(result.error)
        setStashes(result.stashes)
        setFailed(false)
      } catch (error) {
        if (!active) return
        setFailed(true)
        toast({ kind: 'error', title: t('git.stashReadFailed'), desc: String(error) })
      }
    })()
    return () => { active = false }
  }, [dir, status, toast])

  const create = async () => {
    const result = await run({ kind: 'stashPush', message, includeUntracked, keepIndex })
    if (result.ok) setMessage((value) => value === message ? '' : value)
  }
  const clear = async () => {
    const label = t('git.stashClear')
    if (await confirm({ title: label, message: t('git.stashClearConfirm'), confirmLabel: label, destructive: true })) {
      await run({ kind: 'stashClear' })
    }
  }
  const canStash = !!status.headCommit && (status.staged > 0 || status.unstaged > status.untracked || (includeUntracked && status.untracked > 0))
  return (
    <>
      <form className="mx-1 mb-3 space-y-2 border-b border-hairline px-1 pb-3" onSubmit={(event) => {
        event.preventDefault()
        if (canStash && !disabled) void create()
      }}>
        <input className={gitInput} value={message} onChange={(e) => setMessage(e.target.value)}
          placeholder={t('git.stashMessage')} aria-label={t('git.stashMessage')} />
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink-2">
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={includeUntracked}
            onChange={(e) => setIncludeUntracked(e.target.checked)} />{t('git.stashUntracked')}</label>
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={keepIndex}
            onChange={(e) => setKeepIndex(e.target.checked)} />{t('git.stashKeepIndex')}</label>
        </div>
        <div className="flex justify-between gap-2">
          <button className="rounded-lg bg-accent-solid px-3 py-1.5 text-[12px] font-medium text-white hover:bg-accent-solid-hover disabled:opacity-45"
            disabled={disabled || !canStash}>{t('git.stashCreate')}</button>
          {!!stashes?.length && <button type="button" className={gitButton + ' enabled:hover:text-danger!'} disabled={disabled || failed}
            onClick={() => void clear()}>{t('git.stashClear')}</button>}
        </div>
      </form>
      {failed ? <Empty text={t('git.stashReadFailed')} />
        : stashes === null ? <div className="flex justify-center py-6 text-ink-3"><Spinner size={15} /></div>
        : !stashes.length ? <Empty text={t('git.noStashes')} />
        : stashes.map((entry) => <StashRow key={entry.hash + ':' + entry.index} dir={dir} entry={entry} tools={tools} />)}
    </>
  )
}

function StashRow({ dir, entry, tools }: { dir: string; entry: GitStashEntry; tools: GitTools }) {
  const { confirm, toast } = useAppActions()
  const { disabled, run } = tools
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<GitStashDetail | null>(null)
  const [detailFailed, setDetailFailed] = useState(false)
  const [branchName, setBranchName] = useState<string | null>(null)
  const { ref, hash } = entry
  useEffect(() => {
    if (!open) return
    let active = true
    setDetailFailed(false)
    void (async () => {
      try {
        const result = await window.agentswitch.git.stashDetail(dir, ref)
        if (!active) return
        if (!result.ok) throw new Error(result.error)
        setDetail(result.stash)
      } catch (error) {
        if (!active) return
        setDetailFailed(true)
        toast({ kind: 'error', title: t('git.stashReadFailed'), desc: String(error) })
      }
    })()
    return () => { active = false }
  }, [open, dir, ref, toast])

  const mutateStash = (kind: 'stashApply' | 'stashPop' | 'stashDrop') => run({ kind, ref, expectedHash: hash })
  const drop = async () => {
    const label = t('git.stashDrop')
    if (await confirm({ title: label, message: t('git.stashDropConfirm', { name: entry.message, ref }), confirmLabel: label, destructive: true })) {
      await mutateStash('stashDrop')
    }
  }
  const createBranch = async (name: string) => {
    if ((await run({ kind: 'stashBranch', ref, name, expectedHash: hash })).ok) setBranchName(null)
  }
  return (
    <section className="mb-2 min-w-0 rounded-lg border border-hairline">
      <button type="button" className="flex w-full min-w-0 items-center gap-2 rounded-t-lg px-2 py-2 text-left hover:bg-fill"
        aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconChevronDown size={12} className={`shrink-0 text-ink-3 transition-transform ${open ? '' : '-rotate-90'}`} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title={entry.message}>{entry.message}</span>
        <span className="shrink-0 text-[11px] tabular-nums text-ink-3" title={ref}>{fmtAgo(entry.timestamp)}</span>
      </button>
      {open && <div className="border-t border-hairline px-1 pb-1">
        <div className="flex flex-wrap gap-x-1 py-1">
          <button className={gitButton} disabled={disabled} onClick={() => void mutateStash('stashApply')}>{t('git.stashApply')}</button>
          <button className={gitButton} disabled={disabled} onClick={() => void mutateStash('stashPop')}>{t('git.stashPop')}</button>
          <button className={gitButton} disabled={disabled} aria-expanded={branchName !== null}
            onClick={() => setBranchName(branchName === null ? '' : null)}>{t('git.stashBranch')}</button>
          <button className={gitButton + ' enabled:hover:text-danger!'} disabled={disabled} onClick={() => void drop()}>{t('git.stashDrop')}</button>
        </div>
        {branchName !== null && <form className="flex gap-1 px-1 pb-2" onSubmit={(e) => {
          e.preventDefault()
          if (branchName.trim() && !disabled) void createBranch(branchName.trim())
        }}>
          <input autoFocus className={gitInput} value={branchName} onChange={(e) => setBranchName(e.target.value)}
            placeholder={t('git.branchName')} aria-label={t('git.branchName')} />
          <button className={gitButton + ' shrink-0'} disabled={disabled || !branchName.trim()}>{t('git.createBranch')}</button>
        </form>}
        {detailFailed ? <p className="px-2 py-1.5 text-[12px] text-danger">{t('git.stashReadFailed')}</p>
          : !detail ? <div className="flex justify-center py-3 text-ink-3"><Spinner size={14} /></div>
          : detail.files.length ? detail.files.map((file, index) => <FileRow key={file.path + ':' + index} f={file} />)
          : <p className="px-2 py-1.5 text-[12px] text-ink-3">{t('chg.noDiff')}</p>}
        {!!detail?.more && <p className="px-2 py-1.5 text-[12px] text-ink-3">{t('chg.more', { n: detail.more })}</p>}
      </div>}
    </section>
  )
}

function CommitSection({ git, disabled, run }: {
  git: Extract<GitStatus, { repo: true }>
  disabled: boolean
  run: RunGit
}) {
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const draft = useRef('')
  if (!git.dirty && !git.headCommit) return null
  const amending = amend && !!git.headCommit
  const disabledReason = disabled ? t('git.waiting')
    : !message.trim() ? t('git.enterMessage') : !git.staged && !amending ? t('git.noStaged') : undefined
  const canStageAndCommit = !disabled && !!message.trim() && git.unstaged > 0 && !git.staged
  const commit = (kind: 'commit' | 'stageAndCommit') => {
    if (kind === 'commit' ? !!disabledReason : !canStageAndCommit) return
    const submitted = message
    void run({ kind, message: submitted, amend: amending }).then((result) => {
      if (result.ok) {
        setAmend(false)
        setMessage((current) => current === submitted ? '' : current)
      }
    })
  }
  const label = amending ? t('git.amend') : t('git.commitTo', { name: gitBranchLabel(git) })
  const undo = async () => {
    const result = await run({ kind: 'undoLastCommit' })
    if (result.ok && result.outcome?.kind === 'undoLastCommit') {
      setAmend(false)
      setMessage(result.outcome.message)
    }
  }

  return (
    <div className="shrink-0 space-y-1.5 border-b border-hairline p-3">
      <textarea rows={3} className={gitInput + ' max-h-[22vh] resize-y'} value={message} onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.metaKey && e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            e.stopPropagation()
            commit('commit')
          }
        }} placeholder={t('git.message')} aria-label={t('git.message')} />
      <button className="block w-full truncate rounded-lg bg-accent-solid px-3 py-1.5 text-[12px] font-medium text-white hover:bg-accent-solid-hover disabled:opacity-45"
        disabled={!!disabledReason} title={disabledReason ?? label + ' · ⌘+Enter'} onClick={() => commit('commit')}>{label}</button>
      {git.headCommit && <div className="flex flex-wrap items-center justify-between gap-1">
        <label className="flex items-center gap-1.5 px-1 text-[11.5px] text-ink-2">
          <input type="checkbox" checked={amending} disabled={disabled} onChange={(event) => {
            const checked = event.target.checked
            if (checked) draft.current = message
            setMessage(checked ? git.headCommit!.message : draft.current)
            setAmend(checked)
          }} />
          {t('git.amend')}
        </label>
        <button className={gitButton} disabled={disabled || (!git.branch && !git.headCommit.hasParent)}
          title={t('git.undoHint')} onClick={() => void undo()}>{t('git.undoLastCommit')}</button>
      </div>}
      {!git.staged && git.unstaged > 0 && (
        <button className={gitButton + ' w-full'} disabled={!canStageAndCommit}
          title={!message.trim() ? t('git.enterMessage') : undefined}
          onClick={() => commit('stageAndCommit')}>{t('git.stageAndCommit')}</button>
      )}
    </div>
  )
}
