import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapabilityCatalog, CapabilityItem } from '@shared/capabilities'
import { translate, type MsgKey, type Vars } from '@shared/i18n'

/**
 * Composer `+ → MCP` and `+ → Skills` panels: layout contract (2/1 column grid, fixed star slot),
 * path-free MCP summaries, switch isolation, `/compact` exclusion, pack chips and footer counts.
 */

const fx = vi.hoisted(() => ({ catalog: null as CapabilityCatalog | null }))

vi.stubGlobal('window', {
  agentswitch: { cap: { onChanged: vi.fn(), catalog: vi.fn(), mutate: vi.fn() } },
  localStorage: { getItem: () => null, setItem: () => undefined },
  setTimeout, clearTimeout, setInterval, clearInterval,
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
})
vi.mock('../state/i18n', () => ({
  t: (key: MsgKey, vars?: Vars) => translate('en', key, vars),
  useI18n: () => ({ pref: 'en', locale: 'en' })
}))
vi.mock('../state/AppContext', () => ({ useAppActions: () => ({ toast: vi.fn() }) }))
vi.mock('../lib/escStack', () => ({ useEscape: () => undefined }))
vi.mock('../state/extensions', () => ({
  displayExtDescription: (item: { description?: string; translatedDescription?: string }) => item.translatedDescription || item.description || '',
  useShowOriginalDesc: () => false,
  togglePin: vi.fn()
}))
vi.mock('../state/capabilities', async (load) => {
  const actual = await load<typeof import('../state/capabilities')>()
  return { ...actual, useCapabilities: () => ({ data: fx.catalog, loading: false, reload: vi.fn() }), setCapabilityEnabled: vi.fn(), setCapabilityPinned: vi.fn() }
})

const { ComposerMcpPanel, composerMcpRows, mcpPanelCounts } = await import('./ComposerMcpPanel')
const { ComposerSkillsPanel } = await import('./ComposerSkillsPanel')
const { Switch } = await import('./common')
const { catalogPins, catalogToOverview, countEnabledKind } = await import('../state/capabilities')
const { skillPickerChips, skillsPickerView } = await import('../lib/skillsPicker')

const item = (kind: CapabilityItem['kind'], name: string, patch: Partial<CapabilityItem> = {}): CapabilityItem => ({
  id: `${kind}:${name}`, kind, name, displayName: name, description: '', origin: 'local-discovered',
  sources: [], readonlySource: true, enabled: true, pinned: false, updatedAt: 0, ...patch
} as CapabilityItem)

const catalogOf = (items: CapabilityItem[]): CapabilityCatalog =>
  ({ items, packs: [], project: null, libraryDir: '~/lib', errors: 0, untranslatedCount: 0, hasTranslations: false, hiddenCount: 0, scannedAt: 0, mcpProfile: 'project', syncCrossCliRules: false })

const noop = () => undefined
const count = (html: string, needle: string) => html.split(needle).length - 1

beforeEach(() => {
  fx.catalog = catalogOf([
    item('mcp', 'chrome-devtools', { description: 'Debug pages', translatedDescription: 'Debug local Chrome pages', mcp: { transport: 'stdio', command: 'npx -y chrome-devtools-mcp@latest' } }),
    item('mcp', 'zivacode', { mcp: { transport: 'stdio', command: '/Users/oneday/.local/zivacode/bin/zivacode --stdio /Users/oneday/work' } }),
    item('mcp', 'figma', { enabled: false, pinned: true, mcp: { transport: 'http', url: 'https://mcp.figma.com/mcp' } }),
    item('mcp', 'xcode', { enabled: false, mcp: { transport: 'stdio', command: '/Applications/Xcode.app/Contents/Developer/usr/bin/mcpbridge' } }),
    item('skill', 'deploy', { description: 'Ship it' })
  ])
})

describe('composer MCP panel', () => {
  const render = () => renderToStaticMarkup(createElement(ComposerMcpPanel, {
    projectDir: null, onInsert: noop, onManage: noop, onAdd: noop, onCancel: noop, onDismiss: noop
  }))

  it('lays connectors out as a 2-column grid that drops to 1 column below 680px', () => {
    const html = render()
    expect(html).toContain('@container/mcp-panel')
    expect(html).toMatch(/data-mcp-grid="true" class="grid grid-cols-1 gap-2 @min-\[680px\]\/mcp-panel:grid-cols-2"/u)
    expect(count(html, 'data-mcp-card')).toBe(4)
    expect(html).toContain('max-h-[min(420px,calc(100vh-220px))]')
  })

  it('never shows absolute paths: readable brief first, otherwise the host or program name', () => {
    const html = render()
    expect(html).not.toContain('/Users/')
    expect(html).not.toContain('/Applications/')
    expect(html).toContain('Debug local Chrome pages')
    expect(html).toContain('>zivacode</p>')
    expect(html).toContain('>mcp.figma.com</p>')
    expect(html).toContain('>mcpbridge</p>')
  })

  it('counts only MCP connectors in the filter and footer, and renders the 3-tier MCP profile selector', () => {
    expect(mcpPanelCounts(fx.catalog!.items)).toEqual({ total: 4, enabled: 2 })
    const html = render()
    expect(html).toContain('All (4)')
    expect(html).toContain('On (2)')
    expect(html).toContain(translate('en', 'cap.composer.mcpFooter', { n: 2 }))
    expect(html).toContain(translate('en', 'cap.mcpProfile.minimal'))
    expect(html).toContain(translate('en', 'cap.mcpProfile.project'))
    expect(html).toContain(translate('en', 'cap.mcpProfile.all'))
    expect(composerMcpRows(fx.catalog!.items, '', 'enabled').map((row) => row.name)).toEqual(['chrome-devtools', 'zivacode'])
  })

  it('keeps a fixed star slot on every card: pinned shows ★, others stay mounted but transparent', () => {
    const html = render()
    expect(count(html, 'data-pin-slot')).toBe(4)
    expect(count(html, 'data-pin-state="pinned"')).toBe(1)
    // The first (pinned) card is the keyboard highlight; the rest keep an invisible star.
    expect(count(html, 'data-pin-state="idle"')).toBe(3)
    expect(html).toContain('opacity-0 group-hover/row:opacity-100')
  })

  it('orders pinned first then by name, so a toggle never moves the card', () => {
    const items = fx.catalog!.items
    const before = composerMcpRows(items, '').map((row) => row.name)
    const toggled = items.map((x) => (x.name === 'zivacode' ? { ...x, enabled: false } : x))
    expect(composerMcpRows(toggled, '').map((row) => row.name)).toEqual(before)
    expect(before[0]).toBe('figma')
  })
})

