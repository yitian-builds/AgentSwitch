import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  WorkspaceActiveTabCache,
  WorkspaceCacheSnapshot,
  WorkspaceFileSearchCache,
  WorkspaceTreeCache,
  WorkspaceUnsavedDraftCache
} from '@shared/editor'
import { WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES, WORKSPACE_CACHE_TTL_MS } from '@shared/editor'

interface CacheIndexEntry {
  projectDir: string
  lastAccessedAt: number
}

type CacheIndexMap = Record<string, CacheIndexEntry>

interface PersistedProjectCacheFile {
  version: 1
  projectDir: string
  lastAccessedAt: number
  tree?: WorkspaceTreeCache | null
  activeTab?: WorkspaceActiveTabCache | null
  unsavedDrafts?: Record<string, WorkspaceUnsavedDraftCache>
  fileSearch?: WorkspaceFileSearchCache | null
}

const MAX_UNSAVED_DRAFT_BYTES = 2 * 1024 * 1024
const MAX_UNSAVED_DRAFTS = 16
const MAX_CACHED_EXPANDED_DIRS = 200
const MAX_CACHED_ENTRIES_PER_DIR = 1000
const MAX_CACHED_SEARCH_ITEMS = 50_000

function normalizeDir(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '') || dir
}

function projectHash(projectDir: string): string {
  return createHash('sha256').update(normalizeDir(projectDir)).digest('hex').slice(0, 24)
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(data), 'utf8')
  await rename(tmp, filePath)
}

/**
 * Lightweight per-project persistent SWR cache stored in Electron's local `userData` directory
 * (`Application Support/AgentSwitch/workspace-cache/`).
 * - Never touches the project's own disk (safe for external SSDs, NAS, cloud-synced folders).
 * - Automatically evicts project caches untouched for > 30 days.
 */
export class WorkspaceCacheStore {
  private readonly cacheDir: string
  private readonly indexPath: string
  private dirReady = false
  private indexLoaded = false
  private index: CacheIndexMap = {}
  private lastPruneAt = 0
  private readonly writeQueue = new Map<string, Promise<void>>()

