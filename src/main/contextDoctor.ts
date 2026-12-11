import { stat } from 'node:fs/promises'
import type { ChatStore } from './chatStore'
import { diagnoseContext, type ContextDiagnosis, type DoctorMessage } from '@shared/contextDoctor'
import { defaultContextWindowFor } from '@shared/providerCapabilities'
import type { ProfileConfig, ProfileId } from '@shared/types'
import { resolveRuntimeCapabilities } from './capabilities/service'

interface DoctorAccounts {
  profiles: () => ProfileConfig[]
  isHealthy: (profile: ProfileConfig, now: number) => boolean
}

export async function diagnoseThreadContext(
  store: Pick<ChatStore, 'readContextSource' | 'payloadSizes'>,
  threadId: string,
  accounts: DoctorAccounts,
  now = Date.now(),
  capabilities = resolveRuntimeCapabilities
): Promise<ContextDiagnosis | null> {
  const thread = await store.readContextSource(threadId)
  if (!thread) return null

  const full = thread.messages
  const lastIndex = <T,>(items: readonly T[], test: (item: T) => boolean): number => {
    for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i
    return -1
  }
  const lastReply = full[lastIndex(full, (message) => message.role === 'assistant')]
  const driver = thread.driver.profileId ?? (lastReply?.role === 'assistant' ? lastReply.agent.profileId : undefined)
  const start = Math.max(thread.carriedMessageCount ?? 0, lastIndex(full, (message) =>
    message.role === 'system' && message.kind === 'compact' &&
    (!message.profileIds || (!!driver && message.profileIds.includes(driver)))) + 1)
  const active = full.slice(start)
  const profiles = accounts.profiles()
  const messages: DoctorMessage[] = []
  const activeReplies = new Set<string>()
  for (const message of active) {
    if (message.role === 'user' && message.kind !== 'handoff') messages.push({ role: 'user' })
    if (message.role !== 'assistant' || !message.endedAt) continue
    const { role, turnId, agent, actualModel, startedAt, endedAt } = message
    const kind = profiles.find((profile) => profile.id === agent.profileId)?.kind
    const usage = message.usage && !message.usage.contextWindow && kind
      ? { ...message.usage, contextWindow: defaultContextWindowFor(kind, actualModel ?? agent.model) }
      : message.usage
    messages.push({ role, turnId, agent, actualModel, startedAt, endedAt, usage, toolCalls: message.activity?.length ?? 0 })
    activeReplies.add(message.id)
  }

  const input = { threadId, messages, now, payloadSizes: [], enabledMcp: [], rulesBytes: 0, healthyAlternatives: [] }
  const latest = messages[lastIndex(messages, (message) => message.role === 'assistant')]
  const latestContext = latest && latest.role === 'assistant' ? latest.usage?.context ?? 0 : 0
  if (activeReplies.size < 3 || latestContext < 20_000) return diagnoseContext(input)

  const runtime = capabilities(thread.workdir ?? thread.projectDir)
  const ruleSizes = await Promise.all([...new Set(runtime.rules.map((rule) => rule.path))].map(async (path) => {
    const info = await stat(path).catch(() => null)
    return info?.isFile() ? info.size : 0
  }))
  return diagnoseContext({
    ...input,
    payloadSizes: (await store.payloadSizes(threadId, thread)).filter((entry) => activeReplies.has(entry.messageId)),
    enabledMcp: runtime.mcp.map((entry) => entry.name),
    mcpProfile: runtime.mcpProfile,
    rulesBytes: ruleSizes.reduce((sum, size) => sum + size, 0),
    healthyAlternatives: profiles.filter((profile) => profile.id !== driver && accounts.isHealthy(profile, now))
      .map((profile): ProfileId => profile.id)
  })
}
