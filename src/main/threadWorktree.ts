import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import type { RepoBranches, ThreadWorktree, ThreadWorktreeLost, ThreadWorktreeMergeMode, ThreadWorktreeMergeResult, ThreadWorktreeStatus } from '@shared/types'
export type { RepoBranches, ThreadWorktreeLost, ThreadWorktreeStatus } from '@shared/types'
import { git, gitWorktree, parseStatus } from './gitOps'

/**
 * One git worktree per chat (design: docs/design/2026-12-08-thread-worktree.md).
 *
 * Layout: `<root>/<repo>-<hash>/<threadId>/`, where `<root>` is `<userData>/worktrees` and
 * `<repo>-<hash>` is derived from the chat's project folder. The path is always recomputed
 * from the thread ID and project folder, never taken from a caller, and only directories that
 * carry our marker (`.agentswitch/worktree.json`) are ever used or removed.
 */

export const BRANCH_PREFIX = 'agentswitch/'

/** Git with config that would run commands (fsmonitor) switched off: worktrees hold agent-written files. */
const sgit = (cwd: string, args: string[], network = false, timeout?: number): Promise<string> =>
  git(cwd, ['-c', 'core.fsmonitor=false', ...args], network, timeout)
const MARKER_DIR = '.agentswitch'
const MARKER_FILE = 'worktree.json'
const MARKER_VERSION = 1

export type ThreadWorktreeErrorCode =
  | 'bad-thread'
  | 'not-git-repo'
  | 'bad-base-ref'
  | 'branch-exists'
  | 'already-exists'
  | 'not-found'
  | 'unsafe-path'
  | 'branch-missing'

export class ThreadWorktreeError extends Error {
  constructor(readonly code: ThreadWorktreeErrorCode, message: string) {
    super(message)
  }
}

interface Marker {
  version: number
  threadId: string
  /** Canonical project folder the chat belongs to. */
  projectDir: string
  /** Canonical top level of the main working tree. */
  repoRoot: string
  /** Project folder relative to the repo root ('' when it is the root). */
  subdir: string
  branch: string
  baseRef: string
  baseCommit: string
  createdAt: number
  /** The branch got its final name (from the chat title, or kept as is); never renamed again. */
  named?: boolean
}

const validThreadId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,128}$/.test(id)

function canonical(dir: string): string | null {
  try {
    const real = realpathSync(dir)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

/** `<repo>-<hash>` folder name for a project; the hash keeps same-named repos apart. */
export function repoKey(projectDir: string): string {
  const name = basename(projectDir).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 40) || 'repo'
  return `${name}-${createHash('sha256').update(projectDir).digest('hex').slice(0, 10)}`
}

export function threadWorktreePath(root: string, projectDir: string, threadId: string): string {
  return join(root, repoKey(projectDir), threadId)
}

/** `agentswitch/<slug>-<id>`: built locally from the title, no model call. */
const branchSuffix = (threadId: string): string => threadId.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toLowerCase() || 'chat'

/** ASCII slug of the first `maxWords` words, at most 32 characters ('' when nothing usable is left). */
function slugOf(text: string | null | undefined, maxWords: number): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, maxWords)
    .join('-')
    .slice(0, 32)
    .replace(/-+$/, '')
}

/**
 * `n` > 1 numbers a name whose plain form is taken (e.g. a kept branch from an earlier worktree).
 * Made from the first message at creation (short: its first few words), and renamed from the chat
 * title once the first turn has one (see `nameThreadWorktreeBranch`).
 */
export function branchNameFor(title: string | null | undefined, threadId: string, n = 1, maxWords = 4): string {
  return `${BRANCH_PREFIX}${slugOf(title, maxWords) || 'chat'}${n > 1 ? `-${n}` : ''}-${branchSuffix(threadId)}`
}

function parseMarker(text: string): Marker | null {
  try {
    const m = JSON.parse(text) as Partial<Marker>
    if (m.version !== MARKER_VERSION || !validThreadId(m.threadId)) return null
    for (const key of ['projectDir', 'repoRoot', 'branch', 'baseRef', 'baseCommit'] as const)
      if (typeof m[key] !== 'string' || !m[key]) return null
    if (typeof m.subdir !== 'string' || m.subdir.startsWith('..') || isAbsolute(m.subdir)) return null
    if (!m.branch!.startsWith(BRANCH_PREFIX)) return null
    if (m.named !== undefined && typeof m.named !== 'boolean') return null
    return m as Marker
  } catch {
    return null
  }
}

