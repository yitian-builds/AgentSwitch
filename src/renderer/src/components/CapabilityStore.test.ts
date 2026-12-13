import { describe, expect, it, vi } from 'vitest'
import type { CapabilityAuthSummary, CapabilityItem } from '@shared/capabilities'

const memStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }
vi.stubGlobal('localStorage', memStorage)
vi.stubGlobal('window', {
  agentswitch: {
    cap: { onChanged: vi.fn(), onOAuthProgress: vi.fn(), catalog: vi.fn(), mutate: vi.fn() },
    ext: { onTranslateProgress: vi.fn(), pins: vi.fn().mockResolvedValue({}) }
  },
  localStorage: memStorage,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  dispatchEvent: vi.fn()
})

const { capabilityDescription, computeLinkedPacks, filterCapabilities } = await import('./CapabilityStore')

function makeItem(overrides: Partial<CapabilityItem> & { id: string; name: string; kind: CapabilityItem['kind'] }): CapabilityItem {
  return {
    displayName: overrides.name,
    description: 'Default description',
    origin: 'local-discovered',
    readonlySource: true,
    enabled: true,
    pinned: false,
    sources: [],
    updatedAt: 0,
    ...overrides
  }
}

function makeAuth(overrides: Partial<CapabilityAuthSummary>): CapabilityAuthSummary {
  return {
    required: true,
    method: 'oauth',
    credentialStatus: 'missing',
    cliMatrix: [
      { kind: 'claude', support: 'proxied', shareState: 'awaiting-auth' },
      { kind: 'codex', support: 'unsupported', unsupportedReason: 'No SSE', shareState: 'unsupported' },
      { kind: 'gemini', support: 'proxied', shareState: 'awaiting-auth' },
      { kind: 'reasonix', support: 'unsupported', unsupportedReason: 'No MCP', shareState: 'unsupported' },
      { kind: 'kiro', support: 'proxied', shareState: 'awaiting-auth' }
    ],
    supportedCount: 3,
    sharedCount: 0,
    needsAttention: true,
    ...overrides
  }
}

