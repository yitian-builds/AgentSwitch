import { afterEach, describe, expect, it, vi } from 'vitest'
import * as providerCapabilities from '@shared/providerCapabilities'
import { resolveAutoApprove } from './autoApprove'

describe('thread permission modes', () => {
  const profile = { kind: 'codex', autoApprove: 'edits' } as const

  afterEach(() => vi.restoreAllMocks())

  it('inherits the account mode for legacy and unconfigured threads', () => {
    expect(resolveAutoApprove({}, profile)).toBe('edits')
    expect(resolveAutoApprove({}, { ...profile, autoApprove: 'full' })).toBe('full')
  })

  it('honors a supported thread override, including a restrictive override', () => {
    expect(resolveAutoApprove({ autoApprove: 'full' }, profile)).toBe('full')
    expect(resolveAutoApprove({ autoApprove: 'cli' }, { ...profile, autoApprove: 'full' })).toBe('cli')
  })

  it('falls back to the account and logs an unsupported engine/mode pair once', () => {
    vi.spyOn(providerCapabilities, 'isPermissionModeSupported').mockReturnValue(false)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveAutoApprove({ autoApprove: 'full' }, profile, { warn: false })).toBe('edits')
    expect(warn).not.toHaveBeenCalled()
    expect(resolveAutoApprove({ autoApprove: 'full' }, profile)).toBe('edits')
    expect(resolveAutoApprove({ autoApprove: 'full' }, profile)).toBe('edits')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('prevents both a parent override and an account default from promoting a read-only dispatch', () => {
    expect(resolveAutoApprove({ autoApprove: 'full' }, profile, { readOnly: true })).toBe('cli')
    expect(resolveAutoApprove({}, { ...profile, autoApprove: 'full' }, { readOnly: true })).toBe('cli')
  })
})
