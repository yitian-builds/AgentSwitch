import { describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, Message, StoredThread, Thread } from '@shared/chat'
import type { RoutineExecutionReceipt, RoutineTaskSpec, SentinelProcessEntry } from '@shared/sentinel'
import { ProjectContinuity, type ContinuityDeps, type ContinuityGit } from './projectContinuity'

const project = '/synthetic/project'
const other = '/synthetic/other'
const agent = { profileId: 'claude-example', name: 'Example', kind: 'claude' as const, model: null }

function reply(id: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant', id, turnId: `turn-${id}`, agent, content: 'Done', actualModel: null, dispatchedBy: null, status: 'done',
    activity: [], others: [], thinking: null, usage: null, outputs: [], error: null, notices: [], review: false, retry: 0,
    verdict: null, startedAt: 100, endedAt: 200, ...overrides
  }
}
function chat(id: string, projectDir: string | null, messages: Message[], overrides: Partial<StoredThread> = {}): StoredThread {
  return {
    id, title: `Chat ${id}`, projectDir, workdir: projectDir, participants: [], driver: { profileId: agent.profileId, model: null },
    messages, activeTurn: null, pause: null, createdAt: 1, updatedAt: 1_000, ...overrides
  }
}
const summary = (thread: StoredThread): Thread => ({ ...thread, messages: [], messageCount: thread.messages.length })

function setup(threads: StoredThread[], overrides: Partial<ContinuityDeps> = {}) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  const gitInfo: ContinuityGit = {
    branch: 'main', recentCommits: [{ sha: 'abc1234', subject: 'Add feature', authoredAt: 50 }],
    dirtyFilesCount: 2, dirtySample: [{ path: 'src/a.ts', status: 'M' }, { path: 'notes.md', status: '??' }]
  }
  const deps = {
    summaries: vi.fn(() => threads.map(summary)),
    loadThread: vi.fn(async (id: string) => byId.get(id) ?? null),
    isRunning: vi.fn(() => false),
    git: vi.fn(async (_dir: string): Promise<ContinuityGit | null> => gitInfo),
    processes: vi.fn(async (): Promise<SentinelProcessEntry[]> => []),
    routines: vi.fn((): RoutineTaskSpec[] => []),
    receipts: vi.fn((_id: string): RoutineExecutionReceipt[] => []),
    missingTurns: vi.fn(() => 0),
    exists: vi.fn(() => true),
    now: () => 10_000,
    ...overrides
  }
  return { deps, continuity: new ProjectContinuity(deps) }
}

