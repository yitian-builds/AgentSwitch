import { createElement, isValidElement, useState, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInitialAppUpdateState, type AppUpdateState } from '@shared/appUpdate'
import { translate, type MsgKey, type Vars } from '@shared/i18n'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsDialog } from './SettingsDialog'
import { SettingsCard, SettingsKbd, SettingsRow, SettingsSection } from './SettingsPrimitives'
import type { SettingsSection as SettingsTab } from '../state/AppContext'

const fixture = vi.hoisted(() => ({
  tab: 'general' as SettingsTab,
  uiMode: 'simple' as 'simple' | 'developer',
  update: vi.fn<() => AppUpdateState>(),
  openSettings: vi.fn(),
  setQuery: vi.fn(),
  searchDestinations: new Map<string, () => void>()
}))

vi.mock('react', async (load) => {
  const react = await load<typeof import('react')>()
  return { ...react, useState: vi.fn(react.useState) }
})

vi.mock('../state/AppContext', () => ({
  useAppOverlays: () => ({ settingsOpen: true, settingsSection: fixture.tab, settingsAutoDownloadSeq: 0 }),
  useAppActions: () => ({ openSettings: fixture.openSettings }),
  useAppData: () => ({
    profiles: [],
    cliVersions: { claude: '2.1.0', codex: '1.4.0' },
    cliInstallStates: {},
    kindState: (kind: string) =>
      kind === 'claude' || kind === 'codex'
        ? { kind, binaryPath: `/usr/local/bin/${kind}`, installing: false, installCommand: `npm i -g ${kind}`, updateCommand: `${kind} update` }
        : { kind, binaryPath: null, installing: false, installCommand: `npm i -g ${kind}`, updateCommand: '' }
  }),
  useAppDrawer: () => ({ drawer: { open: false } })
}))

vi.mock('../state/i18n', () => ({
  t: (key: MsgKey, vars?: Vars) => translate('en', key, vars),
  useI18n: () => ({ pref: 'en', locale: 'en' })
}))
vi.mock('../state/theme', () => ({ useTheme: () => ({ mode: 'system' }) }))
vi.mock('../state/settings', () => ({
  useSettings: () => ({ uiMode: fixture.uiMode, sendKey: 'enter', quotaWarn: 80 }),
  sendKeys: () => ({ send: '↩', newline: '⇧↩' })
}))
vi.mock('../state/chat', () => ({ useChatStatus: () => 'ready' }))
vi.mock('../state/onboarding', () => ({}))
vi.mock('../state/appUpdate', () => ({
  useAppUpdate: fixture.update
}))

vi.mock('./ThreadTransferDialog', () => ({}))
vi.mock('./TransferProgressModal', () => ({}))
vi.mock('./WorkspaceSheetModal', () => ({
  WorkspaceSheetModal: ({ children }: { children: ReactNode }) => children,
  SheetCloseButton: () => null
}))

vi.mock('./SettingsPrimitives', async (load) => {
  const primitives = await load<typeof import('./SettingsPrimitives')>()
  return {
    ...primitives,
    SettingsSection: (props: Parameters<typeof primitives.SettingsSection>[0]) => {
      // Capture the result heading's real handler while leaving every section in the rendered markup.
      if (isValidElement<{ onClick?: () => void; children: ReactNode[] }>(props.title) && props.title.props.onClick) {
        fixture.searchDestinations.set(String(props.title.props.children.at(-1)), props.title.props.onClick)
      }
      return createElement(primitives.SettingsSection, props)
    }
  }
})

const tabs = [
  ['general', 'set.general', 'set.networkProxy', 'proxy'],
  ['appearance', 'set.appearance', 'set.theme', 'theme'],
  ['engines', 'set.engines', 'set.enginesDesc', 'codex'],
  ['usage', 'set.usage', 'set.threshold', '80%'],
  ['extensions', 'set.extensions', '', 'mcp'],
  ['data', 'set.data', 'set.historyIndex', 'rescan'],
  ['developer', 'set.developer', 'set.diagnostics', 'diagnostics'],
  ['shortcuts', 'set.shortcuts', 'editor.quickOpenTitle', '⌘p'],
  ['about', 'set.about', 'update.checkBtn', 'license']
] as const

function renderDialog(tab: SettingsTab, query = '') {
  fixture.tab = tab
  vi.mocked(useState).mockReturnValueOnce([query, fixture.setQuery])
  return renderToStaticMarkup(createElement(SettingsDialog))
}

beforeEach(() => {
  vi.clearAllMocks()
  fixture.uiMode = 'simple'
  fixture.searchDestinations.clear()
  fixture.update.mockReturnValue(createInitialAppUpdateState('0.1.14'))
})

