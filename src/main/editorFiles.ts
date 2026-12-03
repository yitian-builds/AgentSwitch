import { randomBytes } from 'node:crypto'
import { constants, lstatSync, watch, type FSWatcher, type Stats } from 'node:fs'
import { lstat, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import ignore from 'ignore'
import {
  EDITOR_FORCE_MAX_BYTES,
  EDITOR_MAX_BYTES,
  WORKSPACE_WATCH_DEBOUNCE_MS,
  detectEditorLanguage,
  isKnownBinaryPath,
  type AdaptiveIoProfile,
  type EditorActionResult,
  type EditorDirEntry,
  type EditorEol,
  type EditorErrorCode,
  type EditorFileChangedEvent,
  type EditorListDirRequest,
  type EditorListDirResult,
  type EditorReadRequest,
  type EditorReadResult,
  type EditorSaveRequest,
  type EditorSaveResult,
  type EditorStatRequest,
  type EditorStatResult,
  type WorkspaceFsChangedEvent
} from '@shared/editor'
import { isAllowedPath } from './fileProtocol'
import type { IoLatencyObserver } from './ioLatency'

type PathCheck = (realPath: string) => boolean
type EditorFailure = Extract<EditorActionResult, { ok: false }> & { size?: number }
type AuthorizedPath = { ok: true; realPath: string } | EditorFailure
type EditorFileOptions = {
  isExtraAllowed?: PathCheck
  isWorkspaceAllowed?: PathCheck
  watcher?: EditorFileWatcher
  workspaceWatcher?: WorkspaceSingleWatcher
  ioLatency?: IoLatencyObserver
}

const failure = (code: EditorErrorCode, message: string, fsCode?: string): EditorFailure =>
  ({ ok: false, code, ...(fsCode ? { fsCode } : {}), message })
const outside = (): EditorFailure => failure('OUT_OF_BOUNDS', 'File is outside the authorized workspace')
const notFile = (): EditorFailure => failure('NOT_A_FILE', 'Path is not a regular file')
const tooLarge = (): EditorFailure => failure('FILE_TOO_LARGE', 'File exceeds the editor size limit')
const binary = (size?: number): EditorFailure => ({
  ...failure('BINARY_FILE', 'File is binary'), ...(size !== undefined && { size })
})

class EditorFileError extends Error {
  constructor(readonly result: EditorFailure) {
    super(result.message)
  }
}

function fileError(error: unknown): EditorFailure {
  if (error instanceof EditorFileError) return error.result
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return failure('NOT_FOUND', 'File does not exist', code)
  if (code === 'ELOOP') return outside()
  return failure('IO_ERROR', error instanceof Error ? error.message : 'File operation failed', typeof code === 'string' ? code : undefined)
}

function recordIoLatency(opts: EditorFileOptions, workspaceDir: string | null | undefined, startMs: number): AdaptiveIoProfile | undefined {
  if (!opts.ioLatency || !workspaceDir) return undefined
  const profile = opts.ioLatency.record(workspaceDir, Math.max(0, performance.now() - startMs))
  const activeDir = opts.workspaceWatcher?.activeWorkspaceDir
  if (activeDir && activeDir.replace(/\\/g, '/').replace(/\/+$/, '') === workspaceDir.replace(/\\/g, '/').replace(/\/+$/, '')) {
    opts.workspaceWatcher?.setDebounceMs(profile.debounceMs)
  }
  return profile
}

function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
}

export async function resolveAuthorizedEditorPath(
  targetPath: string,
  workspaceDir?: string | null,
  isExtraAllowed: PathCheck = isAllowedPath,
  isWorkspaceAllowed?: PathCheck
): Promise<AuthorizedPath> {
  if (!absolutePath(targetPath)) return outside()
  try {
    const realPath = await realpath(targetPath)
    if (absolutePath(workspaceDir)) {
      const root = await realpath(workspaceDir).catch(() => null)
      if (root && (!isWorkspaceAllowed || isWorkspaceAllowed(root))) {
        const rel = relative(root, realPath)
        if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
          return { ok: true, realPath }
        }
      }
    }
    return isExtraAllowed(realPath) ? { ok: true, realPath } : outside()
  } catch (error) {
    return fileError(error)
  }
}

