import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./legacy', () => ({ LEGACY_PROJECT_DIR: '.agentmux', LEGACY_USER_DATA: '/tmp/agentswitch-nonexistent' }))

import {
  branchNameFor,
  createThreadWorktree,
  discardThreadWorktree,
  pruneOrphanThreadWorktrees,
  mergeThreadWorktree,
  nameThreadWorktreeBranch,
  abortThreadWorktreeMerge,
  readThreadWorktree,
  repoBranches,
  repoKey,
  resolveThreadWorktree,
  restoreThreadWorktree,
  threadWorktreeLost,
  threadWorktreePath,
  threadWorktreeStatus,
  ThreadWorktreeError
} from './threadWorktree'
import { parseThread, parseThreadWorktree } from './chatStore'

const run = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()

process.env.GIT_AUTHOR_NAME = 't'
process.env.GIT_AUTHOR_EMAIL = 't@t'
process.env.GIT_COMMITTER_NAME = 't'
process.env.GIT_COMMITTER_EMAIL = 't@t'

let base: string
let repo: string
let root: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'as-thread-wt-')))
  repo = join(base, 'repo')
  root = join(base, 'worktrees')
  mkdirSync(repo)
  run(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  run(repo, 'add', '.')
  run(repo, 'commit', '-q', '-m', 'init')
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'ok', (e: unknown) => (e instanceof ThreadWorktreeError ? e.code : String(e)))

describe('thread worktree naming', () => {
  it('builds agentswitch/ branch names locally and keys repos by path', () => {
    expect(branchNameFor('Fix login: redirect loop!', 'th_abc123XYZ')).toBe('agentswitch/fix-login-redirect-loop-123xyz')
    expect(branchNameFor('修复登录', 'abc')).toBe('agentswitch/chat-abc')
    expect(branchNameFor(null, '---')).toBe('agentswitch/chat-chat')
    // Only the first few words of a long first message, so the name stays readable.
    expect(branchNameFor('Now append the line from worktree B to notes.txt please', 'ed0001'))
      .toBe('agentswitch/now-append-the-line-ed0001')
    expect(branchNameFor('a'.repeat(80), 'x1')).toBe(`agentswitch/${'a'.repeat(32)}-x1`)
    expect(repoKey('/a/repo')).not.toBe(repoKey('/b/repo'))
    expect(repoKey('/a/repo')).toMatch(/^repo-[0-9a-f]{10}$/)
  })
})

describe('createThreadWorktree', () => {
  it('creates a worktree on a new branch, marks it, and threadCwd resolves to it', async () => {
    const meta = await createThreadWorktree({ root, threadId: 't1', projectDir: repo, title: 'Try it' })
    expect(meta).toMatchObject({ branch: 'agentswitch/try-it-t1', baseRef: 'main', state: 'active' })
    expect(meta.path).toBe(threadWorktreePath(root, repo, 't1'))
    expect(meta.baseCommit).toBe(run(repo, 'rev-parse', 'HEAD'))
    expect(readFileSync(join(meta.path, 'a.txt'), 'utf8')).toBe('one\n')
    expect(run(meta.path, 'branch', '--show-current')).toBe('agentswitch/try-it-t1')
    // The marker is self-ignored, so the new worktree starts clean.
    expect(run(meta.path, 'status', '--porcelain')).toBe('')
    expect(resolveThreadWorktree(root, 't1', repo)).toBe(meta.path)
    // Main working tree untouched.
    expect(run(repo, 'branch', '--show-current')).toBe('main')
  })

  it('keeps the project subfolder when the chat is bound below the repo root', async () => {
    mkdirSync(join(repo, 'pkg'))
    writeFileSync(join(repo, 'pkg', 'b.txt'), 'b\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-q', '-m', 'pkg')
    const meta = await createThreadWorktree({ root, threadId: 't2', projectDir: join(repo, 'pkg') })
    expect(resolveThreadWorktree(root, 't2', join(repo, 'pkg'))).toBe(join(meta.path, 'pkg'))
    // A different project folder for the same chat ID does not pick it up.
    expect(resolveThreadWorktree(root, 't2', repo)).toBeNull()
  })

  it('validates in order: repo, base, branch, existing worktree', async () => {
    const plain = join(base, 'plain')
    mkdirSync(plain)
    expect(await codeOf(createThreadWorktree({ root, threadId: 't', projectDir: plain }))).toBe('not-git-repo')
    expect(await codeOf(createThreadWorktree({ root, threadId: 't', projectDir: repo, baseRef: 'nope' }))).toBe('bad-base-ref')
    expect(await codeOf(createThreadWorktree({ root, threadId: 't', projectDir: repo, baseRef: '--output=/tmp/x' }))).toBe('bad-base-ref')
    expect(await codeOf(createThreadWorktree({ root, threadId: '../x', projectDir: repo }))).toBe('bad-thread')
    // A branch left over from an earlier worktree of the same chat: the new one gets a number.
    run(repo, 'branch', 'agentswitch/chat-t')
    expect(await createThreadWorktree({ root, threadId: 't', projectDir: repo })).toMatchObject({ branch: 'agentswitch/chat-2-t' })
    await createThreadWorktree({ root, threadId: 't3', projectDir: repo })
    run(repo, 'branch', '-m', 'agentswitch/chat-t3', 'agentswitch/renamed')
    expect(await codeOf(createThreadWorktree({ root, threadId: 't3', projectDir: repo }))).toBe('already-exists')
  })

  it('starts from a named base branch', async () => {
    run(repo, 'switch', '-q', '-c', 'feature')
    writeFileSync(join(repo, 'a.txt'), 'feature\n')
    run(repo, 'commit', '-q', '-am', 'feature')
    run(repo, 'switch', '-q', 'main')
    const meta = await createThreadWorktree({ root, threadId: 't4', projectDir: repo, baseRef: 'feature' })
    expect(meta.baseRef).toBe('feature')
    expect(readFileSync(join(meta.path, 'a.txt'), 'utf8')).toBe('feature\n')
  })
})

