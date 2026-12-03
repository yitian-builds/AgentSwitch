import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ExtOverview, SkillItem } from '@shared/types'

vi.hoisted(() => {
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) }
  }
  Object.assign(globalThis, {
    document: { documentElement: { lang: '', classList: { toggle: vi.fn() }, dataset: {}, style: { colorScheme: '' } } },
    localStorage,
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    window: {
      localStorage,
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      agentswitch: {
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) },
        theme: { get: () => ({ mode: 'system', dark: false }), onChanged: vi.fn(() => () => {}) },
        chat: { onEvent: vi.fn(() => () => {}) },
        ext: {
          pins: vi.fn(async () => ({})),
          onTranslateProgress: vi.fn(() => () => {}),
          onChanged: vi.fn(() => () => {})
        }
      }
    }
  })
})

vi.mock('../state/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/i18n')>()
  return { ...actual, useI18n: () => ({ locale: 'zh-CN', pref: 'zh-CN' }) }
})

vi.mock('../state/extensions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/extensions')>()
  return { ...actual, useShowOriginalDesc: () => false }
})

import { QuickSkillsPopover } from '../components/Extensions'
import {
  applyCapabilityInsert,
  buildCapabilityInsert,
  buildCommandMenuView,
  extensionPinKey,
  matchSlashTrigger,
  pushRecentCapability
} from './slashTrigger'

const skill = (
  name: string,
  extra: Partial<SkillItem> = {}
): SkillItem => ({
  name,
  kind: extra.kind ?? 'skill',
  insert: `/${name}`,
  description: extra.description ?? `${name} description`,
  source: extra.source ?? 'global',
  path: extra.path ?? `/tmp/${name}/SKILL.md`,
  ...extra
})

const overview: ExtOverview = {
  configDir: '/tmp/.claude',
  project: '/tmp/snowbound',
  skills: [
    skill('asset-audit', {
      source: 'project',
      packName: 'Snowbound',
      translatedDescription: '检查项目美术资源规范与贴图尺寸'
    }),
    skill('review-pr', {
      source: 'global',
      translatedDescription: '审查当前分支的改动与风险'
    }),
    skill('deploy-check', {
      source: 'plugin',
      plugin: 'ops-kit',
      translatedDescription: '发布前检查清单'
    })
  ],
  agents: [
    {
      name: 'ui-reviewer',
      description: 'Inspect desktop UI contrast',
      translatedDescription: '检查桌面端深浅色对比度与对齐',
      source: 'project',
      path: '/tmp/agents/ui-reviewer.md',
      model: 'claude-sonnet-4-6',
      tools: 'Read, Grep'
    }
  ],
  plugins: [
    {
      key: 'ops-kit@local',
      name: 'ops-kit',
      version: '1.0.0',
      marketplace: 'local',
      path: '/tmp/plugins/ops-kit',
      source: 'plugin',
      enabled: true,
      description: 'Operations toolkit',
      translatedDescription: '运维与自动化工具集',
      skills: [],
      agents: [],
      mcp: [],
      hooks: [],
      rules: []
    }
  ],
  mcp: [
    {
      name: 'chrome-devtools',
      source: 'global',
      transport: 'stdio',
      state: 'on',
      command: 'npx chrome-devtools-mcp'
    }
  ],
  rules: [
    {
      display: 'CLAUDE.md',
      path: '/tmp/snowbound/CLAUDE.md',
      scope: 'project',
      bytes: 1200,
      lines: 40
    }
  ],
  hooks: [
    {
      event: 'PreToolUse',
      name: 'lint-guard',
      type: 'command',
      summary: 'Run linter before commit',
      source: 'project',
      file: '/tmp/hooks/lint.json'
    }
  ],
  errors: 0,
  remoteNote: false,
  agentsDynamic: false
}

const builtins: SkillItem[] = [
  skill('compact', {
    source: 'builtin',
    description: 'Compact conversation context',
    translatedDescription: '压缩当前对话上下文'
  })
]