const markerPath = (worktree: string): string => join(worktree, MARKER_DIR, MARKER_FILE)

function readMarkerSync(worktree: string): Marker | null {
  try {
    return parseMarker(readFileSync(markerPath(worktree), 'utf8'))
  } catch {
    return null
  }
}

async function readMarker(worktree: string): Promise<Marker | null> {
  return parseMarker(await readFile(markerPath(worktree), 'utf8').catch(() => ''))
}

function toMeta(path: string, marker: Marker): ThreadWorktree {
  return { path, branch: marker.branch, baseRef: marker.baseRef, baseCommit: marker.baseCommit, state: 'active', ...(marker.named && { named: true }) }
}

/**
 * Working folder and metadata for a chat that runs in its own worktree, or null.
 * Synchronous so `threadCwd()` can use it; only trusts our own marker.
 */
export function readThreadWorktree(root: string, threadId: string, projectDir: string | null): { cwd: string; meta: ThreadWorktree } | null {
  if (!validThreadId(threadId) || !projectDir || !isAbsolute(projectDir)) return null
  const project = canonical(projectDir)
  if (!project) return null
  const path = threadWorktreePath(root, project, threadId)
  if (!existsSync(join(path, '.git'))) return null
  const marker = readMarkerSync(path)
  if (!marker || marker.threadId !== threadId || marker.projectDir !== project || !consistent(marker)) return null
  // Agents can write inside the worktree (and so to the marker): re-derive the folder and keep it inside.
  const cwd = marker.subdir ? join(path, marker.subdir) : path
  const real = canonical(cwd)
  const realPath = canonical(path)
  return real && realPath && (real === realPath || isInside(realPath, real)) ? { cwd, meta: toMeta(path, marker) } : null
}

export function resolveThreadWorktree(root: string, threadId: string, projectDir: string | null): string | null {
  return readThreadWorktree(root, threadId, projectDir)?.cwd ?? null
}


