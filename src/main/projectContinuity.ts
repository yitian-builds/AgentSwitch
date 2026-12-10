import { relative, resolve, sep } from 'node:path'
import type { Message, StoredThread, Thread } from '@shared/chat'
import {
  CONTINUITY_DIRTY_SAMPLE, CONTINUITY_MAX_ARTIFACTS, CONTINUITY_MAX_THREADS, deriveBlockers, deriveSuggestedNext,
  type ContinuityThread, type ContinuityThreadStatus, type ProjectContinuitySnapshot
} from '@shared/continuity'
import type { RoutineExecutionReceipt, RoutineTaskSpec, SentinelProcessEntry } from '@shared/sentinel'

/** Everything the aggregator reads. Injected so tests can prove what it does and does not touch. */
export interface ContinuityDeps {
  /** In-memory thread summaries (no disk scan). */
  summaries: () => Thread[]
  /** Projected thread body (activity details deferred): cheap, never hydrates blobs. */
  loadThread: (id: string) => Promise<StoredThread | null>
  isRunning: (threadId: string) => boolean
  /** Git snapshot for one folder; null when it is not inside a Git worktree. */
  git: (projectDir: string) => Promise<ContinuityGit | null>
  processes: () => Promise<SentinelProcessEntry[]>
  routines: () => RoutineTaskSpec[]
  /** Newest first, as RoutineScheduler stores them. */
  receipts: (routineId: string) => RoutineExecutionReceipt[]
  missingTurns: (threadId: string) => number
  exists: (path: string) => boolean
  now?: () => number
}

export interface ContinuityGit {
  branch: string | null
  recentCommits: Array<{ sha: string; subject: string; authoredAt: number }>
  dirtyFilesCount: number
  dirtySample: Array<{ path: string; status: string }>
}

const CACHE_MS = 5_000
const samePath = (a: string, b: string) => resolve(a) === resolve(b)
const within = (root: string, path: string) => {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-z]:/i.test(rel))
}

function threadStatus(thread: StoredThread, running: boolean): ContinuityThreadStatus {
  if (running || thread.activeTurn) return 'running'
  if (thread.pause) return 'paused'
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i]
    if (message.role === 'assistant') return message.status === 'error' ? 'error' : 'idle'
  }
  return 'idle'
}

function lastAssistant(messages: readonly Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'assistant') return { message, index: i }
  }
  return null
}

/**
 * Project Continuity: answers "where did I stop, what is blocking, how do I pick it up" for the
 * one project the user is looking at. It only aggregates what other modules already know (Git,
 * Sentinel, Vault, Relay, verification). It never scans projects that are not active, never runs
 * a model, never writes a file, and keeps at most one computation per project in flight.
 */
export class ProjectContinuity {
  private readonly inflight = new Map<string, Promise<ProjectContinuitySnapshot>>()
  private readonly cache = new Map<string, ProjectContinuitySnapshot>()
  /** Artifact paths the latest snapshot showed; reveal is limited to these. */
  private readonly shown = new Map<string, Set<string>>()

  constructor(private readonly deps: ContinuityDeps) {}

  snapshot(projectDir: string, force = false): Promise<ProjectContinuitySnapshot> {
    const key = resolve(projectDir)
    const cached = this.cache.get(key)
    const now = (this.deps.now ?? Date.now)()
    if (!force && cached && now - cached.generatedAt < CACHE_MS) return Promise.resolve(cached)
    const running = this.inflight.get(key)
    if (running) return running
    const job = this.compute(key).then((result) => {
      this.cache.set(key, result)
      // Only the latest project matters; older entries are dropped so memory stays flat.
      for (const old of [...this.cache.keys()]) if (old !== key) this.cache.delete(old)
      return result
    }).finally(() => this.inflight.delete(key))
    this.inflight.set(key, job)
    return job
  }

  /** Whether `path` was listed as an artifact of the latest snapshot for `projectDir`. */
  isShownArtifact(projectDir: string, path: string): boolean {
    return this.shown.get(resolve(projectDir))?.has(path) ?? false
  }