describe('resolveThreadWorktree', () => {
  it('ignores folders without a valid marker', async () => {
    const path = threadWorktreePath(root, repo, 'fake')
    mkdirSync(join(path, '.git'), { recursive: true })
    expect(resolveThreadWorktree(root, 'fake', repo)).toBeNull()
    mkdirSync(join(path, '.agentswitch'))
    writeFileSync(join(path, '.agentswitch', 'worktree.json'), JSON.stringify({ version: 1, threadId: 'other' }))
    expect(resolveThreadWorktree(root, 'fake', repo)).toBeNull()
    expect(resolveThreadWorktree(root, 'fake', null)).toBeNull()
  })

  it('rejects a tampered marker whose subdir escapes the worktree', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'tm', projectDir: repo })
    const file = join(meta.path, '.agentswitch', 'worktree.json')
    const marker = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...marker, subdir: 'a/../../..' }))
    expect(resolveThreadWorktree(root, 'tm', repo)).toBeNull()
    writeFileSync(file, JSON.stringify({ ...marker, repoRoot: '/', subdir: repo.slice(1) }))
    expect(resolveThreadWorktree(root, 'tm', repo)).toBeNull()
  })
})

describe('threadWorktreeStatus', () => {
  it('counts changed files and commits ahead of / behind the base', async () => {
    const meta = await createThreadWorktree({ root, threadId: 's1', projectDir: repo })
    expect(await threadWorktreeStatus(root, 's1', repo)).toEqual({
      branch: meta.branch, baseRef: 'main', changedFiles: 0, dirty: false, ahead: 0, behind: 0, merging: false, conflicts: []
    })
    writeFileSync(join(meta.path, 'a.txt'), 'two\n')
    run(meta.path, 'commit', '-q', '-am', 'wt change')
    writeFileSync(join(meta.path, 'new.txt'), 'x\n')
    writeFileSync(join(meta.path, 'a.txt'), 'three\n')
    writeFileSync(join(repo, 'main.txt'), 'm\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-q', '-m', 'main moves')
    expect(await threadWorktreeStatus(root, 's1', repo)).toMatchObject({ changedFiles: 2, dirty: true, ahead: 1, behind: 1 })
    expect(await codeOf(threadWorktreeStatus(root, 'missing', repo))).toBe('not-found')
  })
})

