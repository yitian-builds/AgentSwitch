import { describe, expect, it } from 'vitest'
import { deriveBlockers, deriveSuggestedNext, type ContinuityThread } from './continuity'
import type { SentinelProcessEntry } from './sentinel'

const thread = (id: string, overrides: Partial<ContinuityThread> = {}): ContinuityThread => ({
  threadId: id, title: `Chat ${id}`, updatedAt: 1_000, status: 'idle', outputFilesCount: 0, missingVaultTurns: 0, ...overrides
})
const orphan: SentinelProcessEntry = {
  pid: 4242, pgid: 4242, threadId: 'a', cwd: '/synthetic/project', command: 'node dev-server', startedAt: 1, isExternalVolume: false, status: 'orphan'
}

describe('deriveBlockers', () => {
  it('returns nothing for a quiet project', () => {
    expect(deriveBlockers({ threads: [thread('a')], dirtyFilesCount: 0, processes: [], missedRoutines: [] })).toEqual([])
  })

  it('ranks work-losing problems before advice and keeps at most three', () => {
    const blockers = deriveBlockers({
      threads: [
        thread('a', { status: 'error' }),
        thread('b', { missingVaultTurns: 2 }),
        thread('c', { latestVerification: { status: 'contradicted', mismatchReasons: [] } })
      ],
      dirtyFilesCount: 4,
      processes: [orphan, { ...orphan, pid: 7, status: 'running' }],
      missedRoutines: [{ routineId: 'r1', name: 'Nightly' }]
    })
    expect(blockers.map((blocker) => blocker.kind)).toEqual(['orphan-process', 'missing-vault-turns', 'failed-turn'])
    expect(blockers[0]).toMatchObject({ pids: [4242], label: { key: 'continuity.blocker.orphan', vars: { count: 1 } } })
    expect(blockers[1]).toMatchObject({ threadId: 'b', simpleLabel: { key: 'continuity.simple.missing', vars: { count: 2 } } })
  })

  it('reports unverified claims, missed routines and uncommitted files when nothing more urgent exists', () => {
    const blockers = deriveBlockers({
      threads: [thread('a', { latestVerification: { status: 'unverified', mismatchReasons: [] } }),
        thread('b', { latestVerification: { status: 'verified', mismatchReasons: [] } })],
      dirtyFilesCount: 3, processes: [], missedRoutines: [{ routineId: 'r1', name: 'Nightly' }]
    })
    expect(blockers.map((blocker) => [blocker.kind, blocker.label.key])).toEqual([
      ['unverified-claim', 'continuity.blocker.unverified'],
      ['missed-routine', 'continuity.blocker.missed'],
      ['dirty-uncommitted', 'continuity.blocker.dirty']
    ])
    expect(blockers[1].routineId).toBe('r1')
  })

  it('keeps simple-mode copy free of engineering terms', async () => {
    const { zhCN } = await import('./i18n/zh-CN')
    const { en } = await import('./i18n/en')
    for (const dict of [zhCN, en] as Record<string, string>[]) {
      for (const [key, value] of Object.entries(dict)) {
        if (!key.startsWith('continuity.simple.') && key !== 'continuity.continue') continue
        expect(value).not.toMatch(/token|git|pgid|jsonl|worktree|relay|mcp|commit/i)
      }
    }
  })
})

describe('deriveSuggestedNext', () => {
  it('skips running chats and resumes the most recent idle one', () => {
    expect(deriveSuggestedNext([
      thread('old', { updatedAt: 1 }), thread('busy', { updatedAt: 9, status: 'running' }), thread('new', { updatedAt: 5 })
    ])).toMatchObject({ threadId: 'new', action: 'resume-thread', label: { key: 'continuity.next.resume' } })
  })

  it('continues compacted or failed chats from a fresh hand-off', () => {
    expect(deriveSuggestedNext([thread('a', { compacted: true })])?.action).toBe('continue-with-relay')
    expect(deriveSuggestedNext([thread('a', { status: 'error' })])?.action).toBe('continue-with-relay')
  })

  it('suggests nothing when every chat is running or there are none', () => {
    expect(deriveSuggestedNext([])).toBeUndefined()
    expect(deriveSuggestedNext([thread('a', { status: 'running' })])).toBeUndefined()
  })
})
