import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEvent, ProfileConfig, QuotaWindow, Usage } from '@shared/types'
import { activeQuotaLimitResetAt, parseRateLimitTimestamp, readRateLimitResetAt } from '@shared/rateLimit'
import { cleanModelName, splitSpec } from '@shared/modelSpec'
import { claudeConfigDir, resolveRunModel } from '../models'
import { t } from '../i18n'
import { threadHistoryArgs } from '../threadHistoryConfig'
import { claudeRuntimeArgs } from '../capabilities/runtime'
import { prepareAdapterPrompt } from '../attachmentInline'
import { claudeCostBeforeAsync, estimateTextTokens, MessageUsage, runCost } from '../usageDelta'
import { capJson, capText, createdDiff, deniedText, emitLimitError, IMAGE_RE, MAX_IN, other, resultText } from './stream'
import type { Emit, RunSpec, StreamAdapter } from './types'
import type { PrintDriver } from './printRuntime'

/** Claude Code: `claude -p --output-format stream-json --verbose --include-partial-messages`. */

/** Claude's structuredPatch hunks → unified diff text. */
function patchText(file: string, hunks: any[]): string {
  const out = [`--- a/${file}`, `+++ b/${file}`]
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`)
    for (const l of h.lines ?? []) out.push(String(l))
  }
  return capText(out.join('\n') + '\n', 16 * 1024)
}

const readJson = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
const CLAUDE_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'plan'])
/** permissions.defaultMode as the terminal would see it (project local > project > user); 'auto' otherwise.
 *  'default' / 'manual' would only deny every prompt in -p mode, so they map to auto there; with
 *  in-chat approvals (`interactive`) they are kept and each prompt asks the user. */
function claudeCliMode(cfg: ProfileConfig, cwd: string, interactive = false): string {
  const userDir = claudeConfigDir(cfg)
  for (const f of [join(cwd, '.claude', 'settings.local.json'), join(cwd, '.claude', 'settings.json'), join(userDir, 'settings.json')]) {
    const m = readJson(f)?.permissions?.defaultMode
    if (typeof m === 'string' && m) return CLAUDE_MODES.has(m) ? m : interactive && (m === 'default' || m === 'manual') ? 'default' : 'auto'
  }
  return 'auto'
}

export interface ClaudeAdapterOptions {
  /** Known cumulative session cost before this turn (a warm stream-json process); skips reading it from the session log. */
  costBefore?: number | null
  /** Permission prompts reach the user (stream-json with stdio prompts), so ask-modes are kept. */
  interactive?: boolean
}

interface ClaudeResultUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_1h_input_tokens?: number }
  output_tokens_details?: { thinking_tokens?: number }
}

interface ClaudeModelUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

export function mergeClaudeResultUsage(
  resultUsage: ClaudeResultUsage | null | undefined,
  streamedTotal: Usage | null,
  modelUsage: Record<string, ClaudeModelUsage> | null | undefined,
  costUsd: number | undefined
): Usage {
  const max = (reported: number | undefined, streamed: number | undefined): number | undefined =>
    Math.max(Number(reported) || 0, streamed ?? 0) || undefined
  const usage: Usage = {
    input: max(resultUsage?.input_tokens, streamedTotal?.input),
    output: max(resultUsage?.output_tokens, streamedTotal?.output),
    cacheRead: max(resultUsage?.cache_read_input_tokens, streamedTotal?.cacheRead),
    cacheWrite: max(resultUsage?.cache_creation_input_tokens, streamedTotal?.cacheWrite),
    cacheWrite1h: max(resultUsage?.cache_creation?.ephemeral_1h_input_tokens, streamedTotal?.cacheWrite1h),
    reasoning: max(resultUsage?.output_tokens_details?.thinking_tokens, streamedTotal?.reasoning)
  }
  if (!(costUsd && costUsd > 0) || Object.values(usage).some(Boolean)) return usage

  // modelUsage can include prior turns on resume. Only use it when this run reported no tokens.
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const [model, tokens] of Object.entries(modelUsage ?? {})) {
    if (model === '<synthetic>') continue
    totals.input += Number(tokens?.inputTokens) || 0
    totals.output += Number(tokens?.outputTokens) || 0
    totals.cacheRead += Number(tokens?.cacheReadInputTokens) || 0
    totals.cacheWrite += Number(tokens?.cacheCreationInputTokens) || 0
  }
  return {
    input: totals.input || undefined,
    output: totals.output || undefined,
    cacheRead: totals.cacheRead || undefined,
    cacheWrite: totals.cacheWrite || undefined
  }
}

export function claudeAdapter(s: RunSpec, runStartedAt = Date.now(), opts: ClaudeAdapterOptions = {}): StreamAdapter {
  let session: string | null = null
  let model: string | null = null
  let result: { ok: boolean; error: string | null } | null = null
  let textSoFar = ''
  let sawDelta = false
  let sawThinkingDelta = false
  /** Context size of the latest API request (result.usage sums all requests of the turn). */
  let lastContext = 0
  // total_cost_usd is the resumed session's running total: remember where this run starts
  let costBefore: number | null = opts.costBefore ?? null
  /** The CLI's cumulative total from this run's `result`: the next warm turn's starting point. */
  let lastTotalCost: number | null = null
  /** Per-message usage, including child requests and messages preceding compaction. */
  const streamed = new MessageUsage()
  let streamMsg: string | null = null
  /** Per-API-call telemetry for Request Log. */
  interface ClaudeReqTelemetry {
    model: string | null
    startedAt: number
    firstTokenAt: number | null
    streaming: boolean
    usage: Usage
    rawUsage: Record<string, unknown>
    emitted: boolean
  }
  const reqMap = new Map<string, ClaudeReqTelemetry>()
  const awaitingModel = new Set<ClaudeReqTelemetry>()
  let reqStartAt = runStartedAt
  let reqTurnIndex = 0
  const mergeClaudeUsage = (entry: ClaudeReqTelemetry, u: any): void => {
    if (!u || typeof u !== 'object') return
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
    entry.usage = {
      input: Math.max(entry.usage.input ?? 0, n(u.input_tokens)),
      output: Math.max(entry.usage.output ?? 0, n(u.output_tokens)),
      cacheRead: Math.max(entry.usage.cacheRead ?? 0, n(u.cache_read_input_tokens)) || undefined,
      cacheWrite: Math.max(entry.usage.cacheWrite ?? 0, n(u.cache_creation_input_tokens)) || undefined,
      cacheWrite1h: Math.max(entry.usage.cacheWrite1h ?? 0, n(u.cache_creation?.ephemeral_1h_input_tokens)) || undefined,
      reasoning: Math.max(entry.usage.reasoning ?? 0, n(u.output_tokens_details?.thinking_tokens)) || undefined
    }
    entry.rawUsage = { ...entry.rawUsage, ...u }
  }
  const flushClaudeReq = (entry: ClaudeReqTelemetry, emit: Emit): void => {
    if (entry.emitted) return
    awaitingModel.delete(entry)
    entry.emitted = true
    reqTurnIndex++
    emit({
      t: 'request_usage',
      model: resolveRunModel(s.cfg, entry.model ?? model, s.model),
      usage: entry.usage,
      startedAt: entry.startedAt,
      firstTokenAt: entry.firstTokenAt,
      endedAt: Date.now(),
      streaming: entry.streaming,
      turnIndex: reqTurnIndex,
      rawUsage: Object.keys(entry.rawUsage).length ? entry.rawUsage : undefined
    })
  }
  const tools = new Map<string, { name: string; input: Record<string, any>; activity: Extract<AgentEvent, { t: 'activity' }> | null }>()
  const permissionMode = s.readOnly ? 'plan'
    : s.cfg.autoApprove === 'full' ? 'bypassPermissions'
    : s.cfg.autoApprove === 'edits' ? 'acceptEdits' : claudeCliMode(s.cfg, s.cwd, opts.interactive)
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', permissionMode]
  if (s.ephemeralProbe) {
    args.push('--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--tools', '', '--settings', '{"disableAllHooks":true}')
  }
  const spec = splitSpec(s.model)
  if (spec.model) args.push('--model', spec.model)
  if (spec.effort) args.push('--effort', spec.effort)
  if (s.resume) args.push('--resume', s.resume)
  if (s.system) args.push('--append-system-prompt', s.system)
  // Keep the prompt on stdin: a trailing argument would be consumed by --allowedTools.
  args.push(...(s.capabilities && !s.ephemeralProbe
    ? claudeRuntimeArgs(s.capabilities, s.threadHistory, permissionMode === 'bypassPermissions')
    : threadHistoryArgs('claude', s.threadHistory, permissionMode === 'bypassPermissions')))
  const text = (delta: string, emit: Emit) => {
    textSoFar += delta
    emit({ t: 'text', delta })
  }
  // stream frames that only carry protocol structure (their content arrives elsewhere)
  const FRAMES = new Set(['message_start', 'message_delta', 'message_stop', 'content_block_stop', 'ping'])
  /** Tool call whose JSON arguments are still streaming in. */
  let toolInput: { name: string; bytes: number; sent: number; at: number } | null = null
  return {
    args,
    stdin: prepareAdapterPrompt(s),
    prepare: opts.costBefore !== undefined ? undefined : async () => {
      costBefore = await claudeCostBeforeAsync(claudeConfigDir(s.cfg), s.resume)
    },
    sessionId: () => session,
    model: () => resolveRunModel(s.cfg, model, s.model),
    totalCost: () => lastTotalCost,
    result: () => result,
    // no `result` (stopped, killed, crashed): what the streamed API messages reported; cost unknown
    finish: (emit) => {
      for (const entry of awaitingModel) flushClaudeReq(entry, emit)
      if (result) return
      const u = streamed.total()
      if (u) emit({ t: 'usage', usage: { ...u, context: lastContext || undefined } })
    },
    onLine: (d, emit) => {
      switch (d.type) {
        case 'system':
          if (d.subtype === 'init') {
            session = d.session_id ?? session
            model = cleanModelName(d.model) ?? model
            emit({ t: 'session', id: session ?? '', model: resolveRunModel(s.cfg, model, s.model) })
          } else if (d.subtype === 'thinking_tokens') {
            streamed.thinking(streamMsg, Number(d.estimated_tokens) || 0)
            emit({ t: 'thinking', delta: '', tokens: Number(d.estimated_tokens) || undefined })
          } else emit(other(`system/${d.subtype ?? '?'}`, d))
          break
        case 'stream_event': {
          const ev = d.event ?? {}
          if (ev.type === 'content_block_stop' && toolInput) {
            toolInput = null
            emit({ t: 'phase', tool: null, bytes: 0 })
          }
          if (ev.type === 'message_start') {
            const reportedModel = cleanModelName(ev.message?.model)
            if (!d.parent_tool_use_id && reportedModel && reportedModel !== '<synthetic>') model = reportedModel
            const msgId: string = ev.message?.id ?? `msg-${reqMap.size + 1}`
            streamMsg = msgId
            streamed.add(msgId, ev.message?.usage)
            const existing = reqMap.get(msgId)
            if (!existing) {
              const entry: ClaudeReqTelemetry = {
                model: reportedModel,
                startedAt: reqStartAt,
                firstTokenAt: null,
                streaming: true,
                usage: {},
                rawUsage: {},
                emitted: false
              }
              mergeClaudeUsage(entry, ev.message?.usage)
              reqMap.set(msgId, entry)
            } else {
              if (reportedModel) existing.model = reportedModel
              mergeClaudeUsage(existing, ev.message?.usage)
            }
          } else if (ev.type === 'message_delta') {
            streamed.add(streamMsg, ev.usage)
            streamed.final(streamMsg)
            const entry = streamMsg ? reqMap.get(streamMsg) : undefined
            if (entry) mergeClaudeUsage(entry, ev.usage)
          } else if (ev.type === 'message_stop') {
            const entry = streamMsg ? reqMap.get(streamMsg) : undefined
            if (entry) {
              if (entry.model) flushClaudeReq(entry, emit)
              else awaitingModel.add(entry)
              reqStartAt = Date.now()
            }
          } else if (ev.type === 'content_block_delta') {
            const dl = ev.delta ?? {}
            streamed.stream(streamMsg, estimateTextTokens(String(dl.text ?? dl.partial_json ?? '')))
            if (dl.estimated_tokens) streamed.thinking(streamMsg, Number(dl.estimated_tokens))
            const entry = streamMsg ? reqMap.get(streamMsg) : undefined
            if (entry && entry.firstTokenAt === null) {
              if ((dl.type === 'text_delta' && typeof dl.text === 'string' && dl.text.length > 0) ||
                  (dl.type === 'thinking_delta' && typeof dl.thinking === 'string' && dl.thinking.length > 0)) {
                entry.firstTokenAt = Date.now()
              }
            }
          }
          if (FRAMES.has(ev.type)) break
          if (ev.type === 'content_block_start') {
            const t = ev.content_block?.type
            // arguments stream in before the tool call is complete: report it right away
            if (t === 'tool_use' || t === 'server_tool_use') {
              toolInput = { name: String(ev.content_block?.name ?? 'tool'), bytes: 0, sent: 0, at: 0 }
              emit({ t: 'phase', tool: toolInput.name, bytes: 0 })
            }
            if (t === 'text' && textSoFar && !textSoFar.endsWith('\n\n')) text(textSoFar.endsWith('\n') ? '\n' : '\n\n', emit)
            else if (t === 'thinking' || t === 'redacted_thinking') emit({ t: 'thinking', delta: '' })
            else if (t !== 'text' && t !== 'tool_use' && t !== 'server_tool_use') emit(other(`stream/block:${t}`, ev.content_block))
            break
          }
          if (ev.type === 'content_block_delta') {
            const dt = ev.delta?.type
            if (dt === 'text_delta') {
              sawDelta = true
              text(ev.delta.text, emit)
            } else if (dt === 'thinking_delta') {
              sawThinkingDelta = true
              emit({ t: 'thinking', delta: String(ev.delta.thinking ?? ''), tokens: Number(ev.delta.estimated_tokens) || undefined })
            } else if (dt === 'input_json_delta') {
              if (toolInput) {
                toolInput.bytes += Buffer.byteLength(String(ev.delta.partial_json ?? ''))
                // throttled: every 2 KB or 400 ms
                if (toolInput.bytes - toolInput.sent >= 2048 || Date.now() - toolInput.at > 400) {
                  toolInput.sent = toolInput.bytes
                  toolInput.at = Date.now()
                  emit({ t: 'phase', tool: toolInput.name, bytes: toolInput.bytes })
                }
              }
            } else if (dt !== 'signature_delta' && dt !== 'citations_delta') emit(other(`stream/delta:${dt}`, ev.delta))
            break
          }
          emit(other(`stream/${ev.type}`, ev))
          break
        }
        case 'assistant': {
          const reportedModel = cleanModelName(d.message?.model)
          if (!d.parent_tool_use_id && reportedModel && reportedModel !== '<synthetic>') model = reportedModel
          const mu = d.message?.usage
          const msgId = d.message?.id
          streamed.add(msgId, mu)
          if (msgId && mu) {
            let entry = reqMap.get(msgId)
            if (!entry) {
              entry = {
                model: reportedModel,
                startedAt: reqStartAt,
                firstTokenAt: null,
                streaming: false,
                usage: {},
                rawUsage: {},
                emitted: false
              }
              reqMap.set(msgId, entry)
            }
            if (reportedModel) entry.model = reportedModel
            mergeClaudeUsage(entry, mu)
          }
          if (mu && !d.parent_tool_use_id) {
            const n = (Number(mu.input_tokens) || 0) + (Number(mu.cache_read_input_tokens) || 0) + (Number(mu.cache_creation_input_tokens) || 0)
            if (n > 0) lastContext = n + (Number(mu.output_tokens) || 0)
          }
          for (const c of d.message?.content ?? []) {
            if (c.type === 'tool_use' || c.type === 'server_tool_use') {
              const a = claudeTool(c.id, c.name, c.input ?? {})
              tools.set(c.id, { name: c.name, input: c.input ?? {}, activity: a })
              if (a) emit(a)
            } else if (c.type === 'text') {
              if (!sawDelta && c.text) text((textSoFar ? '\n\n' : '') + c.text, emit)
            } else if (c.type === 'thinking') {
              if (!sawThinkingDelta && c.thinking) emit({ t: 'thinking', delta: c.thinking })
            } else if (c.type !== 'redacted_thinking') emit(other(`assistant/${c.type}`, c))
          }
          break
        }
        case 'user':
          for (const c of d.message?.content ?? []) {
            if (c?.type !== 'tool_result') continue
            const t = tools.get(c.tool_use_id)
            if (!t?.activity) continue
            emit(claudeResult(t.name, t.input, t.activity, c, d.tool_use_result))
            if (t.activity.type === 'write' && IMAGE_RE.test(t.activity.target) && !c.is_error) emit({ t: 'output', path: t.activity.target })
          }
          reqStartAt = Date.now()
          break
        case 'rate_limit_event': {
          const info = d.rate_limit_info ?? {}
          const win = (w: any, minutes: number): QuotaWindow | null =>
            w && typeof w.utilization === 'number' ? { percent: Math.round(w.utilization * 1000) / 10, resetsAt: parseRateLimitTimestamp(w.resetsAt), minutes } : null
          const fiveHour = win(info.unifiedWindows?.five_hour, 300)
          const sevenDay = win(info.unifiedWindows?.seven_day, 10080)
          const limited = typeof info.status === 'string' && !info.status.startsWith('allowed')
          const quota = { fiveHour, sevenDay, limited, plan: null }
          const kind = typeof info.rateLimitType === 'string' ? info.rateLimitType : null
          const window = kind === 'five_hour' || kind === 'seven_day' ? info.unifiedWindows?.[kind] : null
          const resetAt = limited ? readRateLimitResetAt(info) ?? readRateLimitResetAt(window) ??
            activeQuotaLimitResetAt({ ...quota, limited: false }) : null
          emit({ t: 'quota', quota: { ...quota, rateLimitResetAt: resetAt } })
          if (limited) emit({ t: 'rate_limited', resetAt, reason: kind ?? 'rate_limited' })
          break
        }
        case 'result': {
          const usedModels = Object.keys(d.modelUsage ?? {}).filter((key) => key !== '<synthetic>' && cleanModelName(key))
          model = cleanModelName(d.model) ?? cleanModelName(d.usage?.model) ?? (usedModels.length === 1 ? usedModels[0] : model)
          if (Array.isArray(d.permission_denials) && d.permission_denials.length)
            emit({ t: 'notice', message: deniedText(d.permission_denials.map((x: any) => x?.tool_name ?? 'tool'), s.cfg.autoApprove) })
          const costUsd = runCost(d.total_cost_usd, costBefore)
          emit({
            t: 'usage',
            usage: {
              ...mergeClaudeResultUsage(d.usage, streamed.total(), d.modelUsage, costUsd),
              costUsd,
              context: lastContext || undefined
            }
          })
          session = d.session_id ?? session
          if (typeof d.total_cost_usd === 'number' && Number.isFinite(d.total_cost_usd)) lastTotalCost = d.total_cost_usd
          result = d.is_error || d.subtype !== 'success' ? { ok: false, error: String(d.result || d.api_error_status || d.subtype || 'error') } : { ok: true, error: null }
          if (result.ok) {
            for (const entry of reqMap.values()) flushClaudeReq(entry, emit)
          } else if (result.error) emitLimitError(emit, result.error, d, d.api_error_status)
          break
        }
        default:
          emit(other(String(d.type ?? 'unknown'), d))
      }
    }
  }
}

export function claudeTool(id: string, name: string, input: Record<string, any>): Extract<AgentEvent, { t: 'activity' }> | null {
  const path = String(input.file_path ?? input.notebook_path ?? input.path ?? '')
  const base = { t: 'activity' as const, id, status: 'running' as const }
  switch (name) {
    case 'Read':
      return { ...base, type: 'read', target: path, detail: { tool: name, input: capJson(input) } }
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { ...base, type: 'write', target: path, detail: { tool: name } }
    case 'Bash':
      return { ...base, type: 'run', target: String(input.command ?? '').slice(0, 300), detail: { tool: name, input: capText(String(input.command ?? ''), MAX_IN) } }
    case 'Grep':
    case 'Glob':
      return { ...base, type: 'search', target: String(input.pattern ?? ''), detail: { tool: name, input: capJson(input) } }
    case 'WebSearch':
    case 'WebFetch':
    case 'web_search':
    case 'web_fetch':
      return { ...base, type: 'search', target: String(input.query ?? input.url ?? ''), detail: { tool: name, input: capJson(input) } }
    case 'mcp__agentswitch__read_thread':
    case 'mcp__agentswitch__search_thread':
      return { ...base, type: 'tool', target: t('main.threadHistory'), detail: { tool: name, input: capJson(input) } }
    case 'TodoWrite':
      return { ...base, type: 'tool', target: t('main.updateTodos'), detail: { tool: name, input: capJson(input) } }
    default:
      return { ...base, type: 'tool', target: name, detail: { tool: name, input: capJson(input) } }
  }
}

export function claudeResult(name: string, input: Record<string, any>, a: Extract<AgentEvent, { t: 'activity' }>, block: any, r: any): Extract<AgentEvent, { t: 'activity' }> {
  const isErr = !!block.is_error
  const raw = resultText(block.content)
  const detail = { ...a.detail }
  if (a.type === 'run' && name === 'Bash') {
    const res = r && typeof r === 'object' ? r : {}
    detail.output = capText(res.stdout ?? raw)
    if (res.stderr) detail.stderr = capText(res.stderr, MAX_IN)
    const code = /exit code[:\s]+(\d+)/i.exec(raw)
    detail.exitCode = isErr ? (code ? Number(code[1]) : 1) : 0
    if (isErr && !res.stdout && !res.stderr) detail.output = capText(raw)
  } else if (a.type === 'write') {
    const file = a.target
    if (r && Array.isArray(r.structuredPatch) && r.structuredPatch.length) detail.diff = patchText(file, r.structuredPatch)
    else if (r && r.type === 'create' && typeof r.content === 'string') detail.diff = createdDiff(file, r.content)
    else if (name === 'Write' && typeof input.content === 'string' && !isErr) detail.diff = createdDiff(file, input.content)
    if (isErr || !detail.diff) detail.output = capText(raw, MAX_IN)
  } else {
    detail.output = capText(raw)
  }
  return { ...a, status: isErr ? 'error' : 'done', detail }
}

export const claudePrintDriver: PrintDriver = {
  open: (spec, _cfg, _env, startedAt) => ({ adapter: claudeAdapter(spec, startedAt) })
}
