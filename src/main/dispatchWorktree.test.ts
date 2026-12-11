import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./legacy', () => ({ LEGACY_PROJECT_DIR: '.agentmux', LEGACY_USER_DATA: '/tmp/agentswitch-nonexistent' }))

import {
  DispatchConcurrencyPool,
  DispatchWorktreeBatch,
  isExternalVolumePath,
  normalizeTaskFiles,
  pathsOverlap
} from './dispatchWorktree'

describe('dispatch path helpers & concurrency pool', () => {
  it('detects external volume paths under /Volumes/ and auto-downgrades write concurrency to 2', () => {
    expect(isExternalVolumePath('/Volumes/PortableSSD/Project')).toBe(true)
    expect(isExternalVolumePath('/Users/dev/Project')).toBe(false)

    const localPool = new DispatchConcurrencyPool({ cwd: '/Users/dev/Project' })
    expect({
      maxWrite: localPool.writeLimit,
      maxRead: localPool.readLimit,
      maxTotal: localPool.totalLimit
    }).toEqual({ maxWrite: 3, maxRead: 4, maxTotal: 4 })

    const externalPool = new DispatchConcurrencyPool({ cwd: '/Volumes/PortableSSD/Project' })
    expect({
      maxWrite: externalPool.writeLimit,
      maxRead: externalPool.readLimit,
      maxTotal: externalPool.totalLimit
    }).toEqual({ maxWrite: 2, maxRead: 4, maxTotal: 4 })
  })

  it('normalizes task file scopes and detects overlapping or global scopes', () => {
    expect(normalizeTaskFiles(['./src/main/', '/abs/skip', '../escape', 'src\\shared\\types.ts'])).toEqual([
      'src/main',
      'abs/skip',
      'src/shared/types.ts'
    ])
    expect(pathsOverlap(['src/main'], ['src/main/orchestrator.ts'])).toBe(true)
    expect(pathsOverlap(['src/main'], ['src/renderer'])).toBe(false)
    expect(pathsOverlap([], ['src/renderer'])).toBe(true)
  })

  it('enforces read/write/total pool limits and serializes overlapping write scopes when enforcePathLock is true', async () => {
    const pool = new DispatchConcurrencyPool({
      cwd: '/Volumes/ExtDrive/Repo'
    })

    const r1 = await pool.acquire('write', { files: ['src/core'], enforcePathLock: true })
    const r2 = await pool.acquire('write', { files: ['src/ui'], enforcePathLock: true })
    expect(pool.stats).toEqual({ activeWrite: 2, activeRead: 0, activeTotal: 2, queued: 0 })

    // w3 has non-overlapping files, but write limit on /Volumes/ is 2 -> must wait
    let w3Acquired = false
    const p3 = pool.acquire('write', { files: ['src/other'], enforcePathLock: true }).then((rel) => {
      w3Acquired = true
      return rel
    })
    await Promise.resolve()
    expect(w3Acquired).toBe(false)

    // rRead is a read task -> can acquire immediately since read limit is 4 and total limit is 4
    const rRead = await pool.acquire('read')
    expect(pool.stats).toEqual({ activeWrite: 2, activeRead: 1, activeTotal: 3, queued: 1 })

    // wOverlap overlaps with w1 ('src/core/index.ts' vs 'src/core') -> must wait even if a write slot frees from w2
    let wOverlapAcquired = false
    const pOverlap = pool.acquire('write', { files: ['src/core/index.ts'], enforcePathLock: true }).then((rel) => {
      wOverlapAcquired = true
      return rel
    })

    // Release w2 -> w3 should acquire, wOverlap still blocked by w1's path lock
    r2()
    const rel3 = await p3
    expect(w3Acquired).toBe(true)
    expect(wOverlapAcquired).toBe(false)

    // Release w3 and w1 -> wOverlap now acquires
    rel3()
    r1()
    const relOverlap = await pOverlap
    expect(wOverlapAcquired).toBe(true)
    relOverlap()
    rRead()
    expect(pool.stats).toEqual({ activeWrite: 0, activeRead: 0, activeTotal: 0, queued: 0 })
  })
})