describe('shared desktop switch', () => {
  it('is the 28×16 mini switch with a 12px knob and never lets its click reach the card', () => {
    const onChange = vi.fn()
    const html = renderToStaticMarkup(createElement(Switch, { on: true, size: 'sm', label: 'x', onChange }))
    expect(html).toContain('h-4 w-7')
    expect(html).toContain('size-3')
    expect(html).toContain('bg-(--as-switch-on)')
    const element = Switch({ on: true, size: 'sm', label: 'x', onChange }) as ReactElement<{ onClick: (event: { stopPropagation: () => void }) => void }>
    const stopPropagation = vi.fn()
    element.props.onClick({ stopPropagation })
    expect(stopPropagation).toHaveBeenCalled()
    expect(onChange).toHaveBeenCalledWith(false)
  })
})

describe('composer Skills picker', () => {
  const skills = () => catalogOf([
    item('skill', 'ship', { description: 'Ship a build', pack: 'app-store-connect-cli-skills', pinned: true }),
    item('skill', 'testflight', { description: 'Distribute to testers', pack: 'app-store-connect-cli-skills' }),
    item('skill', 'pm-interview', { description: 'A long description that must wrap rather than be truncated with an ellipsis', pack: 'lenny-skills' }),
    item('skill', 'disabled-one', { enabled: false, pack: 'lenny-skills' }),
    item('mcp', 'fs', { mcp: { transport: 'stdio', command: 'fs' } })
  ])

  it('lists enabled skills only, never the /compact quick action', () => {
    const catalog = skills()
    const view = skillsPickerView(catalogToOverview(catalog), { query: '', chip: 'all', pins: catalogPins(catalog), locale: 'en' })
    const names = view.flat.map((entry) => entry.type === 'skills' && entry.item.name)
    expect(names).toEqual(['ship', 'pm-interview', 'testflight'])
    expect(names).not.toContain('compact')
    expect(skillsPickerView(catalogToOverview(catalog), { query: 'compact', chip: 'all', pins: [], locale: 'en' }).flat).toEqual([])
  })

  it('offers pack chips sorted by size and narrows the list to one pack', () => {
    const catalog = skills()
    const overview = catalogToOverview(catalog)
    const chips = skillPickerChips(overview, catalogPins(catalog), 'en', { all: 'All', pinned: 'Pinned', project: 'Project' })
    expect(chips.map((c) => [c.label, c.count])).toEqual([['All', 3], ['Pinned', 1], ['app-store-connect-cli-skills', 2], ['lenny-skills', 1]])
    const lenny = chips.find((c) => c.label === 'lenny-skills')!
    const view = skillsPickerView(overview, { query: '', chip: lenny.id, pins: [], locale: 'en' })
    expect(view.flat.map((entry) => entry.type === 'skills' && entry.item.name)).toEqual(['pm-interview'])
    const pinned = skillsPickerView(overview, { query: '', chip: 'pinned', pins: ['ship'], locale: 'en' })
    expect(pinned.flat.map((entry) => entry.type === 'skills' && entry.item.name)).toEqual(['ship'])
  })

  it('renders a 2/1-column card grid with full descriptions, fixed star slots and the enabled-count footer', () => {
    const catalog = skills()
    const html = renderToStaticMarkup(createElement(ComposerSkillsPanel, {
      overview: catalogToOverview(catalog), loading: false, pins: catalogPins(catalog), recentIds: [], simple: false,
      enabledCount: countEnabledKind(catalog, 'skill'), onPick: noop, onSetPin: noop, onManage: noop, onCancel: noop, onDismiss: noop
    }))
    expect(html).toContain('@min-[720px]/skills-panel:grid-cols-2')
    expect(count(html, 'data-skill-card')).toBe(3)
    expect(count(html, 'data-pin-slot')).toBe(3)
    expect(html).not.toContain('/compact')
    expect(html).toContain('data-skill-chip="pack:lenny-skills"')
    expect(html).toContain('whitespace-normal')
    expect(html).toMatch(/data-skill-desc="true" class="[^"]*break-words[^"]*">A long description that must wrap/u)
    expect(html).not.toMatch(/data-skill-desc="true" class="[^"]*truncate/u)
    expect(html).toContain(translate('en', 'cap.composer.skillsFooter', { n: 3 }))
  })
})

describe('toolbar quick-skills button', () => {
  it('opens the same Skills card panel as `+ → Skills`', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const src = readFileSync(fileURLToPath(new URL('../pages/WorkbenchPage.tsx', import.meta.url)), 'utf8')
    const button = src.slice(src.indexOf('<QuickSkillsButton'), src.indexOf('addMenu={'))
    expect(button).toContain("category: 'skills'")
  })
})
