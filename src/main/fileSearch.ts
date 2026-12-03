import * as fs from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import fuzzysort, { type SnapshotKey } from 'fuzzysort'
import ignore from 'ignore'
import type { FileSearchItem, FileSearchRequest, FileSearchResponse } from '@shared/types'
import { git, gitWorktree, isInside, parseStatus, visitGitRecords } from './gitOps'
import type { WorkspaceCacheStore } from './workspaceCache'

const TTL_MS = 30_000
const MAX_FILES = 50_000
const MAX_DEPTH = 20
const MAX_CACHED_PROJECTS = 4
const GIT_LIST_TIMEOUT_MS = 8_000
const CRAWL_TIMEOUT_MS = 10_000
const CRAWL_CONCURRENCY = 4

const PRUNED_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt',
  '.cache', 'coverage', 'target', 'vendor', 'Pods', '.venv', 'venv', '__pycache__', '.gradle'
])

type IndexedFile = Omit<FileSearchItem, 'indexes'>
interface FileIndex {
  defaults: IndexedFile[]
  names: SnapshotKey<IndexedFile>
  truncated: boolean
}
interface CacheEntry {
  index: Promise<FileIndex>
  expiresAt: number | null
}

const indexes = new Map<string, CacheEntry>()
const backgroundRefreshing = new Set<string>()
let persistedCacheStore: WorkspaceCacheStore | null = null

export function setFileSearchCacheStore(store: WorkspaceCacheStore | null): void {
  persistedCacheStore = store
}
const slashPath = (path: string) => path.split(sep).join('/')

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise.finally(() => { if (timer) clearTimeout(timer) }),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      timer.unref?.()
    })
  ])
}

async function gitFiles(cwd: string, root: string, signal?: AbortSignal) {
  const files = new Map<string, boolean>()
  let pending = ''
  let deleted = false
  let changed = false
  let truncated = false
  const keepPending = () => {
    if (!pending || deleted || pending.endsWith('/')) return true
    if (files.size === MAX_FILES && !files.has(pending)) {
      truncated = true
      return false
    }
    files.set(pending, changed || files.get(pending) === true)
    return true
  }

  const [status] = await withTimeout(
    Promise.all([
      // -z makes porcelain paths root-relative, even when cwd is a subdirectory.
      git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=all', '--', '.']).catch(() => ''),
      visitGitRecords(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '--deleted', '-t', '-z'], (record) => {
        if (signal?.aborted) return false
        const path = record.slice(2)
        if (path !== pending) {
          if (!keepPending()) return false
          pending = path
          deleted = false
          changed = false
        }
        // Git emits the cached/conflict record followed by removal for the same path.
        // Group them before counting toward the cap. S entries are outside the sparse checkout.
        deleted ||= record[0] === 'R' || record[0] === 'S'
        changed ||= record[0] === '?' || record[0] === 'M'
        return true
      })
    ]),
    GIT_LIST_TIMEOUT_MS,
    'Git file listing timed out.'
  )
  if (signal?.aborted) throw new Error('File search aborted.')
  if (!truncated) keepPending()
  const prefix = cwd === root ? '' : slashPath(relative(root, cwd)) + '/'
  for (const { path } of parseStatus(status)) {
    if (!path.startsWith(prefix)) continue
    const relPath = path.slice(prefix.length)
    if (files.has(relPath)) files.set(relPath, true)
  }
  return { files, truncated }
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
    // A sole trailing slash restricts the type without anchoring the path.
    const anywhere = !trimmed.replace(/\/$/, '').includes('/')
    patterns.push(negation + prefix + (anywhere ? '**/' : '') + pattern.replace(/^\//, ''))
  }
  return patterns
}

function readdirWithTypes(dir: string): Promise<fs.Dirent[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    fs.readdir(dir, { withFileTypes: true }, (error, entries) => {
      if (error) rejectPromise(error)
      else resolvePromise(entries)
    })
  })
}

