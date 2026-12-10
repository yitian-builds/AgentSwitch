import type { AssistantMessage } from './chat'
import type { MsgKey, Vars } from './i18n'
import type { ProfileId, Usage } from './types'

export type ContextCauseKind = 'cache_cliff' | 'tool_bloat' | 'fixed_tax' | 'history_tail'
type Copy = { key: MsgKey; vars?: Vars }

export interface ContextCause {
  kind: ContextCauseKind
  severity: 'info' | 'warn' | 'critical'
  impactTokens: number
  label: Copy
  simpleLabel: Copy
  turnId?: string
}

export type DoctorAction =
  | { type: 'relay-new-thread' | 'trim-tool-logs'; label: Copy }
  | { type: 'manage-mcp'; idleCount: number }
  | { type: 'switch-account'; targetProfileId: ProfileId }

export interface ContextDiagnosis {
  threadId: string
  health: 'healthy' | 'warn' | 'critical'
  latestContext: number
  cacheHitRate: number
  causes: ContextCause[]
  actions: DoctorAction[]
}

export interface ContextPayloadSize {
  messageId: string
  turnId: string
  index: number
  kind: 'activity' | 'other'
  tool: string
  bytes: number
}

export type DoctorMessage = { role: 'user' } | Pick<AssistantMessage,
  'role' | 'turnId' | 'agent' | 'actualModel' | 'usage' | 'startedAt' | 'endedAt'>

export interface DoctorInput {
  threadId: string
  messages: readonly DoctorMessage[]
  payloadSizes: readonly ContextPayloadSize[]
  enabledMcp: readonly string[]
  rulesBytes: number
  now: number
  healthyAlternatives: readonly ProfileId[]
}

function hitRate(usage: Usage | null | undefined): number {
  const read = usage?.cacheRead ?? 0
  const total = read + (usage?.cacheWrite ?? 0) + (usage?.input ?? 0)
  return total > 0 ? read / total : 0
}

export function diagnoseContext(input: DoctorInput): ContextDiagnosis {
  const replies = input.messages.filter((message) => message.role === 'assistant')
  const latest = replies.at(-1)
  const latestContext = latest?.usage?.context ?? 0
  const result: ContextDiagnosis = {
    threadId: input.threadId, health: 'healthy', latestContext,
    cacheHitRate: hitRate(latest?.usage), causes: [], actions: []
  }
  if (!latest || replies.length < 3 || latestContext < 20_000) return result

  const causes: ContextCause[] = []
  const add = (kind: ContextCauseKind, impactTokens: number, label: Copy, simpleLabel: Copy, turnId?: string) =>
    causes.push({ kind, impactTokens, severity: impactTokens >= 50_000 ? 'critical' : impactTokens >= 15_000 ? 'warn' : 'info',
      label, simpleLabel, turnId })

  const prev = replies.at(-2)
  if (prev?.usage && latest.usage) {
    const written = latest.usage.cacheWrite ?? 0
    const dropped = hitRate(prev.usage) >= 0.6 && result.cacheHitRate < 0.3
    const surge = written >= 20_000 && written > (prev.usage.cacheWrite ?? 0) * 3
    const changedAccount = prev.agent.profileId !== latest.agent.profileId
    // Across accounts only compare a clear hit-rate cliff; write counters can differ by provider.
    if (dropped || (surge && !changedAccount)) {
      const changedModel = (prev.actualModel ?? prev.agent.model) !== (latest.actualModel ?? latest.agent.model)
      const gap = prev.endedAt && (latest.startedAt ?? input.now) - prev.endedAt > 300_000
      const key = changedAccount ? 'doctor.cacheAccount' : changedModel ? 'doctor.cacheModel' : gap ? 'doctor.cacheGap' : 'doctor.cacheCliff'
      add('cache_cliff', written, { key }, { key: 'doctor.simpleCache' }, latest.turnId)
    }
  }

  const biggest = input.payloadSizes.reduce<ContextPayloadSize | undefined>((max, entry) =>
    !max || entry.bytes > max.bytes ? entry : max, undefined)
  if (biggest && biggest.bytes >= 32_000) {
    add('tool_bloat', Math.round(biggest.bytes / 4), { key: 'doctor.toolBloat', vars: { tool: biggest.tool } },
      { key: 'doctor.simpleTool' }, biggest.turnId)
  }

  const usedTools = new Set(input.payloadSizes.filter((entry) => entry.kind === 'activity').map((entry) => entry.tool))
  const idleCount = [...new Set(input.enabledMcp)].filter((name) => ![...usedTools].some(
    (tool) => tool.startsWith(`mcp__${name}__`) || tool.startsWith(`${name}.`) || tool.startsWith(`${name}/`)
  )).length
  if (idleCount >= 3 || input.rulesBytes >= 32_000) {
    // The connector's schema size is unavailable here. Estimate 2k tokens per idle connector.
    add('fixed_tax', idleCount * 2_000 + Math.round(input.rulesBytes / 4),
      { key: 'doctor.fixedTax', vars: { count: idleCount } }, { key: 'doctor.simpleFixed' })
  }

  const window = latest.usage?.contextWindow ?? 0
  const userTurns = input.messages.filter((message) => message.role === 'user').length
  if ((window > 0 && latestContext >= window * 0.6) || (userTurns >= 30 && latestContext >= 80_000)) {
    add('history_tail', latestContext, { key: 'doctor.historyTail' }, { key: 'doctor.simpleHistory' }, latest.turnId)
  }

  result.causes = causes.sort((a, b) => b.impactTokens - a.impactTokens).slice(0, 3)
  const severity = result.causes[0]?.severity
  result.health = severity === 'critical' || severity === 'warn' ? severity : 'healthy'
  const has = (kind: ContextCauseKind) => result.causes.some((cause) => cause.kind === kind)
  if (has('tool_bloat')) result.actions.push({ type: 'trim-tool-logs', label: { key: 'doctor.trim' } })
  if (has('history_tail') || has('cache_cliff')) result.actions.push({ type: 'relay-new-thread', label: { key: 'doctor.relay' } })
  if (has('fixed_tax') && idleCount > 0) result.actions.push({ type: 'manage-mcp', idleCount })
  const alternative = input.healthyAlternatives.find((id) => id !== latest.agent.profileId)
  if (alternative && causes.length) result.actions.push({ type: 'switch-account', targetProfileId: alternative })
  result.actions = result.actions.slice(0, 2)
  return result
}
