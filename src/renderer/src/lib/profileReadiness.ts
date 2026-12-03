import { isProfileRateLimited } from '@shared/rateLimit'
import type { ProfileState } from '@shared/types'

/** Ready to be used right now (installed, signed in, and not rate-limited). */
export const isReady = (p: ProfileState | undefined): boolean => isSignedIn(p) && !isProfileRateLimited(p)

/** Installed and signed in, including temporarily rate-limited accounts. */
export const isSignedIn = (p: ProfileState | undefined): boolean => !!p && (p.status === 'idle' || p.status === 'running' || p.status === 'rate_limited')