describe('settings primitives', () => {
  it('labels the section and keeps compact, single-line and descriptive rows distinct', () => {
    const markup = renderToStaticMarkup(createElement(SettingsSection, {
      title: 'Desktop settings',
      hint: 'Keyboard and appearance',
      children: createElement(SettingsCard, {
        children: [
          createElement(SettingsRow, { key: 'standard', label: 'Standard row' }),
          createElement(SettingsRow, { key: 'detail', label: 'Detailed row', hint: 'Additional explanation' }),
          createElement(SettingsRow, { key: 'compact', label: 'Shortcut', compact: true },
            createElement(SettingsKbd, { children: '⌘' }))
        ]
      })
    }))

    const headingId = markup.match(/<section aria-labelledby="([^"]+)"/)?.[1]
    expect(headingId).toBeTruthy()
    expect(markup).toContain(`<h2 id="${headingId}"`)
    for (const text of ['Keyboard and appearance', 'Additional explanation', 'min-h-[44px]', 'min-h-[54px]', 'min-h-[40px]', 'dark:bg-[#202227]']) {
      expect(markup).toContain(text)
    }
    expect(markup).toMatch(/<kbd[^>]*>⌘<\/kbd>/)
  })
})

describe('SettingsDialog', () => {
  it.each(tabs)('renders the %s tab with the expected content shell', (tab, label, content) => {
    const markup = renderDialog(tab)
    expect(markup).toMatch(/aria-current="true"/)
    const title = markup.match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1]
    if (tab === 'extensions') {
      expect(`<h1>${title}</h1>`).toBe(renderToStaticMarkup(createElement('h1', null, translate('en', label))))
      expect(markup).toContain('data-extensions-view="true"')
      expect(markup).toContain('@container/settings w-full px-7 py-5')
    } else {
      expect(`<h1>${title}</h1>`).toBe(renderToStaticMarkup(createElement('h1', null, translate('en', label))))
      expect(markup).toContain(translate('en', content as MsgKey))
      expect(markup).toContain('@container/settings w-full px-7 py-5')
      expect(markup).not.toContain('max-w-[720px]')
    }
    if (tab === 'shortcuts') expect(markup).toContain('@min-[640px]/settings:grid-cols-2')
    if (tab === 'appearance') {
      expect(markup).toContain('grid-cols-3')
      expect(markup.match(/role="radio"/g)).toHaveLength(3)
    }
  })

  it.each(tabs)('finds %s and clears the query when opening its results', (tab, label, _, query) => {
    const markup = renderDialog('general', query)
    expect(markup).toMatch(/\d+ found/)
    const openResult = fixture.searchDestinations.get(translate('en', label))
    expect(openResult).toBeTypeOf('function')
    openResult?.()
    expect(fixture.setQuery).toHaveBeenCalledWith('')
    expect(fixture.openSettings).toHaveBeenCalledWith(tab)
  })

  it('highlights the matched text in an About result', () => {
    const markup = renderDialog('about', 'about')
    expect(markup).toMatch(/<mark[^>]*>About<\/mark>/)
  })

  it('renders Model Engines entry, auto-sync toggle, and update/install actions in Simple Mode while hiding developer-only items', () => {
    fixture.uiMode = 'simple'
    const markup = renderDialog('engines')
    expect(markup).toContain(translate('en', 'set.engines'))
    expect(markup).toContain(renderToStaticMarkup(createElement('span', null, translate('en', 'set.enginesAutoSync'))).slice(6, -7))
    expect(markup).toContain('role="switch"')
    expect(markup).toContain('aria-checked="true"')
    expect(markup).toContain(translate('en', 'eng.checkUpdate'))
    expect(markup).toContain(translate('en', 'eng.install'))
    expect(markup).toContain('v2.1.0')
    expect(markup).not.toContain('data-engine-binary-path="true"')
    expect(markup).not.toContain('data-engine-cli-settings="true"')
  })

  it('shows developer-only binary paths and CLI settings controls in Developer Mode', () => {
    fixture.uiMode = 'developer'
    const markup = renderDialog('engines')
    expect(markup).toContain('data-engine-binary-path="true"')
    expect(markup).toContain('/usr/local/bin/codex')
    expect(markup).toContain('data-engine-cli-settings="true"')
  })
})

describe('About update controls', () => {
  it.each([
    ['idle', 'update.checkBtn'],
    ['up-to-date', 'update.upToDate'],
    ['checking', 'update.checking'],
    ['available', 'update.releaseNotes'],
    ['downloading', 'common.cancel'],
    ['extracting', 'update.extracting'],
    ['ready', 'update.restartBtn'],
    ['error', 'update.retryBtn']
  ] as const)('renders the %s update state inside the product card', (status, label) => {
    fixture.update.mockReturnValue({
      ...createInitialAppUpdateState('0.1.14'),
      status,
      release: {
        version: '0.1.15', tagName: 'v0.1.15', name: 'AgentSwitch v0.1.15', releaseNotes: 'Update notes',
        publishedAt: null, htmlUrl: 'https://example.com/release',
        asset: { name: 'AgentSwitch.zip', downloadUrl: 'https://example.com/AgentSwitch.zip', size: 500, kind: 'zip' },
        checksumUrl: null, checksumKind: null
      }
    })
    const markup = renderDialog('about')
    expect(markup).toContain('v0.1.14')
    expect(markup).toContain(renderToStaticMarkup(createElement('span', null, translate('en', label))).slice(6, -7))
  })
})
