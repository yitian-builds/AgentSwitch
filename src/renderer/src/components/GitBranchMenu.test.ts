import { createElement, isValidElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

import { closedComposerPopovers, composerPopoverPosition, updateComposerPopovers } from '../lib/composerPopover'
import { clampAnchoredPopoverPosition, computeComposerPopoverGeometry } from '../lib/floatingPosition'
import {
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

describe('GitBranchMenu and Quick Skills share the composer anchor', () => {
  it.each([
    [260, 1040, 1600],
    [48, 520, 1440]
  ])('aligns to the full card width at left=%i, width=%i', (left, width, viewportWidth) => {
    const anchor = { left, right: left + width, top: 480, bottom: 550 }
    const geometry = computeComposerPopoverGeometry({
      anchor, viewportWidth,
      mode: 'match'
    })
    expect(geometry).toEqual({ left, width, maxWidth: width })
    expect(clampAnchoredPopoverPosition({
      ...composerPopoverPosition, anchor, popoverWidth: geometry.width,
      popoverHeight: 280, viewportWidth, viewportHeight: 650
    })).toEqual({ left, top: 192, maxHeight: 460, placedAbove: true })
  })

  it('reduces height in limited vertical space while keeping the 8px gap above the card', () => {
    const geometry = clampAnchoredPopoverPosition({
      ...composerPopoverPosition,
      anchor: { left: 48, right: 448, top: 140, bottom: 270 },
      popoverWidth: 400, popoverHeight: 280, viewportWidth: 800, viewportHeight: 650
    })
    expect(geometry).toEqual({ left: 48, top: 12, maxHeight: 120, placedAbove: true })
  })

  it('reserves no height when the card reaches the top viewport margin', () => {
    expect(clampAnchoredPopoverPosition({
      ...composerPopoverPosition,
      anchor: { left: 48, right: 448, top: 14, bottom: 270 },
      popoverWidth: 400, popoverHeight: 280, viewportWidth: 800, viewportHeight: 650
    })).toMatchObject({ maxHeight: 0, placedAbove: true })
  })

  it('closes Quick Skills and the add menu on Git open, and closes Git on the next slash action', () => {
    const slash = { mode: 'picker', query: '', index: 0 } as const
    const git = updateComposerPopovers({ ...closedComposerPopovers, slash, addMenuOpen: true }, { kind: 'git', open: true })
    expect(git).toEqual({ slash: null, gitOpen: true, addMenuOpen: false })
    expect(updateComposerPopovers(git, { kind: 'slash', next: null })).toBe(git)
    const skills = updateComposerPopovers(git, { kind: 'slash', next: () => slash })
    expect(skills).toEqual({ slash, gitOpen: false, addMenuOpen: false })
    expect(updateComposerPopovers(skills, { kind: 'slash', next: null })).toEqual(closedComposerPopovers)
    expect(updateComposerPopovers(skills, { kind: 'git', open: false }).slash).toBe(slash)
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
  it('renders a solid card with a frameless search, a responsive 1/2-column branch area, and a contrasting footer', () => {
    const html = renderToStaticMarkup(createElement(GitBranchMenu, makeProps()))

    // 1-row top bar (44px) with frameless search, local/remote tabs, and neutral sync actions
    expect(html).toContain('h-[44px]')
    expect(html).toContain('data-git-branch-search')
    expect(html).toContain('data-git-tab="local"')
    expect(html).toContain('data-git-tab="remote"')
    expect(html).toContain('本地')
    expect(html).toContain('>3<')
    expect(html).not.toContain('(3)')
    expect(html).toContain('远程')
    expect(html).toContain('搜索分支，或输入新分支名...')
    expect(html).toContain('rounded-lg bg-black/[0.045] p-0.5 dark:bg-white/[0.06]')
    expect(html).toContain('data-git-sync="fetch"')
    expect(html).toContain('data-git-sync="pull"')
    expect(html).toContain('data-git-sync="push"')
    expect(html).toContain('@min-[620px]/git-popover:inline')

    // No blue focus-within search box border, no backdrop-blur
    expect(html).not.toContain('focus-within:ring-accent')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('backdrop-filter')

    expect(html).toContain('as-git-branch-list')
    // Narrow composer: 1 column; wide composer (>=620px popover): 2 columns. Current branch stays full width.
    expect(html).toContain('data-git-branch-grid')
    expect(html).toContain('grid grid-cols-1 gap-x-1 @min-[620px]/git-popover:grid-cols-2')
    expect(html).not.toContain('grid-cols-3')
    expect(html).toContain('rounded-[12px] border border-black/[0.11] bg-elevated')
    expect(html).toContain('h-[36px]')
    expect(html).toContain('dark:border-white/[0.10]')
    expect(html).toMatch(/当前分支<\/h3><button[^>]*data-branch-name="main"/)
    expect(html).toMatch(/本地分支<\/h3><div data-git-branch-grid[^>]*><button[^>]*data-branch-name="feature\/git-popover"/)
    expect(html).toContain('<span class="text-ink-3">feature/</span><span class="font-medium text-ink">git-popover</span>')
    expect(html).toContain('↑1 ↓2')
    expect(html).toContain('当前')

    // 1-row slim footer (38px) with uncommitted changes count (3+5+2=10) & history entry
    expect(html).toContain('h-[38px]')
    expect(html).toContain('bg-[#F7F7F8]')
    expect(html).toContain('dark:bg-[#16171A]')
    expect(html).toContain('@min-[680px]/git-popover:inline-flex')
    expect(html).toContain('data-git-changes-btn')
    expect(html).toContain('未提交改动')
    expect(html).toContain('>10<')
    expect(html).toContain('data-git-history-btn')
    expect(html).toContain('分支管理与提交历史')
  })

  it('uses controlled visibility in preference to initialOpen', () => {
    expect(renderToStaticMarkup(createElement(GitBranchMenu, makeProps({ open: false })))).not.toContain('data-git-branch-popover')
    expect(renderToStaticMarkup(createElement(GitBranchMenu, makeProps({ initialOpen: false, open: true })))).toContain('data-git-branch-popover')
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

describe('GitBranchMenu interactions', () => {
  afterEach(() => vi.doUnmock('react'))

  async function mount(overrides: Partial<GitBranchMenuProps> = {}) {
    const states: unknown[] = []
    let hookIndex = 0
    const composerAnchor = { current: null }
    vi.resetModules()
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>()
      return {
        ...actual,
        useState: (initial: unknown) => {
          const index = hookIndex++
          if (index >= states.length) states.push(initial)
          return [states[index], (value: unknown) => { states[index] = value }]
        },
        useEffect: () => {},
        useContext: () => composerAnchor,
        useMemo: <T,>(fn: () => T) => fn(),
        useRef: <T,>(initial: T) => ({ current: initial })
      }
    })

    const { GitBranchMenu: InteractiveGitMenu } = await import('./GitBranchMenu')
    const props = makeProps(overrides)
    const render = () => {
      hookIndex = 0
      return InteractiveGitMenu(props)
    }
    const all = (attr: string, value?: string) =>
      collectElements(render(), (node) => value === undefined ? attr in node.props : node.props[attr] === value)
    const element = (attr: string, value?: string) => {
      const match = all(attr, value)[0]
      expect(match, value ? `${attr}=${value}` : attr).toBeDefined()
      return match
    }
    const click = (attr: string, value?: string) => {
      const { onClick } = element(attr, value).props
      ;(onClick as () => void)()
    }
    const enterQuery = (value: string) => {
      const { onChange } = element('data-git-branch-search').props
      ;(onChange as (event: { target: { value: string } }) => void)({ target: { value } })
    }
    const key = (key: string) => {
      const { onKeyDown } = element('data-git-branch-popover').props
      const event = {
        key, nativeEvent: { isComposing: false }, target: {},
        preventDefault: vi.fn(), stopPropagation: vi.fn()
      }
      ;(onKeyDown as (event: ReactKeyboardEvent<HTMLDivElement>) => void)(event as unknown as ReactKeyboardEvent<HTMLDivElement>)
      return event
    }
    return { all, click, composerAnchor, element, enterQuery, key, props }
  }

  it('uses the Composer anchor and a separate interaction trigger, with an explicit anchor override', async () => {
    const { composerAnchor, element, props } = await mount()
    const getPopover = () => element('matchAnchorWidth').props
    expect(getPopover()).toMatchObject(composerPopoverPosition)
    expect(getPopover().anchor).toBe(composerAnchor)
    expect(getPopover().triggerRef).not.toBe(composerAnchor)
    props.anchorRef = { current: null }
    expect(getPopover().anchor).toBe(props.anchorRef)
  })

  it('preserves sync mutations, status refresh, and both footer actions', async () => {
    const { all, click, enterQuery, props } = await mount()
    click('data-git-sync', 'fetch')
    click('data-git-sync', 'pull')
    click('data-git-sync', 'push')
    expect(props.run).toHaveBeenNthCalledWith(1, { kind: 'fetch', prune: true })
    expect(props.run).toHaveBeenNthCalledWith(2, { kind: 'pull', strategy: 'merge' })
    expect(props.run).toHaveBeenNthCalledWith(3, { kind: 'push' })

    enterQuery('release')
    props.pending = 'fetch'
    props.status = { ...sampleStatus, ahead: 2, branches: [...sampleStatus.branches] }
    expect(all('data-branch-name').map(({ props }) => props['data-branch-name'])).toEqual(['origin/release/v1'])
    for (const listener of windowListeners.get('scroll') ?? []) listener({ type: 'scroll' })
    expect(all('data-git-branch-popover')).toHaveLength(1)

    click('data-git-changes-btn')
    expect(props.onViewChanges).toHaveBeenCalledOnce()
    expect(all('data-git-branch-popover')).toHaveLength(0)
    click('data-git-branch-toggle')
    click('data-git-history-btn')
    expect(props.onViewHistory).toHaveBeenCalledOnce()
    expect(all('data-git-branch-popover')).toHaveLength(0)
  })

  it('uses one highlight for keyboard and pointer and switches local or remote branches', async () => {
    const { all, click, element, key, props } = await mount()
    key('ArrowDown')
    const local = element('data-branch-name', 'feature/git-popover')
    expect(local.props['data-active']).toBe('true')
    expect(renderToStaticMarkup(local)).toContain('↵ 切换')
    key('Enter')
    expect(props.run).toHaveBeenCalledWith({ kind: 'switch', name: 'feature/git-popover', remote: null })
    await Promise.resolve()
    expect(all('data-git-branch-popover')).toHaveLength(0)

    click('data-git-branch-toggle')
    click('data-git-tab', 'remote')
    expect(all('data-branch-name').map(({ props }) => props['data-branch-name'])).toEqual(['origin/main', 'origin/release/v1'])
    expect(all('className').some((node) => node.type === 'h3' && node.props.children === '远程分支')).toBe(true)
    key('ArrowUp')
    const remote = element('data-branch-name', 'origin/release/v1')
    expect(remote.props['data-active']).toBe('true')
    expect(renderToStaticMarkup(remote)).toContain('↵ 检出')

    const existing = element('data-branch-name', 'origin/main')
    ;(existing.props.onMouseMove as () => void)()
    expect(element('data-branch-name', 'origin/main').props['data-active']).toBe('true')
    expect(renderToStaticMarkup(element('data-branch-name', 'origin/main'))).toContain('↵ 切换')
    click('data-branch-name', 'origin/main')
    expect(props.run).toHaveBeenCalledWith({ kind: 'switch', name: 'main', remote: null })
    await Promise.resolve()

    click('data-git-branch-toggle')
    click('data-git-tab', 'remote')
    click('data-branch-name', 'origin/release/v1')
    expect(props.run).toHaveBeenCalledWith({ kind: 'switch', name: 'origin/release/v1', remote: 'origin' })
  })

  it.each(['click', 'Enter'])('creates and switches to a valid unmatched name using %s', async (action) => {
    const { all, click, element, enterQuery, key, props } = await mount()
    enterQuery('  feature/new-branch  ')
    const create = element('data-git-create-branch')
    expect(renderToStaticMarkup(create)).toContain('基于当前分支新建「feature/new-branch」并切换')
    if (action === 'click') click('data-git-create-branch')
    else key('Enter')
    expect(props.run).toHaveBeenCalledExactlyOnceWith({ kind: 'createBranch', name: 'feature/new-branch', checkout: true })
    await Promise.resolve()
    expect(all('data-git-branch-popover')).toHaveLength(0)
  })

  it('offers no creation for invalid or matching names, and keeps the menu open after a failed create', async () => {
    const run = vi.fn(async (): Promise<GitMutationResult> => ({ ok: false, error: 'Ref conflict' }))
    const { all, enterQuery, key, props } = await mount({ run })
    for (const query of ['bad name', 'origin/main', 'main']) {
      enterQuery(query)
      expect(all('data-git-create-branch')).toHaveLength(0)
    }
    enterQuery('feature/new')
    props.disabled = true
    key('Enter')
    expect(run).not.toHaveBeenCalled()
    props.disabled = false
    key('Enter')
    await Promise.resolve()
    expect(run).toHaveBeenCalledOnce()
    expect(all('data-git-create-branch')).toHaveLength(1)
  })

  it('requests controlled open and Escape close without changing controlled visibility itself', async () => {
    const onOpenChange = vi.fn()
    const { all, click, key, props } = await mount({ open: false, onOpenChange })
    click('data-git-branch-toggle')
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    expect(all('data-git-branch-popover')).toHaveLength(0)
    props.open = true
    expect(key('Escape').preventDefault).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    props.open = false
    expect(all('data-git-branch-popover')).toHaveLength(0)
  })
})
