import { DEFAULT_MCP_PROFILE, type McpProfile } from './capabilities'
import type { AssistantMessage } from './chat'
import type { MsgKey, Vars } from './i18n'
import { EFFORT_SUFFIX_RE } from './modelSpec'
import type { ProfileId, Usage } from './types'

export const CTX_WARN = 150_000
export const CTX_CRITICAL = 200_000
export const TOOL_CHURN = 50
export const REBUILD_CONTEXT = 120_000
export const REBUILD_WRITE = 100_000

export type ContextCauseKind = 'cache_cliff' | 'tool_bloat' | 'fixed_tax' | 'history_tail'
  | 'context_redline' | 'tool_churn' | 'cache_rebuild'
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
  | { type: 'set-mcp-profile'; profile: McpProfile; idleCount: number }
  | { type: 'manage-mcp'; idleCount: number }
  | { type: 'switch-account'; targetProfileId: ProfileId }

export interface ContextDiagnosis {
  threadId: string
  health: 'healthy' | 'warn' | 'critical'
  latestContext: number
  cacheHitRate: number
  step: { context: number; remaining: number; cacheWrite: number; toolCalls: number }
  mcpProfile?: McpProfile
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
  'role' | 'turnId' | 'agent' | 'actualModel' | 'usage' | 'startedAt' | 'endedAt'> & { toolCalls?: number }

export interface DoctorInput {
  threadId: string
  messages: readonly DoctorMessage[]
  payloadSizes: readonly ContextPayloadSize[]
  enabledMcp: readonly string[]
  mcpProfile?: McpProfile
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
  const cacheWrite = latest?.usage?.cacheWrite ?? 0
  const toolCalls = latest?.toolCalls ?? 0
  const result: ContextDiagnosis = {
    threadId: input.threadId, health: 'healthy', latestContext,
    cacheHitRate: hitRate(latest?.usage),
    step: { context: latestContext, remaining: Math.max(0, CTX_CRITICAL - latestContext), cacheWrite, toolCalls },
    ...(input.mcpProfile ? { mcpProfile: input.mcpProfile } : {}),
    causes: [], actions: []
  }
  if (!latest) return result

  const causes: ContextCause[] = []
  const add = (kind: ContextCauseKind, impactTokens: number, label: Copy, simpleLabel: Copy, turnId?: string,
    severity: ContextCause['severity'] = impactTokens >= 50_000 ? 'critical' : impactTokens >= 15_000 ? 'warn' : 'info') =>
    causes.push({ kind, impactTokens, severity, label, simpleLabel, turnId })

  const redline = latestContext >= CTX_WARN
  if (redline) {
    const critical = latestContext >= CTX_CRITICAL
    add('context_redline', latestContext, { key: critical ? 'doctor.redlineCritical' : 'doctor.redlineWarn' },
      { key: 'doctor.simpleRedline' }, latest.turnId, critical ? 'critical' : 'warn')
    result.actions.push({ type: 'relay-new-thread', label: { key: 'doctor.relay' } })
  }
  if (toolCalls >= TOOL_CHURN) {
    add('tool_churn', 0, { key: 'doctor.toolChurn', vars: { count: toolCalls } },
      { key: 'doctor.toolChurn', vars: { count: toolCalls } }, latest.turnId, 'warn')
  }
  if (latestContext >= REBUILD_CONTEXT && cacheWrite >= REBUILD_WRITE) {
    add('cache_rebuild', cacheWrite, { key: 'doctor.cacheRebuild', vars: { tokens: cacheWrite } },
      { key: 'doctor.simpleCache' }, latest.turnId, 'warn')
  }

  let idleCount = 0
  const hasHistory = replies.length >= 3 && latestContext >= 20_000
  if (hasHistory) {
    const prev = replies.at(-2)
    if (prev?.usage && latest.usage) {
      const written = latest.usage.cacheWrite ?? 0
      const dropped = hitRate(prev.usage) >= 0.6 && result.cacheHitRate < 0.3
      const surge = written >= 20_000 && written > (prev.usage.cacheWrite ?? 0) * 3
      const changedAccount = prev.agent.profileId !== latest.agent.profileId
      // Across accounts only compare a clear hit-rate cliff; write counters can differ by provider.
      if (dropped || (surge && !changedAccount)) {
        const previousModel = (prev.actualModel ?? prev.agent.model)?.replace(EFFORT_SUFFIX_RE, '$1:$2')
        const currentModel = (latest.actualModel ?? latest.agent.model)?.replace(EFFORT_SUFFIX_RE, '$1:$2')
        const changedModel = previousModel !== currentModel
        const gap = prev.endedAt && (latest.startedAt ?? input.now) - prev.endedAt > 300_000
        const key = changedAccount ? 'doctor.cacheAccount' : changedModel ? 'doctor.cacheModel' : gap ? 'doctor.cacheGap' : 'doctor.cacheCliff'
        // The generic cliff restates the large-context rebuild already flagged above.
        if (key !== 'doctor.cacheCliff' || !causes.some((cause) => cause.kind === 'cache_rebuild'))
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
    idleCount = [...new Set(input.enabledMcp)].filter((name) => ![...usedTools].some(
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
  }

  const ranked = causes.sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
    b.impactTokens - a.impactTokens)
  // Tool churn has no token impact, so keep it visible instead of letting token-sized causes crowd it out.
  const churn = ranked.find((cause) => cause.kind === 'tool_churn')
  result.causes = churn && ranked.indexOf(churn) >= 3 ? [...ranked.slice(0, 2), churn] : ranked.slice(0, 3)
  result.health = causes.some((cause) => cause.severity === 'critical') ? 'critical'
    : causes.some((cause) => cause.severity === 'warn') ? 'warn' : 'healthy'
  if (!hasHistory) return result

  const has = (kind: ContextCauseKind) => result.causes.some((cause) => cause.kind === kind)
  if (has('tool_bloat')) result.actions.push({ type: 'trim-tool-logs', label: { key: 'doctor.trim' } })
  if (!redline && (has('history_tail') || has('cache_cliff'))) result.actions.push({ type: 'relay-new-thread', label: { key: 'doctor.relay' } })
  if (has('fixed_tax') && idleCount > 0) {
    const profile = input.mcpProfile ?? DEFAULT_MCP_PROFILE
    if (profile === 'all') {
      result.actions.push({ type: 'set-mcp-profile', profile: 'project', idleCount })
    } else if (profile === 'project' && idleCount >= 3) {
      result.actions.push({ type: 'set-mcp-profile', profile: 'minimal', idleCount })
    }
    result.actions.push({ type: 'manage-mcp', idleCount })
  }
  const alternative = input.healthyAlternatives.find((id) => id !== latest.agent.profileId)
  if (alternative && causes.length) result.actions.push({ type: 'switch-account', targetProfileId: alternative })
  result.actions = result.actions.slice(0, 2)
  return result
}
