import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES } from '@shared/editor'
import { invalidateFileIndex, searchProjectFiles, setFileSearchCacheStore } from './fileSearch'
import { WorkspaceCacheStore } from './workspaceCache'

const dirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  setFileSearchCacheStore(null)
  invalidateFileIndex()
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 })
  }
})

describe('WorkspaceCacheStore', () => {
  it('persists only shallow root + expandedDirs entries for tree snapshots', async () => {
    const userData = makeTempDir('agentswitch-cache-ud-')
    const store = new WorkspaceCacheStore(userData)
    const proj = '/tmp/proj-alpha'

    await store.saveTree(proj, {
      rootRealDir: proj,
      expandedDirs: [`${proj}/src`],
      entriesByDir: {
        [proj]: [{ name: 'src', path: `${proj}/src`, relPath: 'src', isDirectory: true }],
        [`${proj}/src`]: [{ name: 'index.ts', path: `${proj}/src/index.ts`, relPath: 'src/index.ts', isDirectory: false }],
        [`${proj}/collapsed`]: [{ name: 'secret.ts', path: `${proj}/collapsed/secret.ts`, relPath: 'collapsed/secret.ts', isDirectory: false }]
      },
      updatedAt: 1000
    })

    const snap = await store.getSnapshot(proj)
    expect(snap?.tree?.expandedDirs).toEqual([`${proj}/src`])
    expect(Object.keys(snap?.tree?.entriesByDir ?? {}).sort()).toEqual([proj, `${proj}/src`])
    expect(snap?.tree?.entriesByDir[`${proj}/collapsed`]).toBeUndefined()
  })

  it('persists active tab under 512KB, skips >512KB active tab, and keeps unsaved drafts', async () => {
    const userData = makeTempDir('agentswitch-cache-ed-')
    const store = new WorkspaceCacheStore(userData)
    const proj = '/tmp/proj-beta'

    await store.saveEditor(
      proj,
      {
        path: `${proj}/a.ts`,
        realPath: `${proj}/a.ts`,
        content: 'const a = 1\n',
        mtimeMs: 12345,
        size: 12,
        eol: 'LF',
        language: 'typescript',
        updatedAt: 1000
      },
      {
        [`${proj}/b.ts`]: {
          content: 'unsaved draft',
          savedContent: 'original',
          mtimeMs: 999,
          size: 8,
          eol: 'LF',
          language: 'typescript',
          updatedAt: 1000
        }
      }
    )

    const snap1 = await store.getSnapshot(proj)
    expect(snap1?.activeTab?.content).toBe('const a = 1\n')
    expect(snap1?.unsavedDrafts[`${proj}/b.ts`]?.content).toBe('unsaved draft')

    // Active tab > 512KB must not be persisted.
    await store.saveEditor(
      proj,
      {
        path: `${proj}/big.ts`,
        realPath: `${proj}/big.ts`,
        content: 'x'.repeat(WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES + 10),
        mtimeMs: 555,
        size: WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES + 10,
        eol: 'LF',
        language: 'typescript',
        updatedAt: 2000
      },
      {}
    )

    const snap2 = await store.getSnapshot(proj)
    expect(snap2?.activeTab).toBeNull()
  })

  it('evicts projects untouched for more than 30 days', async () => {
    const userData = makeTempDir('agentswitch-cache-ttl-')
    let now = 1_000_000
    const ttlMs = 30 * 24 * 60 * 60 * 1000
    const store = new WorkspaceCacheStore(userData, ttlMs, () => now)
    const proj = '/tmp/proj-old'

    await store.saveTree(proj, {
      rootRealDir: proj,
      expandedDirs: [],
      entriesByDir: { [proj]: [] },
      updatedAt: now
    })
    expect(await store.getSnapshot(proj)).not.toBeNull()

    // Advance clock past 30 days.
    now += ttlMs + 1000
    const removed = await store.pruneExpired()
    expect(removed).toBe(1)
    expect(await store.getSnapshot(proj)).toBeNull()
  })

  it('hydrates # file search from persisted SWR cache on cold start and refreshes in background', async () => {
    const userData = makeTempDir('agentswitch-cache-fs-')
    const proj = realpathSync(makeTempDir('agentswitch-proj-fs-'))
    writeFileSync(join(proj, 'live.ts'), 'export const live = 1\n')

    const store = new WorkspaceCacheStore(userData)
    await store.saveFileSearch(proj, {
      items: [{ relPath: 'cached-only.ts', name: 'cached-only.ts', dir: '' }],
      truncated: false,
      updatedAt: Date.now()
    })
    setFileSearchCacheStore(store)
    invalidateFileIndex()

    // First call hits persisted SWR cache immediately.
    const swrRes = await searchProjectFiles({ cwd: proj, query: 'cached-only' })
    expect(swrRes.items.map((i) => i.relPath)).toContain('cached-only.ts')

    // Wait briefly for silent background refresh to discover live.ts.
    await new Promise((r) => setTimeout(r, 200))
    const liveRes = await searchProjectFiles({ cwd: proj, query: 'live' })
    expect(liveRes.items.map((i) => i.relPath)).toContain('live.ts')
  })
})
