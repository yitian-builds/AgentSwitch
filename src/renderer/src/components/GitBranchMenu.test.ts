import { createElement, isValidElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { GitMutationResult, GitStatus } from '@shared/types'

const { windowListeners } = vi.hoisted(() => {
  const windowListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) }
  }
  Object.assign(globalThis, {
    HTMLButtonElement: class HTMLButtonElement {},
    localStorage,
    document: {
      documentElement: { lang: '' },
      body: {},
      activeElement: null
    },
    window: {
      localStorage,
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: vi.fn((type: string, fn: (...args: unknown[]) => void) => {
        let set = windowListeners.get(type)
        if (!set) {
          set = new Set()
          windowListeners.set(type, set)
        }
        set.add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: (...args: unknown[]) => void) => {
        windowListeners.get(type)?.delete(fn)
      }),
      agentswitch: {
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) },
        chat: { onEvent: vi.fn(() => () => {}) }
      }
    }
  })
  return { windowListeners }
})

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>()
  return {
    ...actual,
    createPortal: (node: ReactNode) => node
  }
})

vi.mock('../state/AppContext', () => ({
  useAppActions: () => ({ confirm: vi.fn(async () => true) })
}))

vi.mock('../state/settings', () => ({
  useSettings: () => ({ gitPullStrategy: 'merge', gitFetchPrune: true }),
  setSetting: vi.fn()
}))

import { computeComposerPopoverGeometry } from '../lib/floatingPosition'
import {
  computeGitBranchPopoverColumns,
  GIT_POPOVER_GRID_MIN_WIDTH,
  GitBranchMenu,
  selectGitMenuBranches,
  type GitBranchMenuProps
} from './GitBranchMenu'

type RepoStatus = Extract<GitStatus, { repo: true }>

const sampleStatus: RepoStatus = {
  repo: true,
  repoPath: '/repo',
  branch: 'main',
  detached: null,
  upstream: 'origin/main',
  ahead: 1,
  behind: 2,
  dirty: true,
  staged: 3,
  unstaged: 5,
  untracked: 2,
  remotes: ['origin'],
  inProgress: null,
  conflicts: 0,
  stashCount: 0,
  headCommit: null,
  atRoot: true,
  branches: [
    { name: 'main', remote: null },
    { name: 'feature/git-popover', remote: null },
    { name: 'fix/layout', remote: null },
    { name: 'origin/main', remote: 'origin' },
    { name: 'origin/release/v1', remote: 'origin' }
  ]
}

const okResult: GitMutationResult = { ok: true }

function makeProps(overrides: Partial<GitBranchMenuProps> = {}): GitBranchMenuProps {
  return {
    status: sampleStatus,
    disabled: false,
    pending: null,
    run: vi.fn(async () => okResult),
    initialOpen: true,
    onViewChanges: vi.fn(),
    onViewHistory: vi.fn(),
    ...overrides
  }
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = []
): ReactElement<Record<string, unknown>>[] {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out)
    return out
  }
  if (!isValidElement(node)) return out
  const el = node as ReactElement<Record<string, unknown>>
  if (predicate(el)) out.push(el)
  if (el.props?.children) collectElements(el.props.children as ReactNode, predicate, out)
  return out
}

describe('GitBranchMenu geometry sync & responsive breakpoints', () => {
  it('syncs popover width 1:1 with the bottom composer card and switches 2 cols (>= 680px) vs 1 col (< 680px)', () => {
    const wide = computeComposerPopoverGeometry({
      anchor: { left: 260, right: 1300, top: 720, bottom: 752 },
      viewportWidth: 1600,
      mode: 'match'
    })
    expect(wide).toEqual({ left: 260, width: 1040, maxWidth: 1040 })
    expect(computeGitBranchPopoverColumns(wide.width)).toBe(2)

    const splitPane = computeComposerPopoverGeometry({
      anchor: { left: 48, right: 568, top: 720, bottom: 752 },
      viewportWidth: 1440,
      mode: 'match'
    })
    expect(splitPane).toEqual({ left: 48, width: 520, maxWidth: 520 })
    expect(computeGitBranchPopoverColumns(splitPane.width)).toBe(1)
    expect(computeGitBranchPopoverColumns(GIT_POPOVER_GRID_MIN_WIDTH)).toBe(2)
    expect(computeGitBranchPopoverColumns(GIT_POPOVER_GRID_MIN_WIDTH - 1)).toBe(1)
  })
})