  constructor(
    userDataDir: string,
    private readonly ttlMs = WORKSPACE_CACHE_TTL_MS,
    private readonly nowFn: () => number = () => Date.now()
  ) {
    this.cacheDir = join(userDataDir, 'workspace-cache')
    this.indexPath = join(this.cacheDir, 'index.json')
  }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return
    await mkdir(this.cacheDir, { recursive: true })
    this.dirReady = true
  }

  private async loadIndex(): Promise<void> {
    if (this.indexLoaded) return
    this.indexLoaded = true
    try {
      const raw = await readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.index = parsed as CacheIndexMap
      }
    } catch {
      this.index = {}
    }
  }

  private async saveIndex(): Promise<void> {
    await this.ensureDir()
    await atomicWriteJson(this.indexPath, this.index).catch(() => {})
  }

  private filePathFor(hash: string): string {
    return join(this.cacheDir, `${hash}.json`)
  }

  private enqueue(hash: string, task: () => Promise<void>): Promise<void> {
    const prev = this.writeQueue.get(hash) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(task)
    this.writeQueue.set(hash, next)
    void next.catch(() => {}).finally(() => {
      if (this.writeQueue.get(hash) === next) this.writeQueue.delete(hash)
    })
    return next
  }

  private async readProjectFile(hash: string): Promise<PersistedProjectCacheFile | null> {
    try {
      const raw = await readFile(this.filePathFor(hash), 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedProjectCacheFile>
      if (!parsed || parsed.version !== 1 || typeof parsed.projectDir !== 'string') return null
      return {
        version: 1,
        projectDir: parsed.projectDir,
        lastAccessedAt: typeof parsed.lastAccessedAt === 'number' ? parsed.lastAccessedAt : 0,
        tree: parsed.tree ?? null,
        activeTab: parsed.activeTab ?? null,
        unsavedDrafts: parsed.unsavedDrafts && typeof parsed.unsavedDrafts === 'object' ? parsed.unsavedDrafts : {},
        fileSearch: parsed.fileSearch ?? null
      }
    } catch {
      return null
    }
  }

  private async touch(hash: string, projectDir: string): Promise<void> {
    await this.loadIndex()
    const now = this.nowFn()
    this.index[hash] = { projectDir: normalizeDir(projectDir), lastAccessedAt: now }
    await this.saveIndex()
    if (now - this.lastPruneAt > 6 * 3600_000) {
      this.lastPruneAt = now
      void this.pruneExpired().catch(() => {})
    }
  }

  async getSnapshot(projectDir: string): Promise<WorkspaceCacheSnapshot | null> {
    if (!projectDir) return null
    const hash = projectHash(projectDir)
    const file = await this.readProjectFile(hash)
    if (!file) return null
    const now = this.nowFn()
    if (file.lastAccessedAt > 0 && now - file.lastAccessedAt > this.ttlMs) {
      void this.deleteProject(hash).catch(() => {})
      return null
    }
    void this.touch(hash, projectDir).catch(() => {})
    return {
      projectDir: file.projectDir,
      tree: file.tree ?? null,
      activeTab: file.activeTab ?? null,
      unsavedDrafts: file.unsavedDrafts ?? {}
    }
  }

  async saveTree(projectDir: string, tree: WorkspaceTreeCache): Promise<void> {
    if (!projectDir) return
    const hash = projectHash(projectDir)
    const expandedDirs = [...new Set(tree.expandedDirs)].slice(0, MAX_CACHED_EXPANDED_DIRS)
    const entriesByDir: WorkspaceTreeCache['entriesByDir'] = {}
    const rootKeys = new Set<string>([projectDir, normalizeDir(projectDir)])
    if (tree.rootRealDir) {
      rootKeys.add(tree.rootRealDir)
      rootKeys.add(normalizeDir(tree.rootRealDir))
    }
    const allowedKeys = new Set<string>([...rootKeys, ...expandedDirs, ...expandedDirs.map(normalizeDir)])
    for (const [dirKey, entries] of Object.entries(tree.entriesByDir)) {
      if (!allowedKeys.has(dirKey) && !allowedKeys.has(normalizeDir(dirKey))) continue
      if (Array.isArray(entries)) {
        entriesByDir[dirKey] = entries.slice(0, MAX_CACHED_ENTRIES_PER_DIR)
      }
    }
    const sanitized: WorkspaceTreeCache = {
      rootRealDir: tree.rootRealDir,
      expandedDirs,
      entriesByDir,
      updatedAt: tree.updatedAt || this.nowFn()
    }
    await this.enqueue(hash, async () => {
      await this.ensureDir()
      const existing = await this.readProjectFile(hash)
      const now = this.nowFn()
      const next: PersistedProjectCacheFile = {
        version: 1,
        projectDir: normalizeDir(projectDir),
        lastAccessedAt: now,
        tree: sanitized,
        activeTab: existing?.activeTab ?? null,
        unsavedDrafts: existing?.unsavedDrafts ?? {},
        fileSearch: existing?.fileSearch ?? null
      }
      await atomicWriteJson(this.filePathFor(hash), next)
      await this.touch(hash, projectDir)
    })
  }

  async saveEditor(
    projectDir: string,
    activeTab: WorkspaceActiveTabCache | null,
    unsavedDrafts: Record<string, WorkspaceUnsavedDraftCache>
  ): Promise<void> {
    if (!projectDir) return
    const hash = projectHash(projectDir)
    const sanitizedActive =
      activeTab && Buffer.byteLength(activeTab.content, 'utf8') <= WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES
        ? activeTab
        : null
    const sanitizedDrafts: Record<string, WorkspaceUnsavedDraftCache> = {}
    let draftCount = 0
    for (const [path, draft] of Object.entries(unsavedDrafts ?? {})) {
      if (draftCount >= MAX_UNSAVED_DRAFTS) break
      if (!draft || typeof draft.content !== 'string' || typeof draft.savedContent !== 'string') continue
      if (Buffer.byteLength(draft.content, 'utf8') > MAX_UNSAVED_DRAFT_BYTES) continue
      sanitizedDrafts[path] = draft
      draftCount++
    }

    await this.enqueue(hash, async () => {
      await this.ensureDir()
      const existing = await this.readProjectFile(hash)
      const now = this.nowFn()
      const next: PersistedProjectCacheFile = {
        version: 1,
        projectDir: normalizeDir(projectDir),
        lastAccessedAt: now,
        tree: existing?.tree ?? null,
        activeTab: sanitizedActive,
        unsavedDrafts: sanitizedDrafts,
        fileSearch: existing?.fileSearch ?? null
      }
      await atomicWriteJson(this.filePathFor(hash), next)
      await this.touch(hash, projectDir)
    })
  }

  async getFileSearch(projectDir: string): Promise<WorkspaceFileSearchCache | null> {
    if (!projectDir) return null
    const hash = projectHash(projectDir)
    const file = await this.readProjectFile(hash)
    if (!file?.fileSearch) return null
    const now = this.nowFn()
    if (file.lastAccessedAt > 0 && now - file.lastAccessedAt > this.ttlMs) {
      void this.deleteProject(hash).catch(() => {})
      return null
    }
    return file.fileSearch
  }

  async saveFileSearch(projectDir: string, fileSearch: WorkspaceFileSearchCache): Promise<void> {
    if (!projectDir) return
    const hash = projectHash(projectDir)
    const sanitized: WorkspaceFileSearchCache = {
      items: fileSearch.items.slice(0, MAX_CACHED_SEARCH_ITEMS),
      truncated: fileSearch.truncated,
      updatedAt: fileSearch.updatedAt || this.nowFn()
    }
    await this.enqueue(hash, async () => {
      await this.ensureDir()
      const existing = await this.readProjectFile(hash)
      const now = this.nowFn()
      const next: PersistedProjectCacheFile = {
        version: 1,
        projectDir: normalizeDir(projectDir),
        lastAccessedAt: now,
        tree: existing?.tree ?? null,
        activeTab: existing?.activeTab ?? null,
        unsavedDrafts: existing?.unsavedDrafts ?? {},
        fileSearch: sanitized
      }
      await atomicWriteJson(this.filePathFor(hash), next)
      await this.touch(hash, projectDir)
    })
  }

  async pruneExpired(): Promise<number> {
    await this.loadIndex()
    const now = this.nowFn()
    let removed = 0
    for (const [hash, entry] of Object.entries(this.index)) {
      if (now - entry.lastAccessedAt > this.ttlMs) {
        await this.deleteProject(hash)
        removed++
      }
    }
    // Also clean orphan json files not in index if older than TTL.
    try {
      const files = await readdir(this.cacheDir)
      for (const name of files) {
        if (!name.endsWith('.json') || name === 'index.json') continue
        const hash = name.slice(0, -5)
        if (this.index[hash]) continue
        const data = await this.readProjectFile(hash)
        if (!data || (data.lastAccessedAt > 0 && now - data.lastAccessedAt > this.ttlMs)) {
          await unlink(this.filePathFor(hash)).catch(() => {})
          removed++
        }
      }
    } catch {
      /* cache dir may not exist yet */
    }
    return removed
  }

  private async deleteProject(hash: string): Promise<void> {
    delete this.index[hash]
    await unlink(this.filePathFor(hash)).catch(() => {})
    await this.saveIndex()
  }
}