/** Local branches to offer as a worktree base, or null when the folder is not a Git repo. */
export async function repoBranches(projectDir: string): Promise<RepoBranches | null> {
  const repo = await gitWorktree(projectDir)
  if (!repo) return null
  const current = await sgit(repo.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((out) => out.trim() || null, () => null)
  const list = await sgit(repo.root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', '--count=200', 'refs/heads'])
    .catch(() => '')
  const branches = list.split('\n').map((b) => b.trim()).filter((b) => b && !b.startsWith(BRANCH_PREFIX))
  return { current, branches: current && !branches.includes(current) ? [current, ...branches] : branches }
}

type GitRun = (args: string[], timeout?: number) => Promise<string>

const mainGit = (dir: string): GitRun => (args, timeout) => sgit(dir, args, false, timeout)

/**
 * The worktree's own `.git` file is agent-writable (it could point at a planted git dir with its own
 * config). Find its admin folder from the repo's side instead (`<common>/worktrees/<name>/gitdir`),
 * and pass it explicitly to every command so that file is never read.
 */
async function worktreeAdminDir(path: string, repoRoot: string): Promise<string | null> {
  const common = (await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '')).trim()
  if (!common) return null
  const admins = join(common, 'worktrees')
  const want = canonical(path) ?? path
  for (const entry of await readdir(admins, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue
    const gitdir = (await readFile(join(admins, entry.name, 'gitdir'), 'utf8').catch(() => '')).replace(/\r?\n$/, '')
    if (!gitdir || basename(gitdir) !== '.git') continue
    const dir = gitdir.slice(0, -'/.git'.length)
    if ((canonical(dir) ?? dir) === want) return join(admins, entry.name)
  }
  return null
}

async function worktreeGit(path: string, repoRoot: string): Promise<GitRun | null> {
  const admin = await worktreeAdminDir(path, repoRoot)
  return admin ? (args, timeout) => sgit(path, [`--git-dir=${admin}`, `--work-tree=${path}`, ...args], false, timeout) : null
}

/** The marker's subdir must be exactly the project's position inside its repo. */
function consistent(marker: Marker): boolean {
  if (marker.projectDir !== marker.repoRoot && !isInside(marker.repoRoot, marker.projectDir)) return false
  // Branch names end in the chat's own ID: an edited marker can't point at another chat's branch.
  if (!marker.branch.endsWith(`-${branchSuffix(marker.threadId)}`)) return false
  return marker.subdir === relative(marker.repoRoot, marker.projectDir)
}

export interface CreateThreadWorktreeOptions {
  root: string
  threadId: string
  projectDir: string
  title?: string | null
  /** Branch, tag or commit to start from; defaults to the current HEAD. */
  baseRef?: string | null
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  return sgit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false)
}

/** Checks in a fixed order (repo → base → branch → path), then `git worktree add`. */
export async function createThreadWorktree(options: CreateThreadWorktreeOptions): Promise<ThreadWorktree> {
  const { root, threadId } = options
  if (!validThreadId(threadId)) throw new ThreadWorktreeError('bad-thread', 'Invalid chat ID')
  const repo = await gitWorktree(options.projectDir)
  if (!repo) throw new ThreadWorktreeError('not-git-repo', 'The project folder is not a Git repository')
  const project = repo.dir

  const baseRef = options.baseRef?.trim() || 'HEAD'
  if (baseRef.startsWith('-') || baseRef.includes('\0'))
    throw new ThreadWorktreeError('bad-base-ref', `Invalid base: ${baseRef}`)
  const baseCommit = await sgit(repo.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`])
    .then((out) => out.trim(), () => '')
  if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) throw new ThreadWorktreeError('bad-base-ref', `Base not found: ${baseRef}`)
  // Record a branch name rather than "HEAD" so later status/merge compare against something stable.
  const recordedBase = baseRef === 'HEAD'
    ? await sgit(repo.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((out) => out.trim(), () => baseCommit)
    : baseRef

  // A chat that moved into a worktree before may still have its earlier (kept) branch: number past it.
  let branch = branchNameFor(options.title, threadId)
  for (let n = 2; n <= 20 && await branchExists(repo.root, branch); n++) branch = branchNameFor(options.title, threadId, n)
  if (await sgit(repo.root, ['check-ref-format', '--branch', branch]).then(() => false, () => true))
    throw new ThreadWorktreeError('bad-thread', `Invalid branch name: ${branch}`)
  if (await branchExists(repo.root, branch)) throw new ThreadWorktreeError('branch-exists', `Branch already exists: ${branch}`)

  const path = threadWorktreePath(root, project, threadId)
  if (existsSync(path)) throw new ThreadWorktreeError('already-exists', 'This chat already has a worktree')
  // Creating the parent first surfaces the macOS folder-access prompt (external volumes)
  // before git runs, instead of failing halfway through `worktree add`.
  await mkdir(join(root, repoKey(project)), { recursive: true })

  await sgit(repo.root, ['worktree', 'add', '-b', branch, '--', path, baseCommit], false, 120_000)
  const marker: Marker = {
    version: MARKER_VERSION,
    threadId,
    projectDir: project,
    repoRoot: repo.root,
    subdir: relative(repo.root, project),
    branch,
    baseRef: recordedBase,
    baseCommit,
    createdAt: Date.now()
  }
  await writeMarker(path, marker, async () => {
    await sgit(repo.root, ['worktree', 'remove', '--force', '--', path]).catch(() => {})
    await sgit(repo.root, ['branch', '-D', '--', branch]).catch(() => {})
  })
  return toMeta(path, marker)
}

async function writeMarker(path: string, marker: Marker, rollback: () => Promise<void>): Promise<void> {
  try {
    await mkdir(join(path, MARKER_DIR), { recursive: true })
    // Same self-ignoring folder the orchestrator uses for run artefacts.
    await writeFile(join(path, MARKER_DIR, '.gitignore'), '*\n')
    await writeFile(markerPath(path), JSON.stringify(marker, null, 2))
  } catch (error) {
    await rollback()
    throw error
  }
}

/** Branches this chat may own: `agentswitch/…-<id suffix>`, valid for git. */
async function ownBranch(repoRoot: string, threadId: string, branch: unknown): Promise<string | null> {
  if (typeof branch !== 'string' || !branch.startsWith(BRANCH_PREFIX) || !branch.endsWith(`-${branchSuffix(threadId)}`)) return null
  if (branch.length > 200 || branch.includes('\0')) return null
  return sgit(repoRoot, ['check-ref-format', '--branch', branch]).then(() => branch, () => null)
}

export interface RestoreThreadWorktreeOptions {
  root: string
  threadId: string
  projectDir: string
  /** What the chat recorded when the worktree was made (renderer data: re-checked here). */
  branch: string
  baseRef: string
  baseCommit: string
}

/**
 * Recreates a chat's worktree folder from its branch after the folder was deleted outside the app.
 * Never makes a new branch: when the branch is gone too, it fails with `branch-missing`.
 */
export async function restoreThreadWorktree(options: RestoreThreadWorktreeOptions): Promise<ThreadWorktree> {
  const { root, threadId } = options
  if (!validThreadId(threadId)) throw new ThreadWorktreeError('bad-thread', 'Invalid chat ID')
  const repo = await gitWorktree(options.projectDir)
  if (!repo) throw new ThreadWorktreeError('not-git-repo', 'The project folder is not a Git repository')
  const project = repo.dir
  const path = threadWorktreePath(root, project, threadId)
  const existing = readThreadWorktree(root, threadId, project)
  if (existing) return existing.meta
  if (existsSync(path)) throw new ThreadWorktreeError('already-exists', 'The worktree folder exists but is not usable')

  const branch = await ownBranch(repo.root, threadId, options.branch)
  if (!branch) throw new ThreadWorktreeError('bad-thread', 'Invalid branch name')
  if (!(await branchExists(repo.root, branch))) throw new ThreadWorktreeError('branch-missing', `Branch not found: ${branch}`)

  const resolve = (ref: string): Promise<string> =>
    sgit(repo.root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).then((out) => out.trim(), () => '')
  const baseRef = typeof options.baseRef === 'string' && options.baseRef && !options.baseRef.startsWith('-') && !options.baseRef.includes('\0')
    ? options.baseRef.slice(0, 250) : null
  const recorded = typeof options.baseCommit === 'string' && /^[0-9a-f]{40,64}$/.test(options.baseCommit) ? await resolve(options.baseCommit) : ''
  const baseCommit = recorded || (baseRef ? await resolve(baseRef) : '') || await resolve(`refs/heads/${branch}`)
  if (!baseCommit) throw new ThreadWorktreeError('bad-base-ref', 'Base not found')

  // The deleted folder is still registered; drop stale entries so the branch can be checked out again.
  await sgit(repo.root, ['worktree', 'prune'])
  await mkdir(join(root, repoKey(project)), { recursive: true })
  await sgit(repo.root, ['worktree', 'add', '--', path, branch], false, 120_000)
  const marker: Marker = {
    version: MARKER_VERSION,
    threadId,
    projectDir: project,
    repoRoot: repo.root,
    subdir: relative(repo.root, project),
    branch,
    baseRef: baseRef ?? baseCommit,
    baseCommit,
    createdAt: Date.now(),
    // A rebuilt worktree keeps the branch the chat already knows.
    named: true
  }
  await writeMarker(path, marker, () => sgit(repo.root, ['worktree', 'remove', '--force', '--', path]).then(() => {}, () => {}))
  return toMeta(path, marker)
}

/** Lost-folder state for a chat that recorded an active worktree; null when the worktree is still usable. */
export async function threadWorktreeLost(root: string, threadId: string, projectDir: string, branch: unknown): Promise<ThreadWorktreeLost | null> {
  if (!validThreadId(threadId) || !isAbsolute(projectDir)) return null
  if (readThreadWorktree(root, threadId, projectDir)) return null
  const repo = await gitWorktree(projectDir)
  const own = repo ? await ownBranch(repo.root, threadId, branch) : null
  return { lost: true, branchExists: !!repo && !!own && await branchExists(repo.root, own) }
}


async function locate(root: string, threadId: string, projectDir: string): Promise<{ path: string; marker: Marker; wt: GitRun }> {
  if (!validThreadId(threadId) || !isAbsolute(projectDir)) throw new ThreadWorktreeError('bad-thread', 'Invalid chat')
  const project = canonical(projectDir)
  if (!project) throw new ThreadWorktreeError('not-found', 'Project folder not found')
  const path = threadWorktreePath(root, project, threadId)
  const marker = await readMarker(path)
  if (!marker || marker.threadId !== threadId || marker.projectDir !== project || !consistent(marker))
    throw new ThreadWorktreeError('not-found', 'This chat has no worktree')
  // Don't take the repo from the (agent-writable) marker when Git can tell us.
  const repo = await gitWorktree(project)
  if (repo && repo.root !== marker.repoRoot) throw new ThreadWorktreeError('unsafe-path', 'Worktree marker does not match the repository')
  const wt = repo ? await worktreeGit(path, marker.repoRoot) : null
  if (repo && !wt) throw new ThreadWorktreeError('unsafe-path', 'Git does not list this folder as a worktree of the repository')
  // Repo gone: nothing to run git against (removal falls back to deleting the folder).
  return { path, marker, wt: wt ?? (() => Promise.reject(new Error('Repository not found'))) }
}

/**
 * Gives the branch its final name from the chat title, once: `agentswitch/<first words of title>-<id>`.
 * Skipped (but still marked named) when the title has nothing usable for a branch name, the name
 * wouldn't change, or Git no longer has the recorded branch checked out in this worktree.
 */
export async function nameThreadWorktreeBranch(root: string, threadId: string, projectDir: string, title: string): Promise<ThreadWorktree> {
  const { path, marker } = await locate(root, threadId, projectDir)
  if (marker.named) return toMeta(path, marker)
  const repo = marker.repoRoot
  let branch = marker.branch
  if (slugOf(title, 5) && await checkedOutBranch(repo, path) === marker.branch) {
    let next = branchNameFor(title, threadId, 1, 5)
    for (let n = 2; n <= 20 && next !== marker.branch && await branchExists(repo, next); n++) next = branchNameFor(title, threadId, n, 5)
    if (next !== marker.branch && await ownBranch(repo, threadId, next) && !(await branchExists(repo, next))) {
      await sgit(repo, ['branch', '-m', marker.branch, next])
      branch = next
    }
  }
  const named: Marker = { ...marker, branch, named: true }
  await writeFile(markerPath(path), JSON.stringify(named, null, 2))
  return toMeta(path, named)
}

export async function threadWorktreeStatus(root: string, threadId: string, projectDir: string): Promise<ThreadWorktreeStatus> {
  const { marker, wt } = await locate(root, threadId, projectDir)
  const status = await wt(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const changedFiles = parseStatus(status).length
  // Compare against the base as it is now; fall back to the commit it started from.
  const base = await wt(['rev-parse', '--verify', '--quiet', '--end-of-options', `${marker.baseRef}^{commit}`])
    .then((out) => out.trim(), () => marker.baseCommit)
  const counts = await wt(['rev-list', '--left-right', '--count', `${base}...HEAD`]).catch(() => '0\t0')
  const [behind, ahead] = counts.trim().split(/\s+/).map((n) => Number.parseInt(n, 10) || 0)
  return {
    branch: marker.branch, baseRef: marker.baseRef, changedFiles, dirty: changedFiles > 0, ahead: ahead ?? 0, behind: behind ?? 0,
    merging: await isMerging(wt), conflicts: await conflictedFiles(wt)
  }
}

async function rebasing(run: GitRun): Promise<boolean> {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const p = (await run(['rev-parse', '--path-format=absolute', '--git-path', name]).catch(() => '')).trim()
    if (p && existsSync(p)) return true
  }
  return false
}

const isMerging = (run: GitRun): Promise<boolean> =>
  run(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then((out) => !!out.trim(), () => false)

async function conflictedFiles(run: GitRun): Promise<string[]> {
  const out = await run(['diff', '--name-only', '-z', '--diff-filter=U']).catch(() => '')
  return out.split('\0').filter(Boolean)
}

/** PRs use the same validated admin dir and hook-free commit as worktree merges. */
export async function threadWorktreeForPullRequest(root: string, threadId: string, projectDir: string) {
  const { path, marker, wt } = await locate(root, threadId, projectDir)
  await assertRemovable(root, path, marker)
  if (await checkedOutBranch(marker.repoRoot, path) !== marker.branch ||
      !await ownBranch(marker.repoRoot, threadId, marker.branch)) {
    throw new ThreadWorktreeError('unsafe-path', 'Worktree branch changed')
  }
  return {
    path, cwd: join(path, marker.subdir), repo: marker.repoRoot, branch: marker.branch, baseRef: marker.baseRef, run: wt,
    commit: (message: string) => commitPending(wt, message)
  }
}

/**
 * Every commit or merge here carries content from the agent's branch, and hooks can reach code it
 * controls (tracked hook folders, or installed hooks that read tracked config such as lefthook.yml or
 * package.json). So AgentSwitch's own merges never run hooks.
 */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']

const SAVE_MESSAGE = 'AgentSwitch: save chat changes'

/** Commits whatever the agent left uncommitted in the worktree (the marker folder ignores itself). */
async function commitPending(wt: GitRun, message = SAVE_MESSAGE): Promise<boolean> {
  const status = await wt(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (!parseStatus(status).length) return false
  await wt(['add', '-A', '--', '.'])
  await wt([...NO_HOOKS, 'commit', '--no-verify', '-q', '-m', message], 120_000)
  return true
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 2000)

export interface MergeThreadWorktreeOptions {
  mode?: ThreadWorktreeMergeMode
  /** Commit message in the main working tree; defaults to the branch name. */
  message?: string | null
}

/**
 * Brings the chat's work back into the base branch, in two steps so the main working tree never
 * ends up half-merged:
 *  1. In the worktree: commit pending changes and merge the base in. Conflicts stay there for the agent.
 *  2. In the main working tree (on the base branch, clean): squash or --no-ff merge, then commit.
 * On success the worktree is removed and its branch deleted (the work now lives on the base).
 */
export async function mergeThreadWorktree(
  root: string, threadId: string, projectDir: string, options: MergeThreadWorktreeOptions = {}
): Promise<ThreadWorktreeMergeResult> {
  const { path, marker, wt } = await locate(root, threadId, projectDir)
  const main = marker.repoRoot
  const mg = mainGit(main)
  const mode = options.mode === 'merge' ? 'merge' : 'squash'
  const message = options.message?.trim().slice(0, 5000) || marker.branch

  if (await isMerging(wt)) {
    const files = await conflictedFiles(wt)
    if (files.length) return { ok: false, reason: 'conflicts', files }
    return { ok: false, reason: 'worktree-busy' }
  }
  // The base must be a branch that is checked out in the main working tree.
  const isBranch = await sgit(main, ['show-ref', '--verify', '--quiet', `refs/heads/${marker.baseRef}`]).then(() => true, () => false)
  if (!isBranch) return { ok: false, reason: 'base-not-branch' }
  const current = await sgit(main, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((out) => out.trim() || null, () => null)
  if (current !== marker.baseRef) return { ok: false, reason: 'base-not-checked-out', base: marker.baseRef, current }
  if (await isMerging(mg) || await rebasing(mg)) return { ok: false, reason: 'main-busy' }
  const mainDirty = await sgit(main, ['status', '--porcelain=v1', '--untracked-files=no']).then((out) => out.trim() !== '')
  if (mainDirty) return { ok: false, reason: 'main-dirty' }

  try {
    await commitPending(wt)
    const baseCommit = (await sgit(main, ['rev-parse', 'HEAD'])).trim()
    const ahead = Number.parseInt((await wt(['rev-list', '--count', `${baseCommit}..HEAD`])).trim(), 10) || 0
    if (!ahead) return { ok: false, reason: 'nothing-to-merge' }

    // Step 1: make the worktree branch contain the base, resolving conflicts there.
    const behind = Number.parseInt((await wt(['rev-list', '--count', `HEAD..${baseCommit}`])).trim(), 10) || 0
    if (behind) {
      try {
        await wt([...NO_HOOKS, 'merge', '--no-ff', '--no-edit', '--no-verify', baseCommit], 120_000)
      } catch (error) {
        const files = await conflictedFiles(wt)
        if (files.length) return { ok: false, reason: 'conflicts', files }
        await wt(['merge', '--abort']).catch(() => {})
        throw error
      }
    }

    // Step 2: the branch now contains the base, so this cannot conflict.
    const head = (await wt(['rev-parse', 'HEAD'])).trim()
    try {
      if (mode === 'squash') {
        await sgit(main, [...NO_HOOKS, 'merge', '--squash', head], false, 120_000)
        await sgit(main, [...NO_HOOKS, 'commit', '--no-verify', '-q', '-m', message], false, 120_000)
      } else {
        await sgit(main, [...NO_HOOKS, 'merge', '--no-ff', '--no-verify', '-m', message, head], false, 120_000)
      }
    } catch (error) {
      // Undo only what this merge staged; the main tree was clean before it started.
      await sgit(main, ['merge', '--abort']).catch(() => sgit(main, ['reset', '--merge']).catch(() => {}))
      return { ok: false, reason: 'failed', message: errorText(error) }
    }
    const commit = (await sgit(main, ['rev-parse', 'HEAD'])).trim()
    await carryOverArtifacts(path, marker).catch(() => {})
    await removeWorktree(root, path, marker, true)
    return { ok: true, commit }
  } catch (error) {
    return { ok: false, reason: 'failed', message: errorText(error) }
  }
}

/** Gives up a conflicted merge of the base into the worktree. */
export async function abortThreadWorktreeMerge(root: string, threadId: string, projectDir: string): Promise<void> {
  const { wt } = await locate(root, threadId, projectDir)
  if (await isMerging(wt)) await wt(['merge', '--abort'])
}

/** Paths git currently lists as worktrees of `repo` (canonical). */
async function listedWorktrees(repo: string): Promise<Set<string>> {
  const out = await sgit(repo, ['worktree', 'list', '--porcelain', '-z']).catch(() => '')
  const paths = new Set<string>()
  for (const field of out.split('\0')) {
    if (!field.startsWith('worktree ')) continue
    const p = field.slice('worktree '.length)
    paths.add(canonical(p) ?? p)
  }
  return paths
}

/**
 * Removal guard: the directory must sit inside the managed root, carry our marker, not be
 * the home folder or the main repo, and (when the repo still exists) be a registered worktree.
 */
async function assertRemovable(root: string, path: string, marker: Marker): Promise<{ repoAlive: boolean }> {
  const realRoot = await realpath(root).catch(() => null)
  const realPath = await realpath(path).catch(() => null)
  if (!realRoot || !realPath || !isInside(realRoot, realPath) || relative(realRoot, realPath).split(sep).length !== 2)
    throw new ThreadWorktreeError('unsafe-path', `Refusing to remove ${path}: outside the managed folder`)
  const home = canonical(homedir())
  if (realPath === home || realPath === marker.repoRoot || isInside(realPath, marker.repoRoot))
    throw new ThreadWorktreeError('unsafe-path', `Refusing to remove ${path}`)
  const repoAlive = !!canonical(marker.repoRoot) && existsSync(join(marker.repoRoot, '.git'))
  if (repoAlive && !(await listedWorktrees(marker.repoRoot)).has(realPath))
    throw new ThreadWorktreeError('unsafe-path', `Refusing to remove ${path}: Git does not list it as a worktree`)
  return { repoAlive }
}

/** Branch Git says is checked out in `path` (not the agent-writable marker's word for it). */
async function checkedOutBranch(repo: string, path: string): Promise<string | null> {
  const want = canonical(path) ?? path
  const out = await sgit(repo, ['worktree', 'list', '--porcelain', '-z']).catch(() => '')
  let current: string | null = null
  for (const field of out.split('\0')) {
    if (field.startsWith('worktree ')) {
      const p = field.slice('worktree '.length)
      current = (canonical(p) ?? p) === want ? want : null
    } else if (current && field.startsWith('branch refs/heads/')) {
      return field.slice('branch refs/heads/'.length)
    }
  }
  return null
}

async function removeWorktree(root: string, path: string, marker: Marker, deleteBranch: boolean): Promise<void> {
  const { repoAlive } = await assertRemovable(root, path, marker)
  if (repoAlive) {
    // Only delete the branch Git confirms belongs to this worktree.
    const branch = deleteBranch ? await checkedOutBranch(marker.repoRoot, path) : null
    await sgit(marker.repoRoot, ['worktree', 'remove', '--force', '--', path], false, 60_000)
    if (branch && branch === marker.branch) await sgit(marker.repoRoot, ['branch', '-D', '--', branch])
  } else {
    // The main repo is gone: nothing else knows about this folder.
    await rm(path, { recursive: true, force: true })
  }
}

/**
 * Run artefacts (outputs, attachments, handoffs) live in the worktree's ignored `.agentswitch/` folder,
 * which `git worktree remove` deletes. Copy them into the project so the chat's file links still work.
 */
async function carryOverArtifacts(path: string, marker: Marker): Promise<void> {
  const from = join(marker.subdir ? join(path, marker.subdir) : path, MARKER_DIR)
  const to = join(marker.projectDir, MARKER_DIR)
  for (const name of ['outputs', 'runs', 'handoffs']) {
    if (!existsSync(join(from, name))) continue
    await mkdir(to, { recursive: true })
    if (!existsSync(join(to, '.gitignore'))) await writeFile(join(to, '.gitignore'), '*\n')
    await cp(join(from, name), join(to, name), { recursive: true, force: false, errorOnExist: false })
  }
}

/** Removes the chat's worktree. The branch is kept unless `deleteBranch` is set, so work can be recovered. */
export async function discardThreadWorktree(
  root: string, threadId: string, projectDir: string, options: { deleteBranch?: boolean } = {}
): Promise<void> {
  const { path, marker, wt } = await locate(root, threadId, projectDir)
  const deleteBranch = options.deleteBranch === true
  // Keeping the branch keeps the work: save what the agent left uncommitted onto it first.
  if (!deleteBranch && !(await isMerging(wt))) await commitPending(wt).catch(() => {})
  await carryOverArtifacts(path, marker)
  await removeWorktree(root, path, marker, deleteBranch)
}

export interface PruneResult {
  removed: string[]
  /** Orphans left alone because they still have uncommitted changes. */
  keptDirty: string[]
}

/**
 * Startup cleanup: removes managed worktrees whose chat no longer exists.
 * Branches are kept, folders without our marker are never touched, and worktrees with
 * uncommitted changes are left in place so nothing unsaved is lost.
 */
export async function pruneOrphanThreadWorktrees(root: string, liveThreadIds: ReadonlySet<string>): Promise<PruneResult> {
  const result: PruneResult = { removed: [], keptDirty: [] }
  const repos = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const repoDir of repos) {
    if (!repoDir.isDirectory()) continue
    const entries = await readdir(join(root, repoDir.name), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || liveThreadIds.has(entry.name)) continue
      const path = join(root, repoDir.name, entry.name)
      const marker = await readMarker(path)
      if (!marker || marker.threadId !== entry.name || repoKey(marker.projectDir) !== repoDir.name || !consistent(marker)) continue
      try {
        const repoAlive = existsSync(join(marker.repoRoot, '.git'))
        // Only run git through the admin folder the repo itself lists for this path.
        const wt = repoAlive ? await worktreeGit(path, marker.repoRoot) : null
        if (repoAlive && !wt) continue
        const dirty = wt
          ? await wt(['status', '--porcelain=v1', '--untracked-files=normal']).then((out) => out.trim() !== '', () => false)
          : false
        if (dirty) {
          result.keptDirty.push(path)
          continue
        }
        await removeWorktree(root, path, marker, false)
        result.removed.push(path)
      } catch {
        // Leave anything we can't prove safe to remove.
      }
    }
  }
  for (const repoDir of repos) {
    // Drops per-repo folders left empty; non-empty ones fail and stay.
    if (repoDir.isDirectory()) await rmdir(join(root, repoDir.name)).catch(() => {})
  }
  return result
}
