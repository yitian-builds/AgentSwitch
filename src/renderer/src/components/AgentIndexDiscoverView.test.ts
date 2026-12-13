import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentIndexCatalogItem, AgentIndexSnapshot } from '@shared/agentIndex'

vi.mock('../state/settings', () => ({
  useSettings: () => ({ uiMode: 'developer' })
}))
vi.mock('../state/AppContext', () => ({
  useAppActions: () => ({ toast: vi.fn() })
}))
vi.mock('./CapabilityAuthDrawer', () => ({
  CLI_SEMANTIC: {
    claude: { color: '#D97757', label: 'Claude' },
    codex: { color: '#10B981', label: 'Codex' },
    gemini: { color: '#3B82F6', label: 'Gemini' },
    reasonix: { color: '#6366F1', label: 'Reasonix' },
    kiro: { color: '#8B5CF6', label: 'Kiro' }
  },
  SolidPortalTooltip: ({ trigger }: { trigger: unknown }) => trigger
}))

import {
  AgentIndexDiscoverView,
  buildComparePrompt,
  buildL2InstallPrompt,
  buildL3EvaluatePrompt,
  stepSelectionIndex,
  toggleCompareList
} from './AgentIndexDiscoverView'

const sampleL1: AgentIndexCatalogItem = {
  slug: 'context7-mcp',
  name: 'Context7 MCP',
  kind: 'mcp',
  actionTier: 'l1-install',
  tagline: 'Up-to-date docs for any library',
  taglineI18n: { 'zh-CN': '为任意开源库提供最新文档上下文' },
  category: 'MCP Servers',
  repoUrl: 'https://github.com/upstash/context7',
  pageUrl: 'https://agentindex.app/en/tool/context7-mcp',
  stars: 29400,
  starsDelta7d: 1400,
  commitWeeks12: 12,
  license: 'MIT',
  engineCompat: ['claude', 'codex', 'gemini', 'reasonix', 'kiro']
}

const sampleL2: AgentIndexCatalogItem = {
  slug: 'blender-mcp',
  name: 'Blender MCP',
  kind: 'mcp',
  actionTier: 'l2-ai-assist',
  tagline: 'Connect Claude to Blender for 3D scene creation',
  taglineI18n: { 'zh-CN': '将 AI 连接到 Blender 进行 3D 建模' },
  category: 'Creative & 3D',
  repoUrl: 'https://github.com/ahujasid/blender-mcp',
  pageUrl: 'https://agentindex.app/en/tool/blender-mcp',
  installCommand: 'uvx blender-mcp',
  stars: 12400,
  starsDelta7d: 320,
  license: 'MIT'
}

const sampleL3: AgentIndexCatalogItem = {
  slug: 'dify',
  name: 'Dify',
  kind: 'tool',
  actionTier: 'l3-browse',
  tagline: 'Open-source LLM app development platform',
  taglineI18n: { 'zh-CN': '开源大模型应用开发平台' },
  category: 'Workflow Automation',
  repoUrl: 'https://github.com/langgenius/dify',
  pageUrl: 'https://agentindex.app/en/tool/dify',
  stars: 85000,
  starsDelta7d: 1200,
  license: 'Apache-2.0'
}

const sampleSnapshot: AgentIndexSnapshot = {
  source: 'bundled',
  syncEnabled: true,
  generatedAt: '2026-12-12T10:00:00.000Z',
  lastSyncedAt: Date.parse('2026-12-12T10:00:00.000Z'),
  syncError: null,
  items: [sampleL1, sampleL2, sampleL3],
  bestLists: [
    {
      id: 'best-mcp',
      title: 'Best MCP Servers',
      titleI18n: { 'zh-CN': '热门 MCP 服务器榜单' },
      description: 'Top community MCP servers',
      descriptionI18n: { 'zh-CN': '社区高星 MCP 服务器精选' },
      itemSlugs: ['context7-mcp', 'blender-mcp']
    }
  ],
  installedBySlug: {}
}

