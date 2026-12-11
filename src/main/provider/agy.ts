import type { AgentEvent, Usage } from '@shared/types'
import { normalizeAgyModel, splitSpec } from '@shared/modelSpec'
import { expandHome } from '../profiles'
import { agyHome, agyModelId, resolveRunModel } from '../models'
import { t } from '../i18n'
import { isThreadHistoryToolName } from '../threadHistoryTools'
import { prepareAdapterPrompt } from '../attachmentInline'
import { agyTurnUsage, type AgyTotals } from '../usageDelta'
import { readAgyConversationTitle, readAgyConversationTotals, readAgyGenerationCheckpoint, readAgyLatestModel } from '../acp/agyOutcome'
import { capJson, capText, deniedText, emitLimitError, full, MAX_IN, other } from './stream'
import type { Emit, RunSpec, StreamAdapter } from './types'
import type { PrintDriver } from './printRuntime'

/** Antigravity (agy) print mode: `agy -p --output-format stream-json`. */

export function agyAdapter(s: RunSpec, home = agyHome(s.cfg), runStartedAt = Date.now()): StreamAdapter {
  let session: string | null = s.resume
  /** The conversation's totals before this run (`result.usage` is the conversation's running total); null: unknown. */
  let totalsBefore: AgyTotals | null = s.resume ? null : { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  let generationStart = -1
  let model: string | null = null
  let sessionModel: string | null = null
  const pending: Extract<AgentEvent, { t: 'request_usage' }>[] = []
  let databaseModel: string | null = null
  const resolveModel = (runtime: string | null) => normalizeAgyModel(resolveRunModel(s.cfg, runtime, s.model))
  const resolvedModel = () => resolveModel(model ?? sessionModel ?? databaseModel)
  const flushRequests = (emit: Emit): void => {
    if (!pending.length) return
    const fallback = resolvedModel()
    for (const request of pending.splice(0)) emit({ ...request, model: request.model ?? fallback })
  }
  let result: { ok: boolean; error: string | null } | null = null
  let textSoFar = ''
  let lastTextStep = -1
  let thinkingTokens = 0
  /** Context of the latest finished step (result.usage sums the whole turn). */
  let lastContext = 0
  /** Usage of each finished step (one model call), reported when the run ends without its result. */
  const stepUsage = new Map<number, Usage>()
  let stepStartAt = runStartedAt
  let reqTurnIndex = 0
  const stepTiming = new Map<number, { startedAt: number; firstTokenAt: number | null; model: string | null }>()
  /** Sum over the run's finished steps (null: none finished). */
  const stepTotal = (): Usage | null => {
    if (!stepUsage.size) return null
    const t = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
    for (const u of stepUsage.values()) for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += u[k] ?? 0
    return { ...t, cacheRead: t.cacheRead || undefined }
  }
  const args = ['--output-format', 'stream-json']
  // cli: agy's own default mode (runs commands in -p, measured 1.5.13)
  if (!s.readOnly) {
    if (s.cfg.autoApprove === 'full') args.push('--dangerously-skip-permissions')
    else if (s.cfg.autoApprove === 'edits') args.push('--mode', 'accept-edits')
  }
  const spec = splitSpec(normalizeAgyModel(s.model) ?? s.model)
  if (spec.model) args.push('--model', agyModelId(s.cfg.id, spec.model, spec.effort))
  if (s.resume) args.push('--conversation', s.resume)
  const prompt = prepareAdapterPrompt({ ...s, prompt: s.promptWithoutThreadHistory?.() ?? s.prompt })
  args.push('-p', full(s, prompt)) // last, whether -p takes a value or is a bool + positional prompt
  return {
    args,
    stdin: null,
    prepare: async () => {
      if (!s.resume) return
      [totalsBefore, generationStart] = await Promise.all([
        readAgyConversationTotals(s.cfg, s.resume, home),
        readAgyGenerationCheckpoint(s.cfg, s.resume, home)
      ])
    },
    sessionId: () => session,
    model: resolvedModel,
    result: () => result,
    // no result event (stopped, killed): the finished steps' own usage; also pick up agy's native title
    finish: async (emit) => {
      if (session && !model && !sessionModel) {
        databaseModel = normalizeAgyModel(await readAgyLatestModel(s.cfg, session, home, session === s.resume ? generationStart : -1))
      }
      flushRequests(emit)
      const steps = result ? null : stepTotal()
      if (steps) emit({ t: 'usage', usage: { ...steps, context: lastContext || undefined } })
      if (session) {
        const title = await readAgyConversationTitle(s.cfg, session, home)
        if (title) emit({ t: 'title', title })
      }
    },
    onLine: (d, emit) => {
      switch (d.event) {
        case 'init':
          session = d.conversation_id ?? session
          sessionModel = normalizeAgyModel(d.init?.model) ?? normalizeAgyModel(d.init?.usage?.model) ?? normalizeAgyModel(d.model) ?? sessionModel
          emit({ t: 'session', id: session ?? '', model: resolveModel(sessionModel) })
          break
        case 'step_update': {
          const u = d.step_update ?? {}
          const requestModel = normalizeAgyModel(u.model) ?? normalizeAgyModel(u.usage?.model) ?? normalizeAgyModel(d.model)
          model = requestModel ?? model
          switch (u.step_type) {
            case 'user_input':
              break
            case 'agent_response': {
              const stepIdx = typeof u.step_index === 'number' ? u.step_index : -1
              let timing = stepIdx >= 0 ? stepTiming.get(stepIdx) : undefined
              if (stepIdx >= 0 && !timing) {
                timing = { startedAt: stepStartAt, firstTokenAt: null, model: null }
                stepTiming.set(stepIdx, timing)
              }
              if (timing && requestModel) timing.model = requestModel
              // agy exposes no thinking text (measured 1.5.8); future fields are picked up if they appear
              const th = u.thinking_delta ?? u.thinking
              if (typeof th === 'string' && th) {
                if (timing && timing.firstTokenAt === null) timing.firstTokenAt = Date.now()
                emit({ t: 'thinking', delta: th })
              }
              if (typeof u.text_delta === 'string' && u.text_delta) {
                if (timing && timing.firstTokenAt === null) timing.firstTokenAt = Date.now()
                if (lastTextStep !== u.step_index && textSoFar.trim()) {
                  textSoFar += '\n\n'
                  emit({ t: 'text', delta: '\n\n' })
                }
                lastTextStep = u.step_index
                textSoFar += u.text_delta
                emit({ t: 'text', delta: u.text_delta })
              }
              // each finished step is one request: its input is the context at that point
              // input_tokens is the uncached part only: the cached prefix is context too
              const stepCtx = (Number(u.usage?.input_tokens) || 0) + (Number(u.usage?.cache_read_tokens) || 0) + (Number(u.usage?.output_tokens) || 0)
              if (u.state === 'DONE' && stepCtx > 0) lastContext = stepCtx
              if (u.state === 'DONE' && u.usage && typeof u.step_index === 'number') {
                const su: Usage = {
                  input: Number(u.usage.input_tokens) || 0,
                  output: Number(u.usage.output_tokens) || 0,
                  cacheRead: Number(u.usage.cache_read_tokens) || undefined,
                  reasoning: Number(u.usage.thinking_tokens) || 0
                }
                stepUsage.set(u.step_index, su)
                reqTurnIndex++
                const request: Extract<AgentEvent, { t: 'request_usage' }> = {
                  t: 'request_usage',
                  model: timing?.model ?? requestModel,
                  usage: su,
                  startedAt: timing?.startedAt ?? stepStartAt,
                  firstTokenAt: timing?.firstTokenAt ?? null,
                  endedAt: Date.now(),
                  streaming: true,
                  turnIndex: reqTurnIndex,
                  rawUsage: u.usage
                }
                if (request.model && !pending.length) emit(request)
                else pending.push(request)
                stepStartAt = Date.now()
              }
              const tk = Number(u.usage?.thinking_tokens) || 0
              if (u.state === 'DONE' && tk > 0) {
                thinkingTokens += tk
                emit({ t: 'thinking', delta: '', tokens: thinkingTokens })
              }
              break
            }
            case 'tool': {
              const a = agyTool(u)
              if (a) emit(a)
              if (u.state !== 'ACTIVE') stepStartAt = Date.now()
              break
            }
            default:
              if (u.state !== 'ACTIVE') emit(other(`step:${u.step_type ?? '?'}`, u))
          }
          break
        }
        case 'result': {
          const r = d.result ?? {}
          if (Array.isArray(r.denied_actions) && r.denied_actions.length)
            emit({ t: 'notice', message: deniedText(r.denied_actions.map((x: any) => x?.display_name ?? x?.action ?? 'tool'), s.cfg.autoApprove) })
          emit({ t: 'usage', usage: { ...agyTurnUsage(r.usage ?? {}, totalsBefore, stepTotal()), context: lastContext || undefined } })
          session = r.conversation_id ?? d.conversation_id ?? session
          model = normalizeAgyModel(r.model) ?? normalizeAgyModel(r.usage?.model) ?? normalizeAgyModel(d.model) ?? model
          if (model || sessionModel || !session) flushRequests(emit)
          result = r.status === 'SUCCESS' ? { ok: true, error: null } : { ok: false, error: String(r.error?.message ?? r.error ?? r.status ?? 'error') }
          if (result.error) emitLimitError(emit, result.error, r, r.error?.code ?? r.code)
          break
        }
        default:
          emit(other(String(d.event ?? d.type ?? 'unknown'), d))
      }
    }
  }
}

/**
 * agy tool step: {step_type:'tool', state:'ACTIVE'|'DONE'|'ERROR', tool_name,
 *   tool_info:{name, parameters:{CommandLine|Path|AbsolutePath|Query…}, output?}}
 * run_command output: "…Command exited with code N.\n\nCommand output:\n<text>"
 */
export function agyTool(u: Record<string, any>): Extract<AgentEvent, { t: 'activity' }> | null {
  let info: any = u.tool_info
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info)
    } catch {
      info = {}
    }
  }
  const name = String(u.tool_name ?? info?.name ?? 'tool')
  const p: Record<string, any> = info?.parameters ?? {}
  const pick = (re: RegExp): string | undefined => {
    const k = Object.keys(p).find((x) => re.test(x))
    return k ? String(p[k]) : undefined
  }
  const file = pick(/path|file/i)
  const n = name.toLowerCase()
  const state = String(u.state ?? '')
  const status = state === 'ACTIVE' ? 'running' : /ERROR|FAIL|CANCEL/.test(state) ? 'error' : 'done'
  const id = `agy:${u.step_index}`
  const rawOut = typeof info?.output === 'string' ? info.output.replace(/\r\n/g, '\n') : info?.output !== undefined ? JSON.stringify(info.output, null, 2) : ''
  const base = { t: 'activity' as const, id, status: status as 'running' | 'done' | 'error' }
  if (u.tool_kind === 'execute' || /command|shell|exec|terminal/.test(n)) {
    const cmd = pick(/command/i) ?? name
    const code = /exited with code (-?\d+)/i.exec(rawOut)
    const body = /Command output:\n([\s\S]*)$/.exec(rawOut)
    const exitCode = code ? Number(code[1]) : status === 'running' ? null : status === 'error' ? 1 : null
    return {
      ...base,
      status: exitCode !== null && exitCode !== 0 ? 'error' : base.status,
      type: 'run',
      target: cmd.slice(0, 300),
      detail: { tool: name, input: capText(cmd, MAX_IN), output: capText(body ? body[1] : rawOut), exitCode }
    }
  }
  const detail = { tool: name, input: capJson(p), output: rawOut ? capText(rawOut) : undefined }
  if (isThreadHistoryToolName(name)) return { ...base, type: 'tool', target: t('main.threadHistory'), detail }
  if (/write|edit|replace|create|patch|delete/.test(n)) return { ...base, type: 'write', target: file ?? name, detail: { tool: name, output: detail.output } }
  if (/search|grep|find|glob|web/.test(n)) return { ...base, type: 'search', target: pick(/query|pattern|url/i) ?? file ?? name, detail }
  if (/read|view|list|open/.test(n)) return { ...base, type: 'read', target: file ?? name, detail }
  return { ...base, type: 'tool', target: name, detail }
}

export const agyPrintDriver: PrintDriver = {
  open: (spec, cfg, env, startedAt) => ({ adapter: agyAdapter(spec, env.HOME ?? expandHome(cfg.configDir), startedAt) })
}