describe('CapabilityStore helpers', () => {
  it('strips bare URL descriptions while preserving normal text and translations', () => {
    expect(capabilityDescription({ description: 'https://github.com/org/repo', translatedDescription: undefined }, false)).toBe('')
    expect(capabilityDescription({ description: '  http://localhost:3000/mcp  ', translatedDescription: undefined }, true)).toBe('')
    expect(capabilityDescription({ description: 'Figma MCP', translatedDescription: 'Figma 设计连接器' }, false)).toBe('Figma 设计连接器')
    expect(capabilityDescription({ description: 'Figma MCP', translatedDescription: 'Figma 设计连接器' }, true)).toBe('Figma MCP')
  })

  it('filters capabilities by status=needs-auth and model compatibility', () => {
    const items: CapabilityItem[] = [
      makeItem({
        id: 'mcp:figma',
        name: 'figma',
        kind: 'mcp',
        auth: makeAuth({ credentialStatus: 'missing', needsAttention: true })
      }),
      makeItem({
        id: 'hook:guard',
        name: 'guard',
        kind: 'hook',
        auth: makeAuth({
          method: 'script-trust',
          credentialStatus: 'expired',
          needsAttention: true,
          supportedCount: 1,
          cliMatrix: [
            { kind: 'claude', support: 'native', shareState: 'expired' },
            { kind: 'codex', support: 'unsupported', shareState: 'unsupported' },
            { kind: 'gemini', support: 'unsupported', shareState: 'unsupported' },
            { kind: 'reasonix', support: 'unsupported', shareState: 'unsupported' },
            { kind: 'kiro', support: 'unsupported', shareState: 'unsupported' }
          ]
        })
      }),
      makeItem({
        id: 'skill:clean',
        name: 'clean-code',
        kind: 'skill',
        auth: makeAuth({
          required: false,
          method: 'none',
          credentialStatus: 'not-required',
          needsAttention: false,
          supportedCount: 5,
          cliMatrix: [
            { kind: 'claude', support: 'native', shareState: 'not-required' },
            { kind: 'codex', support: 'injected', shareState: 'not-required' },
            { kind: 'gemini', support: 'injected', shareState: 'not-required' },
            { kind: 'reasonix', support: 'injected', shareState: 'not-required' },
            { kind: 'kiro', support: 'injected', shareState: 'not-required' }
          ]
        })
      })
    ]

    const pending = filterCapabilities(items, { category: 'all', status: 'needs-auth', source: null, model: 'all', query: '' })
    expect(pending.map((i) => i.id)).toEqual(['mcp:figma', 'hook:guard'])

    const codexOnly = filterCapabilities(items, { category: 'all', status: 'all', source: null, model: 'codex', query: '' })
    expect(codexOnly.map((i) => i.id)).toEqual(['skill:clean'])

    const claudePending = filterCapabilities(items, { category: 'all', status: 'needs-auth', source: null, model: 'claude', query: '' })
    expect(claudePending.map((i) => i.id)).toEqual(['mcp:figma', 'hook:guard'])
  })

  it('computes dynamic linked packs filtered by active category and source', () => {
    const items: CapabilityItem[] = [
      makeItem({ id: 'skill:1', name: 's1', kind: 'skill', pack: 'Superpowers', origin: 'local-discovered' }),
      makeItem({ id: 'skill:2', name: 's2', kind: 'skill', pack: 'Superpowers', origin: 'local-discovered' }),
      makeItem({ id: 'skill:3', name: 's3', kind: 'skill', pack: 'Frontend', origin: 'agentswitch-managed' }),
      makeItem({ id: 'mcp:1', name: 'm1', kind: 'mcp', pack: 'CloudOps', origin: 'agentswitch-managed' })
    ]

    expect(computeLinkedPacks(items, { category: 'all', source: null }).map((p) => `${p.label}:${p.count}`)).toEqual([
      'Superpowers:2',
      'CloudOps:1',
      'Frontend:1'
    ])
    expect(computeLinkedPacks(items, { category: 'mcp', source: null }).map((p) => `${p.label}:${p.count}`)).toEqual([
      'CloudOps:1'
    ])
    expect(computeLinkedPacks(items, { category: 'skills', source: 'local' }).map((p) => `${p.label}:${p.count}`)).toEqual([
      'Superpowers:2'
    ])
    expect(computeLinkedPacks(items, { category: 'agents', source: null })).toEqual([])
  })
})