describe('discardThreadWorktree', () => {
  it('removes the worktree and keeps the branch by default', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'd1', projectDir: repo })
    writeFileSync(join(meta.path, 'scratch.txt'), 'x\n')
    await discardThreadWorktree(root, 'd1', repo)
    expect(existsSync(meta.path)).toBe(false)
    expect(resolveThreadWorktree(root, 'd1', repo)).toBeNull()
    expect(run(repo, 'branch', '--list', meta.branch)).toContain(meta.branch)
    expect(run(repo, 'worktree', 'list')).not.toContain(meta.path)
  })

  it('deletes the branch when asked', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'd2', projectDir: repo })
    await discardThreadWorktree(root, 'd2', repo, { deleteBranch: true })
    expect(run(repo, 'branch', '--list', meta.branch)).toBe('')
  })

  it('refuses a marked folder that Git does not list as a worktree', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'd3', projectDir: repo })
    // Detach it from git, leaving a plain folder that still carries the marker.
    rmSync(join(meta.path, '.git'))
    run(repo, 'worktree', 'prune')
    writeFileSync(join(meta.path, '.git'), 'gitdir: /nowhere\n')
    expect(await codeOf(discardThreadWorktree(root, 'd3', repo))).toBe('unsafe-path')
    expect(existsSync(join(meta.path, 'a.txt'))).toBe(true)
  })
})

describe('pruneOrphanThreadWorktrees', () => {
  it('removes clean orphans, keeps live, dirty and unmarked folders, and keeps branches', async () => {
    const live = await createThreadWorktree({ root, threadId: 'live', projectDir: repo })
    const orphan = await createThreadWorktree({ root, threadId: 'orphan', projectDir: repo })
    const dirty = await createThreadWorktree({ root, threadId: 'dirty', projectDir: repo })
    writeFileSync(join(dirty.path, 'unsaved.txt'), 'x\n')
    const stranger = join(root, repoKey(repo), 'stranger')
    mkdirSync(stranger)
    writeFileSync(join(stranger, 'keep.txt'), 'x\n')

    const result = await pruneOrphanThreadWorktrees(root, new Set(['live']))
    expect(result.removed).toEqual([orphan.path])
    expect(result.keptDirty).toEqual([dirty.path])
    expect(existsSync(orphan.path)).toBe(false)
    expect(existsSync(live.path)).toBe(true)
    expect(existsSync(join(dirty.path, 'unsaved.txt'))).toBe(true)
    expect(existsSync(join(stranger, 'keep.txt'))).toBe(true)
    expect(run(repo, 'branch', '--list', orphan.branch)).toContain(orphan.branch)
  })

  it('removes the folder of an orphan whose repo is gone, and tolerates a missing root', async () => {
    const orphan = await createThreadWorktree({ root, threadId: 'gone', projectDir: repo })
    rmSync(repo, { recursive: true, force: true })
    const result = await pruneOrphanThreadWorktrees(root, new Set())
    expect(result.removed).toEqual([orphan.path])
    expect(existsSync(orphan.path)).toBe(false)
    expect(await pruneOrphanThreadWorktrees(join(base, 'missing'), new Set())).toEqual({ removed: [], keptDirty: [] })
  })
})

describe('parseThreadWorktree', () => {
  it('keeps valid metadata and drops anything malformed', () => {
    const ok = { path: '/x/wt', branch: 'agentswitch/a-1', baseRef: 'main', baseCommit: 'abc', state: 'active', extra: 1 }
    expect(parseThreadWorktree(ok)).toEqual({ path: '/x/wt', branch: 'agentswitch/a-1', baseRef: 'main', baseCommit: 'abc', state: 'active' })
    expect(parseThreadWorktree({ ...ok, path: 'relative' })).toBeUndefined()
    expect(parseThreadWorktree({ ...ok, branch: 'main' })).toBeUndefined()
    expect(parseThreadWorktree({ ...ok, state: 'weird' })).toBeUndefined()
    expect(parseThreadWorktree('nope')).toBeUndefined()
  })
})

describe('readThreadWorktree / repoBranches', () => {
  it('returns the metadata the renderer stores on the chat', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'r1', projectDir: repo, title: 'Meta' })
    expect(readThreadWorktree(root, 'r1', repo)).toEqual({ cwd: meta.path, meta })
    expect(readThreadWorktree(root, 'r2', repo)).toBeNull()
  })

  it('lists local branches with the current one first and hides agentswitch/ branches', async () => {
    run(repo, 'branch', 'feature')
    await createThreadWorktree({ root, threadId: 'b1', projectDir: repo })
    const result = await repoBranches(repo)
    expect(result?.current).toBe('main')
    expect(result?.branches).toEqual(expect.arrayContaining(['main', 'feature']))
    expect(result?.branches.some((b) => b.startsWith('agentswitch/'))).toBe(false)
    const plain = join(base, 'plain2')
    mkdirSync(plain)
    expect(await repoBranches(plain)).toBeNull()
  })
})