describe('AgentIndexDiscoverView prompt builders', () => {
  it('builds localized Chinese L2 install prompt with repo, command, and sandbox safety reminder', () => {
    const prompt = buildL2InstallPrompt(sampleL2, 'zh-CN')
    expect(prompt).toContain('Blender MCP')
    expect(prompt).toContain('将 AI 连接到 Blender 进行 3D 建模')
    expect(prompt).toContain('uvx blender-mcp')
    expect(prompt).toContain('https://github.com/ahujasid/blender-mcp')
    expect(prompt).toContain('系统 CLI 配置文件')
  })

  it('builds localized L3 evaluate prompt and multi-item comparison prompt for zh-CN, ja, and en', () => {
    const evalZh = buildL3EvaluatePrompt(sampleL3, 'zh-CN')
    expect(evalZh).toContain('Dify')
    expect(evalZh).toContain('开源大模型应用开发平台')
    expect(evalZh).toContain('7 日 +1200')

    const cmpZh = buildComparePrompt([sampleL2, sampleL3], 'zh-CN')
    expect(cmpZh).toContain('2 个来自 AgentIndex')
    expect(cmpZh).toContain('Blender MCP')
    expect(cmpZh).toContain('Dify')

    const cmpEn = buildComparePrompt([sampleL2, sampleL3], 'en')
    expect(cmpEn).toContain('compare these 2 tools')
    expect(cmpEn).toContain('Open-source LLM app development platform')

    const cmpJa = buildComparePrompt([sampleL2, sampleL3], 'ja')
    expect(cmpJa).toContain('2 件のツール')
  })
})

describe('AgentIndexDiscoverView interaction helpers', () => {
  it('enforces max 4 tools in compare list and toggles items cleanly', () => {
    const r1 = toggleCompareList([], 'a')
    expect(r1).toEqual({ next: ['a'], hitLimit: false, added: true })

    const rRemove = toggleCompareList(['a', 'b'], 'a')
    expect(rRemove).toEqual({ next: ['b'], hitLimit: false, added: false })

    const rLimit = toggleCompareList(['a', 'b', 'c', 'd'], 'e')
    expect(rLimit).toEqual({ next: ['a', 'b', 'c', 'd'], hitLimit: true, added: false })
  })

  it('steps selection index cleanly with ArrowUp and ArrowDown bounds', () => {
    const slugs = ['a', 'b', 'c']
    expect(stepSelectionIndex(slugs, null, 1)).toBe('a')
    expect(stepSelectionIndex(slugs, 'a', 1)).toBe('b')
    expect(stepSelectionIndex(slugs, 'c', 1)).toBe('c')
    expect(stepSelectionIndex(slugs, 'b', -1)).toBe('a')
    expect(stepSelectionIndex(slugs, 'a', -1)).toBe('a')
    expect(stepSelectionIndex([], 'a', 1)).toBeNull()
  })
})

describe('AgentIndexDiscoverView polished UI layout', () => {
  it('omits duplicate left action-tier nav, shows top-bar compare (0/4), humanized L1 CTA, and fixed attribution footer', () => {
    const html = renderToStaticMarkup(
      createElement(AgentIndexDiscoverView, {
        cwd: null,
        query: '',
        refreshSeq: 0,
        initialSnapshot: sampleSnapshot,
        onJumpToInstalled: () => {}
      })
    )

    // Left nav has NO duplicate "接入方式" group
    const navMatch = html.match(/<aside data-discover-nav[\s\S]*?<\/aside>/)
    expect(navMatch).toBeTruthy()
    expect(navMatch![0]).not.toContain('Action Tier')
    expect(navMatch![0]).not.toContain('All Tiers')
    expect(navMatch![0]).toContain('Best MCP Servers')

    // Middle toolbar retains the single tier pills bar + Compare (0/4) entry
    expect(html).toContain('data-discover-tier-bar')
    expect(html).toContain('data-discover-compare-btn')
    expect(html).toContain('Compare (0/4)')

    // Dual-zone row card has inline compare toggle and no extra uppercase kind pill next to title
    expect(html).toContain('data-discover-row="context7-mcp"')
    expect(html).toContain('data-row-compare="context7-mcp"')
    expect(html).toContain('12/12w · MCP')

    // Humanized L1 primary button copy & plain-text metadata header in right pane
    expect(html).toContain('Install to AgentSwitch')
    expect(html).not.toContain('Preview First')
    expect(html).toContain('MCP · MCP Servers')

    // Fixed bottom attribution footer
    expect(html).toContain('data-discover-attribution-footer')
    expect(html).toContain('agentindex.app')

    // Zero backdrop-blur & zero native title attributes
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toMatch(/\stitle="/)
  })
})
