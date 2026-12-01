import { randomUUID } from 'node:crypto'
import type { ProfileId } from '@shared/types'
import { claudeLaunchInput, cliVersion } from '../profiles'
import { requestOverTunnel } from './exitProbe'
import { claudeSecurityManager } from './guardSessionManager'
import { parseUpstream } from './upstreamDialer'

type QuotaRequest = (endpoint: string, headers: Record<string, string>, body?: string) => ReturnType<typeof requestOverTunnel>

export async function withClaudeQuotaGuard<T>(
  id: ProfileId, signal: AbortSignal, run: (request: QuotaRequest) => Promise<T>
): Promise<T | { value: null }> {
  const sessionKey = randomUUID()
  const read = () => claudeLaunchInput(id, 'run', { oauthQuota: true })
  try {
    const { plan } = await claudeSecurityManager.prepare(read, () => cliVersion('claude'), { sessionKey, signal, hidden: true })
    signal.throwIfAborted()
    if (!plan?.guardPort) return { value: null }
    const proxy = parseUpstream(plan.sanitizedEnv.HTTPS_PROXY)
    claudeSecurityManager.claim(plan, read())
    return await run((endpoint, headers, body) => requestOverTunnel(proxy, endpoint, {
      headers, body, signal, timeout: 12_000, maxBytes: 2 * 1024 * 1024
    }))
  } catch {
    return { value: null }
  } finally {
    claudeSecurityManager.stop(sessionKey)
  }
}
