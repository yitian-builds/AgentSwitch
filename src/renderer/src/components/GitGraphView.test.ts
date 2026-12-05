import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { GitMutationResult, GitStatus } from '@shared/types'

vi.hoisted(() => {
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) }
  }
  const matchMedia = vi.fn(() => ({ matches: false }))
  Object.assign(globalThis, {
    localStorage,
    matchMedia,
    document: {
      documentElement: { lang: '', classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() }, dataset: {}, style: {} },
      body: { style: {} },
      hasFocus: () => true
    },
    window: {
      localStorage,
      location: { search: '?window=git' },
      innerWidth: 1280,
      innerHeight: 820,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia,
      agentswitch: {
        theme: { get: () => ({ mode: 'system', dark: false }), onChanged: vi.fn(() => () => {}) },
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) },
        chat: { onEvent: vi.fn(() => () => {}) },
        usage: { get: vi.fn(async () => null), onChanged: vi.fn(() => () => {}) },
        git: {
          graph: vi.fn(async () => ({
            ok: true,
            commits: [],
            branches: [],
            headHash: 'abc1234',
            dirty: false,
            uncommittedCount: 0,
            hasMore: false,
            nextSkip: 0
          })),
          commitDetail: vi.fn(async () => ({ ok: false, error: 'not needed' })),
          refs: vi.fn(async () => ({ ok: true, localBranches: [], remoteBranches: [], tags: [], stashes: [] }))
        }
      }
    }
  })
})

vi.mock('../state/AppContext', () => ({
  useAppActions: () => ({ toast: vi.fn(), confirm: vi.fn(async () => true) }),
  useAppLayout: () => ({ platform: 'darwin', isFullScreen: false }),
  useAppOverlays: () => ({ confirmState: null })
}))

vi.mock('../state/workspaceIoGate', () => ({
  useWindowActive: () => true
}))

import { GitGraphView } from './GitGraphView'

type RepoStatus = Extract<GitStatus, { repo: true }>

const sampleStatus: RepoStatus = {
  repo: true,
  repoPath: '/Users/yitian/Project/XSeamlessTranslator',
  branch: 'main',
  detached: null,
  upstream: 'origin/main',
  ahead: 1,
  behind: 0,
  dirty: true,
  staged: 2,
  unstaged: 1,
  untracked: 0,
  remotes: ['origin'],
  inProgress: null,
  conflicts: 0,
  stashCount: 1,
  headCommit: {
    hash: '1234567890abcdef1234567890abcdef12345678',
    shortHash: '1234567',
    subject: 'Initial commit',
    message: 'Initial commit',
    hasParent: true
  },
  atRoot: true,
  branches: [{ name: 'main', remote: null }]
}

describe('GitGraphView standalone window top toolbar drag & no-drag hit regions', () => {
  it('keeps the header shell, repository title, and middle spacer draggable while scoping no-drag strictly to interactive buttons', () => {
    const okResult: GitMutationResult = { ok: true }
    const html = renderToStaticMarkup(
      createElement(GitGraphView, {
        dir: '/Users/yitian/Project/XSeamlessTranslator',
        open: true,
        standalone: true,
        initialView: 'history',
        onClose: vi.fn(),
        onExited: vi.fn(),
        onViewChanges: vi.fn(),
        gitRevision: 1,
        remote: {
          status: sampleStatus,
          disabled: false,
          pending: null,
          run: vi.fn(async () => okResult),
          refresh: vi.fn()
        }
      })
    )

    // Extract the top <header data-git-workbench-header ...>...</header> block
    const headerMatch = html.match(/<header[^>]*data-git-workbench-header[^>]*>[\s\S]*?<\/header>/)
    expect(headerMatch).not.toBeNull()
    const headerHtml = headerMatch![0]

    // 1. Header shell must declare `drag` and `select-none`, and never `no-drag` or scroll containers
    const headerOpenTag = headerHtml.match(/^<header[^>]*>/)?.[0] ?? ''
    expect(headerOpenTag).toContain('drag')
    expect(headerOpenTag).toContain('select-none')
    expect(headerOpenTag).not.toContain('no-drag')
    expect(headerHtml).not.toContain('overflow-x-auto')
    expect(headerHtml).not.toContain('overflow-auto')

    // 2. Repository title (`XSeamlessTranslator`) must be draggable (`drag`) and not `no-drag`
    const titleTag = headerHtml.match(/<h2[^>]*id="git-workspace-title"[^>]*>/)?.[0] ?? ''
    expect(titleTag).toContain('drag')
    expect(titleTag).not.toContain('no-drag')
    expect(headerHtml).toContain('XSeamlessTranslator')

    // 3. Action groups container and trailing container must NOT have `no-drag` or `flex-1`
    const actionsWrapperTag = headerHtml.match(/<div[^>]*data-git-header-actions[^>]*>/)?.[0] ?? ''
    expect(actionsWrapperTag).not.toContain('no-drag')
    expect(actionsWrapperTag).not.toContain('flex-1')

    const trailingWrapperTag = headerHtml.match(/<div[^>]*data-git-header-trailing[^>]*>/)?.[0] ?? ''
    expect(trailingWrapperTag).not.toContain('no-drag')
    expect(trailingWrapperTag).not.toContain('flex-1')

    // 4. Middle stretch spacer between `标签` and `定位到 HEAD` must explicitly be `drag`, `h-full`, `flex-1`
    const spacerTag = headerHtml.match(/<div[^>]*data-git-header-drag-spacer[^>]*>/)?.[0] ?? ''
    expect(spacerTag).toContain('drag')
    expect(spacerTag).toContain('h-full')
    expect(spacerTag).toContain('flex-1')
    expect(spacerTag).not.toContain('no-drag')

    // Verify DOM order inside header: `标签` button -> draggable spacer -> `定位到 HEAD` button
    const tagIdx = headerHtml.indexOf('标签')
    const spacerIdx = headerHtml.indexOf('data-git-header-drag-spacer')
    const locateHeadIdx = headerHtml.indexOf('定位到 HEAD')
    expect(tagIdx).toBeGreaterThan(0)
    expect(spacerIdx).toBeGreaterThan(tagIdx)
    expect(locateHeadIdx).toBeGreaterThan(spacerIdx)

    // 5. Every <button> inside the top header must explicitly include `no-drag`
    const buttonTags = headerHtml.match(/<button[^>]*>/g) ?? []
    expect(buttonTags.length).toBeGreaterThanOrEqual(10)
    for (const btnTag of buttonTags) {
      expect(btnTag).toContain('no-drag')
    }
  })
})
