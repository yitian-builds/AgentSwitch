import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { GitMutation, GitMutationResult, GitStatus } from '@shared/types'
import { useAppActions } from './AppContext'
import { t } from './i18n'
import { getSettings, useSettings } from './settings'
import { markProjectDirty, normalizeProjectId, useWindowFocused } from './workspaceIoGate'

export type RunGit = (op: GitMutation, options?: { errorToast?: boolean }) => Promise<GitMutationResult>
export type ProjectGitTools = { status: Extract<GitStatus, { repo: true }>; disabled: boolean; run: RunGit }

const pendingByDir = new Map<string, GitMutation['kind']>()
const pendingListeners = new Set<() => void>()
const subscribePending = (listener: () => void) => {
  pendingListeners.add(listener)
  return () => { pendingListeners.delete(listener) }
}
const notifyPending = () => pendingListeners.forEach((listener) => listener())

export function useGitPending(dir: string | null) {
  return useSyncExternalStore(subscribePending, () => dir ? pendingByDir.get(dir) ?? null : null)
}

const resultTitle = (op: GitMutation, result: Extract<GitMutationResult, { ok: true }>) => {
  const outcome = result.outcome
  switch (outcome?.kind) {
    case 'switch': return t('git.switched', { name: outcome.branch })
    case 'createBranch': return t('git.created', { name: outcome.branch })
    case 'pull': return outcome.count === 0 ? t('git.upToDate')
      : outcome.count === null ? t('git.pulled') : t('git.pulledCount', { n: outcome.count })
    case 'push': {
      const name = outcome.target
      if (outcome.forced) return t('git.forcePushed', { name })
      if (outcome.published) return t('git.published', { name })
      if (outcome.count === 0) return t('git.upToDate')
      return outcome.count === null ? t('git.pushed', { name }) : t('git.pushedCount', { n: outcome.count, name })
    }
    case 'commit': return outcome.sha ? t('git.committed', { sha: outcome.sha, subject: outcome.subject }) : t('git.commitDone')
    case 'undoLastCommit': return t('git.undoDone')
    case 'merge': return t(outcome.squashed ? 'git.squashDone' : 'git.mergeDone')
  }
  switch (op.kind) {
    case 'fetch': return t('git.fetched')
    case 'stage': return t('git.stagedFile', { path: op.path })
    case 'unstage': return t('git.unstagedFile', { path: op.path })
    case 'discard': return t(op.untracked ? 'git.deletedFile' : 'git.discardedFile', { path: op.path })
    case 'stageAll': return t('git.stagedAll')
    case 'stageTracked':
    case 'stageUntracked': return t('git.stagedGroupDone')
    case 'unstageAll': return t('git.unstagedAll')
    case 'ignore': return t('git.ignoreDone', { path: op.path })
    default: return t('git.operationDone')
  }
}

const errorTitles = {
  invalidBranch: 'git.invalidBranch', busy: 'git.repoBusy', switchChanges: 'git.errSwitchChanges',
  diverged: 'git.errDiverged', noUpstream: 'git.errNoUpstream', auth: 'git.errAuth',
  pushRejected: 'git.errPushRejected', indexLocked: 'git.errIndexLocked',
  operationInProgress: 'git.errOperationInProgress', unmerged: 'git.errUnmerged', localChanges: 'git.errLocalChanges',
  branchNotMerged: 'git.errBranchNotMerged', mergeConflict: 'git.errMergeConflict', pullConflict: 'git.errPullConflict'
} as const

export function gitErrorTitle(result: Extract<GitMutationResult, { ok: false }>): string {
  return t(result.code ? errorTitles[result.code] : 'git.failed')
}

export function gitErrorDetail(result: Extract<GitMutationResult, { ok: false }>): string | undefined {
  // Renderer-side busy errors repeat the title; main-process ones explain why (for example a checkpoint restore).
  if (result.code === 'busy') return result.error === t('git.repoBusy') ? undefined : result.error
  const files = result.code === 'pullConflict' ? result.conflictFiles ?? [] : []
  if (!files.length) return result.error
  const visible = files.slice(0, 8).map((file) => file.replace(/\r/g, '\\r').replace(/\n/g, '\\n'))
  const rest = files.length - visible.length
  return [t('git.pullConflictHint', { n: files.length }), ...visible, ...(rest ? [t('git.moreFiles', { n: rest })] : [])].join('\n')
}

export function matchesRepoChangedPath(
  changedRepoPath: string,
  currentDir: string | null,
  currentRepoPath: string | null
): boolean {
  const normChanged = normalizeProjectId(changedRepoPath)
  if (!normChanged) return false
  const normRepo = normalizeProjectId(currentRepoPath)
  if (normRepo && normRepo === normChanged) return true
  const normDir = normalizeProjectId(currentDir)
  if (!normDir) return false
  return normDir === normChanged || normDir.startsWith(normChanged + '/')
}

