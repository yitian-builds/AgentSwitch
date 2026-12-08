import { isPermissionModeSupported, resolvePermissionMode } from '@shared/providerCapabilities'
import type { AutoApprove, ProfileConfig } from '@shared/types'

const warned = new Set<string>()

export function isAutoApprove(value: unknown): value is AutoApprove {
  return value === 'cli' || value === 'edits' || value === 'full'
}

export function resolveAutoApprove(
  thread: { autoApprove?: AutoApprove },
  profile: Pick<ProfileConfig, 'kind' | 'autoApprove'>,
  opts: { readOnly?: boolean; warn?: boolean } = {}
): AutoApprove {
  // The provider's read-only policy takes priority over both editable settings.
  if (opts.readOnly) return 'cli'
  const override = thread.autoApprove
  if (override !== undefined) {
    if (isPermissionModeSupported(profile.kind, override)) return override
    const key = `${profile.kind}:${override}`
    if (opts.warn !== false && !warned.has(key)) {
      warned.add(key)
      console.warn(`[permissions] ${profile.kind} does not support ${override}; using the account setting`)
    }
  }
  return resolvePermissionMode(profile.kind, profile.autoApprove)
}