async function crawlFiles(cwd: string, signal?: AbortSignal) {
  const files = new Map<string, boolean>()
  let truncated = false
  let rootError: NodeJS.ErrnoException | null = null

  type QueueItem = { absDir: string; relDir: string; depth: number; parentScope?: ReturnType<typeof ignore> }
  const queue: QueueItem[] = [{ absDir: cwd, relDir: '', depth: 0 }]

  const processDir = async (item: QueueItem): Promise<void> => {
    if (signal?.aborted || truncated) return
    let entries: fs.Dirent[]
    try {
      entries = await readdirWithTypes(item.absDir)
    } catch (error) {
      if (!item.relDir) rootError = error as NodeJS.ErrnoException
      return
    }
    if (signal?.aborted || truncated) return

    let scope = item.parentScope
    if (entries.some((entry) => entry.name === '.gitignore' && entry.isFile())) {
      const rules = await readFile(join(item.absDir, '.gitignore'), 'utf8').catch(() => null)
      if (rules !== null) {
        const nextScope = ignore({ ignorecase: false })
        if (item.parentScope) nextScope.add(item.parentScope)
        nextScope.add(item.relDir ? scopedIgnorePatterns(item.relDir, rules) : rules)
        scope = nextScope
      }
    }
    if (signal?.aborted || truncated) return

    for (const entry of entries) {
      if (signal?.aborted) return
      const name = entry.name
      if (!name) continue
      const relPath = item.relDir ? `${item.relDir}/${name}` : name

      if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
        if (PRUNED_DIRS.has(name)) continue
        if (item.depth + 1 > MAX_DEPTH) continue
        if (scope?.ignores(`${relPath}/`)) continue
        queue.push({ absDir: join(item.absDir, name), relDir: relPath, depth: item.depth + 1, parentScope: scope })
      } else if (typeof entry.isFile === 'function' && entry.isFile()) {
        if (scope?.ignores(relPath)) continue
        if (files.size >= MAX_FILES) {
          truncated = true
          return
        }
        files.set(relPath, false)
      }
    }
  }

  let active = 0
  await new Promise<void>((resolveAll) => {
    const pump = () => {
      if (signal?.aborted || truncated) {
        if (active === 0) resolveAll()
        return
      }
      while (active < CRAWL_CONCURRENCY && queue.length > 0 && !truncated && !signal?.aborted) {
        const next = queue.shift()!
        active++
        void processDir(next).finally(() => {
          active--
          if ((queue.length === 0 && active === 0) || (active === 0 && (truncated || signal?.aborted))) {
            resolveAll()
          } else {
            pump()
          }
        })
      }
      if (active === 0 && queue.length === 0) resolveAll()
    }
    pump()
  })

  if (signal?.aborted) throw new Error('File search aborted.')
  if (rootError) throw new Error('Project directory is unavailable.', { cause: rootError })
  return { files, truncated }
}

async function buildIndex(cwd: string): Promise<FileIndex> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CRAWL_TIMEOUT_MS)
  timer.unref?.()
  try {
    const worktree = await gitWorktree(cwd)
    const { files, truncated } = worktree
      ? await gitFiles(cwd, worktree.root, controller.signal)
      : await crawlFiles(cwd, controller.signal)
    const ranked = Array.from(files, ([relPath, changed]) => {
      const slash = relPath.lastIndexOf('/')
      const item = { relPath, name: relPath.slice(slash + 1), dir: slash < 0 ? '' : relPath.slice(0, slash) }
      return { item, changed, depth: relPath.split('/').length }
    })
    ranked.sort((a, b) => Number(b.changed) - Number(a.changed) || a.depth - b.depth
      || (a.item.relPath < b.item.relPath ? -1 : Number(a.item.relPath > b.item.relPath)))
    const defaults = ranked.map(({ item }) => item)
    const names = fuzzysort.snapshot(defaults, { key: 'name' })
    // Finalize the basename index on demand and cancel fuzzysort's deferred preparation.
    fuzzysort.go('', names, { limit: 1 })
    return { defaults, names, truncated }
  } finally {
    clearTimeout(timer)
  }
}

function indexFromItems(defaults: IndexedFile[], truncated: boolean): FileIndex {
  const names = fuzzysort.snapshot(defaults, { key: 'name' })
  fuzzysort.go('', names, { limit: 1 })
  return { defaults, names, truncated }
}

