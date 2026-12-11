import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapabilityCatalog, CapabilityItem } from '@shared/capabilities'
import { translate, type MsgKey, type Vars } from '@shared/i18n'

vi.mock('./i18n', () => ({
  t: (key: MsgKey, vars?: Vars) => translate('en', key, vars),
  useI18n: () => ({ pref: 'en', locale: 'en' })
}))

vi.stubGlobal('window', {
  agentswitch: { cap: { onChanged: vi.fn(), catalog: vi.fn(), mutate: vi.fn() } },
  localStorage: { getItem: () => null, setItem: () => undefined },
  setTimeout, clearTimeout, setInterval, clearInterval,
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
})

const { catalogPins, catalogToOverview, countEnabledKind, pinKeyToId } = await import('./capabilities')
const { composerMcpRows } = await import('../components/ComposerMcpPanel')

const item = (kind: CapabilityItem['kind'], name: string, patch: Partial<CapabilityItem> = {}): CapabilityItem => ({
  id: `${kind}:${name}`, kind, name, displayName: name, description: `${name} description`, origin: 'local-discovered',
  sources: [], readonlySource: true, enabled: true, pinned: false, updatedAt: 0,
  ...(kind === 'mcp' ? { mcp: { transport: 'stdio', command: name } } : {}),
  ...(kind === 'agent' ? { agent: { model: null, tools: null } } : {}),
  ...patch
} as CapabilityItem)

let catalog: CapabilityCatalog

beforeEach(() => {
  const items: CapabilityItem[] = [
    item('skill', 'deploy', { pinned: true }),
    item('skill', 'old-skill', { enabled: false }),
    item('agent', 'reviewer'),
    item('agent', 'off-agent', { enabled: false }),
    ...Array.from({ length: 6 }, (_, i) => item('mcp', `mcp-${i}`, { enabled: i < 2, pinned: i === 5 })),
    item('rule', 'AGENTS.md'),
    item('hook', 'PreToolUse')
  ]
  catalog = { items, packs: [], project: null, libraryDir: '~/lib', errors: 0, untranslatedCount: 0, hasTranslations: false, hiddenCount: 0, scannedAt: 0, mcpProfile: 'project', syncCrossCliRules: false }
})

describe('composer adapters over the global library', () => {
  it('lists only enabled skills and agents in the / panel and Skills picker', () => {
    const overview = catalogToOverview(catalog)!
    expect(overview.skills.map((s) => s.name)).toEqual(['deploy'])
    expect(overview.agents.map((a) => a.name)).toEqual(['reviewer'])
    // MCP lives in its own panel; it never inflates the skills list or footer count.
    expect(overview.mcp).toEqual([])
    expect(overview.rules).toEqual([])
  })

  it('counts enabled items per kind for the picker footers', () => {
    expect(countEnabledKind(catalog, 'skill')).toBe(1)
    expect(countEnabledKind(catalog, 'mcp')).toBe(2)
    expect(countEnabledKind(null, 'mcp')).toBe(0)
  })

  it('maps composer pin keys to global ids and back', () => {
    expect(catalogPins(catalog)).toEqual(['deploy'])
    expect(pinKeyToId('deploy')).toBe('skill:deploy')
    expect(pinKeyToId('agent:reviewer')).toBe('agent:reviewer')
    expect(pinKeyToId('mcp:fs')).toBe('mcp:fs')
    expect(pinKeyToId('plugin:x')).toBeNull()
  })

  it('MCP panel shows every MCP connector (on and off) and nothing else, pinned first', () => {
    const rows = composerMcpRows(catalog.items, '')
    expect(rows).toHaveLength(6)
    expect(rows.every((row) => row.kind === 'mcp')).toBe(true)
    expect(rows[0].name).toBe('mcp-5')
    expect(rows.slice(1, 3).map((row) => row.name)).toEqual(['mcp-0', 'mcp-1'])
    expect(composerMcpRows(catalog.items, 'mcp-3').map((row) => row.name)).toEqual(['mcp-3'])
  })
})