describe('parseThread worktree fields', () => {
  it('keeps a pending worktree request and normalizes its base', () => {
    const base = { id: 'p1', title: 't', projectDir: '/x', workdir: '/x', participants: [], driver: { profileId: null, model: null },
      messages: [], activeTurn: null, pause: null, createdAt: 1, updatedAt: 1 }
    expect(parseThread({ ...base, worktreeRequest: { baseRef: 'main' } }).worktreeRequest).toEqual({ baseRef: 'main' })
    expect(parseThread({ ...base, worktreeRequest: { baseRef: 42 } }).worktreeRequest).toEqual({ baseRef: null })
    expect(parseThread(base).worktreeRequest).toBeUndefined()
  })
})

describe('mergeThreadWorktree', () => {
  const log = (dir: string) => run(dir, 'log', '--format=%s', '-n', '5').split('\n')

  it('squashes committed and uncommitted worktree changes into one commit on the base, then cleans up', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm1', projectDir: repo, title: 'Feature' })
    writeFileSync(join(meta.path, 'a.txt'), 'two\n')
    run(meta.path, 'commit', '-q', '-am', 'agent commit')
    writeFileSync(join(meta.path, 'new.txt'), 'uncommitted\n')
    const result = await mergeThreadWorktree(root, 'm1', repo, { message: 'Add feature' })
    expect(result).toMatchObject({ ok: true })
    expect(log(repo)[0]).toBe('Add feature')
    expect(log(repo)).toHaveLength(2)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
    expect(readFileSync(join(repo, 'new.txt'), 'utf8')).toBe('uncommitted\n')
    expect(existsSync(meta.path)).toBe(false)
    expect(run(repo, 'branch', '--list', meta.branch)).toBe('')
    expect(run(repo, 'status', '--porcelain')).toBe('')
  })

  it('keeps the worktree history with merge mode, even when the base moved on', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm2', projectDir: repo })
    writeFileSync(join(meta.path, 'wt.txt'), 'wt\n')
    run(meta.path, 'add', '.')
    run(meta.path, 'commit', '-q', '-m', 'agent commit')
    writeFileSync(join(repo, 'main.txt'), 'main\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-q', '-m', 'main moves')
    const result = await mergeThreadWorktree(root, 'm2', repo, { mode: 'merge', message: 'Merge chat' })
    expect(result).toMatchObject({ ok: true })
    expect(log(repo)[0]).toBe('Merge chat')
    expect(log(repo)).toContain('agent commit')
    expect(existsSync(join(repo, 'wt.txt')) && existsSync(join(repo, 'main.txt'))).toBe(true)
  })

  it('leaves conflicts in the worktree and the main tree untouched, then merges once resolved', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm3', projectDir: repo })
    writeFileSync(join(meta.path, 'a.txt'), 'worktree\n')
    writeFileSync(join(repo, 'a.txt'), 'main\n')
    run(repo, 'commit', '-q', '-am', 'main edit')
    const mainHead = run(repo, 'rev-parse', 'HEAD')

    expect(await mergeThreadWorktree(root, 'm3', repo)).toEqual({ ok: false, reason: 'conflicts', files: ['a.txt'] })
    expect(run(repo, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(run(repo, 'status', '--porcelain')).toBe('')
    expect(await threadWorktreeStatus(root, 'm3', repo)).toMatchObject({ merging: true, conflicts: ['a.txt'] })
    // Asking again while unresolved reports the same conflicts.
    expect(await mergeThreadWorktree(root, 'm3', repo)).toEqual({ ok: false, reason: 'conflicts', files: ['a.txt'] })

    // The agent resolves and commits.
    writeFileSync(join(meta.path, 'a.txt'), 'resolved\n')
    run(meta.path, 'commit', '-q', '-am', 'resolve')
    expect(await mergeThreadWorktree(root, 'm3', repo, { message: 'Resolved' })).toMatchObject({ ok: true })
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('resolved\n')
  })

  it('can abort a conflicted merge in the worktree', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm4', projectDir: repo })
    writeFileSync(join(meta.path, 'a.txt'), 'worktree\n')
    writeFileSync(join(repo, 'a.txt'), 'main\n')
    run(repo, 'commit', '-q', '-am', 'main edit')
    await mergeThreadWorktree(root, 'm4', repo)
    await abortThreadWorktreeMerge(root, 'm4', repo)
    expect(await threadWorktreeStatus(root, 'm4', repo)).toMatchObject({ merging: false, conflicts: [] })
    expect(readFileSync(join(meta.path, 'a.txt'), 'utf8')).toBe('worktree\n')
  })

  it('refuses when the main tree is dirty, on another branch, or there is nothing to merge', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm5', projectDir: repo })
    expect(await mergeThreadWorktree(root, 'm5', repo)).toEqual({ ok: false, reason: 'nothing-to-merge' })
    writeFileSync(join(meta.path, 'x.txt'), 'x\n')
    writeFileSync(join(repo, 'a.txt'), 'dirty\n')
    expect(await mergeThreadWorktree(root, 'm5', repo)).toEqual({ ok: false, reason: 'main-dirty' })
    run(repo, 'checkout', '-q', '--', 'a.txt')
    run(repo, 'switch', '-q', '-c', 'other')
    expect(await mergeThreadWorktree(root, 'm5', repo)).toEqual({ ok: false, reason: 'base-not-checked-out', base: 'main', current: 'other' })
    expect(existsSync(meta.path)).toBe(true)
  })

  it('saves uncommitted work onto the kept branch when discarding', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'm6', projectDir: repo })
    writeFileSync(join(meta.path, 'keep.txt'), 'x\n')
    mkdirSync(join(meta.path, '.agentswitch', 'outputs', 'turn1'), { recursive: true })
    writeFileSync(join(meta.path, '.agentswitch', 'outputs', 'turn1', 'chart.png'), 'png')
    await discardThreadWorktree(root, 'm6', repo)
    expect(run(repo, 'show', `${meta.branch}:keep.txt`)).toBe('x')
    // Run outputs survive the worktree, in the project's self-ignored folder.
    expect(readFileSync(join(repo, '.agentswitch', 'outputs', 'turn1', 'chart.png'), 'utf8')).toBe('png')
    expect(run(repo, 'status', '--porcelain')).toBe('')
  })
})

