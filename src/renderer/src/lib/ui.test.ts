import { describe, expect, it, vi } from 'vitest'
import { KINDS, type ProfileState, type ProfileStatus } from '@shared/types'

vi.mock('../state/i18n', () => ({ t: (key: string) => key }))

import { ENGINE_TONE, EXT_CAPABILITY_TONE, KIND_META, accountBadge, isReady, isSignedIn, menuItemCls, menuSurface, modalSurface, overlayLayer, popover } from './ui'

function makeProfile(status: ProfileStatus): ProfileState {
  return {
    id: `p-${status}`,
    kind: 'claude',
    name: `Account (${status})`,
    configDir: '~/.claude',
    imported: false,
    loginCommand: '',
    runCommand: '',
    extraEnv: {},
    defaultModel: '',
    autoApprove: 'cli',
    createdAt: 1,
    status,
    binaryPath: status === 'uninstalled' ? null : '/usr/local/bin/claude',
    loggedIn: status !== 'uninstalled' && status !== 'not_logged_in',
    isManagedDir: true,
    isGlobalDir: false,
    resolvedConfigDir: '/tmp/.claude',
    sessionStoreKey: '/tmp/.claude',
    sessionMode: status === 'running' ? 'run' : null,
    installing: false
  }
}

describe('profile status helpers', () => {
  it('treats idle and running as ready, and includes rate_limited in signed-in accounts', () => {
    expect(isReady(undefined)).toBe(false)
    expect(isSignedIn(undefined)).toBe(false)

    const cases: [ProfileStatus, boolean, boolean][] = [
      ['idle', true, true],
      ['running', true, true],
      ['rate_limited', false, true],
      ['not_logged_in', false, false],
      ['uninstalled', false, false]
    ]

    for (const [status, ready, signedIn] of cases) {
      const p = makeProfile(status)
      expect(isReady(p)).toBe(ready)
      expect(isSignedIn(p)).toBe(signedIn)
    }
  })

  it('maps rate_limited and uninstalled to distinct status badge labels', () => {
    expect(accountBadge(makeProfile('rate_limited')).label).toBe('status.rateLimited')
    expect(accountBadge(makeProfile('not_logged_in')).label).toBe('status.notLoggedIn')
    expect(accountBadge(makeProfile('uninstalled')).label).toBe('status.uninstalled')
  })
})


describe('semantic tones', () => {
  it.each(KINDS)('uses matching foreground, tint, and quota bar tokens for %s', (kind) => {
    expect(ENGINE_TONE[kind]).toEqual({
      text: `text-engine-${kind}`, soft: `bg-engine-${kind}-soft`, color: `var(--engine-${kind})`
    })
    expect(KIND_META[kind].color).toMatch(/^#[0-9a-f]{6}$/)
  })

  it.each(['skills', 'agents', 'plugins', 'mcp', 'context'] as const)('resolves a distinct tone for %s', (capability) => {
    expect(EXT_CAPABILITY_TONE[capability]).toEqual({ text: `text-cap-${capability}`, soft: `bg-cap-${capability}-soft` })
  })

  it('shares the context tone between rules and hooks', () => {
    expect(EXT_CAPABILITY_TONE.rules).toBe(EXT_CAPABILITY_TONE.context)
    expect(EXT_CAPABILITY_TONE.hooks).toBe(EXT_CAPABILITY_TONE.context)
  })
})

it('keeps project overlays opaque and ordered above the inset canvas', () => {
  expect(overlayLayer).toEqual({ popover: 'z-[60]', contextMenu: 'z-[70]', modal: 'z-[80]', priority: 'z-[90]' })
  for (const surface of [popover, menuSurface, modalSurface]) {
    expect(surface).toContain('bg-elevated')
    expect(surface).toContain('border-(--as-border-strong)')
    expect(surface).not.toMatch(/backdrop-(blur|filter)/)
  }
  expect(menuItemCls()).toContain('enabled:hover:bg-(--as-hover-bg)')
  expect(menuItemCls(true)).toContain('text-danger')
})
