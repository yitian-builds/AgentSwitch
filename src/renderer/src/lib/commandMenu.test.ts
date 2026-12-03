import { describe, expect, it } from 'vitest'
import type { ExtOverview, SkillItem } from '@shared/types'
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
  it('groups empty query into favorites (pinned + up to 5 recent) -> quickActions -> projectAndSkills', () => {
    const view = buildCommandMenuView(overview, builtins, {
      query: '',
      pinned: ['review-pr'],
      recentIds: ['mcp:chrome-devtools', 'review-pr', 'agent:ui-reviewer'],
      locale: 'zh-CN'
    })

    expect(view.searching).toBe(false)
    expect(view.totalCount).toBe(9)
    expect(view.groups.map((g) => g.id)).toEqual(['favorites', 'quickActions', 'projectAndSkills'])

    // Pinned item first, then deduplicated recent items
    expect(view.groups[0].items.map(extensionPinKey)).toEqual([
      'review-pr',
      'mcp:chrome-devtools',
      'agent:ui-reviewer'
    ])
    // Builtin quick action
    expect(view.groups[1].items.map(extensionPinKey)).toEqual(['compact'])
    // Project skill comes before plugin skill in projectAndSkills
    expect(view.groups[2].items[0]).toMatchObject({ type: 'skills', item: { name: 'asset-audit', source: 'project' } })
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
