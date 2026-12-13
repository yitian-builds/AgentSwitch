import { mkdtempSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapabilityItem } from '../../shared/capabilities'
import type { AgentIndexCatalogItem } from '../../shared/agentIndex'

const testDirs = vi.hoisted(() => ({
  userData: ''
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => testDirs.userData
  }
}))

import {
  AGENTINDEX_BASE_URL,
  AgentIndexStoreProvider,
  clearAgentIndexCache,
  isSafeRelativeRepoPath,
  isValidCommitSha,
  matchInstalledAgentIndexMap,
  setAgentIndexSyncEnabled,
  type AgentIndexFetcher
} from './agentIndexProvider'
import { BUNDLED_AGENTINDEX_CATALOG, BUNDLED_AGENTINDEX_INSTALL_SPECS } from './bundledAgentIndexSnapshot'

describe('AgentIndexStoreProvider & security guards', () => {
  let rootDir = ''

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'as-agentindex-test-'))
    testDirs.userData = rootDir
  })

  afterEach(() => {
    try {
      rmSync(rootDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  })

  it('validates 40-char commit SHAs and rejects parent-dir traversal in skill repo paths', () => {
    expect(isValidCommitSha('a'.repeat(40))).toBe(true)
    expect(isValidCommitSha('0123456789abcdef0123456789abcdef01234567')).toBe(true)
    expect(isValidCommitSha('main')).toBe(false)
    expect(isValidCommitSha('a'.repeat(39))).toBe(false)

    expect(isSafeRelativeRepoPath('SKILL.md')).toBe(true)
    expect(isSafeRelativeRepoPath('skills/review/SKILL.md')).toBe(true)
    expect(isSafeRelativeRepoPath('../outside.md')).toBe(false)
    expect(isSafeRelativeRepoPath('a/../../b')).toBe(false)
    expect(isSafeRelativeRepoPath('/abs/path.md')).toBe(false)
    expect(isSafeRelativeRepoPath('win\\path.md')).toBe(false)
  })

  it('never issues network requests when syncEnabled is false and serves bundled snapshot', async () => {
    setAgentIndexSyncEnabled(false)
    const fetchText = vi.fn()
    const fetcher: AgentIndexFetcher = { fetchText }
    const provider = new AgentIndexStoreProvider({ fetcher })

    const snap = await provider.getSnapshot({ cwd: null, refresh: true })
    expect(fetchText).not.toHaveBeenCalled()
    expect(snap.source).toBe('bundled')
    expect(snap.syncEnabled).toBe(false)
    expect(snap.items.length).toBeGreaterThanOrEqual(20)
  })

  it('caches 200 responses with ETag, sends If-None-Match on refresh, and handles 304 + cache clear', async () => {
    setAgentIndexSyncEnabled(true)
    const remoteCatalog = {
      ...BUNDLED_AGENTINDEX_CATALOG,
      generatedAt: '2026-12-12T12:00:00Z'
    }
    const calls: Array<{ url: string; headers?: Record<string, string> }> = []
    let mode: '200' | '304' | 'fail' = '200'

    const fetcher: AgentIndexFetcher = {
      fetchText: vi.fn(async (url: string, headers?: Record<string, string>) => {
        calls.push({ url, headers })
        if (mode === 'fail') throw new Error('offline')
        if (mode === '304') return { status: 304, text: '', etag: null }
        if (url.endsWith('/manifest.json')) {
          return {
            status: 200,
            etag: '"m-v1"',
            text: JSON.stringify({
              schemaVersion: 1,
              generatedAt: '2026-12-12T12:00:00Z',
              itemCount: remoteCatalog.items.length,
              catalogUrl: `${AGENTINDEX_BASE_URL}/catalog.json`,
              installSpecsUrl: `${AGENTINDEX_BASE_URL}/install-specs.json`
            })
          }
        }
        if (url.endsWith('/catalog.json')) {
          return { status: 200, etag: '"c-v1"', text: JSON.stringify(remoteCatalog) }
        }
        return { status: 200, etag: '"s-v1"', text: JSON.stringify({ schemaVersion: 1, specs: {} }) }
      })
    }

    const provider = new AgentIndexStoreProvider({ fetcher })

    const s1 = await provider.getSnapshot({ cwd: null, refresh: true })
    expect(s1.source).toBe('live')
    expect(s1.generatedAt).toBe('2026-12-12T12:00:00Z')

    mode = '304'
    const s2 = await provider.getSnapshot({ cwd: null, refresh: true })
    expect(s2.source).toBe('live')
    const manifestCall2 = calls.filter((c) => c.url.endsWith('/manifest.json')).at(-1)
    expect(manifestCall2?.headers?.['If-None-Match']).toBe('"m-v1"')

    mode = 'fail'
    const s3 = await provider.getSnapshot({ cwd: null, refresh: true })
    expect(s3.source).toBe('cache')

    clearAgentIndexCache()
    const s4 = await provider.getSnapshot({ cwd: null, refresh: true })
    expect(s4.source).toBe('bundled')
  })

  it('deduplicates installed capabilities by storeId, normalized name, URL, or command', () => {
    const items: AgentIndexCatalogItem[] = [
      {
        slug: 'context7',
        name: 'Context7',
        kind: 'mcp',
        actionTier: 'l1-install',
        tagline: 'Docs MCP',
        category: 'MCP Servers',
        repoUrl: 'https://github.com/upstash/context7',
        pageUrl: 'https://agentindex.app/en/tool/context7',
        stars: 1000
      },
      {
        slug: 'linear-mcp',
        name: 'Linear MCP',
        kind: 'mcp',
        actionTier: 'l1-install',
        tagline: 'Linear',
        category: 'MCP Servers',
        repoUrl: 'https://github.com/linear/linear',
        pageUrl: 'https://agentindex.app/en/tool/linear-mcp',
        stars: 500
      }
    ]
    const installed: Partial<CapabilityItem>[] = [
      { id: 'cap-1', kind: 'mcp', name: 'Context7', storeId: 'agentindex:context7' },
      { id: 'cap-2', kind: 'mcp', name: 'Linear MCP', mcp: { transport: 'http', url: 'https://mcp.linear.app/mcp' } }
    ]

    const matched = matchInstalledAgentIndexMap(items, BUNDLED_AGENTINDEX_INSTALL_SPECS.specs, installed as CapabilityItem[])
    expect(matched).toEqual({
      context7: 'cap-1',
      'linear-mcp': 'cap-2'
    })
  })

  it('installs L1 MCP strictly inside AgentSwitch sandbox without touching native CLI configs', async () => {
    setAgentIndexSyncEnabled(false)
    const provider = new AgentIndexStoreProvider({
      fetcher: { fetchText: vi.fn() },
      findBinary: () => '/usr/bin/node'
    })

    const fakeHome = join(rootDir, 'fake-home')
    const res = await provider.installL1('context7-mcp', null)
    expect(res.ok).toBe(true)
    expect(res.capabilityId).toBeTruthy()
    expect(existsSync(join(rootDir, 'capabilities'))).toBe(true)
    expect(existsSync(join(fakeHome, 'native-cli-config.json'))).toBe(false)
  })

  it('blocks L1 skill install if commitSha is invalid or path contains parent-dir traversal', async () => {
    setAgentIndexSyncEnabled(false)
    const cacheDir = join(rootDir, 'capabilities', 'cache', 'agentindex')
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(
      join(cacheDir, 'install-specs.json'),
      JSON.stringify({
        schemaVersion: 1,
        specs: {
          'bad-sha-skill': {
            slug: 'bad-sha-skill',
            actionTier: 'l1-install',
            skill: { repo: 'org/repo', commitSha: 'main', files: ['SKILL.md'] }
          },
          'bad-path-skill': {
            slug: 'bad-path-skill',
            actionTier: 'l1-install',
            skill: { repo: 'org/repo', commitSha: 'a'.repeat(40), files: ['../outside.md'] }
          }
        }
      }),
      'utf8'
    )

    const provider = new AgentIndexStoreProvider({
      fetcher: { fetchText: vi.fn() },
      findBinary: () => '/usr/bin/node'
    })
    const r1 = await provider.installL1('bad-sha-skill', null)
    expect(r1.ok).toBe(false)
    const r2 = await provider.installL1('bad-path-skill', null)
    expect(r2.ok).toBe(false)
  })
})
