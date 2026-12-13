import { describe, expect, it, vi } from 'vitest'
import type { CapabilityAuthSummary, CapabilityItem } from '@shared/capabilities'

vi.mock('../state/theme', () => ({ useTheme: () => ({ mode: 'system', dark: false }) }))
vi.mock('../state/i18n', async () => {
  const { translate } = await import('@shared/i18n')
  return {
    t: (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate('en', key, vars),
    useI18n: () => ({ pref: 'system', locale: 'en' }),
    currentLocale: () => 'en'
  }
})
vi.mock('../state/AppContext', () => ({
  useAppActions: () => ({ toast: vi.fn() })
}))
vi.mock('../state/settings', () => ({
  useSettings: () => ({ uiMode: 'developer' })
}))
vi.mock('../state/extensions', () => ({
  setShowOriginalDesc: vi.fn(),
  useShowOriginalDesc: () => false,
  useTranslateProgress: () => null
}))
vi.mock('../state/capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/capabilities')>()
  return {
    ...actual,
    useCapabilities: () => ({
      data: {
        items: [
          {
            id: 'skill:alpha',
            name: 'alpha',
            displayName: 'Alpha',
            description: 'Alpha skill',
            kind: 'skill',
            pack: 'Superpowers',
            origin: 'local-discovered',
            readonlySource: true,
            enabled: true,
            pinned: false,
            sources: [],
            updatedAt: 0
          },
          {
            id: 'skill:beta',
            name: 'beta',
            displayName: 'Beta',
            description: 'Beta skill',
            kind: 'skill',
            pack: 'Frontend',
            origin: 'agentswitch-managed',
            readonlySource: false,
            enabled: true,
            pinned: false,
            sources: [],
            updatedAt: 0
          }
        ],
        libraryDir: '/tmp/caps',
        hiddenCount: 0,
        errors: 0,
        untranslatedCount: 0,
        hasTranslations: false,
        mcpProfile: 'balanced',
        syncCrossCliRules: false
      },
      loading: false,
      reload: vi.fn()
    }),
    useStoreNavRequest: () => null
  }
})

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

    // 5. Exiting & highlighted states on CapabilityCard
    const exitingHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: authItem, exiting: true }))
    expect(exitingHtml).toContain('data-auth-exiting="true"')
    const highlightedHtml = renderToStaticMarkup(createElement(CapabilityCard, { ...baseProps, item: authItem, highlighted: true }))
    expect(highlightedHtml).toContain('data-auth-highlighted="true"')
  })
})

