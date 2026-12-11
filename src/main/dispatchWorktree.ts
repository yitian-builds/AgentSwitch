import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { DispatchAccess, DispatchBatchMergeReport, DispatchConflictEntry, DispatchMode } from '@shared/types'
import {
  CHECKPOINT_MAX_BYTES,
  currentVersion,
  entryAt,
  fileMode,
  parentEntry,
  restoreFile,
  sameVersion,
  SKIP_DIRS,
  SNAPSHOT_MAX_FILES,
  validPath,
  type FileVersion
} from './checkpointFiles'
import { git, gitBytes, gitWorktree } from './gitOps'

const WORKTREE_ROOT_DIR = join(tmpdir(), 'agentswitch-wt')
const MAX_DIFF_BYTES = 64 * 1024

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.floor(value)))

const safeSegment = (id: string): string =>
  id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'step'

export function isExternalVolumePath(cwd: string): boolean {
  return cwd === '/Volumes' || cwd.startsWith('/Volumes/')
}

/**
 * Normalizes declared relative file/directory scopes for dispatch tasks.
 * Rejects absolute paths, parent traversal (`..`), and empty tokens.
 */
export function normalizeTaskFiles(files: unknown): string[] {
  if (!Array.isArray(files)) return []
  const seen = new Set<string>()
  for (const item of files) {
    if (typeof item !== 'string') continue
    const raw = item.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/')
    if (!raw || raw === '.' || raw.includes('\0')) continue
    const parts = raw.split('/')
    if (parts.some((p) => !p || p === '.' || p === '..')) continue
    seen.add(raw)
  }
  return [...seen]
}

/**
 * Checks whether two file/directory scopes overlap.
 * Conservatively returns `true` when either task did not declare an explicit file scope.
 */
export function pathsOverlap(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a?.length || !b?.length) return true
  for (const pa of a) {
    for (const pb of b) {
      if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) return true
    }
  }
  return false
}

export interface DispatchPoolOptions {
  cwd: string
  maxWrite?: number
  maxRead?: number
  maxTotal?: number
}

export interface AcquireSlotOptions {
  files?: string[]
  /** When true (non-Git fallback), write tasks with overlapping `files` cannot run concurrently. */
  enforcePathLock?: boolean
  signal?: AbortSignal
}

interface PoolWaiter {
  id: symbol
  access: DispatchAccess
  files: string[]
  enforcePathLock: boolean
  resolve: (release: () => void) => void
  reject: (error: Error) => void
  onAbort?: () => void
  signal?: AbortSignal
}

/**
 * Read/write split concurrency pool with external volume (`/Volumes/`) auto-downgrade
 * and optional static path-overlap locking for non-Git workspaces.
 */
export class DispatchConcurrencyPool {
  readonly writeLimit: number
  readonly readLimit: number
  readonly totalLimit: number
  readonly externalVolume: boolean

  private activeWrite = 0
  private activeRead = 0
  private readonly activeWriteScopes = new Map<symbol, { files: string[]; enforcePathLock: boolean }>()
  private readonly queue: PoolWaiter[] = []

  constructor(options: DispatchPoolOptions) {
    this.externalVolume = isExternalVolumePath(options.cwd)
    const defaultWrite = this.externalVolume ? 2 : 3
    this.writeLimit = clamp(options.maxWrite ?? defaultWrite, 1, 4)
    this.readLimit = clamp(options.maxRead ?? 4, 1, 6)
    this.totalLimit = clamp(options.maxTotal ?? 4, 1, 6)
  }

  get stats(): { activeWrite: number; activeRead: number; activeTotal: number; queued: number } {
    return {
      activeWrite: this.activeWrite,
      activeRead: this.activeRead,
      activeTotal: this.activeWrite + this.activeRead,
      queued: this.queue.length
    }
  }