describe('mid-sentence / trigger & exclusions', () => {
  it('triggers at line start and after whitespace mid-sentence', () => {
    expect(matchSlashTrigger('/asset', 6)).toEqual({ start: 0, query: 'asset' })
    expect(matchSlashTrigger('请帮我 /asset', 10)).toEqual({ start: 4, query: 'asset' })
    expect(matchSlashTrigger('请帮我 /asset 检查一下', 10)).toEqual({ start: 4, query: 'asset' })
    expect(matchSlashTrigger('请帮我 /', 5)).toEqual({ start: 4, query: '' })
  })

  it('does not trigger inside URLs or file paths', () => {
    const urlText = ['访问 ', 'https:', '//agentswitch.app/asset'].join('')
    expect(matchSlashTrigger(urlText, urlText.length)).toBeNull()
    expect(matchSlashTrigger('编辑 src/app/asset.ts', 20)).toBeNull()
    expect(matchSlashTrigger('查看 foo/bar', 10)).toBeNull()
  })

  it('replaces mid-sentence /keyword while preserving surrounding text', () => {
    const value = '请帮我 /asset 检查一下'
    const trigger = matchSlashTrigger(value, 10)!
    const entry = { type: 'skills' as const, item: overview.skills[0] }
    const insert = buildCapabilityInsert(entry, 'claude', 'zh-CN')
    const next = applyCapabilityInsert(value, trigger.start, 10, insert, false)
    expect(next.value).toBe('请帮我 /asset-audit  检查一下')
    expect(next.caret).toBe('请帮我 /asset-audit '.length)
  })
})

describe('buildCommandMenuView', () => {
  it('groups empty query into favorites (pinned + up to 5 recent) -> project -> quickActions -> globalAndBuiltin', () => {
    const view = buildCommandMenuView(overview, builtins, {
      query: '',
      pinned: ['review-pr'],
      recentIds: ['mcp:chrome-devtools', 'review-pr', 'agent:ui-reviewer'],
      locale: 'zh-CN'
    })

    expect(view.searching).toBe(false)
    expect(view.totalCount).toBe(9)
    expect(view.groups.map((g) => g.id)).toEqual(['favorites', 'project', 'quickActions', 'globalAndBuiltin'])

    // Pinned item first, then deduplicated recent items
    expect(view.groups[0].items.map(extensionPinKey)).toEqual([
      'review-pr',
      'mcp:chrome-devtools',
      'agent:ui-reviewer'
    ])
    // Project-scoped entries appear right after favorites
    expect(view.groups[1].items[0]).toMatchObject({ type: 'skills', item: { name: 'asset-audit', source: 'project' } })
    // Core builtin quick action
    expect(view.groups[2].items.map(extensionPinKey)).toEqual(['compact'])
    // Global/plugin items land in globalAndBuiltin
    expect(view.groups[3].items.map(extensionPinKey)).toContain('deploy-check')
  })

  it('keeps CLI-scanned builtin skills out of quickActions and surfaces project skills first when favorites is empty', () => {
    const cliBuiltins: SkillItem[] = [
      skill('agy-customizations', { source: 'builtin' }),
      skill('antigravity-guide', { source: 'builtin' }),
      skill('swarm_worker', { source: 'builtin' }),
      skill('migrate-project', { source: 'builtin' }),
      skill('plugin', { source: 'builtin' })
    ]
    const withCliBuiltins: ExtOverview = {
      ...overview,
      skills: [...cliBuiltins, ...overview.skills]
    }
    const coreBuiltins: SkillItem[] = [
      skill('compact', { source: 'builtin' }),
      skill('clear', { source: 'builtin' }),
      skill('help', { source: 'builtin' }),
      skill('extra-builtin', { source: 'builtin' })
    ]

    const view = buildCommandMenuView(withCliBuiltins, coreBuiltins, {
      query: '',
      pinned: [],
      recentIds: [],
      locale: 'zh-CN'
    })

    // Empty favorites group is omitted; project skills come first
    expect(view.groups.map((g) => g.id)).toEqual(['project', 'quickActions', 'globalAndBuiltin'])
    expect(view.groups[0].items[0]).toMatchObject({ type: 'skills', item: { name: 'asset-audit', source: 'project' } })

    // quickActions strictly contains core built-in commands (max 3)
    const quickKeys = view.groups[1].items.map(extensionPinKey)
    expect(quickKeys).toEqual(['compact', 'clear', 'help'])

    // CLI-scanned builtin skills go to globalAndBuiltin
    const globalKeys = view.groups[2].items.map(extensionPinKey)
    for (const cliName of ['agy-customizations', 'antigravity-guide', 'swarm_worker', 'migrate-project', 'plugin', 'extra-builtin']) {
      expect(quickKeys).not.toContain(cliName)
      expect(globalKeys).toContain(cliName)
    }

    // Searching still hits CLI-scanned builtin skills immediately
    const searchCli = buildCommandMenuView(withCliBuiltins, coreBuiltins, {
      query: 'swarm',
      pinned: [],
      locale: 'zh-CN'
    })
    expect(searchCli.searching).toBe(true)
    expect(searchCli.flat[0]).toMatchObject({ type: 'skills', item: { name: 'swarm_worker' } })
  })

  it('caps unpinned recent items in favorites to 5', () => {
    const extraSkills = Array.from({ length: 8 }, (_, i) => skill(`sk-${i}`))
    const bigOverview: ExtOverview = { ...overview, skills: extraSkills, agents: [], plugins: [], mcp: [], rules: [], hooks: [] }
    const view = buildCommandMenuView(bigOverview, [], {
      query: '',
      pinned: ['sk-0'],
      recentIds: ['sk-1', 'sk-2', 'sk-3', 'sk-4', 'sk-5', 'sk-6', 'sk-7'],
      locale: 'zh-CN'
    })
    // 1 pinned + 5 recent = 6 items in favorites
    expect(view.groups[0].id).toBe('favorites')
    expect(view.groups[0].items.map(extensionPinKey)).toEqual(['sk-0', 'sk-1', 'sk-2', 'sk-3', 'sk-4', 'sk-5'])
  })

  it('performs unified cross-5-category fuzzy search by name, pack, and translated description', () => {
    const mcpSearch = buildCommandMenuView(overview, builtins, {
      query: 'chrome',
      pinned: [],
      locale: 'zh-CN'
    })
    expect(mcpSearch.searching).toBe(true)
    expect(mcpSearch.groups).toHaveLength(1)
    expect(mcpSearch.groups[0].id).toBe('results')
    expect(mcpSearch.flat[0]).toMatchObject({ type: 'mcp', item: { name: 'chrome-devtools' } })

    const zhSearch = buildCommandMenuView(overview, builtins, {
      query: '对比度',
      pinned: [],
      locale: 'zh-CN'
    })
    expect(zhSearch.flat[0]).toMatchObject({ type: 'agents', item: { name: 'ui-reviewer' } })

    const hookSearch = buildCommandMenuView(overview, builtins, {
      query: 'lint-guard',
      pinned: [],
      locale: 'zh-CN'
    })
    expect(hookSearch.flat[0]).toMatchObject({ type: 'hooks', item: { name: 'lint-guard' } })
  })
})