describe('merge safety', () => {
  it('does not delete a branch the marker points at when Git says the worktree is on another', async () => {
    run(repo, 'branch', 'agentswitch/precious')
    const meta = await createThreadWorktree({ root, threadId: 'h1', projectDir: repo })
    const file = join(meta.path, '.agentswitch', 'worktree.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), branch: 'agentswitch/precious' }))
    expect(await codeOf(discardThreadWorktree(root, 'h1', repo, { deleteBranch: true }))).toBe('not-found')
    expect(run(repo, 'branch', '--list', 'agentswitch/precious')).toContain('agentswitch/precious')
    // Even a marker that passes the ID check only deletes the branch Git lists for the worktree.
    run(meta.path, 'switch', '-q', '-c', 'agentswitch/decoy-h1')
    const marker = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...marker, branch: meta.branch }))
    await discardThreadWorktree(root, 'h1', repo, { deleteBranch: true })
    expect(run(repo, 'branch', '--list', meta.branch)).toContain(meta.branch)
  })

  it('does not run any hooks while merging agent work', async () => {
    const marker = join(base, 'git-dir-hook-ran')
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    const meta = await createThreadWorktree({ root, threadId: 'h3', projectDir: repo })
    writeFileSync(join(meta.path, 'a.txt'), 'changed\n')
    expect(await mergeThreadWorktree(root, 'h3', repo, { message: 'no hooks' })).toMatchObject({ ok: true })
    expect(existsSync(marker)).toBe(false)
  })

  it('does not run hooks from a tracked hooks folder the agent can edit', async () => {
    mkdirSync(join(repo, '.hooks'))
    run(repo, 'config', 'core.hooksPath', '.hooks')
    const meta = await createThreadWorktree({ root, threadId: 'h2', projectDir: repo })
    const marker = join(base, 'hook-ran')
    mkdirSync(join(meta.path, '.hooks'))
    for (const hook of ['pre-commit', 'post-merge', 'commit-msg']) {
      writeFileSync(join(meta.path, '.hooks', hook), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    }
    writeFileSync(join(meta.path, 'a.txt'), 'changed\n')
    writeFileSync(join(repo, 'b.txt'), 'main\n')
    run(repo, 'add', 'b.txt')
    run(repo, 'commit', '-q', '-m', 'main moves')
    expect(await mergeThreadWorktree(root, 'h2', repo, { message: 'with hooks' })).toMatchObject({ ok: true })
    expect(existsSync(marker)).toBe(false)
  })
})