describe('selectGitMenuBranches (local/remote tabs & cross-scope search)', () => {
  it('filters by local or remote tab when search query is empty', () => {
    const locals = selectGitMenuBranches(sampleStatus.branches, '', 'local', 'main')
    expect(locals.map((b) => b.name)).toEqual(['main', 'feature/git-popover', 'fix/layout'])

    const remotes = selectGitMenuBranches(sampleStatus.branches, '', 'remote', 'main')
    expect(remotes.map((b) => b.name)).toEqual(['origin/main', 'origin/release/v1'])
  })

  it('searches across both local and remote branches automatically when query is non-empty', () => {
    const matchedRemote = selectGitMenuBranches(sampleStatus.branches, 'release', 'local', 'main')
    expect(matchedRemote.map((b) => b.name)).toEqual(['origin/release/v1'])

    const matchedBoth = selectGitMenuBranches(sampleStatus.branches, 'main', 'local', 'main')
    expect(matchedBoth.map((b) => b.name)).toEqual(['main', 'origin/main'])
  })
})

describe('GitBranchMenu 3-section wide card rendering & design guards', () => {
  it('renders frameless top bar, 2-col/1-col responsive grid, 38px footer, and zero backdrop-blur or blue search box', () => {
    const html = renderToStaticMarkup(createElement(GitBranchMenu, makeProps()))

    // 1-row top bar (44px) with frameless search, local/remote tabs, and neutral sync actions
    expect(html).toContain('h-11')
    expect(html).toContain('data-git-branch-search')
    expect(html).toContain('data-git-tab="local"')
    expect(html).toContain('data-git-tab="remote"')
    expect(html).toContain('本地')
    expect(html).toContain('(3)')
    expect(html).toContain('远程')
    expect(html).toContain('data-git-sync="fetch"')
    expect(html).toContain('data-git-sync="pull"')
    expect(html).toContain('data-git-sync="push"')
    expect(html).toContain('@min-[620px]/git-popover:inline')

    // No blue focus-within search box border, no backdrop-blur
    expect(html).not.toContain('focus-within:ring-accent')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('backdrop-filter')

    // Responsive 2-col (>= 680px) / 1-col (< 680px) branch grid with current badge & ahead/behind
    expect(html).toContain('as-git-branch-list')
    expect(html).toContain('grid-cols-1')
    expect(html).toContain('@min-[680px]/git-popover:grid-cols-2')
    expect(html).toContain('↑1 ↓2')
    expect(html).toContain('当前')

    // 1-row slim footer (38px) with uncommitted changes count (3+5+2=10) & history entry
    expect(html).toContain('h-[38px]')
    expect(html).toContain('data-git-changes-btn')
    expect(html).toContain('未提交改动')
    expect(html).toContain('>10<')
    expect(html).toContain('data-git-history-btn')
    expect(html).toContain('分支管理与提交历史')
  })

  it('shows clean working tree text in footer when status.dirty is false', () => {
    const cleanHtml = renderToStaticMarkup(
      createElement(GitBranchMenu, makeProps({
        status: { ...sampleStatus, dirty: false, staged: 0, unstaged: 0, untracked: 0 }
      }))
    )
    expect(cleanHtml).toContain('工作区干净')
  })
})

