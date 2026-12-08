import type { AgentEvent, Usage } from '@shared/types'
import { cleanModelName, splitSpec } from '@shared/modelSpec'
import { resolveRunModel } from '../models'
import { reasonixManagedProfilePath } from '../profiles'
import { reasonixRedactor } from '../reasonix'
import { t } from '../i18n'
import { promptIncludesPath } from '../attachmentInline'
import { capJson, capText, deniedText, full, other, RATE_LIMIT_RE } from './stream'
import type { Emit, RunSpec, StreamAdapter } from './types'
import type { PrintDriver } from './printRuntime'

/** Reasonix: `reasonix -p --output-format stream-json`. */

function reasonixTool(tool: any, status: 'running' | 'done' | 'error'): Extract<AgentEvent, { t: 'activity' }> {
  const name = typeof tool.name === 'string' ? tool.name : 'tool'
  const id = `rnx:${tool.id}`
  const type = name === 'read_file' ? 'read'
    : name === 'write_file' || name === 'edit_file' ? 'write'
    : name === 'shell' || name === 'bash' ? 'run'
    : name === 'grep' || name === 'glob' || name.startsWith('web_') ? 'search'
    : 'tool'
  let input = tool.args
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input)
    } catch {
      input = null
    }
  }
  const target = [input?.path, input?.command, input?.pattern].find((v) => typeof v === 'string' && v) ?? name
  return {
    t: 'activity', id, type, target: target.slice(0, 300), status,
    detail: {
      tool: name,
      input: capJson(tool.args),
      ...(status !== 'running' ? { output: capText(tool.output), exitCode: tool.execution?.exitCode } : {})
    }
  }
}

const reasonixCount = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