describe('agent-writable state', () => {
  it('never reads the worktree .git file, so a planted git dir is ignored', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'g1', projectDir: repo })
    const planted = join(base, 'planted')
    mkdirSync(planted)
    writeFileSync(join(meta.path, '.git'), `gitdir: ${planted}\n`)
    expect(await threadWorktreeStatus(root, 'g1', repo)).toMatchObject({ branch: meta.branch, changedFiles: 0 })
    expect(readdirSync(planted)).toEqual([])
  })

  it('refuses a folder git no longer lists as a worktree of the repo', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'g3', projectDir: repo })
    const common = run(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim()
    rmSync(join(common, 'worktrees'), { recursive: true, force: true })
    expect(await codeOf(threadWorktreeStatus(root, 'g3', repo))).toBe('unsafe-path')
    expect(await codeOf(mergeThreadWorktree(root, 'g3', repo))).toBe('unsafe-path')
    expect(await pruneOrphanThreadWorktrees(root, new Set())).toEqual({ removed: [], keptDirty: [] })
    expect(existsSync(meta.path)).toBe(true)
  })

  it('ignores a marker that names a branch belonging to another chat', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'g2', projectDir: repo })
    const file = join(meta.path, '.agentswitch', 'worktree.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), branch: 'agentswitch/other-abcdef' }))
    expect(resolveThreadWorktree(root, 'g2', repo)).toBeNull()
    expect(await codeOf(discardThreadWorktree(root, 'g2', repo, { deleteBranch: true }))).toBe('not-found')
  })
})

describe('restoreThreadWorktree', () => {
  const lose = async (threadId: string) => {
    const meta = await createThreadWorktree({ root, threadId, projectDir: repo, title: 'Work' })
    writeFileSync(join(meta.path, 'b.txt'), 'agent\n')
    run(meta.path, 'add', 'b.txt')
    run(meta.path, 'commit', '-q', '-m', 'agent work')
    rmSync(meta.path, { recursive: true, force: true })
    return meta
  }

  it('reports a lost folder and rebuilds it from the branch with its commits', async () => {
    const meta = await lose('r1')
    expect(resolveThreadWorktree(root, 'r1', repo)).toBeNull()
    expect(await threadWorktreeLost(root, 'r1', repo, meta.branch)).toEqual({ lost: true, branchExists: true })
    const restored = await restoreThreadWorktree({ root, threadId: 'r1', projectDir: repo, branch: meta.branch, baseRef: meta.baseRef, baseCommit: meta.baseCommit })
    expect(restored).toMatchObject({ path: meta.path, branch: meta.branch, baseRef: 'main', baseCommit: meta.baseCommit, state: 'active' })
    expect(resolveThreadWorktree(root, 'r1', repo)).toBe(meta.path)
    expect(readFileSync(join(meta.path, 'b.txt'), 'utf8')).toBe('agent\n')
    expect(run(meta.path, 'status', '--porcelain')).toBe('')
    expect(await threadWorktreeLost(root, 'r1', repo, meta.branch)).toBeNull()
    expect(await threadWorktreeStatus(root, 'r1', repo)).toMatchObject({ ahead: 1, behind: 0 })
    // Restoring a healthy worktree is a no-op.
    expect(await restoreThreadWorktree({ root, threadId: 'r1', projectDir: repo, branch: meta.branch, baseRef: 'main', baseCommit: meta.baseCommit }))
      .toMatchObject({ path: meta.path })
  })

  it('fails without making a branch when the branch is gone too', async () => {
    const meta = await lose('r2')
    run(repo, 'worktree', 'prune')
    run(repo, 'branch', '-D', meta.branch)
    expect(await threadWorktreeLost(root, 'r2', repo, meta.branch)).toEqual({ lost: true, branchExists: false })
    expect(await codeOf(restoreThreadWorktree({ root, threadId: 'r2', projectDir: repo, branch: meta.branch, baseRef: 'main', baseCommit: meta.baseCommit })))
      .toBe('branch-missing')
    expect(run(repo, 'branch', '--list', 'agentswitch/*')).toBe('')
  })

  it("only checks out the chat's own agentswitch/ branch", async () => {
    const meta = await lose('r3')
    for (const branch of ['main', 'agentswitch/other-abcdef', '--force'])
      expect(await codeOf(restoreThreadWorktree({ root, threadId: 'r3', projectDir: repo, branch, baseRef: 'main', baseCommit: meta.baseCommit }))).toBe('bad-thread')
    expect(await threadWorktreeLost(root, 'r3', repo, 'main')).toEqual({ lost: true, branchExists: false })
    expect(existsSync(meta.path)).toBe(false)
  })

  it('refuses when an unusable folder sits at the worktree path', async () => {
    const meta = await lose('r4')
    mkdirSync(meta.path, { recursive: true })
    writeFileSync(join(meta.path, 'keep.txt'), 'x')
    expect(await codeOf(restoreThreadWorktree({ root, threadId: 'r4', projectDir: repo, branch: meta.branch, baseRef: 'main', baseCommit: meta.baseCommit })))
      .toBe('already-exists')
    expect(readFileSync(join(meta.path, 'keep.txt'), 'utf8')).toBe('x')
  })

  it('falls back to the base branch when the recorded base commit is unknown', async () => {
    const meta = await lose('r5')
    const restored = await restoreThreadWorktree({ root, threadId: 'r5', projectDir: repo, branch: meta.branch, baseRef: 'main', baseCommit: 'f'.repeat(40) })
    expect(restored.baseCommit).toBe(run(repo, 'rev-parse', 'main'))
  })
})

