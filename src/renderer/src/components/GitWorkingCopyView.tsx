import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FileChange, FileChanges } from '@shared/types'
import { buildChangesTree, splitStagedUnstaged, type ChangesTreeNode, type ChangesViewMode } from '../lib/changesTree'
import { resolveFileTypeMeta } from '../lib/fileTypeMeta'
import {
  clampGitPaneWidth,
  GIT_WORKING_DIFF_MIN_W,
  GIT_WORKING_LIST_DEFAULT_W,
  GIT_WORKING_LIST_MIN_W,
  GIT_WORKING_LIST_WIDTH_KEY
} from '../lib/gitWorkbenchLayout'
import { btnPrimary, gitFileStatusTone } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import type { ProjectGitTools } from '../state/useProjectGit'
import { EditorResizeHandle } from './EditorResizeHandle'
import { FileTypeIcon, FolderIcon } from './FileTypeIcon'
import { GitDiffViewer } from './GitDiffViewer'
import { IconChevronDown, IconMinus, IconPlus, IconUndo, Spinner } from './icons'

const VIEW_KEY = 'agentswitch.gitWorkingCopy.viewMode'

function readViewMode(): ChangesViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'tree'
  } catch {
    return 'tree'
  }
}

function readListWidth(): number {
  try {
    const n = Number(localStorage.getItem(GIT_WORKING_LIST_WIDTH_KEY))
    if (Number.isFinite(n) && n >= GIT_WORKING_LIST_MIN_W) return Math.round(n)
  } catch { /* ignore */ }
  return GIT_WORKING_LIST_DEFAULT_W
}

const smallBtn =
  'rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-black/[0.06] hover:text-ink disabled:opacity-40 dark:hover:bg-white/[0.08]'
const iconAction =
  'grid size-5 shrink-0 place-items-center rounded text-ink-3 hover:bg-black/[0.07] hover:text-ink disabled:opacity-40 dark:hover:bg-white/[0.1]'

export interface GitWorkingCopyViewProps {
  dir: string
  tools: ProjectGitTools
  gitRevision: number
  focusCommitSeq?: number
}