  acquire(access: DispatchAccess, options: AcquireSlotOptions = {}): Promise<() => void> {
    if (options.signal?.aborted) {
      return Promise.reject(new Error('Dispatch task aborted while queued'))
    }
    const files = normalizeTaskFiles(options.files)
    const enforcePathLock = options.enforcePathLock === true
    const id = Symbol('dispatch-slot')

    if (this.canStart(access, files, enforcePathLock, [])) {
      return Promise.resolve(this.grant(id, access, files, enforcePathLock))
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: PoolWaiter = { id, access, files, enforcePathLock, resolve, reject, signal: options.signal }
      if (options.signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          reject(new Error('Dispatch task aborted while queued'))
          this.pump()
        }
        waiter.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.queue.push(waiter)
    })
  }

  private canStart(
    access: DispatchAccess,
    files: string[],
    enforcePathLock: boolean,
    aheadWaiters: PoolWaiter[]
  ): boolean {
    if (this.activeWrite + this.activeRead >= this.totalLimit) return false
    if (access === 'read') {
      return this.activeRead < this.readLimit
    }
    if (this.activeWrite >= this.writeLimit) return false
    if (!enforcePathLock) {
      for (const active of this.activeWriteScopes.values()) {
        if (active.enforcePathLock && pathsOverlap(active.files, files)) return false
      }
      return true
    }
    for (const active of this.activeWriteScopes.values()) {
      if (pathsOverlap(active.files, files)) return false
    }
    for (const ahead of aheadWaiters) {
      if (ahead.access === 'write' && pathsOverlap(ahead.files, files)) return false
    }
    return true
  }

  private grant(id: symbol, access: DispatchAccess, files: string[], enforcePathLock: boolean): () => void {
    if (access === 'write') {
      this.activeWrite++
      this.activeWriteScopes.set(id, { files, enforcePathLock })
    } else {
      this.activeRead++
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (access === 'write') {
        this.activeWrite = Math.max(0, this.activeWrite - 1)
        this.activeWriteScopes.delete(id)
      } else {
        this.activeRead = Math.max(0, this.activeRead - 1)
      }
      this.pump()
    }
  }

  private pump(): void {
    let i = 0
    while (i < this.queue.length && this.activeWrite + this.activeRead < this.totalLimit) {
      const waiter = this.queue[i]
      const ahead = this.queue.slice(0, i)
      if (this.canStart(waiter.access, waiter.files, waiter.enforcePathLock, ahead)) {
        this.queue.splice(i, 1)
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
        }
        const release = this.grant(waiter.id, waiter.access, waiter.files, waiter.enforcePathLock)
        waiter.resolve(release)
      } else {
        i++
      }
    }
  }
}

const gitSnapshotArgs = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'commit.gpgSign=false',
  '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false',
  '-c', 'core.untrackedCache=false'
]

const gitSnapshotIdentity = {
  GIT_AUTHOR_NAME: 'AgentSwitch',
  GIT_AUTHOR_EMAIL: 'dispatch@agentswitch.app',
  GIT_COMMITTER_NAME: 'AgentSwitch',
  GIT_COMMITTER_EMAIL: 'dispatch@agentswitch.app',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1'
}

function snapshotGit(cwd: string, args: string[], options: Parameters<typeof gitBytes>[2] = {}): Promise<Buffer> {
  return gitBytes(cwd, [...gitSnapshotArgs, ...args], {
    ...options,
    env: { ...gitSnapshotIdentity, ...options.env }
  })
}

function pathTokens(data: Buffer): string[] {
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(data).split('\0').filter(Boolean)
}

function isSkippedDispatchPath(relPath: string): boolean {
  const parts = relPath.split('/')
  return parts.some((part) => part === '.git' || part === '.agentswitch' || part === '.agentmux' || part === 'node_modules')
}

interface SnapshotTreeResult {
  treeSha: string
  commitSha: string
  files: Map<string, FileVersion>
  permissions: Map<string, number>
}

/**
 * Captures the working directory state into an isolated temporary index and dangling commit
 * without modifying `.git/index` or `HEAD`.
 */