function persistBuiltIndex(cwd: string, index: FileIndex): void {
  if (!persistedCacheStore) return
  void persistedCacheStore.saveFileSearch(cwd, {
    items: index.defaults,
    truncated: index.truncated,
    updatedAt: Date.now()
  }).catch(() => {})
}

function startLiveBuild(cwd: string): CacheEntry {
  const entry: CacheEntry = {
    expiresAt: null,
    index: buildIndex(cwd).then((index) => {
      entry.expiresAt = Date.now() + TTL_MS
      persistBuiltIndex(cwd, index)
      if (indexes.get(cwd) !== entry) return index
      for (const [key, candidate] of indexes) {
        if (indexes.size <= MAX_CACHED_PROJECTS) break
        if (candidate.expiresAt !== null) indexes.delete(key)
      }
      return index
    }, (error) => {
      if (indexes.get(cwd) === entry) indexes.delete(cwd)
      throw error
    })
  }
  indexes.delete(cwd)
  indexes.set(cwd, entry)
  return entry
}

function scheduleSilentRefresh(cwd: string): void {
  if (backgroundRefreshing.has(cwd)) return
  backgroundRefreshing.add(cwd)
  void buildIndex(cwd)
    .then((index) => {
      persistBuiltIndex(cwd, index)
      const freshEntry: CacheEntry = {
        index: Promise.resolve(index),
        expiresAt: Date.now() + TTL_MS
      }
      indexes.delete(cwd)
      indexes.set(cwd, freshEntry)
      for (const [key, candidate] of indexes) {
        if (indexes.size <= MAX_CACHED_PROJECTS) break
        if (candidate.expiresAt !== null) indexes.delete(key)
      }
    })
    .catch(() => {})
    .finally(() => {
      backgroundRefreshing.delete(cwd)
    })
}

async function getIndex(cwd: string, refresh: boolean): Promise<FileIndex> {
  const cached = indexes.get(cwd)
  if (cached && (cached.expiresAt === null || (!refresh && cached.expiresAt > Date.now()))) {
    indexes.delete(cwd)
    indexes.set(cwd, cached)
    return cached.index
  }

  // SWR fast path: on cold start (no in-memory index yet), hydrate instantly from local persistent cache
  // and kick off a silent background refresh for subsequent `#` queries.
  if (!cached && !refresh && persistedCacheStore) {
    const persisted = await persistedCacheStore.getFileSearch(cwd).catch(() => null)
    if (persisted && persisted.items.length > 0) {
      const swrIndex = indexFromItems(persisted.items, persisted.truncated)
      const swrEntry: CacheEntry = {
        index: Promise.resolve(swrIndex),
        expiresAt: Date.now() + TTL_MS
      }
      indexes.set(cwd, swrEntry)
      scheduleSilentRefresh(cwd)
      return swrIndex
    }
  }

  return startLiveBuild(cwd).index
}

export function invalidateFileIndex(cwd?: string): void {
  if (cwd === undefined) return indexes.clear()
  if (!indexes.size) return
  let dir = resolve(cwd)
  try { dir = fs.realpathSync(dir) } catch { /* The path may have been removed. */ }
  for (const key of indexes.keys()) {
    if (isInside(dir, key) || isInside(key, dir)) indexes.delete(key)
  }
}

export async function searchProjectFiles(request: FileSearchRequest): Promise<FileSearchResponse> {
  if (!request || typeof request.cwd !== 'string' || !isAbsolute(request.cwd) || request.cwd.includes('\0')
    || typeof request.query !== 'string') throw new Error('Invalid file search request.')
  const cwd = await realpath(request.cwd).catch(() => null)
  if (!cwd) throw new Error('Project directory is unavailable.')
  const requestedLimit = request.limit
  const limit = typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
    ? Math.min(50, Math.max(1, Math.trunc(requestedLimit)))
    : 20
  const index = await getIndex(cwd, request.refresh === true)
  const query = request.query.slice(0, 120).trim()
  return {
    items: query
      ? fuzzysort.go(query, index.names, { limit, threshold: 0 }).map(({ obj, indexes }) => ({ ...obj, indexes: [...indexes] }))
      : index.defaults.slice(0, limit).map((item) => ({ ...item, indexes: [] })),
    truncated: index.truncated
  }
}