async function statCanonicalFile(realPath: string): Promise<Stats> {
  const st = await lstat(realPath)
  if (st.isSymbolicLink() || await realpath(realPath) !== realPath) throw new EditorFileError(outside())
  if (!st.isFile()) throw new EditorFileError(notFile())
  return st
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function sameVersion(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size
}

const BINARY_PROBE_BYTES = 8 * 1024
const eolOf = (text: string): EditorEol => text.includes('\r\n') ? 'CRLF' : 'LF'

async function readTextFile(realPath: string, maxBytes = EDITOR_MAX_BYTES): Promise<{ text: string; st: Stats }> {
  const original = await statCanonicalFile(realPath)
  if (original.size > maxBytes) throw new EditorFileError({ ...tooLarge(), size: original.size })
  if (isKnownBinaryPath(realPath)) throw new EditorFileError(binary(original.size))

  const file = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await file.stat()
    if (!sameFile(st, original) || await realpath(realPath) !== realPath) throw new EditorFileError(outside())
    if (st.size > maxBytes) throw new EditorFileError({ ...tooLarge(), size: st.size })
    // Read at most the snapshot size plus one byte to catch growth without an unbounded allocation.
    const buf = Buffer.allocUnsafe(st.size + 1)
    let size = 0
    while (size < buf.length) {
      const { bytesRead } = await file.read(buf, size, buf.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    const after = await file.stat()
    if (after.size > maxBytes) throw new EditorFileError({ ...tooLarge(), size: after.size })
    if (size !== st.size || !sameVersion(st, after)) {
      throw new EditorFileError(failure('IO_ERROR', 'File changed while reading'))
    }
    if (buf.subarray(0, Math.min(size, BINARY_PROBE_BYTES)).includes(0)) throw new EditorFileError(binary(st.size))
    return { text: buf.toString('utf8', 0, size), st }
  } finally {
    await file.close()
  }
}

export async function statEditorFile(req: EditorStatRequest, opts: EditorFileOptions = {}): Promise<EditorStatResult> {
  const startedAt = performance.now()
  const resolved = await resolveAuthorizedEditorPath(req?.path, req?.workspaceDir, opts.isExtraAllowed, opts.isWorkspaceAllowed)
  if (!resolved.ok) return resolved
  const { realPath } = resolved
  try {
    const st = await statCanonicalFile(realPath)
    const ioProfile = recordIoLatency(opts, req?.workspaceDir, startedAt)
    return {
      ok: true,
      path: req.path,
      realPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      tooLarge: st.size > EDITOR_MAX_BYTES,
      isBinary: isKnownBinaryPath(realPath),
      language: detectEditorLanguage(realPath),
      ...(ioProfile && { ioProfile })
    }
  } catch (error) {
    return fileError(error)
  }
}

export async function readEditorFile(req: EditorReadRequest, opts: EditorFileOptions = {}): Promise<EditorReadResult> {
  const resolved = await resolveAuthorizedEditorPath(req?.path, req?.workspaceDir, opts.isExtraAllowed, opts.isWorkspaceAllowed)
  if (!resolved.ok) return resolved
  const { realPath } = resolved
  const maxBytes = req?.allowLarge === true ? EDITOR_FORCE_MAX_BYTES : EDITOR_MAX_BYTES
  try {
    const { text, st } = await readTextFile(realPath, maxBytes)
    return {
      ok: true, path: req.path, realPath, content: text.replace(/\r\n/g, '\n'),
      mtimeMs: st.mtimeMs, size: st.size, eol: eolOf(text), language: detectEditorLanguage(realPath)
    }
  } catch (error) {
    const result = fileError(error)
    return result.code === 'FILE_TOO_LARGE' || result.code === 'BINARY_FILE' ? { ...result, realPath } : result
  }
}

const activeSaves = new Map<string, Promise<void>>()
const MTIME_TOLERANCE_MS = 0.5
const conflict = (st: Stats): EditorSaveResult => ({
  ...failure('CONFLICT', 'File modified on disk'), currentMtimeMs: st.mtimeMs
})

export async function saveEditorFile(req: EditorSaveRequest, opts: EditorFileOptions = {}): Promise<EditorSaveResult> {
  const resolved = await resolveAuthorizedEditorPath(req?.path, req?.workspaceDir, opts.isExtraAllowed, opts.isWorkspaceAllowed)
  if (!resolved.ok) return resolved
  if (typeof req.content !== 'string' || (req.force !== true && !Number.isFinite(req.expectedMtimeMs))) {
    return failure('IO_ERROR', 'Invalid editor save request')
  }

  const { realPath } = resolved
  const pending = activeSaves.get(realPath)
  let release!: () => void
  const done = new Promise<void>((resolve) => { release = resolve })
  activeSaves.set(realPath, done)
  await pending

  let tempPath: string | undefined
  try {
    const maxBytes = Buffer.byteLength(req.content) > EDITOR_MAX_BYTES ? EDITOR_FORCE_MAX_BYTES : EDITOR_MAX_BYTES
    const { text, st } = await readTextFile(realPath, maxBytes)
    if (req.force !== true && Math.abs(st.mtimeMs - req.expectedMtimeMs) > MTIME_TOLERANCE_MS) return conflict(st)

    const normalized = req.content.replace(/\r\n/g, '\n')
    const content = (req.eol ?? eolOf(text)) === 'CRLF' ? normalized.replace(/\n/g, '\r\n') : normalized
    if (Buffer.byteLength(content) > maxBytes) return tooLarge()
    const bytes = Buffer.from(content)
    if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return binary()

    const temp = join(dirname(realPath), `.agentswitch-edit-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
    const mode = st.mode & 0o7777
    const file = await open(temp, 'wx', mode)
    tempPath = temp
    let saved: Stats
    try {
      await file.writeFile(bytes)
      await file.chmod(mode)
      saved = await file.stat()
      // Keep even rapid consecutive saves distinguishable within the conflict tolerance.
      if (Math.abs(saved.mtimeMs - st.mtimeMs) <= MTIME_TOLERANCE_MS) {
        await file.utimes(saved.atime, new Date(Math.ceil(st.mtimeMs) + 1))
        saved = await file.stat()
      }
    } finally {
      await file.close()
    }

    // Recheck after the temporary write, which can overlap an AI or external editor's save.
    const current = await statCanonicalFile(realPath)
    if (!sameVersion(st, current)) return conflict(current)
    await rename(temp, realPath)
    tempPath = undefined
    opts.watcher?.markSelfWrite(realPath, saved.mtimeMs)
    opts.workspaceWatcher?.markSelfWrite(realPath)
    const after = await lstat(realPath).catch(() => null)
    // An external edit after rename must keep its own event and conflict baseline.
    const result = after && sameFile(saved, after) && after.mtimeMs === saved.mtimeMs ? after : saved
    return { ok: true, mtimeMs: result.mtimeMs, size: result.size }
  } catch (error) {
    return fileError(error)
  } finally {
    if (tempPath) await unlink(tempPath).catch(() => {})
    release()
    if (activeSaves.get(realPath) === done) activeSaves.delete(realPath)
  }
}

type WatchedFile = {
  realPath: string
  watcher: FSWatcher
  lastStat: Stats | null
  timer?: NodeJS.Timeout
  recentSelfWrite?: { mtimeMs: number; expiresAt: number }
}

const WATCH_DEBOUNCE_MS = 150
const SELF_WRITE_TTL_MS = 1000

export class EditorFileWatcher {
  private readonly watched = new Map<string, WatchedFile>()

  constructor(private readonly onChange: (event: EditorFileChangedEvent) => void) {}

  watch(path: string, realPath: string): EditorActionResult {
    if (this.watched.get(path)?.realPath === realPath) return { ok: true }
    this.unwatch(path)
    try {
      const lastStat = lstatSync(realPath)
      if (!lastStat.isFile()) return notFile()
      // Watch the parent so atomic saves and delete/recreate cycles keep the subscription alive.
      const name = basename(realPath)
      const watcher = watch(dirname(realPath), { persistent: false }, (_event, filename) => {
        if ((filename !== null && filename !== name) || this.watched.get(path) !== entry) return
        clearTimeout(entry.timer)
        entry.timer = setTimeout(() => {
          entry.timer = undefined
          void this.check(path, entry)
        }, WATCH_DEBOUNCE_MS)
      })
      const entry: WatchedFile = { realPath, watcher, lastStat }
      watcher.on('error', () => {
        if (this.watched.get(path) === entry) this.unwatch(path)
      })
      this.watched.set(path, entry)
      return { ok: true }
    } catch (error) {
      return fileError(error)
    }
  }

  unwatch(path: string): void {
    const entry = this.watched.get(path)
    if (!entry) return
    this.watched.delete(path)
    clearTimeout(entry.timer)
    entry.watcher.close()
  }

  unwatchAll(): void {
    for (const path of this.watched.keys()) this.unwatch(path)
  }

  markSelfWrite(realPath: string, mtimeMs: number): void {
    const expiresAt = Date.now() + SELF_WRITE_TTL_MS
    for (const entry of this.watched.values()) {
      if (entry.realPath === realPath) entry.recentSelfWrite = { mtimeMs, expiresAt }
    }
  }

  private async check(path: string, entry: WatchedFile): Promise<void> {
    const { realPath } = entry
    let st: Stats
    try {
      st = await statCanonicalFile(realPath)
    } catch (error) {
      const { code } = fileError(error)
      if (this.watched.get(path) === entry && entry.lastStat &&
          (code === 'NOT_FOUND' || code === 'NOT_A_FILE' || code === 'OUT_OF_BOUNDS')) {
        entry.lastStat = null
        entry.recentSelfWrite = undefined
        this.onChange({ path, realPath, mtimeMs: 0, size: 0, deleted: true })
      }
      return
    }
    if (this.watched.get(path) !== entry) return
    if (entry.lastStat && sameVersion(entry.lastStat, st)) return
    entry.lastStat = st
    const self = entry.recentSelfWrite
    if (self && self.expiresAt > Date.now() && self.mtimeMs === st.mtimeMs) return
    entry.recentSelfWrite = undefined
    this.onChange({ path, realPath, mtimeMs: st.mtimeMs, size: st.size })
  }
}

const TREE_PRUNED_NAMES = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt',
  '.cache', 'coverage', 'target', 'vendor', 'Pods', '.venv', 'venv', '__pycache__',
  '.gradle', '.DS_Store', '.agentswitch'
])

function hasPrunedSegment(relPosix: string): boolean {
  for (const segment of relPosix.split('/')) {
    if (segment && TREE_PRUNED_NAMES.has(segment)) return true
  }
  return false
}

/**
 * Global single-active native workspace watcher (macOS FSEvents via `fs.watch(..., { recursive: true })`).
 * At most ONE watcher is mounted across the entire app at any instant; never falls back to polling.
 */
export class WorkspaceSingleWatcher {
  private active: {
    workspaceDir: string
    realWorkspaceDir: string
    generationId: number
    watcher: FSWatcher
    timer?: NodeJS.Timeout
    pendingRelPaths: Set<string>
    pendingParentDirs: Set<string>
    coarse: boolean
  } | null = null
  private readonly recentSelfWrites = new Map<string, number>()

  constructor(
    private readonly onChange: (event: WorkspaceFsChangedEvent) => void,
    private debounceMs = WORKSPACE_WATCH_DEBOUNCE_MS,
    private readonly watchFactory: typeof watch = watch
  ) {}

  setDebounceMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.debounceMs = ms
  }

  getDebounceMs(): number {
    return this.debounceMs
  }

  get activeWorkspaceDir(): string | null {
    return this.active?.workspaceDir ?? null
  }

  get activeGenerationId(): number | null {
    return this.active?.generationId ?? null
  }

  isActive(): boolean {
    return this.active !== null
  }

  async subscribe(
    workspaceDir: string,
    generationId: number,
    isWorkspaceAllowed?: PathCheck
  ): Promise<EditorActionResult> {
    if (!absolutePath(workspaceDir)) return outside()
    let realRoot: string
    try {
      realRoot = await realpath(workspaceDir)
      if (isWorkspaceAllowed && !isWorkspaceAllowed(realRoot)) return outside()
      const st = await lstat(realRoot)
      if (!st.isDirectory()) return failure('NOT_A_FILE', 'Workspace is not a directory')
    } catch (error) {
      return fileError(error)
    }

    // Reuse the existing native FSEvents subscription if it already targets the same canonical root.
    if (this.active && this.active.realWorkspaceDir === realRoot) {
      this.active.workspaceDir = workspaceDir
      this.active.generationId = generationId
      return { ok: true }
    }

    // Strictly enforce single-active watcher: tear down any prior workspace watcher first.
    this.unsubscribe()

    try {
      const watcher = this.watchFactory(realRoot, { recursive: true, persistent: false }, (_eventType, filename) => {
        const current = this.active
        if (!current || current.watcher !== watcher) return

        if (filename === null || filename === undefined) {
          current.coarse = true
          current.pendingParentDirs.add('')
          this.scheduleFlush(current)
          return
        }

        const relPosix = String(filename).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        if (!relPosix || hasPrunedSegment(relPosix)) return
        // Skip our own atomic save temp files.
        const base = relPosix.slice(relPosix.lastIndexOf('/') + 1)
        if (base.startsWith('.agentswitch-edit-') && base.endsWith('.tmp')) return

        const absPath = join(realRoot, ...relPosix.split('/'))
        const selfExp = this.recentSelfWrites.get(absPath)
        if (selfExp !== undefined) {
          if (selfExp > Date.now()) return
          this.recentSelfWrites.delete(absPath)
        }

        current.pendingRelPaths.add(relPosix)
        const slash = relPosix.lastIndexOf('/')
        current.pendingParentDirs.add(slash < 0 ? '' : relPosix.slice(0, slash))
        this.scheduleFlush(current)
      })

      const state = {
        workspaceDir,
        realWorkspaceDir: realRoot,
        generationId,
        watcher,
        pendingRelPaths: new Set<string>(),
        pendingParentDirs: new Set<string>(),
        coarse: false
      }
      watcher.on('error', () => {
        if (this.active === state) this.unsubscribe()
      })
      this.active = state
      return { ok: true }
    } catch (error) {
      return fileError(error)
    }
  }

  unsubscribe(expectedGenerationId?: number): void {
    if (!this.active) return
    if (expectedGenerationId !== undefined && this.active.generationId !== expectedGenerationId) return
    const current = this.active
    this.active = null
    if (current.timer) clearTimeout(current.timer)
    try {
      current.watcher.close()
    } catch {
      /* ignore close errors */
    }
  }

  markSelfWrite(realPath: string): void {
    const now = Date.now()
    this.recentSelfWrites.set(realPath, now + SELF_WRITE_TTL_MS)
    if (this.recentSelfWrites.size > 64) {
      for (const [k, exp] of this.recentSelfWrites) {
        if (exp <= now) this.recentSelfWrites.delete(k)
      }
    }
  }

  private scheduleFlush(state: NonNullable<WorkspaceSingleWatcher['active']>): void {
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = undefined
      if (this.active !== state) return
      if (!state.coarse && state.pendingRelPaths.size === 0 && state.pendingParentDirs.size === 0) return
      const changedRelPaths = Array.from(state.pendingRelPaths)
      const changedParentDirs = Array.from(state.pendingParentDirs)
      const coarse = state.coarse
      state.pendingRelPaths.clear()
      state.pendingParentDirs.clear()
      state.coarse = false
      this.onChange({
        workspaceDir: state.workspaceDir,
        realWorkspaceDir: state.realWorkspaceDir,
        generationId: state.generationId,
        changedRelPaths,
        changedParentDirs,
        ...(coarse && { coarse: true })
      })
    }, this.debounceMs)
  }
}

const MAX_DIR_ENTRIES = 1000
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true
  const rel = relative(root, candidate)
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function scopedIgnorePatterns(dir: string, text: string): string[] {
  const prefix = '/' + dir.replace(/[\\*?[\]]/g, '\\$&') + '/'
  const patterns: string[] = []
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line || line[0] === '#') continue
    const negation = line[0] === '!' ? '!' : ''
    const pattern = line.slice(negation.length)
    const trimmed = pattern.replace(/ +$/, '')
    if (!trimmed || trimmed === '/') continue
    const anywhere = !trimmed.replace(/\/$/, '').includes('/')
    patterns.push(negation + prefix + (anywhere ? '**/' : '') + pattern.replace(/^\//, ''))
  }
  return patterns
}

async function buildDirIgnoreMatcher(root: string, realDir: string): Promise<ReturnType<typeof ignore> | null> {
  const rel = relative(root, realDir)
  const segments = rel ? rel.split(sep).filter(Boolean) : []
  let matcher: ReturnType<typeof ignore> | null = null
  let current = root
  let relPosix = ''
  for (let i = -1; i < segments.length; i++) {
    if (i >= 0) {
      current = join(current, segments[i])
      relPosix = relPosix ? `${relPosix}/${segments[i]}` : segments[i]
    }
    const ignoreFile = join(current, '.gitignore')
    const st = await lstat(ignoreFile).catch(() => null)
    if (!st?.isFile()) continue
    const rules = await readFile(ignoreFile, 'utf8').catch(() => null)
    if (!rules) continue
    matcher ??= ignore({ ignorecase: false })
    matcher.add(relPosix ? scopedIgnorePatterns(relPosix, rules) : rules)
  }
  return matcher
}

export async function listEditorDir(req: EditorListDirRequest, opts: EditorFileOptions = {}): Promise<EditorListDirResult> {
  if (!absolutePath(req?.workspaceDir)) return outside()
  const target = req.dirPath ?? req.workspaceDir
  if (!absolutePath(target)) return outside()
  const startedAt = performance.now()
  try {
    const root = await realpath(req.workspaceDir)
    if (opts.isWorkspaceAllowed && !opts.isWorkspaceAllowed(root)) return outside()
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory()) return failure('NOT_A_FILE', 'Workspace is not a directory')

    const realDir = await realpath(target)
    if (!isWithinRoot(root, realDir)) return outside()
    const dirStat = await lstat(realDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return failure('NOT_A_FILE', 'Path is not a directory')

    const [dirents, ig] = await Promise.all([
      readdir(realDir, { withFileTypes: true }),
      buildDirIgnoreMatcher(root, realDir)
    ])

    const entries: EditorDirEntry[] = []
    for (const dirent of dirents) {
      const name = dirent.name
      if (!name || TREE_PRUNED_NAMES.has(name)) continue
      const entryPath = join(realDir, name)
      let isDirectory = false
      if (dirent.isDirectory()) {
        isDirectory = true
      } else if (dirent.isFile()) {
        isDirectory = false
      } else if (dirent.isSymbolicLink()) {
        const entryReal = await realpath(entryPath).catch(() => null)
        if (!entryReal || !isWithinRoot(root, entryReal)) continue
        const targetStat = await lstat(entryReal).catch(() => null)
        if (!targetStat || (!targetStat.isDirectory() && !targetStat.isFile())) continue
        isDirectory = targetStat.isDirectory()
      } else {
        continue
      }

      const relPath = relative(root, entryPath).split(sep).join('/')
      if (!relPath) continue
      if (ig && ig.ignores(isDirectory ? `${relPath}/` : relPath)) continue
      entries.push({ name, path: entryPath, relPath, isDirectory })
    }

    entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || naturalCollator.compare(a.name, b.name))
    const truncated = entries.length > MAX_DIR_ENTRIES
    const ioProfile = recordIoLatency(opts, req.workspaceDir, startedAt)
    return {
      ok: true,
      dirPath: realDir,
      entries: truncated ? entries.slice(0, MAX_DIR_ENTRIES) : entries,
      ...(truncated && { truncated: true }),
      ...(ioProfile && { ioProfile })
    }
  } catch (error) {
    return fileError(error)
  }
}
