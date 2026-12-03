import { createElement, isValidElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const { windowListeners } = vi.hoisted(() => {
  const windowListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  Object.assign(globalThis, {
    document: {
      documentElement: { lang: '' },
      body: {},
      activeElement: null
    },
    window: {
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
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) }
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

import { matchFileTrigger } from '../lib/fileMention'
import { buildCommandMenuView } from '../lib/slashTrigger'
import type { ExtOverview, SkillItem } from '@shared/types'
import {
  buildComposerAddMenuGroups,
  ComposerAddMenu,
  insertComposerTrigger,
  type ComposerAddMenuProps
} from './ComposerAddMenu'

function makeProps(overrides: Partial<ComposerAddMenuProps> = {}): ComposerAddMenuProps {
  return {
    uiMode: 'developer',
    hasProject: true,
    canReadClipboardImage: true,
    showSkills: true,
    showMcp: true,
    open: true,
    onOpenChange: vi.fn(),
    onPickFiles: vi.fn(),
    onPickFolders: vi.fn(),
    onPasteClipboardImage: vi.fn(),
    onReferenceFile: vi.fn(),
    onMentionModel: vi.fn(),
    onOpenSkills: vi.fn(),
    onOpenMcp: vi.fn(),
    onRestoreFocus: vi.fn(),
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

const MENTION_RE = /(?:^|[^A-Za-z0-9_.+\-])[@＠]([^\s@＠]{0,24})$/

describe('ComposerAddMenu grouping & mode visibility', () => {
  it('shows all 3 groups, MCP entry, and #/@// shortcut hints in developer mode', () => {
    const groups = buildComposerAddMenuGroups({
      uiMode: 'developer',
      hasProject: true,
      canReadClipboardImage: true,
      showSkills: true,
      showMcp: true
    })
    expect(groups.map((g) => g.id)).toEqual(['media', 'context', 'capabilities'])
    expect(groups[0].items.map((i) => i.id)).toEqual(['files', 'folders', 'clipboardImage'])
    expect(groups[1].items).toEqual([
      { id: 'refFile', labelKey: 'wb.addMenu.refFile', shortcut: '#', disabled: false, disabledTitleKey: undefined },
      { id: 'mention', labelKey: 'wb.addMenu.mention', shortcut: '@' }
    ])
    expect(groups[2].items).toEqual([
      { id: 'skills', labelKey: 'wb.addMenu.skills', shortcut: '/' },
      { id: 'mcp', labelKey: 'wb.addMenu.mcp' }
    ])

    const html = renderToStaticMarkup(createElement(ComposerAddMenu, makeProps({ uiMode: 'developer', open: true })))
    expect(html).toContain('添加照片和文件')
    expect(html).toContain('从剪贴板添加图片')
    expect(html).toContain('引用工作区文件')
    expect(html).toContain('多模型协同')
    expect(html).toContain('添加技能 (Skills)')
    expect(html).toContain('添加 MCP 连接器')
    expect(html).toContain('data-add-menu-shortcut')
    expect(html).toContain('as-composer-add-menu')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('backdrop-filter')
  })

  it('uses plain language, hides MCP and shortcut badges in simple mode', () => {
    const groups = buildComposerAddMenuGroups({
      uiMode: 'simple',
      hasProject: true,
      canReadClipboardImage: true,
      showSkills: true,
      showMcp: true
    })
    expect(groups.flatMap((g) => g.items).map((i) => i.id)).toEqual([
      'files', 'folders', 'clipboardImage', 'refFile', 'mention', 'skills'
    ])
    expect(groups.flatMap((g) => g.items).every((i) => i.shortcut === undefined)).toBe(true)

    const html = renderToStaticMarkup(createElement(ComposerAddMenu, makeProps({ uiMode: 'simple', open: true })))
    expect(html).toContain('添加照片和文件')
    expect(html).toContain('引用项目文件')
    expect(html).toContain('让多个 AI 协作')
    expect(html).toContain('使用快捷技能')
    expect(html).not.toContain('添加 MCP 连接器')
    expect(html).not.toContain('data-add-menu-shortcut')
  })

  it('disables workspace file reference when no project is open', () => {
    const groups = buildComposerAddMenuGroups({
      uiMode: 'developer',
      hasProject: false,
      canReadClipboardImage: false,
      showSkills: true,
      showMcp: false
    })
    const refItem = groups[1].items.find((i) => i.id === 'refFile')
    expect(refItem?.disabled).toBe(true)
    expect(refItem?.disabledTitleKey).toBe('wb.addMenu.noProject')
    expect(groups[0].items.map((i) => i.id)).toEqual(['files', 'folders'])
    expect(groups[2].items.map((i) => i.id)).toEqual(['skills'])
  })
})

describe('insertComposerTrigger (# and @ insertion)', () => {
  it('inserts # with valid boundaries so matchFileTrigger opens immediately', () => {
    const empty = insertComposerTrigger('', 0, 0, '#')
    expect(empty).toEqual({ value: '#', caret: 1 })
    expect(matchFileTrigger(empty.value, empty.caret)).toEqual({ start: 0, query: '' })

    const afterWord = insertComposerTrigger('请帮我看看', 5, 5, '#')
    expect(afterWord).toEqual({ value: '请帮我看看 #', caret: 7 })
    expect(matchFileTrigger(afterWord.value, afterWord.caret)).toEqual({ start: 6, query: '' })

    // Mid-line before trailing text: appends to end so empty-query # still triggers
    const midLine = insertComposerTrigger('hello world', 5, 5, '#')
    expect(midLine).toEqual({ value: 'hello world #', caret: 13 })
    expect(matchFileTrigger(midLine.value, midLine.caret)).toEqual({ start: 12, query: '' })
  })

  it('inserts @ with valid boundaries so @ mention completion opens immediately', () => {
    const empty = insertComposerTrigger('', 0, 0, '@')
    expect(empty).toEqual({ value: '@', caret: 1 })
    expect(MENTION_RE.test(empty.value.slice(0, empty.caret))).toBe(true)

    const afterAscii = insertComposerTrigger('ask', 3, 3, '@')
    expect(afterAscii).toEqual({ value: 'ask @', caret: 5 })
    expect(MENTION_RE.test(afterAscii.value.slice(0, afterAscii.caret))).toBe(true)

    const afterCjk = insertComposerTrigger('请让', 2, 2, '@')
    expect(afterCjk).toEqual({ value: '请让@', caret: 3 })
    expect(MENTION_RE.test(afterCjk.value.slice(0, afterCjk.caret))).toBe(true)
  })
})

describe('ComposerAddMenu interaction, keyboard navigation & SSE scroll keep-alive', () => {
  it('toggles open/close on + button click and triggers callbacks for files, #, @, skills, and MCP', async () => {
    // Use a minimal hook runner via React renderToStaticMarkup + direct element inspection
    // First verify trigger button toggles open state
    const onOpenChange = vi.fn()
    const props = makeProps({ open: false, onOpenChange })

    // Render closed state: only trigger button is present, no menu in DOM
    const closedHtml = renderToStaticMarkup(createElement(ComposerAddMenu, props))
    expect(closedHtml).toContain('data-composer-add-toggle')
    expect(closedHtml).toContain('aria-expanded="false"')
    expect(closedHtml).not.toContain('data-composer-add-menu')

    // Render open state: menu is rendered with role="menu" and all menuitems
    const openHtml = renderToStaticMarkup(createElement(ComposerAddMenu, makeProps({ open: true })))
    expect(openHtml).toContain('aria-expanded="true"')
    expect(openHtml).toContain('role="menu"')
    expect(openHtml).toContain('data-add-menu-item="files"')
    expect(openHtml).toContain('data-add-menu-item="refFile"')
    expect(openHtml).toContain('data-add-menu-item="mention"')
    expect(openHtml).toContain('data-add-menu-item="skills"')
    expect(openHtml).toContain('data-add-menu-item="mcp"')
  })

  it('supports ↑/↓/Enter/Esc keyboard navigation and keeps menu open during unrelated SSE chat scrolling', async () => {
    // Capture Rendered component tree with mocked hooks so we can drive state transitions directly
    let stateVal: unknown = undefined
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
            stateVal = states[i]
          }
          return [states[i], set]
        },
        useEffect: (fn: () => void) => { fn() },
        useLayoutEffect: () => {},
        useMemo: <T,>(fn: () => T) => fn(),
        useRef: <T,>(init: T) => ({ current: init })
      }
    })

    const { ComposerAddMenu: InteractiveMenu } = await import('./ComposerAddMenu')

    const props = makeProps({ open: true })
    const render = (p = props) => {
      hookIdx = 0
      return InteractiveMenu(p)
    }

    // 1. Clicking + toggle closes when open
    let tree = render()
    const toggleBtn = collectElements(tree, (el) => 'data-composer-add-toggle' in el.props)[0]
    ;(toggleBtn.props.onClick as () => void)()
    expect(props.onOpenChange).toHaveBeenCalledWith(false)

    // 2. Clicking files, refFile (#), mention (@) triggers corresponding callbacks
    const clickItem = (id: string, p = props) => {
      const t = render(p)
      const btn = collectElements(t, (el) => el.props['data-add-menu-item'] === id)[0]
      ;(btn.props.onClick as () => void)()
    }
    clickItem('files')
    expect(props.onPickFiles).toHaveBeenCalledTimes(1)
    clickItem('folders')
    expect(props.onPickFolders).toHaveBeenCalledTimes(1)
    clickItem('refFile')
    expect(props.onReferenceFile).toHaveBeenCalledTimes(1)
    clickItem('mention')
    expect(props.onMentionModel).toHaveBeenCalledTimes(1)
    clickItem('skills')
    expect(props.onOpenSkills).toHaveBeenCalledTimes(1)
    clickItem('mcp')
    expect(props.onOpenMcp).toHaveBeenCalledTimes(1)

    // 3. Keyboard ↑ / ↓ / Enter / Esc navigation
    const keyEvent = (key: string): ReactKeyboardEvent<HTMLDivElement> => ({
      key,
      keyCode: 0,
      nativeEvent: { isComposing: false } as KeyboardEvent,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    } as unknown as ReactKeyboardEvent<HTMLDivElement>)

    const dispatchMenuKey = (key: string, p = props) => {
      const t = render(p)
      const menuEl = collectElements(t, (el) => el.props.role === 'menu')[0]
      const ev = keyEvent(key)
      ;(menuEl.props.onKeyDown as (e: ReactKeyboardEvent<HTMLDivElement>) => void)(ev)
      return ev
    }

    // Initial active is 'files'; ArrowDown -> 'clipboardImage', ArrowDown -> 'refFile', ArrowDown -> 'mention'
    dispatchMenuKey('ArrowDown')
    expect(stateVal).toBe('folders')
    dispatchMenuKey('ArrowDown')
    expect(stateVal).toBe('clipboardImage')
    dispatchMenuKey('ArrowDown')
    expect(stateVal).toBe('refFile')
    dispatchMenuKey('ArrowDown')
    expect(stateVal).toBe('mention')
    dispatchMenuKey('ArrowUp')
    expect(stateVal).toBe('refFile')

    // Pressing Enter on 'refFile' fires onReferenceFile
    const refCallsBefore = (props.onReferenceFile as ReturnType<typeof vi.fn>).mock.calls.length
    dispatchMenuKey('Enter')
    expect(props.onReferenceFile).toHaveBeenCalledTimes(refCallsBefore + 1)

    // Pressing Escape closes menu and restores composer focus
    const escEv = dispatchMenuKey('Escape')
    expect(escEv.preventDefault).toHaveBeenCalled()
    expect(props.onRestoreFocus).toHaveBeenCalledTimes(1)

    // 4. SSE streaming keep-alive: scrolling unrelated chat container does NOT close menu
    const closeCallsBeforeScroll = (props.onOpenChange as ReturnType<typeof vi.fn>).mock.calls.length
    const scrollListeners = windowListeners.get('scroll')
    if (scrollListeners) {
      for (const listener of scrollListeners) listener({ type: 'scroll' })
    }
    expect(props.onOpenChange).toHaveBeenCalledTimes(closeCallsBeforeScroll)

    vi.doUnmock('react')
  })
})

describe('buildCommandMenuView category scoping for Skills / MCP entry points', () => {
  const skill = (name: string): SkillItem => ({
    name,
    kind: 'skill',
    insert: `/${name}`,
    description: `${name} desc`,
    source: 'project',
    path: `/tmp/${name}/SKILL.md`
  })

  const overview: ExtOverview = {
    configDir: '/tmp/.claude',
    project: '/tmp/app',
    skills: [skill('agentswitch-desktop-ui')],
    agents: [],
    plugins: [],
    mcp: [{ name: 'chrome-devtools', source: 'global', transport: 'stdio', state: 'on', command: 'npx chrome-devtools-mcp' }],
    rules: [],
    hooks: [],
    errors: 0,
    remoteNote: false,
    agentsDynamic: false
  }

  it('scopes command menu to skills or mcp when opened from + menu', () => {
    const skillsOnly = buildCommandMenuView(overview, [], { query: '', pinned: [], locale: 'zh-CN', category: 'skills' })
    expect(skillsOnly.flat.map((e) => e.type)).toEqual(['skills'])
    expect(skillsOnly.totalCount).toBe(2)

    const mcpOnly = buildCommandMenuView(overview, [], { query: '', pinned: [], locale: 'zh-CN', category: 'mcp' })
    expect(mcpOnly.flat.map((e) => e.type)).toEqual(['mcp'])
    expect(mcpOnly.flat[0]).toMatchObject({ type: 'mcp', item: { name: 'chrome-devtools' } })
    expect(mcpOnly.totalCount).toBe(2)
  })
})