describe('ProjectContinuity', () => {
  it('joins Git truth with this project\'s chats, outputs, verification and unsynced turns', async () => {
    const failing = chat('a', project, [
      { role: 'user', id: 'u1', turnId: 'turn-1', driver: agent, attachments: [], mentions: [], text: 'Build it', createdAt: 50 },
      reply('r1', {
        outputs: [`${project}/src/a.ts`, `${project}/dist/out.js`, `${other}/stray.txt`], endedAt: 300,
        verification: { stepId: 's', claims: ['tests-passed'], evidence: { commands: [], modifiedFilesCount: 1 }, status: 'unverified', mismatchReasons: ['sentinel.reason.noTest'] }
      })
    ], { updatedAt: 3_000, taskSummary: { text: 'Feature half done', updatedAt: 3_000 } })
    const synced = chat('b', project, [reply('r2', { status: 'error' })], { updatedAt: 2_000 })
    const elsewhere = chat('c', other, [reply('r3')], { updatedAt: 9_000 })
    const { deps, continuity } = setup([failing, synced, elsewhere], {
      missingTurns: vi.fn((id: string) => id === 'a' ? 3 : 0),
      exists: vi.fn((path: string) => !path.endsWith('out.js'))
    })

    const snapshot = await continuity.snapshot(project)

    expect(deps.git).toHaveBeenCalledTimes(1)
    expect(deps.git).toHaveBeenCalledWith(project)
    expect(deps.loadThread).not.toHaveBeenCalledWith('c')
    expect(snapshot.workspaceTruth).toMatchObject({ isGitRepo: true, branch: 'main', dirtyFilesCount: 2 })
    expect(snapshot.agentTruth.activeThreads).toEqual([
      expect.objectContaining({ threadId: 'a', status: 'idle', taskSummary: 'Feature half done', outputFilesCount: 3, missingVaultTurns: 3,
        latestVerification: { status: 'unverified', mismatchReasons: ['sentinel.reason.noTest'] } }),
      expect.objectContaining({ threadId: 'b', status: 'error' })
    ])
    // Outputs outside the project, or deleted since, are not offered.
    expect(snapshot.agentTruth.recentArtifacts.map((entry) => entry.path)).toEqual([`${project}/src/a.ts`])
    expect(continuity.isShownArtifact(project, `${project}/src/a.ts`)).toBe(true)
    expect(continuity.isShownArtifact(project, `${other}/stray.txt`)).toBe(false)
    expect(snapshot.blockers.map((blocker) => blocker.kind)).toEqual(['missing-vault-turns', 'failed-turn', 'unverified-claim'])
    expect(snapshot.suggestedNext).toMatchObject({ threadId: 'a', action: 'resume-thread' })
  })

  it('never lists or suggests a blank new conversation', async () => {
    const blank = chat('blank', project, [], { updatedAt: 9_000 })
    const worked = chat('a', project, [reply('r1')], { updatedAt: 2_000 })
    const { deps, continuity } = setup([blank, worked])
    const snapshot = await continuity.snapshot(project)
    expect(deps.loadThread).not.toHaveBeenCalledWith('blank')
    expect(snapshot.agentTruth.activeThreads.map((thread) => thread.threadId)).toEqual(['a'])
    expect(snapshot.suggestedNext?.threadId).toBe('a')
  })

  it('degrades gracefully for a folder that is not a Git repository', async () => {
    const { continuity } = setup([chat('a', project, [reply('r1')])], { git: vi.fn(async () => null) })
    const snapshot = await continuity.snapshot(project)
    expect(snapshot.workspaceTruth).toEqual({
      isGitRepo: false, branch: null, recentCommits: [], dirtyFilesCount: 0, dirtySample: [], staleWorktreeCount: 0, activeOrOrphanProcesses: []
    })
    expect(snapshot.blockers).toEqual([])
    expect(snapshot.suggestedNext?.threadId).toBe('a')
  })

  it('survives a failing Git or process probe instead of rejecting', async () => {
    const { continuity } = setup([chat('a', project, [reply('r1')])], {
      git: vi.fn(async () => { throw new Error('git missing') }),
      processes: vi.fn(async () => { throw new Error('ps failed') })
    })
    await expect(continuity.snapshot(project)).resolves.toMatchObject({ workspaceTruth: { isGitRepo: false, activeOrOrphanProcesses: [] } })
  })

  it('keeps one computation in flight per project and serves repeats from a short cache', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { deps, continuity } = setup([chat('a', project, [reply('r1')])], {
      git: vi.fn(async () => { await gate; return null })
    })
    const first = continuity.snapshot(project)
    const second = continuity.snapshot(project + '/')
    release()
    expect(await first).toBe(await second)
    expect(deps.git).toHaveBeenCalledTimes(1)
    await continuity.snapshot(project)
    expect(deps.git).toHaveBeenCalledTimes(1)
    await continuity.snapshot(project, true)
    expect(deps.git).toHaveBeenCalledTimes(2)
  })

  it('never touches projects other than the one requested', async () => {
    const { deps, continuity } = setup([chat('a', project, [reply('r1')]), chat('c', other, [reply('r3')])])
    await continuity.snapshot(project)
    expect(vi.mocked(deps.git).mock.calls).toEqual([[project]])
    expect(vi.mocked(deps.loadThread).mock.calls).toEqual([["a"]])
  })

  it('attributes processes, stale worktrees and missed routines to this project only', async () => {
    const orphan: SentinelProcessEntry = { pid: 51, pgid: 51, threadId: 'a', cwd: `${project}/app`, command: 'vite', startedAt: 1, isExternalVolume: false, status: 'orphan' }
    const unrelated: SentinelProcessEntry = { ...orphan, pid: 52, pgid: 52, threadId: 'z', cwd: `${other}` }
    const worktree = { path: '/synthetic/worktrees/gone', branch: 'agentswitch/x', baseRef: 'main', baseCommit: 'abc', state: 'active' as const }
    const routine = (id: string, projectDir: string): RoutineTaskSpec => ({
      id, name: `Routine ${id}`, projectDir, profileId: agent.profileId, prompt: 'check', schedule: { kind: 'daily', timeHHMM: '09:00' }, enabled: true
    })
    const missed = { outcome: 'missed' } as RoutineExecutionReceipt
    const { continuity } = setup([chat('a', project, [reply('r1')], { worktree })], {
      git: vi.fn(async () => null),
      processes: vi.fn(async () => [orphan, unrelated]),
      exists: vi.fn((path: string) => path !== worktree.path),
      routines: vi.fn(() => [routine('r1', project), routine('r2', other), routine('r3', project)]),
      // Newest first: r3 missed long ago but has since succeeded.
      receipts: vi.fn((id: string) => id === 'r3' ? [{ outcome: 'confirmed-success' } as RoutineExecutionReceipt, missed] : [missed])
    })
    const snapshot = await continuity.snapshot(project)
    expect(snapshot.workspaceTruth.activeOrOrphanProcesses.map((entry) => entry.pid)).toEqual([51])
    expect(snapshot.workspaceTruth.staleWorktreeCount).toBe(1)
    expect(snapshot.blockers).toEqual([
      expect.objectContaining({ kind: 'orphan-process', pids: [51] }),
      expect.objectContaining({ kind: 'missed-routine', routineId: 'r1' })
    ])
  })

  it('suggests continuing a compacted chat with a fresh hand-off', async () => {
    const compacted = chat('a', project, [reply('r1'), { role: 'system', id: 'd', turnId: '', kind: 'compact', createdAt: 400 }])
    const { continuity } = setup([compacted], { git: vi.fn(async () => null) })
    const snapshot = await continuity.snapshot(project)
    expect(snapshot.agentTruth.activeThreads[0].compacted).toBe(true)
    expect(snapshot.suggestedNext).toMatchObject({ threadId: 'a', action: 'continue-with-relay' })
  })
})