describe('CapabilityAuthDrawer auto-close & post-auth UX', () => {
  it('auto-closes drawer on first-time auth success, applies pre-selected CLIs, and stays open on failure', async () => {
    const { executeDrawerPrimaryAuth } = await import('./CapabilityAuthDrawer')
    const setSharedClis = vi.fn().mockResolvedValue(undefined)
    const setEnabled = vi.fn().mockResolvedValue(undefined)
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const onError = vi.fn()

    // Script trust / OAuth / API key success from pending state -> auto-close + apply pre-selected CLIs
    const ok = await executeDrawerPrimaryAuth({
      capabilityId: 'skill:deploy',
      displayName: 'Deploy',
      wasPending: true,
      enabled: false,
      sharedDraft: ['claude', 'gemini', 'kiro'],
      applySharedDraft: true,
      projectDir: '/tmp/proj',
      run: async () => ({ ok: true }),
      onError,
      onSuccess,
      onFallbackToast: vi.fn(),
      onClose,
      deps: { setSharedClis, setEnabled }
    })

    expect(ok).toBe(true)
    expect(setSharedClis).toHaveBeenCalledWith('skill:deploy', ['claude', 'gemini', 'kiro'], '/tmp/proj')
    expect(setEnabled).toHaveBeenCalledWith('skill:deploy', true)
    expect(onSuccess).toHaveBeenCalledWith({
      capabilityId: 'skill:deploy',
      displayName: 'Deploy',
      sharedCount: 3,
      wasPending: true
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()

    // Auth failure -> stays open and reports error
    const onCloseFail = vi.fn()
    const onErrorFail = vi.fn()
    const failed = await executeDrawerPrimaryAuth({
      capabilityId: 'mcp:figma',
      displayName: 'Figma',
      wasPending: true,
      enabled: true,
      sharedDraft: ['claude'],
      applySharedDraft: true,
      projectDir: null,
      run: async () => ({ ok: false, error: 'OAuth callback timed out' }),
      onError: onErrorFail,
      onSuccess: vi.fn(),
      onFallbackToast: vi.fn(),
      onClose: onCloseFail,
      deps: { setSharedClis, setEnabled }
    })

    expect(failed).toBe(false)
    expect(onCloseFail).not.toHaveBeenCalled()
    expect(onErrorFail).toHaveBeenCalledWith('OAuth callback timed out')
  })

  it('keeps drawer open when toggling individual CLI sharing switches in authorized state', async () => {
    const { executeDrawerCliToggle } = await import('./CapabilityAuthDrawer')
    const setSharedClis = vi.fn().mockResolvedValue(undefined)
    const onDraftChange = vi.fn()
    const onToast = vi.fn()

    const next = await executeDrawerCliToggle({
      capabilityId: 'mcp:stripe',
      kind: 'gemini',
      nextOn: false,
      isAuthorized: true,
      currentShared: ['claude', 'gemini', 'kiro'],
      projectDir: null,
      onDraftChange,
      onToast,
      deps: { setSharedClis }
    })

    expect(next).toEqual(['claude', 'kiro'])
    expect(onDraftChange).toHaveBeenCalledWith(['claude', 'kiro'])
    expect(setSharedClis).toHaveBeenCalledWith('mcp:stripe', ['claude', 'kiro'], null)
    expect(onToast).toHaveBeenCalledTimes(1)
  })

  it('keeps recently authorized card in needs-auth list during smooth exit window and renders Toast + completion empty state', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const { NeedsAuthAllDoneEmpty, StoreAuthToast } = await import('./CapabilityStore')

    const authorizedItem = makeItem({
      id: 'skill:deploy',
      name: 'deploy',
      displayName: 'Deploy',
      kind: 'skill',
      enabled: true,
      auth: makeAuth({ credentialStatus: 'authorized', needsAttention: false, sharedCount: 3 })
    })

    // During 650ms exit window: keepIds preserves the card in needs-auth view
    const kept = filterCapabilities([authorizedItem], {
      category: 'all',
      status: 'needs-auth',
      source: null,
      query: '',
      keepIds: new Set(['skill:deploy'])
    })
    expect(kept.map((i) => i.id)).toEqual(['skill:deploy'])

    // After 650ms window clears: card exits needs-auth view
    const cleared = filterCapabilities([authorizedItem], {
      category: 'all',
      status: 'needs-auth',
      source: null,
      query: ''
    })
    expect(cleared).toEqual([])

    // Solid Tier-2 Toast in needs-auth view includes capability name, count, moved-out copy, and View Enabled button (no backdrop-blur)
    const movedToastHtml = renderToStaticMarkup(createElement(StoreAuthToast, {
      toast: { seq: 1, capabilityId: 'skill:deploy', displayName: 'Deploy', sharedCount: 3, fromNeedsAuth: true },
      onViewEnabled: () => undefined,
      onDismiss: () => undefined
    }))
    const decodeHtml = (html: string) => html.replace(/&quot;/gu, '"')
    expect(movedToastHtml).toContain('data-store-auth-toast')
    expect(decodeHtml(movedToastHtml)).toContain(t('cap.auth.toastMovedOut', { name: 'Deploy', n: 3 }))
    expect(movedToastHtml).toContain('data-toast-view-enabled')
    expect(movedToastHtml).toContain(t('cap.auth.viewEnabled'))
    expect(movedToastHtml).not.toContain('backdrop-blur')

    // Toast in all/enabled view omits View Enabled button
    const inPlaceToastHtml = renderToStaticMarkup(createElement(StoreAuthToast, {
      toast: { seq: 2, capabilityId: 'skill:deploy', displayName: 'Deploy', sharedCount: 3, fromNeedsAuth: false },
      onViewEnabled: () => undefined,
      onDismiss: () => undefined
    }))
    expect(decodeHtml(inPlaceToastHtml)).toContain(t('cap.auth.toastDone', { name: 'Deploy', n: 3 }))
    expect(inPlaceToastHtml).not.toContain('data-toast-view-enabled')

    // Friendly completion empty state when needs-auth list is completely cleared
    const emptyHtml = renderToStaticMarkup(createElement(NeedsAuthAllDoneEmpty, { onViewEnabled: () => undefined }))
    expect(emptyHtml).toContain('data-needs-auth-complete')
    expect(emptyHtml).toContain(t('cap.needsAuth.allDone'))
    expect(emptyHtml).toContain(t('cap.needsAuth.viewEnabled'))
    expect(emptyHtml).not.toContain(t('ext.quickNoMatch'))
  })
})

describe('Single-Drawer Dual-Tab architecture & 1-step routing', () => {
  it('renders a single right-side drawer with dual tabs for auth-required capabilities and hides tabs for exempt ones', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const { CapabilityDrawer } = await import('./CapabilityStore')
    const noop = () => undefined

    const pendingMcp = makeItem({
      id: 'mcp:figma',
      name: 'figma',
      displayName: 'Figma',
      kind: 'mcp',
      enabled: false,
      auth: makeAuth({ method: 'oauth', credentialStatus: 'missing', needsAttention: true })
    })

    const decodeHtml = (html: string) => html.replace(/&amp;/gu, '&').replace(/&quot;/gu, '"')

    // 1. Direct entry to Auth tab: renders auth panel inside the single drawer, zero nested auth drawer, zero backdrop-blur
    const authTabHtml = decodeHtml(renderToStaticMarkup(createElement(CapabilityDrawer, {
      item: pendingMcp,
      activeTab: 'auth',
      onTabChange: noop,
      projectDir: null,
      original: false,
      developer: true,
      onClose: noop,
      onToast: noop
    })))
    expect(authTabHtml).toContain('data-capability-drawer')
    expect(authTabHtml).toContain('data-drawer-tab="auth"')
    expect(authTabHtml).toContain('data-drawer-tabs')
    expect(authTabHtml).toContain('data-drawer-tab-btn="auth" aria-selected="true"')
    expect(authTabHtml).toContain('data-drawer-tab-btn="config" aria-selected="false"')
    expect(authTabHtml).toContain('data-drawer-auth-dot')
    expect(authTabHtml).toContain(t('cap.drawer.tabAuth'))
    expect(authTabHtml).toContain(t('cap.drawer.tabConnectConfig'))
    expect(authTabHtml).toContain('data-capability-auth-panel')
    expect(authTabHtml).not.toContain('data-capability-auth-drawer')
    expect(authTabHtml).not.toContain('backdrop-blur')

    // 2. Config tab: renders lightweight in-place tab switch link instead of old nested jump button
    const configTabHtml = decodeHtml(renderToStaticMarkup(createElement(CapabilityDrawer, {
      item: pendingMcp,
      activeTab: 'config',
      onTabChange: noop,
      projectDir: null,
      original: false,
      developer: true,
      onClose: noop,
      onToast: noop
    })))
    expect(configTabHtml).toContain('data-drawer-tab="config"')
    expect(configTabHtml).toContain('data-drawer-tab-btn="config" aria-selected="true"')
    expect(configTabHtml).toContain('data-switch-to-auth-tab')
    expect(configTabHtml).toContain(t('cap.drawer.goAuthTab'))
    expect(configTabHtml).not.toContain('data-capability-auth-panel')
    expect(configTabHtml).not.toContain('data-capability-auth-drawer')
    expect(configTabHtml).not.toContain(t('cap.auth.ctaAuthorizeAndShare'))

    // 3. Skill with script-trust uses detail/config label
    const pendingSkill = makeItem({
      id: 'skill:deploy',
      name: 'deploy',
      displayName: 'Deploy',
      kind: 'skill',
      enabled: false,
      auth: makeAuth({ method: 'script-trust', credentialStatus: 'missing', needsAttention: true })
    })
    const skillDrawerHtml = decodeHtml(renderToStaticMarkup(createElement(CapabilityDrawer, {
      item: pendingSkill,
      activeTab: 'auth',
      onTabChange: noop,
      projectDir: null,
      original: false,
      developer: true,
      onClose: noop,
      onToast: noop
    })))
    expect(skillDrawerHtml).toContain(t('cap.drawer.tabDetailConfig'))

    // 4. Exempt capability: hides tab bar and forces config view even if activeTab='auth'
    const freeSkill = makeItem({
      id: 'skill:clean',
      name: 'clean-code',
      displayName: 'clean-code',
      kind: 'skill',
      enabled: true,
      auth: makeAuth({ required: false, method: 'none', credentialStatus: 'not-required', needsAttention: false })
    })
    const freeDrawerHtml = renderToStaticMarkup(createElement(CapabilityDrawer, {
      item: freeSkill,
      activeTab: 'auth',
      onTabChange: noop,
      projectDir: null,
      original: false,
      developer: true,
      onClose: noop,
      onToast: noop
    }))
    expect(freeDrawerHtml).toContain('data-drawer-tab="config"')
    expect(freeDrawerHtml).not.toContain('data-drawer-tabs')
    expect(freeDrawerHtml).not.toContain('data-capability-auth-panel')
    expect(freeDrawerHtml).not.toContain('data-switch-to-auth-tab')
  })

  it('exposes explicit card action targets and clickable shared CLI pills for 1-step routing', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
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

    const pendingCardHtml = renderToStaticMarkup(createElement(CapabilityCard, {
      ...baseProps,
      item: makeItem({
        id: 'mcp:figma',
        name: 'figma',
        displayName: 'Figma',
        kind: 'mcp',
        enabled: false,
        auth: makeAuth({ method: 'oauth', credentialStatus: 'missing', needsAttention: true })
      })
    }))
    expect(pendingCardHtml).toContain('data-card-action="authorize"')
    expect(pendingCardHtml).toContain('data-card-action="configure"')
    expect(pendingCardHtml).toContain('<button type="button" data-cli-pill="claude" data-cli-state="pending"')

    const authorizedCardHtml = renderToStaticMarkup(createElement(CapabilityCard, {
      ...baseProps,
      item: makeItem({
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
            { kind: 'codex', support: 'unsupported', shareState: 'unsupported' },
            { kind: 'gemini', support: 'proxied', shareState: 'paused' },
            { kind: 'reasonix', support: 'unsupported', shareState: 'unsupported' },
            { kind: 'kiro', support: 'proxied', shareState: 'shared' }
          ]
        })
      })
    }))
    expect(authorizedCardHtml).toContain('data-card-action="manage-share"')
    expect(authorizedCardHtml).toContain('data-card-action="configure"')
    expect(authorizedCardHtml).toContain('<button type="button" data-cli-pill="claude" data-cli-state="shared"')
  })

  it('closes the entire single drawer (drawerState = null) after primary auth succeeds instead of falling back to config', async () => {
    const { executeDrawerPrimaryAuth } = await import('./CapabilityAuthDrawer')
    let drawerState: { capabilityId: string; activeTab: 'auth' | 'config' } | null = {
      capabilityId: 'mcp:figma',
      activeTab: 'auth'
    }

    const ok = await executeDrawerPrimaryAuth({
      capabilityId: 'mcp:figma',
      displayName: 'Figma',
      wasPending: true,
      enabled: false,
      sharedDraft: ['claude', 'gemini', 'kiro'],
      applySharedDraft: true,
      projectDir: null,
      run: async () => ({ ok: true }),
      onError: vi.fn(),
      onSuccess: vi.fn(),
      onFallbackToast: vi.fn(),
      onClose: () => { drawerState = null },
      deps: {
        setSharedClis: vi.fn().mockResolvedValue(undefined),
        setEnabled: vi.fn().mockResolvedValue(undefined)
      }
    })

    expect(ok).toBe(true)
    expect(drawerState).toBeNull()
  })
})