export function GitWorkingCopyView({ dir, tools, gitRevision, focusCommitSeq = 0 }: GitWorkingCopyViewProps) {
  const { confirm } = useAppActions()
  const { run, disabled, status } = tools
  const [changes, setChanges] = useState<FileChanges | null>(null)
  const [loading, setLoading] = useState(true)
  const [viewMode, setViewMode] = useState<ChangesViewMode>(readViewMode)
  const [listWidth, setListWidth] = useState(readListWidth)
  const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined)
  const [selected, setSelected] = useState<{ section: 'staged' | 'unstaged'; path: string } | null>(null)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())
  const [message, setMessage] = useState('')
  const [pushAfterCommit, setPushAfterCommit] = useState(false)
  const [committing, setCommitting] = useState(false)
  const splitHostRef = useRef<HTMLDivElement>(null)
  const commitInputRef = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const el = splitHostRef.current
    if (!el) return
    const measure = () => setContainerWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (focusCommitSeq > 0) commitInputRef.current?.focus()
  }, [focusCommitSeq])

  useEffect(() => {
    let active = true
    setLoading(true)
    void window.agentswitch.git.changes(dir, true).then((res) => {
      if (active) setChanges(res)
    }).catch(() => {
      if (active) setChanges({ repo: true, files: [], added: 0, removed: 0 })
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [dir, gitRevision])

  const { staged, unstaged } = useMemo(() => splitStagedUnstaged(changes?.files ?? []), [changes])
  const stagedTree = useMemo(() => (viewMode === 'tree' ? buildChangesTree(staged) : []), [viewMode, staged])
  const unstagedTree = useMemo(() => (viewMode === 'tree' ? buildChangesTree(unstaged) : []), [viewMode, unstaged])

  // Keep selection pointed at an existing changed file whenever lists update.
  const activeSelection = useMemo(() => {
    if (selected) {
      const pool = selected.section === 'staged' ? staged : unstaged
      const found = pool.find((f) => f.path === selected.path)
      if (found) return { section: selected.section, file: found }
    }
    if (unstaged[0]) return { section: 'unstaged' as const, file: unstaged[0] }
    if (staged[0]) return { section: 'staged' as const, file: staged[0] }
    return null
  }, [selected, staged, unstaged])

  const setViewModePersisted = (mode: ChangesViewMode) => {
    setViewMode(mode)
    try { localStorage.setItem(VIEW_KEY, mode) } catch { /* ignore */ }
  }

  const effectiveListWidth = clampGitPaneWidth(listWidth, {
    min: GIT_WORKING_LIST_MIN_W,
    fallback: GIT_WORKING_LIST_DEFAULT_W,
    minSibling: GIT_WORKING_DIFF_MIN_W,
    containerWidth
  })

  const resizeList = (next: number) => {
    const clamped = clampGitPaneWidth(next, {
      min: GIT_WORKING_LIST_MIN_W,
      fallback: GIT_WORKING_LIST_DEFAULT_W,
      minSibling: GIT_WORKING_DIFF_MIN_W,
      containerWidth
    })
    setListWidth(clamped)
    try { localStorage.setItem(GIT_WORKING_LIST_WIDTH_KEY, String(clamped)) } catch { /* ignore */ }
  }

  const toggleDir = (key: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const discardFile = async (file: FileChange) => {
    const isUntracked = file.status === 'U'
    const label = t(isUntracked ? 'git.cleanFile' : 'git.discard')
    const msg = t(isUntracked ? 'git.deleteConfirm' : 'git.restoreConfirm', { path: file.path })
    if (await confirm({ title: label, message: msg, confirmLabel: label, destructive: true })) {
      await run({ kind: 'discard', path: file.path, untracked: isUntracked })
    }
  }

  const applyHunk = async (patch: string, mode: 'stage' | 'unstage' | 'discard') => {
    if (mode === 'discard') {
      const title = t('git.discardHunk')
      if (!(await confirm({ title, message: t('git.discardHunkConfirm'), confirmLabel: title, destructive: true }))) return
    }
    await run({ kind: 'applyPatch', patch, mode })
  }

  const submitCommit = async () => {
    const text = message.trim()
    if (!text || staged.length === 0 || disabled || committing) return
    setCommitting(true)
    try {
      const res = await run({ kind: 'commit', message: text })
      if (res.ok) {
        setMessage('')
        if (pushAfterCommit) {
          await run({ kind: 'push' })
        }
      }
    } finally {
      setCommitting(false)
    }
  }

  const renderFileRow = (section: 'staged' | 'unstaged', file: FileChange, depth = 0, hideParent = false): ReactNode => {
    const isStaged = section === 'staged'
    const isSelected = activeSelection?.section === section && activeSelection.file.path === file.path
    const slash = file.path.lastIndexOf('/')
    const name = file.path.slice(slash + 1)
    const parent = slash >= 0 ? file.path.slice(0, slash) : ''
    const actionLabel = t(isStaged ? 'git.unstage' : 'git.stage')
    const discardLabel = t(file.status === 'U' ? 'git.cleanFile' : 'git.discard')

    return (
      <div
        key={`${section}:${file.path}`}
        style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
        onClick={() => setSelected({ section, path: file.path })}
        title={file.path}
        className={`group flex h-[27px] min-w-0 cursor-default items-center gap-1.5 rounded-md px-2 text-[12px] transition-colors ${
          isSelected
            ? 'bg-(--git-row-selected) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
            : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
        }`}
      >
        <span className={`w-3.5 shrink-0 text-center font-mono text-[11px] font-semibold tabular-nums ${gitFileStatusTone[file.status]}`}>
          {file.status}
        </span>
        <FileTypeIcon meta={resolveFileTypeMeta(name)} />
        <span className="min-w-0 flex-1 truncate">
          <span className={`text-ink ${file.status === 'D' ? 'line-through opacity-70' : ''}`}>{name}</span>
          {!hideParent && parent && <span className="ml-1.5 text-[11px] text-ink-3">{parent}</span>}
        </span>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            disabled={disabled}
            title={actionLabel}
            aria-label={actionLabel}
            className={iconAction}
            onClick={(e) => {
              e.stopPropagation()
              void run({ kind: isStaged ? 'unstage' : 'stage', path: file.path })
            }}
          >
            {isStaged ? <IconMinus size={13} /> : <IconPlus size={13} />}
          </button>
          {!isStaged && (
            <button
              type="button"
              disabled={disabled}
              title={discardLabel}
              aria-label={discardLabel}
              className={iconAction + ' hover:text-danger!'}
              onClick={(e) => {
                e.stopPropagation()
                void discardFile(file)
              }}
            >
              <IconUndo size={12} />
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderTree = (section: 'staged' | 'unstaged', nodes: readonly ChangesTreeNode[], depth = 0): ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'file') return renderFileRow(section, node.file, depth, true)
      const dirKey = `${section}:${node.path}`
      const open = !collapsedDirs.has(dirKey)
      const isStaged = section === 'staged'
      const dirActionLabel = t(isStaged ? 'git.unstageDir' : 'git.stageDir')
      return (
        <div key={dirKey}>
          <div
            style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
            className="group flex h-[26px] min-w-0 items-center gap-1 rounded-md px-2 text-[12px] text-ink-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
          >
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggleDir(dirKey)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-ink"
              title={node.path}
            >
              <IconChevronDown size={11} className={`shrink-0 text-ink-3 transition-transform ${open ? '' : '-rotate-90'}`} />
              <FolderIcon expanded={open} />
              <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
              <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-3">{node.fileCount}</span>
            </button>
            <button
              type="button"
              disabled={disabled}
              title={dirActionLabel}
              aria-label={dirActionLabel}
              className={iconAction + ' opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100'}
              onClick={() => void run({ kind: isStaged ? 'unstagePaths' : 'stagePaths', paths: node.files.map((f) => f.path) })}
            >
              {isStaged ? <IconMinus size={12} /> : <IconPlus size={12} />}
            </button>
          </div>
          {open && renderTree(section, node.children, depth + 1)}
        </div>
      )
    })

  const canPush = !!status.branch && (!!status.upstream || status.remotes.includes('origin'))
  const activeFile = activeSelection?.file ?? null
  const activeHunkMode =
    !activeSelection || activeFile?.status === 'U' || activeFile?.binary
      ? null
      : activeSelection.section === 'staged'
        ? 'unstage'
        : 'stage'

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--git-tier-1)">
      {/* Top horizontal split: Left (Staged + Unstaged) | Right (Wide Unified Diff) */}
      <div ref={splitHostRef} className="flex min-h-0 flex-1 overflow-hidden">
        <div
          style={{ width: effectiveListWidth }}
          className="relative flex h-full shrink-0 flex-col border-r border-hairline bg-(--git-tier-1)"
        >
          <EditorResizeHandle edge="right" size={effectiveListWidth} onResize={resizeList} onReset={() => resizeList(GIT_WORKING_LIST_DEFAULT_W)} />

          {/* Compact view mode header */}
          <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-(--git-tier-0) px-2.5 text-[11.5px]">
            <span className="font-medium text-ink-2 tabular-nums">
              {t('git.fileStatus')} ({staged.length + unstaged.length})
            </span>
            <div className="flex items-center rounded border border-hairline bg-(--git-tier-2) p-0.5 text-[11px]">
              <button
                type="button"
                aria-pressed={viewMode === 'tree'}
                onClick={() => setViewModePersisted('tree')}
                className={`rounded px-1.5 py-px transition-colors ${viewMode === 'tree' ? 'bg-(--git-tier-1) font-medium text-ink shadow-xs' : 'text-ink-3 hover:text-ink'}`}
              >
                {t('git.viewTree')}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'list'}
                onClick={() => setViewModePersisted('list')}
                className={`rounded px-1.5 py-px transition-colors ${viewMode === 'list' ? 'bg-(--git-tier-1) font-medium text-ink shadow-xs' : 'text-ink-3 hover:text-ink'}`}
              >
                {t('git.viewList')}
              </button>
            </div>
          </div>

          {loading && !changes ? (
            <div className="flex flex-1 items-center justify-center text-ink-3">
              <Spinner size={15} />
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col divide-y divide-hairline">
              {/* Top-left: Staged files */}
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-b border-hairline bg-(--git-tier-0) px-2.5 text-[11.5px]">
                  <span className="truncate font-semibold text-ink tabular-nums">
                    {t('git.stagedGroup', { n: staged.length })}
                  </span>
                  {staged.length > 0 && (
                    <button
                      type="button"
                      disabled={disabled}
                      className={smallBtn}
                      onClick={() => void run({ kind: 'unstageAll' })}
                    >
                      {t('git.unstageAll')}
                    </button>
                  )}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
                  {staged.length > 0
                    ? viewMode === 'tree'
                      ? renderTree('staged', stagedTree)
                      : staged.map((f) => renderFileRow('staged', f))
                    : <p className="px-2 py-3 text-center text-[11.5px] text-ink-3">{t('git.noStagedHint')}</p>}
                </div>
              </div>

              {/* Bottom-left: Unstaged files */}
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-b border-hairline bg-(--git-tier-0) px-2.5 text-[11.5px]">
                  <span className="truncate font-semibold text-ink tabular-nums">
                    {t('git.unstagedGroup', { n: unstaged.length })}
                  </span>
                  {unstaged.length > 0 && (
                    <button
                      type="button"
                      disabled={disabled}
                      className={smallBtn}
                      onClick={() => void run({ kind: 'stageAll' })}
                    >
                      {t('git.stageAll')}
                    </button>
                  )}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
                  {unstaged.length > 0
                    ? viewMode === 'tree'
                      ? renderTree('unstaged', unstagedTree)
                      : unstaged.map((f) => renderFileRow('unstaged', f))
                    : <p className="px-2 py-3 text-center text-[11.5px] text-ink-3">{t('chg.clean')}</p>}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right wide Unified Diff viewer */}
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden bg-(--git-tier-1)">
          <GitDiffViewer
            path={activeFile?.path ?? null}
            diff={activeFile?.diff ?? ''}
            binary={activeFile?.binary}
            truncated={activeFile?.truncated}
            hunkMode={activeHunkMode}
            disabled={disabled}
            onApplyHunk={(patch, mode) => void applyHunk(patch, mode)}
          />
        </div>
      </div>

      {/* Bottom fixed commit bar */}
      <div className="shrink-0 border-t border-hairline bg-(--git-tier-0) px-3 py-2.5">
        <textarea
          ref={commitInputRef}
          rows={2}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submitCommit()
            }
          }}
          placeholder={t('git.enterMessage')}
          aria-label={t('git.enterMessage')}
          className="w-full resize-none rounded-lg border border-hairline bg-(--git-tier-2) px-2.5 py-1.5 text-[12px] text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-(--as-border-strong)"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className="text-[11.5px] text-ink-3 tabular-nums">
            {staged.length > 0 ? t('git.stagedGroup', { n: staged.length }) : t('git.noStagedHint')}
          </span>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-[12px] text-ink-2 select-none">
              <input
                type="checkbox"
                checked={pushAfterCommit}
                disabled={!canPush}
                onChange={(e) => setPushAfterCommit(e.target.checked)}
              />
              <span>{t('git.pushImmediately')}</span>
            </label>
            <button
              type="button"
              disabled={disabled || committing || staged.length === 0 || !message.trim()}
              onClick={() => void submitCommit()}
              className={btnPrimary + ' h-7! px-3.5! text-[12px]!'}
            >
              {committing ? <Spinner size={12} /> : t('git.commit')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