async function captureWorktreeSnapshot(root: string, commitMessage: string): Promise<SnapshotTreeResult> {
  const options = { maxBuffer: 32 * 1024 * 1024 }
  const [staged, others] = await Promise.all([
    snapshotGit(root, ['ls-files', '-z', '--stage'], options),
    snapshotGit(root, ['ls-files', '-z', '--others', '--exclude-standard', '--exclude=.agentswitch/', '--exclude=.agentmux/', '--exclude=node_modules/'], options)
  ])
  const tracked = new Set<string>()
  const gitLinks = new Set<string>()
  for (const row of pathTokens(staged)) {
    const tab = row.indexOf('\t')
    if (tab < 0) continue
    const path = row.slice(tab + 1)
    if (row.startsWith('160000 ')) gitLinks.add(path)
    else tracked.add(path)
  }
  const paths = [...new Set([...tracked, ...pathTokens(others)])].filter(
    (path) => validPath(path) && !gitLinks.has(path) && !isSkippedDispatchPath(path)
  )
  if (paths.length > SNAPSHOT_MAX_FILES) {
    throw new Error(`Workspace exceeds snapshot file limit (${SNAPSHOT_MAX_FILES})`)
  }

  const temp = await mkdtemp(join(tmpdir(), 'agentswitch-wt-idx-'))
  const env = { GIT_INDEX_FILE: join(temp, 'index') }
  const files = new Map<string, FileVersion>()
  const permissions = new Map<string, number>()

  try {
    const entries: string[] = []
    const regular: { path: string; mode: string }[] = []
    let argBytes = 0
    const flush = async () => {
      if (!regular.length) return
      const hashes = (
        await snapshotGit(root, ['hash-object', '-w', '--no-filters', '--', ...regular.map((f) => f.path)])
      )
        .toString()
        .trimEnd()
        .split('\n')
      for (const [i, file] of regular.entries()) {
        const oid = hashes[i]?.trim()
        if (!oid) continue
        entries.push(`${file.mode} ${oid}\t${file.path}\0`)
        files.set(file.path, { mode: file.mode, oid })
      }
      regular.length = 0
      argBytes = 0
    }

    for (const path of paths) {
      if ((await parentEntry(root, path)) !== 'directory') continue
      const target = join(root, path)
      const entry = await entryAt(target)
      if (!entry || entry.isDirectory()) continue
      if (entry.size > CHECKPOINT_MAX_BYTES) continue
      if (entry.isSymbolicLink()) {
        const input = await readlink(target, { encoding: 'buffer' })
        const oid = (await snapshotGit(root, ['hash-object', '-w', '--stdin'], { input })).toString().trim()
        entries.push(`120000 ${oid}\t${path}\0`)
        files.set(path, { mode: '120000', oid })
      } else if (entry.isFile()) {
        const mode = fileMode(entry.mode)
        regular.push({ path, mode })
        permissions.set(path, entry.mode & 0o777)
        argBytes += Buffer.byteLength(path) + 1
        if (argBytes >= 32 * 1024) await flush()
      }
    }
    await flush()
    if (entries.length) {
      await snapshotGit(root, ['update-index', '-z', '--index-info'], {
        env,
        input: Buffer.from(entries.join(''))
      })
    }
    const treeSha = (await snapshotGit(root, ['write-tree'], { env })).toString().trim()
    const commitSha = (
      await snapshotGit(root, ['commit-tree', treeSha, '--no-gpg-sign', '-m', commitMessage, '-m', randomUUID()])
    )
      .toString()
      .trim()
    return { treeSha, commitSha, files, permissions }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

export interface StepFileChangeRecord {
  /** Repo-relative POSIX path. */
  path: string
  status: 'A' | 'M' | 'D'
  before: FileVersion | null
  after: FileVersion | null
  diff: string
  permissions?: number
}

export interface StepWorktreeChanges {
  stepId: string
  accountName: string
  wtRoot: string
  changes: StepFileChangeRecord[]
  /** True when the worker hit its dispatch ceiling: never auto-apply to the main workspace. */
  unverified?: boolean
}

interface PreparedWorktree {
  stepId: string
  wtRoot: string
  stepCwd: string
  linkedNodeModules: boolean
}

function toDisplayRelative(root: string, turnDir: string, repoRelPath: string): string {
  const abs = join(root, ...repoRelPath.split('/'))
  const rel = relative(turnDir, abs).split(sep).join('/')
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : repoRelPath
}

export class DispatchWorktreeBatch {
  private readonly prepared = new Map<string, PreparedWorktree>()
  private readonly algorithm: 'sha1' | 'sha256'

  private constructor(
    readonly turnId: string,
    readonly root: string,
    readonly turnDir: string,
    readonly baseSha: string,
    readonly baseTreeSha: string,
    private readonly baseFiles: Map<string, FileVersion>
  ) {
    this.algorithm = baseSha.length === 64 ? 'sha256' : 'sha1'
  }

  static async create(turnId: string, turnCwd: string): Promise<DispatchWorktreeBatch | null> {
    const worktree = await gitWorktree(turnCwd)
    if (!worktree) return null
    try {
      const base = await captureWorktreeSnapshot(worktree.root, `AgentSwitch dispatch base ${turnId}`)
      return new DispatchWorktreeBatch(turnId, worktree.root, worktree.dir, base.commitSha, base.treeSha, base.files)
    } catch {
      return null
    }
  }

  async prepareStepWorktree(stepId: string): Promise<{ wtRoot: string; stepCwd: string }> {
    const existing = this.prepared.get(stepId)
    if (existing) return { wtRoot: existing.wtRoot, stepCwd: existing.stepCwd }

    const wtRoot = join(WORKTREE_ROOT_DIR, safeSegment(this.turnId), safeSegment(stepId))
    await rm(wtRoot, { recursive: true, force: true }).catch(() => {})
    await mkdir(dirname(wtRoot), { recursive: true })
    await git(this.root, ['worktree', 'add', '--detach', '--force', wtRoot, this.baseSha])

    let linkedNodeModules = false
    const mainNodeModules = join(this.root, 'node_modules')
    const wtNodeModules = join(wtRoot, 'node_modules')
    if ((await entryAt(mainNodeModules)) && !(await entryAt(wtNodeModules))) {
      try {
        await symlink(mainNodeModules, wtNodeModules, 'dir')
        linkedNodeModules = true
      } catch {
        /* ignore symlink errors */
      }
    }

    const relSubdir = relative(this.root, this.turnDir)
    const stepCwd = relSubdir && relSubdir !== '.' ? join(wtRoot, relSubdir) : wtRoot
    await mkdir(stepCwd, { recursive: true })

    const record: PreparedWorktree = { stepId, wtRoot, stepCwd, linkedNodeModules }
    this.prepared.set(stepId, record)
    return { wtRoot, stepCwd }
  }

  async collectStepChanges(stepId: string, accountName: string): Promise<StepWorktreeChanges> {
    const prep = this.prepared.get(stepId)
    if (!prep) return { stepId, accountName, wtRoot: '', changes: [] }

    if (prep.linkedNodeModules) {
      const wtNodeModules = join(prep.wtRoot, 'node_modules')
      const entry = await entryAt(wtNodeModules)
      if (entry?.isSymbolicLink()) {
        await unlink(wtNodeModules).catch(() => {})
      }
      prep.linkedNodeModules = false
    }

    const after = await captureWorktreeSnapshot(prep.wtRoot, `AgentSwitch dispatch step ${stepId}`)
    const rawDiff = await snapshotGit(
      prep.wtRoot,
      ['diff-tree', '-r', '--raw', '-z', '--no-renames', '--no-abbrev', this.baseTreeSha, after.treeSha, '--'],
      { maxBuffer: 32 * 1024 * 1024 }
    )
    const tokens = pathTokens(rawDiff)
    const changes: StepFileChangeRecord[] = []

    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i]
      const path = tokens[i + 1]
      if (!meta?.startsWith(':') || !validPath(path) || isSkippedDispatchPath(path)) continue
      const [oldMode, newMode, oldOid, newOid] = meta.slice(1).split(' ')
      const before = oldMode === '000000' ? null : { mode: oldMode, oid: oldOid }
      const afterVer = newMode === '000000' ? null : { mode: newMode, oid: newOid }
      if (sameVersion(before, afterVer)) continue
      const status: 'A' | 'M' | 'D' = !before ? 'A' : !afterVer ? 'D' : 'M'
      let diffText = ''
      try {
        const patch = await snapshotGit(prep.wtRoot, [
          'diff',
          '--no-color',
          '--no-ext-diff',
          this.baseTreeSha,
          after.treeSha,
          '--',
          path
        ])
        diffText = patch.subarray(0, MAX_DIFF_BYTES).toString('utf8')
      } catch {
        diffText = ''
      }
      changes.push({
        path,
        status,
        before,
        after: afterVer,
        diff: diffText,
        permissions: after.permissions.get(path)
      })
    }

    return { stepId, accountName, wtRoot: prep.wtRoot, changes }
  }

  private async readBlob(oid: string): Promise<Buffer> {
    return snapshotGit(this.root, ['cat-file', 'blob', oid], { maxBuffer: CHECKPOINT_MAX_BYTES + 1024 })
  }

  async mergeWave(
    batchId: string,
    mode: DispatchMode,
    stepResults: StepWorktreeChanges[],
    runDir: string
  ): Promise<{ report: DispatchBatchMergeReport; stepModifiedFiles: Map<string, string[]> }> {
    const byPath = new Map<string, Array<{ stepId: string; accountName: string; change: StepFileChangeRecord; unverified?: boolean }>>()
    const stepModifiedFiles = new Map<string, string[]>()

    for (const step of stepResults) {
      stepModifiedFiles.set(step.stepId, [])
      for (const change of step.changes) {
        let list = byPath.get(change.path)
        if (!list) {
          list = []
          byPath.set(change.path, list)
        }
        list.push({ stepId: step.stepId, accountName: step.accountName, change, unverified: step.unverified })
      }
    }

    const appliedFiles: string[] = []
    const conflicts: DispatchConflictEntry[] = []

    for (const [repoRelPath, touches] of [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const displayPath = toDisplayRelative(this.root, this.turnDir, repoRelPath)
      const firstAfter = touches[0].change.after
      const allAgree = touches.every((t) => sameVersion(t.change.after, firstAfter))

      let conflictReason: 'overlap' | 'external' | 'capped' | null = allAgree ? null : 'overlap'
      if (!conflictReason && touches.some((t) => t.unverified)) {
        conflictReason = 'capped'
      }
      if (!conflictReason) {
        const baseVer = this.baseFiles.get(repoRelPath) ?? null
        const diskVer = await currentVersion(this.root, repoRelPath, this.algorithm).catch(() => ({ mode: 'error', oid: '' }))
        if (!sameVersion(diskVer, baseVer) && !sameVersion(diskVer, firstAfter)) {
          conflictReason = 'external'
        }
      }

      if (conflictReason) {
        const savedCopies: DispatchConflictEntry['savedCopies'] = []
        for (const touch of touches) {
          const stepConflictDir = join(runDir, 'conflicts', safeSegment(touch.stepId))
          const diffDest = join(stepConflictDir, `${repoRelPath}.diff`)
          await mkdir(dirname(diffDest), { recursive: true })
          const header = [
            `# Conflict (${conflictReason}) on ${displayPath}`,
            `# Step: ${touch.stepId} (${touch.accountName})`,
            `# Status: ${touch.change.status}`,
            ''
          ].join('\n')
          await writeFile(diffDest, header + (touch.change.diff || '(binary or empty diff)\n'), 'utf8')

          let copyPath: string | undefined
          if (touch.change.after) {
            const copyDest = join(stepConflictDir, repoRelPath)
            await mkdir(dirname(copyDest), { recursive: true })
            const bytes = await this.readBlob(touch.change.after.oid)
            await writeFile(copyDest, bytes)
            copyPath = copyDest
          }
          savedCopies.push({
            stepId: touch.stepId,
            accountName: touch.accountName,
            ...(copyPath ? { copyPath } : {}),
            diffPath: diffDest
          })
        }
        conflicts.push({
          path: displayPath,
          reason: conflictReason,
          stepIds: touches.map((t) => t.stepId),
          accounts: [...new Set(touches.map((t) => t.accountName))],
          savedCopies
        })
        continue
      }

      const winner = touches[0].change
      const data = winner.after ? await this.readBlob(winner.after.oid) : undefined
      await restoreFile(this.root, repoRelPath, winner.after, data, winner.permissions)
      appliedFiles.push(displayPath)
      for (const touch of touches) {
        stepModifiedFiles.get(touch.stepId)?.push(displayPath)
      }
    }

    return {
      report: {
        batchId,
        mode,
        isolated: true,
        appliedFiles,
        conflicts
      },
      stepModifiedFiles
    }
  }

  async cleanup(): Promise<void> {
    for (const prep of this.prepared.values()) {
      if (prep.linkedNodeModules) {
        await unlink(join(prep.wtRoot, 'node_modules')).catch(() => {})
      }
      await git(this.root, ['worktree', 'remove', '--force', prep.wtRoot]).catch(() => {})
      await rm(prep.wtRoot, { recursive: true, force: true }).catch(() => {})
    }
    this.prepared.clear()
    await git(this.root, ['worktree', 'prune']).catch(() => {})
    await rm(join(WORKTREE_ROOT_DIR, safeSegment(this.turnId)), { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Cleans up any leftover temporary dispatch worktrees in `os.tmpdir()/agentswitch-wt` on app startup.
 */
export async function pruneStaleDispatchWorktrees(): Promise<void> {
  const entries = await readdir(WORKTREE_ROOT_DIR, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries.map((entry) =>
      rm(join(WORKTREE_ROOT_DIR, entry.name), { recursive: true, force: true }).catch(() => {})
    )
  )
}
