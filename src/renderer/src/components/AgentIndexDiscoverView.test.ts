import { describe, expect, it, vi } from 'vitest'
import type { AgentIndexCatalogItem } from '@shared/agentIndex'

vi.mock('../state/settings', () => ({
  useSettings: () => ({ uiMode: 'developer' })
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

import { buildComparePrompt, buildL2InstallPrompt, buildL3EvaluatePrompt } from './AgentIndexDiscoverView'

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