export function useProjectGit(
  dir: string | null,
  threadId: string | null,
  agentRunning: boolean,
  refreshFiles: () => void,
  active = true,
  forceEnable = false
) {
  const { toast } = useAppActions()
  const [snapshot, setSnapshot] = useState<{ dir: string; status: GitStatus } | null>(null)
  const [pullConflict, setPullConflict] = useState<{ dir: string; files: string[] } | null>(null)
  const [revision, setRevision] = useState(0)
  const request = useRef(0)
  const pendingRefresh = useRef<string | null>(null)
  const { showGitTools } = useSettings()
  const target = forceEnable || showGitTools ? dir : null
  const focused = useWindowFocused()
  const status = target && snapshot?.dir === target && snapshot.status.repo ? snapshot.status : null
  const repoPath = status?.repoPath ?? dir
  const pending = useGitPending(repoPath)
  const isEnabled = () => forceEnable || getSettings().showGitTools

  const readStatus = useCallback((fresh: boolean) => {
    const id = ++request.current
    if (!target) return setSnapshot(null)
    void window.agentswitch.git.status(target, fresh).then((result) => {
      if (id !== request.current) return
      if (result.ok) setSnapshot({ dir: target, status: result })
      else toast({ kind: 'error', title: t(result.code ? errorTitles[result.code] : 'git.failed'), desc: result.error })
    }).catch((error) => {
      if (id === request.current) toast({ kind: 'error', title: t('git.failed'), desc: String(error) })
    })
  }, [target, toast])
  const refresh = useCallback(() => readStatus(false), [readStatus])

  useEffect(() => {
    if (!target) return
    const { watchRepo } = window.agentswitch.git
    // Window teardown can interrupt IPC. The main process also releases the subscription on destruction.
    void watchRepo(target).catch(() => {})
    return () => {
      void watchRepo(null).catch(() => {})
    }
  }, [target])

  const refreshAll = (fresh = false) => {
    pendingRefresh.current = null
    readStatus(fresh)
    refreshFiles()
  }
  const current = useRef({ dir, target, threadId, repoPath, active, refreshAll })
  current.current = { dir, target, threadId, repoPath, active, refreshAll }

  const previousRefreshInputs = useRef({ focused, active, target, agentRunning })
  const wasBlurred = useRef(false)
  // Let the visibility effect below consume the refocus when both changes arrive together.
  useEffect(() => {
    const previous = previousRefreshInputs.current
    previousRefreshInputs.current = { focused, active, target, agentRunning }
    if (previous.focused && !focused) wasBlurred.current = true
    const refocused = focused && wasBlurred.current
    if (refocused) wasBlurred.current = false
    const agentStopped = previous.agentRunning && !agentRunning
    if (!target || (!refocused && !agentStopped)) return
    if (refocused) setRevision((value) => value + 1)
    const willLoadOnActivation = !previous.active || previous.target !== target
    if (!active || (willLoadOnActivation && refocused)) {
      pendingRefresh.current = target
    } else if (refocused) {
      current.current.refreshAll(true)
    } else if (!willLoadOnActivation) {
      refresh()
    }
  }, [focused, active, target, agentRunning, refresh])

  useEffect(() => {
    setPullConflict(null)
    if (pendingRefresh.current !== target) pendingRefresh.current = null
    if (!target) setSnapshot(null)
    if (!target || !active) return
    // A deferred repo event or refocus needs both the status and the working-copy changes.
    if (pendingRefresh.current === target) current.current.refreshAll(true)
    else refresh()
    return () => {
      request.current++
    }
  }, [target, active, refresh])

  // Listen to cross-window `git:repo-changed` broadcasts so actions performed in the standalone
  // Git window immediately refresh the main window's branch badge, uncommitted counts, and file tree.
  useEffect(() => {
    const onRepoChanged = window.agentswitch.git.onRepoChanged
    if (typeof onRepoChanged !== 'function') return
    return onRepoChanged((event) => {
      const ctx = current.current
      if (!ctx.target || !matchesRepoChangedPath(event.repoPath, ctx.target, ctx.repoPath)) return
      markProjectDirty(ctx.target)
      if (ctx.repoPath && pendingByDir.has(ctx.repoPath)) return
      setRevision((value) => value + 1)
      if (ctx.active) {
        ctx.refreshAll()
      } else {
        pendingRefresh.current = ctx.target
      }
    })
  }, [])

  const run: RunGit = async (op, { errorToast = true } = {}) => {
    const context = current.current
    if (!isEnabled() || !dir || !repoPath || dir !== context.dir || threadId !== context.threadId || repoPath !== context.repoPath) {
      const error = t('git.projectChanged')
      if (errorToast) toast({ kind: 'error', title: error })
      return { ok: false, error }
    }
    if (pendingByDir.has(repoPath)) {
      const error = t('git.repoBusy')
      if (errorToast) toast({ kind: 'error', title: error })
      return { ok: false, code: 'busy', error }
    }
    pendingByDir.set(repoPath, op.kind)
    notifyPending()
    try {
      const result = await window.agentswitch.git.mutate(dir, op)
      if (!isEnabled()) return result
      if (result.ok) toast({ kind: 'success', title: resultTitle(op, result) })
      else if (errorToast && result.code === 'pullConflict' && result.conflictFiles?.length && current.current.dir === dir) {
        setPullConflict({ dir, files: result.conflictFiles })
      }
      else if (errorToast) toast({
        kind: 'error',
        title: gitErrorTitle(result),
        desc: gitErrorDetail(result)
      })
      return result
    } catch (error) {
      const detail = String(error)
      if (errorToast && isEnabled()) toast({ kind: 'error', title: t('git.failed'), desc: detail })
      return { ok: false, error: detail }
    } finally {
      pendingByDir.delete(repoPath)
      notifyPending()
      if (current.current.repoPath === repoPath || current.current.dir === dir) {
        const ctx = current.current
        if (ctx.target && ctx.active) ctx.refreshAll()
        else pendingRefresh.current = ctx.target
        setRevision((value) => value + 1)
      }
    }
  }

  return { status, disabled: pending !== null, pending, run, refresh, refreshAll: () => refreshAll(), revision,
    pullConflict: pullConflict?.dir === dir ? pullConflict : null, dismissPullConflict: () => setPullConflict(null) }
}