describe('CapabilityCard rendering', () => {
  it('renders all 5 CLI names explicitly without +N collapse across free, pending, authorized, and expired states', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const { CapabilityCard } = await import('./CapabilityStore')
    const noop = () => undefined

    const baseProps = {
      projectDir: null,
      original: false,
      developer: true,
      selected: false,
      onOpen: noop,
      onOpenAuth: noop,
      onToast: noop
    }

    // 1. Free all-supported skill
    const freeItem = makeItem({
      id: 'skill:clean',
      name: 'clean-code',
      displayName: 'clean-code',
      kind: 'skill',
      pack: 'clean-code',
      origin: 'local-discovered',
      enabled: true,
      auth: makeAuth({
        required: false,
        method: 'none',
        credentialStatus: 'not-required',
        needsAttention: false,
        supportedCount: 5,
        sharedCount: 5,
        cliMatrix: [
          { kind: 'claude', support: 'native', shareState: 'not-required' },
          { kind: 'codex', support: 'injected', shareState: 'not-required' },
          { kind: 'gemini', support: 'injected', shareState: 'not-required' },
          { kind: 'reasonix', support: 'injected', shareState: 'not-required' },
          { kind: 'kiro', support: 'injected', shareState: 'not-required' }
        ]
      })
    })
    const freeHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: freeItem }))
    for (const cli of ['Claude', 'Codex', 'Gemini', 'Reasonix', 'Kiro']) {
      expect(freeHtml).toContain(cli)
    }
    expect(freeHtml).toContain(t('cap.matrix.freeAll'))
    expect(freeHtml).toContain('data-switch-tone="default"')
    // Duplicate pack matching title is hidden and replaced with origin
    expect(freeHtml).not.toContain('data-footer-pack')
    expect(freeHtml).toContain('data-footer-origin')

    // 2. Pending OAuth MCP (enabled + needsAttention -> amber warn switch, single specific badge, zero +2)
    const pendingItem = makeItem({
      id: 'mcp:figma',
      name: 'figma',
      displayName: 'Figma',
      kind: 'mcp',
      enabled: true,
      mcp: { transport: 'sse', url: 'https://mcp.figma.com/sse', envKeys: [], headerKeys: [] },
      auth: makeAuth({ method: 'oauth', credentialStatus: 'missing', needsAttention: true })
    })
    const pendingHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: pendingItem }))
    for (const cli of ['Claude', 'Codex', 'Gemini', 'Reasonix', 'Kiro']) {
      expect(pendingHtml).toContain(cli)
    }
    expect(pendingHtml).toContain(t('cap.auth.badge.oauth'))
    expect(pendingHtml).not.toContain(t('cap.auth.badgePending'))
    expect(pendingHtml).not.toContain('+2')
    expect(pendingHtml).toContain('data-switch-tone="warn"')
    expect(pendingHtml).toContain('data-cli-pill="codex" data-cli-state="unsupported"')
    expect(pendingHtml).toContain(t('cap.auth.ctaAuthorize'))

    // 3. Authorized card with paused CLI
    const authItem = makeItem({
      id: 'mcp:stripe',
      name: 'stripe',
      displayName: 'Stripe',
      kind: 'mcp',
      enabled: true,
      auth: makeAuth({
        method: 'api-key',
        credentialStatus: 'authorized',
        needsAttention: false,
        supportedCount: 3,
        sharedCount: 2,
        cliMatrix: [
          { kind: 'claude', support: 'proxied', shareState: 'shared' },
          { kind: 'codex', support: 'unsupported', unsupportedReason: 'No SSE', shareState: 'unsupported' },
          { kind: 'gemini', support: 'proxied', shareState: 'paused' },
          { kind: 'reasonix', support: 'unsupported', unsupportedReason: 'No MCP', shareState: 'unsupported' },
          { kind: 'kiro', support: 'proxied', shareState: 'shared' }
        ]
      })
    })
    const authHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: authItem }))
    expect(authHtml).toContain(t('cap.auth.badge.authorized'))
    expect(authHtml).toContain(t('cap.matrix.authorizedShare', { m: 2, n: 3 }))
    expect(authHtml).toContain(t('cap.matrix.pausedPill', { cli: 'Gemini' }))
    expect(authHtml).toContain(t('cap.auth.ctaManageShareShort'))
    expect(authHtml).toContain('data-switch-tone="default"')

    // 4. Expired script-trust card
    const expiredItem = makeItem({
      id: 'skill:deploy',
      name: 'deploy',
      displayName: 'Deploy',
      kind: 'skill',
      enabled: true,
      auth: makeAuth({
        method: 'script-trust',
        credentialStatus: 'expired',
        needsAttention: true,
        supportedCount: 5,
        sharedCount: 0,
        cliMatrix: [
          { kind: 'claude', support: 'native', shareState: 'expired' },
          { kind: 'codex', support: 'injected', shareState: 'expired' },
          { kind: 'gemini', support: 'injected', shareState: 'expired' },
          { kind: 'reasonix', support: 'injected', shareState: 'expired' },
          { kind: 'kiro', support: 'injected', shareState: 'expired' }
        ]
      })
    })
    const expiredHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: expiredItem }))
    expect(expiredHtml).toContain(t('cap.auth.badge.expired'))
    expect(expiredHtml).toContain(t('cap.auth.ctaReauthorize'))
    expect(expiredHtml).toContain('data-switch-tone="warn"')
    expect(expiredHtml).toContain('data-cli-pill="claude" data-cli-state="expired"')
  })
})