  private async compute(projectDir: string): Promise<ProjectContinuitySnapshot> {
    const now = (this.deps.now ?? Date.now)()
    const summaries = this.deps.summaries()
      .filter((thread) => !thread.preview && thread.projectDir && samePath(thread.projectDir, projectDir))
      // A blank new conversation has nothing to continue; never list or suggest it.
      .filter((thread) => (thread.messageCount ?? thread.messages.length) > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const live = summaries.filter((thread) => !thread.archived)
    const picked = (live.length ? live : summaries).slice(0, CONTINUITY_MAX_THREADS)

    const [git, processes, bodies] = await Promise.all([
      this.deps.git(projectDir).catch(() => null),
      this.deps.processes().catch(() => [] as SentinelProcessEntry[]),
      Promise.all(picked.map((thread) => this.deps.loadThread(thread.id).catch(() => null)))
    ])

    const threads: ContinuityThread[] = []
    const artifacts: ProjectContinuitySnapshot['agentTruth']['recentArtifacts'] = []
    bodies.forEach((body, index) => {
      if (!body || body.messages.length === 0) return
      const summary = picked[index]
      const latest = lastAssistant(body.messages)
      const outputs = new Set<string>()
      let latestRelay: ContinuityThread['latestRelay']
      let latestVerification: ContinuityThread['latestVerification']
      for (let i = body.messages.length - 1; i >= 0; i--) {
        const message = body.messages[i]
        if (!latestRelay && message.role !== 'system' && message.relay) latestRelay = message.relay
        if (message.role !== 'assistant') continue
        if (!latestVerification && message.verification) {
          latestVerification = { status: message.verification.status, mismatchReasons: message.verification.mismatchReasons }
        }
        for (const path of message.outputs) {
          if (outputs.has(path)) continue
          outputs.add(path)
          artifacts.push({ path, threadId: body.id, updatedAt: message.endedAt ?? message.startedAt ?? body.updatedAt })
        }
      }
      const compacted = !!latest && body.messages.slice(latest.index + 1).some((m) => m.role === 'system' && m.kind === 'compact')
      threads.push({
        threadId: body.id,
        title: body.title,
        updatedAt: summary.updatedAt,
        status: threadStatus(body, this.deps.isRunning(body.id)),
        ...(body.taskSummary?.text ? { taskSummary: body.taskSummary.text } : {}),
        ...(latestRelay ? { latestRelay } : {}),
        ...(latestVerification ? { latestVerification } : {}),
        outputFilesCount: outputs.size,
        missingVaultTurns: this.deps.missingTurns(body.id),
        ...(compacted ? { compacted: true } : {})
      })
    })

    // Artifacts that belong to this project and still exist, newest first.
    const recentArtifacts = artifacts
      .filter((entry) => within(projectDir, entry.path) && this.deps.exists(entry.path))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((entry, index, list) => list.findIndex((other) => other.path === entry.path) === index)
      .slice(0, CONTINUITY_MAX_ARTIFACTS)
    this.shown.set(projectDir, new Set(recentArtifacts.map((entry) => entry.path)))

    const projectProcesses = processes.filter((entry) => within(projectDir, entry.cwd) ||
      summaries.some((thread) => thread.id === entry.threadId))
    const staleWorktreeCount = summaries.filter((thread) => thread.worktree?.state === 'active' &&
      (thread.archived || !this.deps.exists(thread.worktree.path))).length

    const missedRoutines = this.deps.routines()
      .filter((routine) => samePath(routine.projectDir, projectDir))
      .flatMap((routine) => this.deps.receipts(routine.id)[0]?.outcome === 'missed' ? [{ routineId: routine.id, name: routine.name }] : [])

    return {
      projectDir,
      generatedAt: now,
      workspaceTruth: {
        isGitRepo: !!git,
        branch: git?.branch ?? null,
        recentCommits: git?.recentCommits ?? [],
        dirtyFilesCount: git?.dirtyFilesCount ?? 0,
        dirtySample: git?.dirtySample.slice(0, CONTINUITY_DIRTY_SAMPLE) ?? [],
        staleWorktreeCount,
        activeOrOrphanProcesses: projectProcesses
      },
      agentTruth: { activeThreads: threads, recentArtifacts },
      blockers: deriveBlockers({
        threads, processes: projectProcesses, missedRoutines, dirtyFilesCount: git?.dirtyFilesCount ?? 0
      }),
      suggestedNext: deriveSuggestedNext(threads)
    }
  }
}