describe('nameThreadWorktreeBranch', () => {
  it('renames the branch from the chat title once, and the worktree keeps working', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'n1', projectDir: repo, title: 'please add a notes file to the repo root' })
    expect(meta.branch).toBe('agentswitch/please-add-a-notes-n1')
    writeFileSync(join(meta.path, 'notes.txt'), 'x\n')
    run(meta.path, 'add', '.')
    run(meta.path, 'commit', '-q', '-m', 'notes')

    const named = await nameThreadWorktreeBranch(root, 'n1', repo, 'Add notes file')
    expect(named).toMatchObject({ branch: 'agentswitch/add-notes-file-n1', named: true, path: meta.path })
    expect(run(repo, 'branch', '--list', 'agentswitch/*')).toContain('agentswitch/add-notes-file-n1')
    expect(run(repo, 'branch', '--list', 'agentswitch/please-add-a-notes-n1')).toBe('')
    expect(run(meta.path, 'symbolic-ref', '--short', 'HEAD')).toBe('agentswitch/add-notes-file-n1')
    expect(readThreadWorktree(root, 'n1', repo)?.meta).toMatchObject({ branch: 'agentswitch/add-notes-file-n1', named: true })
    expect((await threadWorktreeStatus(root, 'n1', repo)).ahead).toBe(1)

    // Never renamed again, even with another title.
    expect((await nameThreadWorktreeBranch(root, 'n1', repo, 'Something else')).branch).toBe('agentswitch/add-notes-file-n1')
    // Merging still finds the renamed branch and cleans it up.
    expect((await mergeThreadWorktree(root, 'n1', repo, { message: 'notes' })).ok).toBe(true)
    expect(run(repo, 'branch', '--list', 'agentswitch/*')).toBe('')
  })

  it('keeps the name (but marks it final) when the title has nothing usable for a branch', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'n2', projectDir: repo, title: 'fix it' })
    const named = await nameThreadWorktreeBranch(root, 'n2', repo, '修复登录问题')
    expect(named).toMatchObject({ branch: meta.branch, named: true })
  })

  it('numbers past a branch that already has the title name', async () => {
    run(repo, 'branch', 'agentswitch/add-notes-n3')
    await createThreadWorktree({ root, threadId: 'n3', projectDir: repo, title: 'x' })
    expect((await nameThreadWorktreeBranch(root, 'n3', repo, 'Add notes')).branch).toBe('agentswitch/add-notes-2-n3')
  })

  it('marks a rebuilt worktree as already named', async () => {
    const meta = await createThreadWorktree({ root, threadId: 'n4', projectDir: repo, title: 'x' })
    rmSync(meta.path, { recursive: true, force: true })
    const restored = await restoreThreadWorktree({ root, threadId: 'n4', projectDir: repo, branch: meta.branch, baseRef: meta.baseRef, baseCommit: meta.baseCommit })
    expect(restored.named).toBe(true)
    expect((await nameThreadWorktreeBranch(root, 'n4', repo, 'Other title')).branch).toBe(meta.branch)
  })
})