describe('GitBranchMenu interactive callbacks, keyboard nav & SSE scroll keep-alive', () => {
  it('triggers fetch/pull/push, branch switch, view changes, view history, and keyboard ↑/↓/Enter/Esc', async () => {
    const states: unknown[] = []
    let hookIdx = 0

    vi.resetModules()
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>()
      return {
        ...actual,
        useState: (init: unknown) => {
          const i = hookIdx++
          if (states.length <= i) states.push(typeof init === 'function' ? (init as () => unknown)() : init)
          const set = (next: unknown) => {
            states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next
          }
          return [states[i], set]
        },
        useEffect: () => {},
        useLayoutEffect: () => {},
        useContext: () => null,
        useMemo: <T,>(fn: () => T) => fn(),
        useRef: <T,>(init: T) => ({ current: init })
      }
    })

    const { GitBranchMenu: InteractiveGitMenu } = await import('./GitBranchMenu')
    const props = makeProps({ initialOpen: true })
    const render = (p = props) => {
      hookIdx = 0
      return InteractiveGitMenu(p)
    }

    // 1. Sync buttons: fetch, pull, push
    let tree = render()
    const clickAttr = (attr: string, value?: string) => {
      tree = render()
      const el = collectElements(tree, (node) =>
        value === undefined ? attr in node.props : node.props[attr] === value
      )[0]
      ;(el.props.onClick as () => void)()
    }

    clickAttr('data-git-sync', 'fetch')
    expect(props.run).toHaveBeenCalledWith({ kind: 'fetch', prune: true })

    clickAttr('data-git-sync', 'pull')
    expect(props.run).toHaveBeenCalledWith({ kind: 'pull', strategy: 'merge' })

    clickAttr('data-git-sync', 'push')
    expect(props.run).toHaveBeenCalledWith({ kind: 'push' })

    // 2. Click non-current branch switches to it
    clickAttr('data-branch-name', 'feature/git-popover')
    expect(props.run).toHaveBeenCalledWith({ kind: 'switch', name: 'feature/git-popover', remote: null })

    // 3. Reopen and switch to remote tab, verify remote branches appear
    states[0] = true // open = true
    clickAttr('data-git-tab', 'remote')
    tree = render()
    const remoteBranchBtns = collectElements(tree, (node) => 'data-branch-name' in node.props)
    expect(remoteBranchBtns.map((b) => b.props['data-branch-name'])).toEqual(['origin/main', 'origin/release/v1'])

    // 4. Footer actions: uncommitted changes & branches/history
    clickAttr('data-git-changes-btn')
    expect(props.onViewChanges).toHaveBeenCalledTimes(1)

    states[0] = true
    clickAttr('data-git-history-btn')
    expect(props.onViewHistory).toHaveBeenCalledTimes(1)

    // 5. Keyboard ↑/↓/Enter/Esc on local tab + SSE scroll keep-alive
    states[0] = true
    states[2] = 'local'
    states[3] = 0 // activeIndex = 0 ('main')
    const dispatchKey = (key: string) => {
      tree = render()
      const panel = collectElements(tree, (node) => 'data-git-branch-popover' in node.props)[0]
      const ev = {
        key,
        keyCode: 0,
        target: {},
        nativeEvent: { isComposing: false } as KeyboardEvent,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn()
      } as unknown as ReactKeyboardEvent<HTMLDivElement>
      ;(panel.props.onKeyDown as (e: ReactKeyboardEvent<HTMLDivElement>) => void)(ev)
      return ev
    }

    dispatchKey('ArrowDown')
    expect(states[3]).toBe(1) // 'feature/git-popover'
    dispatchKey('Enter')
    expect(props.run).toHaveBeenCalledWith({ kind: 'switch', name: 'feature/git-popover', remote: null })

    // SSE scroll event does not close open popover
    states[0] = true
    const scrollListeners = windowListeners.get('scroll')
    if (scrollListeners) {
      for (const listener of scrollListeners) listener({ type: 'scroll' })
    }
    expect(states[0]).toBe(true)

    // Escape closes popover
    const escEv = dispatchKey('Escape')
    expect(escEv.preventDefault).toHaveBeenCalled()
    expect(states[0]).toBe(false)

    vi.doUnmock('react')
  })
})
