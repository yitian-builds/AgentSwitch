import type { ExecutionVerification, SentinelProcessEntry } from './sentinel'
import type { RelayRef } from './relay'
import type { MsgKey, Vars } from './i18n'

/** Translatable copy: the main process never builds UI sentences itself. */
export interface ContinuityCopy { key: MsgKey; vars?: Vars }

export type ContinuityThreadStatus = 'running' | 'paused' | 'error' | 'idle'

export interface ContinuityThread {
  threadId: string
  title: string
  updatedAt: number
  status: ContinuityThreadStatus
  taskSummary?: string
  latestRelay?: RelayRef
  latestVerification?: Pick<ExecutionVerification, 'status' | 'mismatchReasons'>
  outputFilesCount: number
  missingVaultTurns: number
  /** Native sessions were unbound (compacted) after the latest reply: continuing needs a relay. */
  compacted?: boolean
}

export type ContinuityBlockerKind =
  | 'dirty-uncommitted' | 'failed-turn' | 'unverified-claim' | 'orphan-process' | 'missing-vault-turns' | 'missed-routine'

export interface ContinuityBlocker {
  kind: ContinuityBlockerKind
  label: ContinuityCopy
  simpleLabel: ContinuityCopy
  threadId?: string
  /** orphan-process only: the processes the one-click cleanup may target (re-verified by the main process). */
  pids?: number[]
  /** missed-routine only. */
  routineId?: string
}

/** Aggregated per projectDir on demand; nothing here is typed in by the user. */
export interface ProjectContinuitySnapshot {
  projectDir: string
  generatedAt: number
  workspaceTruth: {
    isGitRepo: boolean
    branch: string | null
    recentCommits: Array<{ sha: string; subject: string; authoredAt: number }>
    dirtyFilesCount: number
    dirtySample: Array<{ path: string; status: string }>
    staleWorktreeCount: number
    activeOrOrphanProcesses: SentinelProcessEntry[]
  }
  agentTruth: {
    activeThreads: ContinuityThread[]
    recentArtifacts: Array<{ path: string; threadId: string; updatedAt: number }>
  }
  blockers: ContinuityBlocker[]
  suggestedNext?: {
    threadId: string
    label: ContinuityCopy
    action: 'resume-thread' | 'continue-with-relay'
  }
}

export const CONTINUITY_MAX_THREADS = 5
export const CONTINUITY_MAX_BLOCKERS = 3
export const CONTINUITY_MAX_ARTIFACTS = 8
export const CONTINUITY_DIRTY_SAMPLE = 5

export interface ContinuitySignals {
  threads: readonly ContinuityThread[]
  dirtyFilesCount: number
  processes: readonly SentinelProcessEntry[]
  missedRoutines: ReadonlyArray<{ routineId: string; name: string }>
}

const title = (thread: ContinuityThread) => thread.title.length > 40 ? thread.title.slice(0, 39) + '…' : thread.title

/**
 * Highest-priority blockers first, at most three: things that can lose work or keep burning
 * (orphans, unsynced turns, failures) come before advice (uncommitted files).
 */
export function deriveBlockers(signals: ContinuitySignals): ContinuityBlocker[] {
  const blockers: ContinuityBlocker[] = []
  const orphans = signals.processes.filter((entry) => entry.status === 'orphan')
  if (orphans.length) {
    blockers.push({
      kind: 'orphan-process', pids: orphans.map((entry) => entry.pid),
      label: { key: 'continuity.blocker.orphan', vars: { count: orphans.length } },
      simpleLabel: { key: 'continuity.simple.orphan' }
    })
  }
  for (const thread of signals.threads) {
    if (thread.missingVaultTurns > 0) {
      blockers.push({
        kind: 'missing-vault-turns', threadId: thread.threadId,
        label: { key: 'continuity.blocker.missing', vars: { count: thread.missingVaultTurns, title: title(thread) } },
        simpleLabel: { key: 'continuity.simple.missing', vars: { count: thread.missingVaultTurns } }
      })
    }
  }
  for (const thread of signals.threads) {
    if (thread.status === 'error') {
      blockers.push({
        kind: 'failed-turn', threadId: thread.threadId,
        label: { key: 'continuity.blocker.failed', vars: { title: title(thread) } },
        simpleLabel: { key: 'continuity.simple.failed', vars: { title: title(thread) } }
      })
    }
  }
  for (const thread of signals.threads) {
    const status = thread.latestVerification?.status
    if (status === 'contradicted' || status === 'unverified') {
      blockers.push({
        kind: 'unverified-claim', threadId: thread.threadId,
        label: { key: status === 'contradicted' ? 'continuity.blocker.contradicted' : 'continuity.blocker.unverified', vars: { title: title(thread) } },
        simpleLabel: { key: 'continuity.simple.unverified' }
      })
    }
  }
  for (const routine of signals.missedRoutines) {
    blockers.push({
      kind: 'missed-routine', routineId: routine.routineId,
      label: { key: 'continuity.blocker.missed', vars: { name: routine.name } },
      simpleLabel: { key: 'continuity.simple.missed', vars: { name: routine.name } }
    })
  }
  if (signals.dirtyFilesCount > 0) {
    blockers.push({
      kind: 'dirty-uncommitted',
      label: { key: 'continuity.blocker.dirty', vars: { count: signals.dirtyFilesCount } },
      simpleLabel: { key: 'continuity.simple.dirty', vars: { count: signals.dirtyFilesCount } }
    })
  }
  return blockers.slice(0, CONTINUITY_MAX_BLOCKERS)
}

/**
 * The one thread to pick up: the most recently updated one that is not running. A compacted or
 * failed thread continues from a fresh relay so the next model starts from a clean, structured
 * hand-off instead of a stale or poisoned native session.
 */
export function deriveSuggestedNext(threads: readonly ContinuityThread[]): ProjectContinuitySnapshot['suggestedNext'] {
  const candidate = [...threads].sort((a, b) => b.updatedAt - a.updatedAt).find((thread) => thread.status !== 'running')
  if (!candidate) return undefined
  const relay = !!candidate.compacted || candidate.status === 'error'
  return {
    threadId: candidate.threadId,
    action: relay ? 'continue-with-relay' : 'resume-thread',
    label: { key: relay ? 'continuity.next.relay' : 'continuity.next.resume', vars: { title: title(candidate) } }
  }
}