export function reasonixAdapter(s: RunSpec, runStartedAt = Date.now()): StreamAdapter {
  let session: string | null = null
  const spec = splitSpec(s.model || s.cfg.defaultModel, 'reasonix')
  let model: string | null = null
  const pending: Extract<AgentEvent, { t: 'request_usage' }>[] = []
  const resolvedModel = () => resolveRunModel(s.cfg, model, s.model)
  const flushRequests = (emit: Emit): void => {
    if (!pending.length) return
    const fallback = resolvedModel()
    for (const request of pending.splice(0)) emit({ ...request, model: request.model ?? fallback })
  }
  let result: { ok: boolean; error: string | null } | null = null
  let sawDelta = false
  let usage: Usage | null = null
  let reqStartAt = runStartedAt
  let firstTokenAt: number | null = null
  let reqTurnIndex = 0
  const tools = new Map<string, Extract<AgentEvent, { t: 'activity' }>>()
  const args = ['-p', '--output-format', 'stream-json']
  if (spec.model) args.push('--model', spec.model)
  if (spec.effort) args.push('--effort', spec.effort)
  if (!s.readOnly) {
    if (s.cfg.autoApprove === 'edits') args.push('--permission-mode', 'acceptEdits')
    if (s.cfg.autoApprove === 'full') args.push('--permission-mode', 'bypassPermissions')
  }
  if (s.resume) args.push('--resume', s.resume)

  const prompt = full(s)
  const missingImages = s.images.filter((path) => {
    const label = s.attachments?.find((a) => a.absPath === path)?.promptPath ?? path
    return !promptIncludesPath(prompt, label) && !promptIncludesPath(prompt, path)
  })

  const rememberSession = (id: unknown, emit: Emit): void => {
    if (typeof id !== 'string' || !id) return
    if (!session) emit({ t: 'session', id, model: resolvedModel() })
    session = id
  }

  return {
    args,
    stdin: prompt + (missingImages.length ? '\n\n' + missingImages.map((path) => `- ${path}`).join('\n') : ''),
    sessionId: () => session,
    model: resolvedModel,
    result: () => result,
    finish: flushRequests,
    onLine: (d, emit) => {
      if (!d || typeof d !== 'object') return
      if (d.type === 'result') {
        model = cleanModelName(d.model) ?? cleanModelName(d.usage?.model) ?? model
        rememberSession(d.session_id, emit)
        flushRequests(emit)
        if (Array.isArray(d.permission_denials) && d.permission_denials.length)
          emit({ t: 'notice', message: deniedText(d.permission_denials.map((x: any) => x?.tool_name ?? x?.tool ?? 'tool'), s.cfg.autoApprove) })
        const costCny = Number(d.cost_quote?.valuations?.CNY?.money?.amount ?? NaN)
        if (usage || typeof d.total_cost_usd === 'number' || Number.isFinite(costCny)) {
          const c = d.usage
          const totals = usage ?? (c ? { input: c.input_tokens, output: c.output_tokens, cacheRead: c.cache_read_input_tokens } : {})
          emit({
            t: 'usage',
            usage: {
              ...totals,
              ...(typeof d.total_cost_usd === 'number' ? { costUsd: reasonixCount(d.total_cost_usd) } : {}),
              ...(Number.isFinite(costCny) ? { costCny } : {})
            }
          })
        }
        result = { ok: !d.is_error, error: d.is_error ? String(d.result ?? 'error') : null }
        if (result.error && RATE_LIMIT_RE.test(result.error)) emit({ t: 'rate_limited' })
        return
      }
      switch (d.kind) {
        case 'turn_started':
          model = cleanModelName(d.model) ?? cleanModelName(cleanModelName(d.modelRef)?.replace(/^[^/]+\//, '')) ?? model
          rememberSession(d.sessionId, emit)
          reqStartAt = Date.now()
          firstTokenAt = null
          break
        case 'text':
          if (typeof d.text === 'string' && d.text) {
            if (firstTokenAt === null) firstTokenAt = Date.now()
            emit({ t: 'text', delta: d.text })
            sawDelta = true
          }
          break
        case 'message':
          if (!sawDelta && typeof d.text === 'string' && d.text) emit({ t: 'text', delta: d.text })
          sawDelta = false
          break
        case 'reasoning':
          if (typeof d.text === 'string' && d.text) {
            if (firstTokenAt === null) firstTokenAt = Date.now()
            emit({ t: 'thinking', delta: d.text })
          }
          break
        case 'tool_dispatch': {
          if (typeof d.tool?.id !== 'string' || d.tool.partial === true || tools.has(d.tool.id)) break
          const event = reasonixTool(d.tool, 'running')
          tools.set(d.tool.id, event)
          emit(event)
          break
        }
        case 'tool_result': {
          if (typeof d.tool?.id !== 'string') break
          const code = d.tool.execution?.exitCode
          const failed = d.isError || d.is_error || d.tool.isError || d.tool.is_error || d.tool.error ||
            /^(error|failed|denied|blocked)$/i.test(d.tool.execution?.state ?? d.tool.status ?? d.status ?? '') ||
            (typeof code === 'number' && code !== 0)
          const event = reasonixTool(d.tool, failed ? 'error' : 'done')
          const dispatch = tools.get(d.tool.id)
          emit(dispatch ? { ...event, type: dispatch.type, target: dispatch.target, detail: { ...dispatch.detail, ...event.detail } } : event)
          reqStartAt = Date.now()
          firstTokenAt = null
          break
        }
        case 'usage': {
          const u = d.usage
          if (!u || typeof u !== 'object') break
          model = cleanModelName(u.model) ?? cleanModelName(d.model) ?? model
          const prompt = reasonixCount(u.promptTokens)
          const out = reasonixCount(u.completionTokens)
          const hit = reasonixCount(u.cacheHitTokens)
          const miss = typeof u.cacheMissTokens === 'number' ? reasonixCount(u.cacheMissTokens) : Math.max(0, prompt - hit)
          usage = {
            input: (usage?.input ?? 0) + miss,
            output: (usage?.output ?? 0) + out,
            cacheRead: (usage?.cacheRead ?? 0) + hit,
            context: prompt + out
          }
          emit({ t: 'usage', usage })
          reqTurnIndex++
          const request: Extract<AgentEvent, { t: 'request_usage' }> = {
            t: 'request_usage',
            model,
            usage: { input: miss, output: out, cacheRead: hit || undefined, context: prompt + out },
            startedAt: reqStartAt,
            firstTokenAt,
            endedAt: Date.now(),
            streaming: true,
            turnIndex: reqTurnIndex,
            rawUsage: u
          }
          if (request.model && !pending.length) emit(request)
          else pending.push(request)
          reqStartAt = Date.now()
          firstTokenAt = null
          break
        }
        case 'turn_status':
        case 'user_message':
        case 'turn_phase':
        case 'stream_attempt':
        case 'tool_started':
        case 'turn_done':
          break
        default:
          emit(other(String(d.kind ?? d.type ?? 'unknown'), d))
      }
    }
  }
}

export function redactReasonixPayload(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((entry) => redactReasonixPayload(entry, redact))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactReasonixPayload(entry, redact)]))
  return value
}

export const reasonixPrintDriver: PrintDriver = {
  // Reasonix keeps its own managed profile directory.
  prepareProfile: false,
  open: (spec, cfg, _env, startedAt) => {
    const managedHome = reasonixManagedProfilePath(cfg)
    const redact = reasonixRedactor(managedHome)
    return {
      adapter: reasonixAdapter({ ...spec, cfg }, startedAt),
      redact,
      preflight: () => (!cfg.imported && !managedHome ? t('reasonix.noKey') : null),
      // Reasonix may include credentials in provider diagnostics.
      privateLogs: true,
      redactPayload: redactReasonixPayload,
      flushTrailingLine: true,
      mapError: (error) => {
        const scrubbed = redact(error)
        return /no stored key for/i.test(scrubbed) ? t('reasonix.noKey') : scrubbed
      }
    }
  }
}
