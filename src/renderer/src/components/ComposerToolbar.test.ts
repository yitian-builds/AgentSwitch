import type { ProfileState } from '@shared/types'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ComposerToolbar } from './ComposerToolbar'
import { QuotaDot } from './QuotaDot'

const { useSettings } = vi.hoisted(() => ({ useSettings: vi.fn() }))

vi.mock('../state/AppContext', () => ({ useAppData: () => ({ profiles: [] }) }))
vi.mock('../state/i18n', () => ({ t: (key: string) => key }))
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

function renderToolbar(account: ProfileState | null) {
  return renderToStaticMarkup(createElement(ComposerToolbar, {
    driverPicker: control('DriverPicker'),
    quotaDot: createElement(QuotaDot, { driver: account, onSwitch: vi.fn() }),
    modelCapsule: account && control('ModelCapsule'),
    quickSkills: control('QuickSkillsButton'),
    addMenu: control('ComposerAddMenu'),
    children: control('Send')
  }))
}

function controlOrder(markup: string) {
  return Array.from(markup.matchAll(/<button\b[^>]*\baria-label="([^"]+)"/g), ([, label]) => label)
}

describe('ComposerToolbar', () => {
  it.each(['simple', 'developer'])('keeps the real quota dot between both pickers in %s mode', (uiMode) => {
    useSettings.mockReturnValue({ uiMode })
    const markup = renderToolbar(driver)
    const quotaLabel = 'Claude Account: usage.noQuotaShort'

    expect(controlOrder(markup)).toEqual([
      'DriverPicker', quotaLabel, 'ModelCapsule', 'QuickSkillsButton', 'ComposerAddMenu', 'Send'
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
      'DriverPicker', 'QuickSkillsButton', 'ComposerAddMenu', 'Send'
    ])
  })
})