describe('DispatchWorktreeBatch physical isolation & wave merge gate', () => {
  const dirs: string[] = []
  const makeRepo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentswitch-wt-test-'))
    dirs.push(dir)
    execFileSync('git', ['init'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@agentswitch.local'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 1\n')
    writeFileSync(join(dir, 'src', 'shared.ts'), 'export const shared = "base"\n')
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
    return dir
  }

  afterEach(() => {
    while (dirs.length) {
      const d = dirs.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('captures dirty working tree into a detached baseSha without touching HEAD or user index, merges non-conflicting files, and blocks conflicting files with saved copies', async () => {
    const repo = makeRepo()
    // Make an uncommitted modification before starting the batch
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2 // dirty before batch\n')
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    const runDir = join(repo, '.agentswitch', 'runs', 'turn-1')
    mkdirSync(runDir, { recursive: true })

    const batch = await DispatchWorktreeBatch.create('turn-1', repo)
    expect(batch).not.toBeNull()
    if (!batch) return

    // HEAD in main repo must remain untouched
    const headDuring = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    expect(headDuring).toBe(headBefore)

    const prep1 = await batch.prepareStepWorktree('step-1')
    const prep2 = await batch.prepareStepWorktree('step-2')
    const wt1 = prep1.stepCwd
    const wt2 = prep2.stepCwd
    expect(wt1).toBeTruthy()
    expect(wt2).toBeTruthy()

    // Both worktrees see the dirty pre-batch content of src/a.ts
    expect(readFileSync(join(wt1, 'src', 'a.ts'), 'utf8')).toContain('dirty before batch')
    expect(readFileSync(join(wt2, 'src', 'a.ts'), 'utf8')).toContain('dirty before batch')

    // step-1 modifies src/a.ts and src/shared.ts
    writeFileSync(join(wt1, 'src', 'a.ts'), 'export const a = 10 // from step-1\n')
    writeFileSync(join(wt1, 'src', 'shared.ts'), 'export const shared = "step-1"\n')

    // step-2 modifies src/b.ts and also modifies src/shared.ts (conflict!)
    writeFileSync(join(wt2, 'src', 'b.ts'), 'export const b = 20 // from step-2\n')
    writeFileSync(join(wt2, 'src', 'shared.ts'), 'export const shared = "step-2"\n')

    const changes1 = await batch.collectStepChanges('step-1', 'Claude')
    const changes2 = await batch.collectStepChanges('step-2', 'Codex')

    const { report } = await batch.mergeWave('batch-1', 'parallel', [changes1, changes2], runDir)
    expect(report.isolated).toBe(true)
    expect(report.appliedFiles).toEqual(['src/a.ts', 'src/b.ts'])
    expect(report.conflicts).toHaveLength(1)
    expect(report.conflicts[0]).toMatchObject({
      path: 'src/shared.ts',
      reason: 'overlap',
      accounts: ['Claude', 'Codex']
    })

    // Non-conflicting changes were safely applied to the main workspace
    expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 10 // from step-1\n')
    expect(readFileSync(join(repo, 'src', 'b.ts'), 'utf8')).toBe('export const b = 20 // from step-2\n')
    // Conflicting file in main workspace remains untouched at base state
    expect(readFileSync(join(repo, 'src', 'shared.ts'), 'utf8')).toBe('export const shared = "base"\n')

    // Saved copies and diffs exist in <runDir>/conflicts/<stepId>/
    for (const copy of report.conflicts[0].savedCopies) {
      expect(existsSync(copy.diffPath)).toBe(true)
      expect(copy.copyPath && existsSync(copy.copyPath)).toBe(true)
    }

    await batch.cleanup()
    expect(existsSync(wt1)).toBe(false)
    expect(existsSync(wt2)).toBe(false)
  })

  it('keeps unverified (capped) step changes out of the main workspace and saves diff/copy under conflicts/', async () => {
    const repo = makeRepo()
    const runDir = join(repo, '.agentswitch', 'runs', 'turn-capped')
    mkdirSync(runDir, { recursive: true })
    const batch = await DispatchWorktreeBatch.create('turn-capped', repo)
    expect(batch).not.toBeNull()
    if (!batch) return

    const prep1 = await batch.prepareStepWorktree('step-capped')
    const prep2 = await batch.prepareStepWorktree('step-ok')
    writeFileSync(join(prep1.stepCwd, 'src', 'a.ts'), 'export const a = 999 // partial capped edit\n')
    writeFileSync(join(prep2.stepCwd, 'src', 'b.ts'), 'export const b = 2 // verified edit\n')

    const changes1 = await batch.collectStepChanges('step-capped', 'Claude')
    changes1.unverified = true
    const changes2 = await batch.collectStepChanges('step-ok', 'Codex')

    const { report } = await batch.mergeWave('batch-capped', 'parallel', [changes1, changes2], runDir)
    expect(report.appliedFiles).toEqual(['src/b.ts'])
    expect(report.conflicts).toHaveLength(1)
    expect(report.conflicts[0]).toMatchObject({ path: 'src/a.ts', reason: 'capped', accounts: ['Claude'] })
    expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1\n')
    expect(readFileSync(join(repo, 'src', 'b.ts'), 'utf8')).toBe('export const b = 2 // verified edit\n')
    expect(existsSync(report.conflicts[0].savedCopies[0].diffPath)).toBe(true)
    expect(existsSync(report.conflicts[0].savedCopies[0].copyPath!)).toBe(true)

    await batch.cleanup()
  })
})