describe('Unified Store skeleton & Installed view layout', () => {
  it('renders full-height Tier 0 left sidebar with resizable handle, puts secondary toolbar inside right main canvas, and removes collapsible chevron prefixes', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { CapabilityStoreView } = await import('./CapabilityStore')

    const html = renderToStaticMarkup(
      createElement(CapabilityStoreView, {
        standalone: true,
        projectDir: null
      })
    )

    // Top bar has drag region and single refresh button (no native title on refresh button)
    const headerMatch = html.match(/<div data-store-header[\s\S]*?<div class="flex min-h-0 flex-1">/)
    expect(headerMatch).toBeTruthy()
    expect(headerMatch![0]).toContain('as-drag-region')
    expect(headerMatch![0]).toContain('data-store-refresh-btn')
    expect(headerMatch![0]).not.toMatch(/\stitle="/)

    // Left nav is Tier 0 full-height directly under top bar, followed by a resizable separator
    const navMatch = html.match(/<nav data-installed-nav[\s\S]*?<\/nav>/)
    expect(navMatch).toBeTruthy()
    expect(navMatch![0]).toContain('bg-(--as-canvas-subtle)')
    expect(navMatch![0]).not.toContain('—')
    expect(navMatch![0]).toContain('role="separator"')
    expect(navMatch![0]).not.toMatch(/\stitle="/)

    // Every Installed left-nav group (including Packs wrapped in SolidPortalTooltip) must stay strict single-column vertical list
    for (const key of ['by-type', 'by-source', 'packs'] as const) {
      const listMatch = navMatch![0].match(new RegExp(`<div data-nav-list="${key}" class="([^"]+)">([\\s\\S]*?)<\\/div>`))
      expect(listMatch, `expected data-nav-list="${key}"`).toBeTruthy()
      const containerCls = listMatch![1]
      const innerHtml = listMatch![2]
      expect(containerCls).toContain('flex-col')
      expect(containerCls).not.toContain('flex-wrap')
      expect(containerCls).not.toContain('grid-cols-')
      expect(innerHtml).not.toContain('inline-flex')

      const buttons = [...innerHtml.matchAll(/<button[^>]*class="([^"]+)"/g)]
      expect(buttons.length).toBeGreaterThan(0)
      for (const [, btnCls] of buttons) {
        expect(btnCls).toContain('w-full')
        expect(btnCls).toContain('justify-between')
      }
    }

    // Secondary filter toolbar is nested inside data-installed-main (not cutting across the left sidebar)
    const mainMatch = html.match(/<div data-installed-main[\s\S]*$/)
    expect(mainMatch).toBeTruthy()
    expect(mainMatch![0]).toContain('data-store-toolbar')

    // Zero backdrop-blur
    expect(html).not.toContain('backdrop-blur')
  })
})

describe('Remote MCP OAuth DCR fallback, dual-mode drawer & Toast placement', () => {
  it('resolves structured error codes to localized messages and auto-switches to manual mode on DCR unavailable', async () => {
    const {
      buildManualHeadersPayload,
      executeDrawerPrimaryAuth,
      resolveAuthNotice,
      shouldAutoSwitchToManual
    } = await import('./CapabilityAuthDrawer')
    const { t } = await import('../state/i18n')

    const dcrNotice = resolveAuthNotice({
      code: 'OAUTH_DCR_UNAVAILABLE',
      error: 'OAuth dynamic client registration is not available on this server.',
      detail: 'Missing registration_endpoint'
    })
    expect(dcrNotice.tone).toBe('info')
    expect(dcrNotice.message).toBe(t('cap.auth.err.dcrUnavailable'))
    expect(dcrNotice.message).not.toContain('dynamic client registration is not available')
    expect(dcrNotice.detail).toBe('Missing registration_endpoint')

    expect(shouldAutoSwitchToManual('OAUTH_DCR_UNAVAILABLE', false)).toBe(true)
    expect(shouldAutoSwitchToManual('OAUTH_DISCOVERY_FAILED', false)).toBe(true)
    expect(shouldAutoSwitchToManual('OAUTH_TIMEOUT', false)).toBe(false)
    expect(shouldAutoSwitchToManual(undefined, true)).toBe(true)

    expect(
      buildManualHeadersPayload('  Bearer   Bearer  tok_abc \n', [
        { key: 'X-Tenant', value: '  team-1 \r\n' },
        { key: '', value: 'ignored' }
      ])
    ).toEqual({
      Authorization: 'Bearer tok_abc',
      'X-Tenant': 'team-1'
    })

    const onError = vi.fn()
    const onNotice = vi.fn()
    const onClose = vi.fn()
    const ok = await executeDrawerPrimaryAuth({
      capabilityId: 'mcp:remote',
      displayName: 'Remote MCP',
      wasPending: true,
      enabled: false,
      sharedDraft: ['claude'],
      applySharedDraft: true,
      projectDir: null,
      run: async () => ({
        ok: false,
        code: 'OAUTH_DCR_UNAVAILABLE',
        error: 'OAuth dynamic client registration is not available on this server.'
      }),
      onNotice,
      onError,
      onFallbackToast: vi.fn(),
      onClose
    })
    expect(ok).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(t('cap.auth.err.dcrUnavailable'))
    expect(onNotice).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'info', code: 'OAUTH_DCR_UNAVAILABLE' })
    )
  })

  it('renders dual-mode segmented switch, manual Bearer Token form, inline notice, and zero backdrop-blur or native title', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const { CapabilityAuthPanel, resolveAuthNotice } = await import('./CapabilityAuthDrawer')
    const noop = () => undefined

    const remoteMcp = makeItem({
      id: 'mcp:remote',
      name: 'remote',
      displayName: 'Remote MCP',
      kind: 'mcp',
      enabled: false,
      mcp: { transport: 'http', url: 'https://remote.mcp.test/mcp', envKeys: [], headerKeys: [] },
      auth: makeAuth({ method: 'oauth', credentialStatus: 'missing', needsAttention: true })
    })

    // 1. OAuth mode: segmented switch + custom client toggle, zero backdrop-blur, zero native title in Section 1
    const oauthHtml = renderToStaticMarkup(createElement(CapabilityAuthPanel, {
      item: remoteMcp,
      projectDir: null,
      onClose: noop,
      onToast: noop,
      initialMode: 'oauth'
    }))
    const oauthSec1 = oauthHtml.match(/<section[\s\S]*?<\/section>/)?.[0] ?? ''
    expect(oauthHtml).toContain('data-auth-mode-switch')
    expect(oauthHtml).toContain('aria-selected="true" data-auth-mode-btn="oauth"')
    expect(oauthHtml).toContain('aria-selected="false" data-auth-mode-btn="manual"')
    expect(oauthHtml).toContain(t('cap.auth.mode.oauth'))
    expect(oauthHtml).toContain(t('cap.auth.mode.manual'))
    expect(oauthHtml).toContain('data-custom-client-toggle')
    expect(oauthHtml).not.toContain('backdrop-blur')
    expect(oauthSec1).not.toMatch(/\stitle="/)

    // 2. Manual mode after DCR fallback: inline localized notice + Bearer input + eye toggle + custom headers + Save & Test
    const notice = resolveAuthNotice({
      code: 'OAUTH_DCR_UNAVAILABLE',
      detail: 'Missing registration_endpoint'
    })
    const manualHtml = renderToStaticMarkup(createElement(CapabilityAuthPanel, {
      item: remoteMcp,
      projectDir: null,
      onClose: noop,
      onToast: noop,
      initialMode: 'manual',
      initialNotice: notice
    }))
    const manualSec1 = manualHtml.match(/<section[\s\S]*?<\/section>/)?.[0] ?? ''
    expect(manualHtml).toContain('data-auth-panel-mode="manual"')
    expect(manualHtml).toContain('data-auth-drawer-error')
    expect(manualHtml).toContain('data-auth-notice-tone="info"')
    expect(manualHtml).toContain(t('cap.auth.err.dcrUnavailable'))
    expect(manualHtml).toContain('data-auth-tech-detail-toggle')
    expect(manualHtml).toContain('data-manual-bearer-input')
    expect(manualHtml).toContain('data-bearer-eye-toggle')
    expect(manualHtml).toContain('data-custom-headers-toggle')
    expect(manualHtml).toContain('data-manual-save-btn')
    expect(manualHtml).toContain('data-manual-save-test-btn')
    expect(manualHtml).not.toContain('backdrop-blur')
    expect(manualSec1).not.toMatch(/\stitle="/)
  })

  it('anchors Toasts at bottom-right in standalone store window so it never covers drawer top tabs', async () => {
    const { toastPlacementStyle } = await import('./Toasts')

    expect(toastPlacementStyle('bottom-right')).toEqual({ inset: 'auto', bottom: 20, right: 20, margin: 0 })
    expect(toastPlacementStyle('top-right')).toEqual({ inset: 'auto', top: 68, right: 20, margin: 0 })
  })

  it('keeps OAuth mode and expands advanced client_name / redirect_uri inputs on DCR 403 or 400 errors', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const {
      CapabilityAuthPanel,
      resolveAuthNotice,
      shouldAutoSwitchToManual,
      shouldExpandAdvancedOAuth
    } = await import('./CapabilityAuthDrawer')
    const noop = () => undefined

    const rejectedNotice = resolveAuthNotice({
      code: 'OAUTH_DCR_CLIENT_REJECTED',
      detail: 'HTTP 403: Forbidden'
    })
    expect(rejectedNotice.tone).toBe('info')
    expect(rejectedNotice.message).toBe(t('cap.auth.err.dcrClientRejected'))
    expect(rejectedNotice.detail).toBe('HTTP 403: Forbidden')

    const redirectNotice = resolveAuthNotice({
      code: 'OAUTH_DCR_INVALID_REDIRECT',
      detail: 'HTTP 400: invalid_redirect_uri'
    })
    expect(redirectNotice.tone).toBe('error')
    expect(redirectNotice.message).toBe(t('cap.auth.err.dcrInvalidRedirect'))

    expect(shouldAutoSwitchToManual('OAUTH_DCR_CLIENT_REJECTED', false)).toBe(false)
    expect(shouldAutoSwitchToManual('OAUTH_DCR_INVALID_REDIRECT', false)).toBe(false)
    expect(shouldExpandAdvancedOAuth('OAUTH_DCR_CLIENT_REJECTED')).toBe(true)
    expect(shouldExpandAdvancedOAuth('OAUTH_DCR_INVALID_REDIRECT')).toBe(true)
    expect(shouldExpandAdvancedOAuth('OAUTH_DCR_UNAVAILABLE')).toBe(false)

    const strictMcp = makeItem({
      id: 'mcp:strict-remote',
      name: 'strict-remote',
      displayName: 'Strict Remote',
      kind: 'mcp',
      enabled: false,
      mcp: { transport: 'http', url: 'https://strict.mcp.test/mcp', envKeys: [], headerKeys: [] },
      auth: makeAuth({
        method: 'oauth',
        credentialStatus: 'missing',
        needsAttention: true,
        oauthClientName: 'AllowedClient',
        oauthRedirectUri: 'http://localhost:43123/callback'
      })
    })
    const html = renderToStaticMarkup(createElement(CapabilityAuthPanel, {
      item: strictMcp,
      projectDir: null,
      onClose: noop,
      onToast: noop,
      initialMode: 'oauth',
      initialNotice: rejectedNotice,
      initialShowCustomClient: true
    }))
    const sec1 = html.match(/<section[\s\S]*?<\/section>/)?.[0] ?? ''
    expect(html).toContain('data-auth-panel-mode="oauth"')
    expect(html).toContain('data-auth-drawer-error')
    expect(html).toContain(t('cap.auth.err.dcrClientRejected'))
    expect(html).toContain('data-custom-client-name')
    expect(html).toContain('value="AllowedClient"')
    expect(html).toContain('data-custom-redirect-uri')
    expect(html).toContain('value="http://localhost:43123/callback"')
    expect(html).not.toContain('backdrop-blur')
    expect(sec1).not.toMatch(/\stitle="/)
  })

  it('renders transparent two-stage allowlist confirmation card and handles confirm & cancel helpers cleanly', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { t } = await import('../state/i18n')
    const {
      CapabilityAuthPanel,
      executeAllowlistCancel,
      executeAllowlistConfirm
    } = await import('./CapabilityAuthDrawer')
    const noop = () => undefined

    const allowlistMcp = makeItem({
      id: 'mcp:allow-remote',
      name: 'allow-remote',
      displayName: 'Allow Remote',
      kind: 'mcp',
      enabled: false,
      mcp: { transport: 'http', url: 'https://allow.mcp.test/mcp', envKeys: [], headerKeys: [] },
      auth: makeAuth({ method: 'oauth', credentialStatus: 'missing', needsAttention: true })
    })

    // 1. Renders pure-solid allowlist confirmation card with only probed identities, transparent notice, and zero backdrop-blur / native title
    const html = renderToStaticMarkup(createElement(CapabilityAuthPanel, {
      item: allowlistMcp,
      projectDir: null,
      onClose: noop,
      onToast: noop,
      initialMode: 'oauth',
      initialPendingAllowlist: {
        pendingSessionId: 'pend-1',
        serverHost: 'allow.mcp.test',
        supportedCompatNames: ['Claude Code', 'Codex'],
        recommendedClientName: 'Codex'
      }
    }))
    const sec1 = html.match(/<section[\s\S]*?<\/section>/)?.[0] ?? ''
    expect(html).toContain('data-allowlist-confirm-card')
    expect(html).toContain(t('cap.auth.allowlist.title'))
    expect(html).toContain('allow.mcp.test')
    expect(html).toContain('data-allowlist-compat-btn="Claude Code"')
    expect(html).toContain('data-allowlist-compat-btn="Codex"')
    expect(html).toContain('aria-checked="true" data-allowlist-compat-btn="Codex"')
    expect(html).toContain('data-allowlist-browser-notice')
    expect(html).toContain('data-allowlist-cancel-btn')
    expect(html).toContain('data-allowlist-confirm-btn')
    const decodedHtml = html.replace(/&amp;/gu, '&').replace(/&quot;/gu, '"')
    expect(decodedHtml).toContain(t('cap.auth.allowlist.confirmOpen'))
    expect(html).not.toContain('backdrop-blur')
    expect(sec1).not.toMatch(/\stitle="/)

    // 2. executeAllowlistConfirm invokes confirmOAuthAllowlist with chosen identity, shares CLIs, enables capability, and closes drawer
    const confirmOAuthAllowlist = vi.fn().mockResolvedValue({ ok: true })
    const setSharedClis = vi.fn().mockResolvedValue(undefined)
    const setEnabled = vi.fn().mockResolvedValue(undefined)
    const onClearPending = vi.fn()
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const onError = vi.fn()

    const confirmed = await executeAllowlistConfirm({
      capabilityId: 'mcp:allow-remote',
      displayName: 'Allow Remote',
      pendingSessionId: 'pend-1',
      clientName: 'Codex',
      wasPending: true,
      enabled: false,
      sharedDraft: ['claude', 'gemini'],
      projectDir: null,
      onClearPending,
      onNotice: vi.fn(),
      onError,
      onSuccess,
      onFallbackToast: vi.fn(),
      onClose,
      deps: { confirmOAuthAllowlist, setSharedClis, setEnabled }
    })
    expect(confirmed).toBe(true)
    expect(confirmOAuthAllowlist).toHaveBeenCalledWith({
      capabilityId: 'mcp:allow-remote',
      pendingSessionId: 'pend-1',
      clientName: 'Codex'
    })
    expect(onClearPending).toHaveBeenCalledTimes(1)
    expect(setSharedClis).toHaveBeenCalledWith('mcp:allow-remote', ['claude', 'gemini'], null)
    expect(setEnabled).toHaveBeenCalledWith('mcp:allow-remote', true)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()

    // 3. executeAllowlistCancel calls cancelPendingOAuth and clears pending state silently
    const cancelPendingOAuth = vi.fn().mockResolvedValue(undefined)
    const onClear = vi.fn()
    await executeAllowlistCancel({
      capabilityId: 'mcp:allow-remote',
      pendingSessionId: 'pend-1',
      onClear,
      deps: { cancelPendingOAuth }
    })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(cancelPendingOAuth).toHaveBeenCalledWith({ capabilityId: 'mcp:allow-remote', pendingSessionId: 'pend-1' })
  })
})
