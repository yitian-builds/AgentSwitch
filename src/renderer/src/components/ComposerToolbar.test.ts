import type { CapabilityCatalog } from '@shared/capabilities'
import type { ProfileState } from '@shared/types'
import { createElement, isValidElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CapabilityStoreButton, ComposerToolbar, countEnabledNeedsAuth } from './ComposerToolbar'
import { QuotaDot } from './QuotaDot'

const { useSettings } = vi.hoisted(() => ({ useSettings: vi.fn() }))

vi.mock('../state/AppContext', () => ({ useAppData: () => ({ profiles: [] }) }))
vi.mock('../state/i18n', () => ({
  t: (key: string, params?: Record<string, string | number>) =>
    params ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})` : key
}))
vi.mock('../state/settings', () => ({ useSettings }))
vi.mock('../state/usage', () => ({
  useUsage: () => null,
  quotaLevel: () => ({ level: 'ok', reason: null }),
  effectiveQuota: () => ({ fiveHour: null, sevenDay: null, group: null }),
  liveWindow: () => null
}))

const driver: ProfileState = {
  id: 'claude-1',
  name: 'Claude Account',
  kind: 'claude',
  configDir: '~/.claude',
  imported: false,
  loginCommand: '',
  runCommand: '',
  extraEnv: {},
  defaultModel: '',
  autoApprove: 'cli',
  createdAt: 1,
  status: 'idle',
  binaryPath: '/usr/local/bin/claude',
  loggedIn: true,
  resolvedConfigDir: '/tmp/.claude',
  isManagedDir: true,
  isGlobalDir: false,
  sessionStoreKey: '/tmp/.claude',
  sessionMode: null,
  installing: false
}

function control(label: string) {
  return createElement('button', { 'aria-label': label })
}

function renderToolbar(account: ProfileState | null, pendingAuthCount = 0) {
  return renderToStaticMarkup(createElement(ComposerToolbar, {
    driverPicker: control('DriverPicker'),
    quotaDot: createElement(QuotaDot, { driver: account, onSwitch: vi.fn() }),
    modelCapsule: account && control('ModelCapsule'),
    quickSkills: control('QuickSkillsButton'),
    capabilityStore: createElement(CapabilityStoreButton, { pendingAuthCount, onOpen: vi.fn() }),
    addMenu: control('ComposerAddMenu'),
    children: control('Send')
  }))
}

function controlOrder(markup: string) {
  return Array.from(markup.matchAll(/<button\b[^>]*\baria-label="([^"]+)"/g), ([, label]) => label)
}

describe('ComposerToolbar', () => {
  it.each(['simple', 'developer'])('keeps the real quota dot and places Capability Store between QuickSkills and AddMenu in %s mode', (uiMode) => {
    useSettings.mockReturnValue({ uiMode })
    const markup = renderToolbar(driver)
    const quotaLabel = 'Claude Account: usage.noQuotaShort'

    expect(controlOrder(markup)).toEqual([
      'DriverPicker', quotaLabel, 'ModelCapsule', 'QuickSkillsButton', 'cap.title', 'ComposerAddMenu', 'Send'
    ])

    const toolbarClasses = markup.match(/^<div class="([^"]+)"/)?.[1].split(' ')
    expect(toolbarClasses).toEqual(expect.arrayContaining([
      'flex', 'min-w-0', 'shrink-0', 'whitespace-nowrap',
      '@min-[560px]/chat-pane:gap-1', '@min-[560px]/chat-pane:px-3'
    ]))

    const quotaButton = markup.match(/<button\b[^>]*aria-label="Claude Account: usage\.noQuotaShort"[^>]*>/)?.[0]
    const quotaClasses = quotaButton?.match(/class="([^"]+)"/)?.[1].split(' ')
    expect(quotaClasses).toEqual(expect.arrayContaining(['shrink-0', 'whitespace-nowrap']))
  })

  it('renders no quota dot when there is no driver', () => {
    useSettings.mockReturnValue({ uiMode: 'simple' })
    expect(renderToStaticMarkup(createElement(QuotaDot, { driver: null, onSwitch: vi.fn() }))).toBe('')
    expect(controlOrder(renderToolbar(null))).toEqual([
      'DriverPicker', 'QuickSkillsButton', 'cap.title', 'ComposerAddMenu', 'Send'
    ])
  })

  it('aligns CapabilityStoreButton styling with QuickSkillsButton, hides text on narrow panes, and avoids native title / backdrop-blur', () => {
    const markup = renderToStaticMarkup(createElement(CapabilityStoreButton, { pendingAuthCount: 0, onOpen: vi.fn() }))
    expect(markup).toContain('data-capability-store-btn="true"')
    expect(markup).toContain('width="14"')
    expect(markup).toContain('height="14"')
    expect(markup).toContain('h-7')
    expect(markup).toContain('text-[12.5px]')
    expect(markup).toContain('font-medium')
    expect(markup).toContain('hidden @min-[560px]/chat-pane:inline')
    expect(markup).not.toContain('data-pending-auth-dot')
    expect(markup).not.toMatch(/\btitle=/)
    expect(markup).not.toContain('backdrop-blur')
  })

  it('renders a 5px amber pending-auth dot and tabular-nums tooltip count only when pendingAuthCount > 0', () => {
    const onOpen = vi.fn()
    const el = CapabilityStoreButton({ pendingAuthCount: 2, onOpen }) as ReactElement<{
      side?: string
      openOnClick?: boolean
      trigger: ReactElement<{ onClick?: () => void }>
      content: ReactElement
    }>
    expect(isValidElement(el)).toBe(true)
    expect(el.props.side).toBe('top')
    expect(el.props.openOnClick).toBe(false)

    const buttonMarkup = renderToStaticMarkup(el.props.trigger)
    expect(buttonMarkup).toContain('data-pending-auth-dot="true"')
    expect(buttonMarkup).toContain('size-[5px]')
    expect(buttonMarkup).toContain('bg-warn')
    expect(buttonMarkup).not.toMatch(/\btitle=/)

    const tooltipMarkup = renderToStaticMarkup(el.props.content)
    expect(tooltipMarkup).toContain('cap.composer.storeTooltip')
    expect(tooltipMarkup).toContain('cap.composer.storePendingAuth(n=2)')
    expect(tooltipMarkup).toContain('tabular-nums')
    expect(tooltipMarkup).not.toContain('backdrop-blur')

    el.props.trigger.props.onClick?.()
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('counts only enabled capabilities that need authorization', () => {
    const catalog = {
      items: [
        { enabled: true, auth: { needsAttention: true, credentialStatus: 'missing' } },
        { enabled: true, auth: { needsAttention: false, credentialStatus: 'expired' } },
        { enabled: true, auth: { needsAttention: false, credentialStatus: 'connected' } },
        { enabled: false, auth: { needsAttention: true, credentialStatus: 'missing' } },
        { enabled: true }
      ]
    } as unknown as CapabilityCatalog
    expect(countEnabledNeedsAuth(null)).toBe(0)
    expect(countEnabledNeedsAuth(catalog)).toBe(2)
  })
})