describe('QuickSkillsPopover active item sync & layout guards', () => {
  const noop = () => {}

  it('binds row highlight and footer preview to the exact same clamped activeIndex without sticky headers or backdrop-blur', () => {
    const menu = buildCommandMenuView(overview, builtins, {
      query: '',
      pinned: [],
      recentIds: [],
      locale: 'zh-CN'
    })
    const targetIndex = 2
    const expectedKey = extensionPinKey(menu.flat[targetIndex])
    const html = renderToStaticMarkup(
      createElement(QuickSkillsPopover, {
        mode: 'picker',
        query: '',
        menu,
        kind: 'claude',
        pins: [],
        loading: false,
        active: targetIndex,
        onQuery: noop,
        onPick: noop,
        onHover: noop,
        onDismiss: noop,
        onCancel: noop,
        onManage: noop
      })
    )

    // Exactly one row is active, and it matches the footer data-active-item
    const activeRows = html.match(/data-active="true"/g) ?? []
    expect(activeRows).toHaveLength(1)
    expect(html).toContain(`data-skill-index="${targetIndex}" data-active="true"`)
    expect(html).toContain(`data-active-item="${expectedKey}"`)

    // Height cap, clean padding, non-sticky group headers, solid surface (no backdrop-blur)
    expect(html).toContain('max-h-[268px]')
    expect(html).toContain('py-1.5')
    expect(html).toContain('px-3 py-1.5 text-[11px] leading-normal')
    expect(html).not.toContain('sticky')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('group-hover:opacity-100')

    // Out-of-bounds active index clamps cleanly to the last item so highlight & footer never desync
    const clampedHtml = renderToStaticMarkup(
      createElement(QuickSkillsPopover, {
        mode: 'inline',
        query: '',
        menu,
        kind: 'claude',
        pins: [],
        loading: false,
        active: 999,
        onQuery: noop,
        onPick: noop,
        onHover: noop,
        onDismiss: noop,
        onCancel: noop,
        onManage: noop
      })
    )
    const lastIndex = menu.flat.length - 1
    const lastKey = extensionPinKey(menu.flat[lastIndex])
    expect(clampedHtml).toContain(`data-skill-index="${lastIndex}" data-active="true"`)
    expect(clampedHtml).toContain(`data-active-item="${lastKey}"`)
  })
})

describe('pushRecentCapability', () => {
  it('deduplicates, moves latest to front, and caps at 5 items', () => {
    let list: string[] = []
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      list = pushRecentCapability(list, id)
    }
    expect(list).toEqual(['f', 'e', 'd', 'c', 'b'])
    expect(pushRecentCapability(list, 'c')).toEqual(['c', 'f', 'e', 'd', 'b'])
  })
})
