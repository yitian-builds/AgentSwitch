import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AgentEvent, AutoApprove, ProfileConfig, QuotaWindow, ResolvedRunAttachment, StepRef, Usage } from '@shared/types'
import { activeQuotaLimitResetAt, parseRateLimitTimestamp, readRateLimitResetAt } from '@shared/rateLimit'
import { cleanModelName, joinSpec, splitSpec } from '@shared/modelSpec'
import { buildSpawnSpec, cliVersion, expandHome, getConfig, kindBinaryPath, reasonixManagedProfilePath } from './profiles'
import { agyHome, agyModelId, claudeConfigDir, codexDefaultModel, readCodexConfig, resolveEffectiveDefaultModel, resolveRunModel } from './models'
import { t } from './i18n'
import { trackAgentProcess } from './processRegistry'
import { isClaudeModelWarning, isInvalidKeyError } from './apiKey'
import { AgyAcpStartupError, runAgyAcp } from './acp/agySession'
import { readAgyConversationTitle, readAgyConversationTotals, readAgyGenerationCheckpoint, readAgyLatestModel } from './acp/agyOutcome'
import { agyAcpPool, kiroAcpPool } from './acp/pool'
import { KiroAcpStartupError, kiroTurnEvents, runKiroAcp } from './acp/kiroSession'
import { kiroRedactor } from './kiro'
import { reasonixRedactor } from './reasonix'
import { threadHistoryArgs, type ThreadHistoryConfig } from './threadHistoryConfig'
import { isThreadHistoryToolName } from './threadHistoryTools'
import { prepareAdapterPrompt, promptIncludesPath } from './attachmentInline'
import { agyTurnUsage, claudeCostBeforeAsync, codexTotalsBeforeAsync, codexTurnUsage, estimateTextTokens, MessageUsage, runCost, type AgyTotals, type CodexTotals } from './usageDelta'
import { createStartupWatchdog } from './startupWatchdog'

export { codexDefaultModel, readCodexConfig } from './models'

/**
 * Runs one non-interactive CLI turn through pipes (no PTY: clean NDJSON, no ANSI/line
 * wrapping) and normalises its event stream. Args are passed as an array, never through a
 * shell, so prompt text can't be interpreted as commands.
 *
 * Measured stream formats (2026-11-21):
 *   claude -p --output-format stream-json --verbose --include-partial-messages
 *   codex exec --json            (item-level events; no token deltas)
 *   agy -p --output-format stream-json
 */

export interface RunSpec {
  ref?: StepRef
  cfg: ProfileConfig
  model: string | null
  prompt: string
  /** Rebuild the handoff only if ACP resume falls back to a new session. */
  freshPrompt?: (hasThreadHistory?: boolean) => string
  freshSystem?: string
  /** Rebuild the current handoff when the runtime cannot use the history tools. */
  promptWithoutThreadHistory?: () => string
  /** Extra instructions (claude: --append-system-prompt; others: prefixed to the prompt). */
  system: string | null
  cwd: string
  /** Absolute image paths for Codex -i and Gemini ACP image blocks. */
  images: string[]
  attachments?: ResolvedRunAttachment[]
  supportsFileTools?: boolean
  /** Session to continue (claude --resume / codex exec resume / agy --conversation). */
  resume: string | null
  /** Where generated files must end up (codex built-in image gen is copied here). */
  outDir: string
  threadHistory?: ThreadHistoryConfig
  /** Opt-in lightweight probe: skip session persistence, user MCP servers, hooks, and tools. */
  ephemeralProbe?: boolean
  /** Hard read-only privilege reduction for read-only dispatched subtasks. */
  readOnly?: boolean
}

export interface RunResult {
  ok: boolean
  stopped: boolean
  text: string
  sessionId: string | null
  model: string | null
  error: string | null
  rateLimited: boolean
}

export interface RunHandle {
  done: Promise<RunResult>
  kill: (force?: boolean) => void
}

export const RATE_LIMIT_RE = /rate[ _-]?limit(ed)?|usage[ _-]limit|too many requests|quota[ _-](?:exceeded|exhausted)|RESOURCE_EXHAUSTED|hit your limit|\bHTTP\s*429\b/i

function emitLimitError(emit: Emit, message: string, payload?: unknown, code?: unknown): void {
  if (String(code) !== '429' && !RATE_LIMIT_RE.test(`${message} ${typeof code === 'string' ? code : ''}`)) return
  emit({ t: 'rate_limited', resetAt: readRateLimitResetAt(payload, message), reason: 'rate_limited' })
}
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg)$/i
const KILL_GRACE_MS = 3000

type Emit = (e: AgentEvent) => void

interface Adapter {
  args: string[]
  /** Prompt fed through stdin (claude, codex) or already in args (agy). */
  stdin: string | null
  /** Optional async pre-spawn preparation (e.g. reading baseline usage from prior session logs). */
  prepare?: () => Promise<void>
  onLine: (obj: any, emit: Emit) => void
  /** Called once after exit (e.g. codex image collection). */
  finish?: (emit: Emit) => void | Promise<void>
  sessionId: () => string | null
  model: () => string | null
  /** Final result as reported by the CLI's own "done" event; null if it never arrived. */
  result: () => { ok: boolean; error: string | null } | null
}

export const full = (s: RunSpec, prompt = prepareAdapterPrompt(s)): string => (s.system ? `${s.system}\n\n---\n\n${prompt}` : prompt)

// ---- payload helpers -----------------------------------------------------------------------

const MAX_OUT = 8 * 1024
const MAX_IN = 4 * 1024
const MAX_OTHER = 4 * 1024

/** Keeps head and tail of long text (command output is most useful at both ends). */
export function capText(v: unknown, max = MAX_OUT): string {
  const s = typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v, null, 2)
  if (s.length <= max) return s
  const half = Math.floor(max / 2)
  return `${s.slice(0, half)}\n${t('main.omitted', { n: s.length - max })}\n${s.slice(-half)}`
}

export const capJson = (v: unknown, max = MAX_IN): string => capText(typeof v === 'string' ? v : JSON.stringify(v, null, 2), max)

export const other = (kind: string, payload: unknown): AgentEvent => ({ t: 'other_event', kind, payload: capText(payload, MAX_OTHER) })

/** Text of an Anthropic tool_result content (string or content blocks). */
export function resultText(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === 'text' ? b.text : b?.type === 'image' ? t('main.image') : JSON.stringify(b))).join('\n')
  return c === undefined || c === null ? '' : JSON.stringify(c)
}

/** Claude's structuredPatch hunks → unified diff text. */
function patchText(file: string, hunks: any[]): string {
  const out = [`--- a/${file}`, `+++ b/${file}`]
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`)
    for (const l of h.lines ?? []) out.push(String(l))
  }
  return capText(out.join('\n') + '\n', 16 * 1024)
}

/** Whole-file "created" diff. */
export function createdDiff(file: string, content: string): string {
  const lines = content.replace(/\n$/, '').split('\n')
  return capText([`--- /dev/null`, `+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => '+' + l)].join('\n') + '\n', 16 * 1024)
}

/** `/bin/zsh -lc "cmd"` → `cmd` (codex wraps every command in a login shell). */
export function unwrapShell(cmd: string): string {
  const m = /^\/bin\/(?:ba|z)?sh -lc (?:(["'])([\s\S]*)\1|([^"'\s][\s\S]*))$/.exec(cmd.trim())
  if (!m) return cmd
  if (m[3] !== undefined) return m[3]
  return m[1] === '"' ? m[2].replace(/\\(["\\$`])/g, '$1') : m[2]
}

// ---- permissions: follow the CLI's own settings ----------------------------------------------

const readJson = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
const CLAUDE_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'plan'])
/** permissions.defaultMode as the terminal would see it (project local > project > user); 'auto' otherwise.
 *  'default' / 'manual' would only deny every prompt in -p mode, so they also map to auto. */
function claudeCliMode(cfg: ProfileConfig, cwd: string): string {
  const userDir = claudeConfigDir(cfg)
  for (const f of [join(cwd, '.claude', 'settings.local.json'), join(cwd, '.claude', 'settings.json'), join(userDir, 'settings.json')]) {
    const m = readJson(f)?.permissions?.defaultMode
    if (typeof m === 'string' && m) return CLAUDE_MODES.has(m) ? m : 'auto'
  }
  return 'auto'
}
/** Top-level keys set in codex config.toml (user's own sandbox / approval choices win). */
function codexTopKeys(codexHome: string): Set<string> {
  const out = new Set<string>()
  try {
    for (const line of readFileSync(join(codexHome, 'config.toml'), 'utf8').split('\n')) {
      const l = line.trim()
      if (l.startsWith('[')) break
      const m = /^([\w-]+)\s*=/.exec(l)
      if (m) out.add(m[1])
    }
  } catch {
    /* no config */
  }
  return out
}

// ---- claude --------------------------------------------------------------------------------

export function claudeAdapter(s: RunSpec, runStartedAt = Date.now()): Adapter {
  let session: string | null = null
  let model: string | null = null
  let result: { ok: boolean; error: string | null } | null = null
  let textSoFar = ''
  let sawDelta = false
  let sawThinkingDelta = false
  /** Context size of the latest API request (result.usage sums all requests of the turn). */
  let lastContext = 0
  // total_cost_usd is the resumed session's running total: remember where this run starts
  let costBefore: number | null = null
  /** Per-message usage, reported instead when the run ends without its `result` (stopped / killed). */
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
    : s.cfg.autoApprove === 'edits' ? 'acceptEdits' : claudeCliMode(s.cfg, s.cwd)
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
  args.push(...threadHistoryArgs('claude', s.threadHistory, permissionMode === 'bypassPermissions'))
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
    prepare: async () => {
      costBefore = await claudeCostBeforeAsync(claudeConfigDir(s.cfg), s.resume)
    },
    sessionId: () => session,
    model: () => resolveRunModel(s.cfg, model, s.model),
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
          const u = d.usage ?? {}
          emit({
            t: 'usage',
            usage: {
              input: u.input_tokens,
              output: u.output_tokens,
              cacheRead: u.cache_read_input_tokens,
              cacheWrite: u.cache_creation_input_tokens,
              cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens,
              reasoning: u.output_tokens_details?.thinking_tokens,
              costUsd: runCost(d.total_cost_usd, costBefore),
              context: lastContext || undefined
            }
          })
          session = d.session_id ?? session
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

function deniedText(tools: string[], level: AutoApprove): string {
  const names = [...new Set(tools)].join(t('common.listSep'))
  return level === 'full'
    ? t('main.deniedTools', { n: tools.length, names })
    : level === 'cli'
      ? t('main.deniedByCli', { n: tools.length, names })
      : t('main.deniedByEdits', { n: tools.length, names })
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

// ---- codex ---------------------------------------------------------------------------------

/** The rollout log of a codex session: sessions/YYYY/MM/DD/rollout-…-<id>.jsonl (newest days first). */
async function codexRolloutAsync(codexHome: string, session: string): Promise<string | null> {
  const root = join(codexHome, 'sessions')
  const desc = async (dir: string): Promise<string[]> => {
    try {
      return (await readdir(dir)).sort().reverse()
    } catch {
      return []
    }
  }
  for (const y of await desc(root))
    for (const m of await desc(join(root, y)))
      for (const d of await desc(join(root, y, m))) {
        const f = (await desc(join(root, y, m, d))).find((n) => n.endsWith(`${session}.jsonl`))
        if (f) return join(root, y, m, d, f)
      }
  return null
}

/**
 * Context of the session's last request and the model's window, from the last `token_count`
 * event of the rollout log (only its tail is read).
 */
async function codexContextAsync(codexHome: string, session: string): Promise<{ context: number; window: number | undefined } | null> {
  const file = await codexRolloutAsync(codexHome, session)
  if (!file) return null
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(file, 'r')
    const size = (await handle.stat()).size
    const len = Math.min(size, 512 * 1024)
    if (len <= 0) return null
    const buf = Buffer.alloc(len)
    const { bytesRead } = await handle.read(buf, 0, len, size - len)
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"token_count"')) continue
      try {
        const info = JSON.parse(lines[i])?.payload?.info
        const last = info?.last_token_usage
        if (!last) continue
        const context = (Number(last.input_tokens) || 0) + (Number(last.output_tokens) || 0)
        const window = Number(info.model_context_window) || undefined
        return context > 0 ? { context, window } : null
      } catch {
        /* a line cut by the tail window */
      }
    }
  } catch {
    /* no log, unreadable */
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
  return null
}

/**
 * Fallback chain for Codex model name when the event stream omits `model`:
 * 1. Explicit `--model` for this run or account `defaultModel`
 * 2. Local `<codexHome>/config.toml` (active profile or top-level `model`)
 * 3. Codex engine default model
 * Preserves reasoning effort in `<model>:<effort>` format.
 */
export function resolveCodexFallbackModel(input: { model?: string | null; defaultModel?: string | null; codexHome?: string | null }): string {
  const explicitRaw = cleanModelName(input.model) ?? cleanModelName(input.defaultModel)
  const explicitSpec = splitSpec(explicitRaw, 'codex')
  const explicitModel = cleanModelName(explicitSpec.model)
  const explicitEffort = cleanModelName(explicitSpec.effort)
  const cfg = input.codexHome ? readCodexConfig(input.codexHome) : { model: null, effort: null }
  const cfgSpec = splitSpec(cfg.model, 'codex')
  const baseModel = explicitModel ?? cleanModelName(cfgSpec.model) ?? codexDefaultModel()
  const effort = explicitEffort ?? cleanModelName(cfgSpec.effort) ?? cleanModelName(cfg.effort)
  return joinSpec(baseModel, effort) ?? codexDefaultModel()
}

function extractCodexStreamModel(d: any): { model: string | null; effort: string | null } {
  if (!d || typeof d !== 'object') return { model: null, effort: null }
  const rawModel =
    cleanModelName(d.model) ??
    cleanModelName(d.thread?.model) ??
    cleanModelName(d.turn?.model) ??
    cleanModelName(d.payload?.model) ??
    cleanModelName(d.usage?.model) ??
    cleanModelName(d.response?.model) ??
    cleanModelName(d.response?.usage?.model)
  const rawEffort =
    cleanModelName(d.model_reasoning_effort) ??
    cleanModelName(d.reasoning_effort) ??
    cleanModelName(d.effort) ??
    cleanModelName(d.thread?.model_reasoning_effort) ??
    cleanModelName(d.thread?.reasoning_effort) ??
    cleanModelName(d.turn?.model_reasoning_effort) ??
    cleanModelName(d.turn?.reasoning_effort) ??
    cleanModelName(d.payload?.model_reasoning_effort) ??
    cleanModelName(d.payload?.reasoning_effort) ??
    cleanModelName(d.payload?.effort)
  if (!rawModel) return { model: null, effort: rawEffort }
  const spec = splitSpec(rawModel, 'codex')
  return { model: cleanModelName(spec.model), effort: cleanModelName(spec.effort) ?? rawEffort }
}

export function codexRolloutEventModel(event: any): string | null {
  if (event?.type !== 'turn_context' && event?.type !== 'session_meta') return null
  const { model, effort } = extractCodexStreamModel(event)
  return joinSpec(model, effort)
}

/** Read backwards asynchronously so busy rollouts never stall the main event loop. */
async function codexRolloutModelAsync(path: string | null, from: number, resumed: boolean): Promise<string | null> {
  if (!path) return null
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, 'r')
    let end = (await handle.stat()).size
    let rest = Buffer.alloc(0)
    while (end > from) {
      const start = Math.max(from, end - 128 * 1024)
      const chunk = Buffer.alloc(end - start)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, start)
      const data = Buffer.concat([chunk.subarray(0, bytesRead), rest])
      const partial = start > from
      const firstBreak = partial ? data.indexOf(10) : -1
      rest = partial && firstBreak < 0 ? data : Buffer.from(data.subarray(0, firstBreak + 1))
      if (!partial || firstBreak >= 0) {
        const lines = data.subarray(firstBreak + 1).toString('utf8').split('\n')
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].includes('"turn_context"') && (resumed || !lines[i].includes('"session_meta"'))) continue
          try {
            const event = JSON.parse(lines[i])
            const model = codexRolloutEventModel(event)
            if (model && (!resumed || event.type === 'turn_context')) return model
          } catch {
            // An unfinished JSONL record can be present while the CLI is writing.
          }
        }
      }
      end = start
    }
  } catch {
    // The CLI may exit before creating a rollout.
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
  return null
}

export function codexAdapter(s: RunSpec, codexHome: string, startedAt: number): Adapter {
  let session: string | null = s.resume
  const configured = resolveRunModel(s.cfg, null, s.model)
  const cliDefault = codexHome !== expandHome(s.cfg.extraEnv.CODEX_HOME || s.cfg.configDir)
    ? resolveEffectiveDefaultModel({ ...s.cfg, configDir: codexHome, extraEnv: { ...s.cfg.extraEnv, CODEX_HOME: codexHome } })
    : configured
  const fallbackModel = resolveCodexFallbackModel({ model: cleanModelName(s.model) ?? cleanModelName(s.cfg.defaultModel) ?? cliDefault, codexHome })
  const fallbackEffort = splitSpec(fallbackModel, 'codex').effort
  let model = fallbackModel
  let streamModel = false
  let result: { ok: boolean; error: string | null } | null = null
  let textSoFar = ''
  let thoughtSoFar = ''
  const own = s.cfg.autoApprove === 'cli' ? codexTopKeys(codexHome) : new Set<string>()
  // `exec resume` reports the session's running totals: remember where this turn starts
  let resumedRollout: string | null = null
  let totalsBefore: CodexTotals | null = null
  let rolloutStart = 0
  let reported = false
  let turnStartAt = startedAt
  let turnIndex = 0
  const pendingReqs: { usage: Usage; startedAt: number; endedAt: number; turnIndex: number; rawUsage: unknown }[] = []
  const policy =
    s.readOnly
      ? ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
      : s.cfg.autoApprove === 'full'
        ? ['-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"']
        : [...(own.has('sandbox_mode') ? [] : ['-c', 'sandbox_mode="workspace-write"']), ...(own.has('approval_policy') ? [] : ['-c', 'approval_policy="never"'])]
  const spec = splitSpec(s.model)
  const common = [
    '--json',
    '--skip-git-repo-check',
    ...policy,
    ...threadHistoryArgs('codex', s.threadHistory),
    ...(spec.model ? ['-m', spec.model] : []),
    ...(spec.effort ? ['-c', `model_reasoning_effort="${spec.effort}"`] : []),
    // reasoning items are only emitted with a summary level set (measured 0.171.0)
    '-c',
    'model_reasoning_summary="detailed"',
    ...s.images.flatMap((p) => ['-i', p])
  ]
  // resume takes no -C/--sandbox: cwd comes from the process, sandbox from -c
  const args = s.resume ? ['exec', 'resume', s.resume, ...common, '-'] : ['exec', '-C', s.cwd, ...common, '-']
  const itemEvent = (phase: 'started' | 'updated' | 'completed', item: any, emit: Emit): void => {
    const done = phase === 'completed'
    switch (item?.type) {
      case 'agent_message':
        if (done && item.text) {
          const delta = (textSoFar ? '\n\n' : '') + item.text
          textSoFar += delta
          emit({ t: 'text', delta })
        }
        return
      case 'reasoning': {
        const t = String(item.text ?? item.summary ?? '').trim()
        if (!done) return emit({ t: 'thinking', delta: '' })
        if (t) {
          const delta = (thoughtSoFar ? '\n\n' : '') + t
          thoughtSoFar += delta
          emit({ t: 'thinking', delta })
        }
        return
      }
      case 'command_execution': {
        const cmd = unwrapShell(String(item.command ?? ''))
        const code = typeof item.exit_code === 'number' ? item.exit_code : null
        const failed = item.status === 'failed' || item.status === 'declined' || (code !== null && code !== 0)
        return emit({
          t: 'activity',
          id: item.id,
          type: 'run',
          target: cmd.slice(0, 300),
          status: done || code !== null ? (failed ? 'error' : 'done') : 'running',
          detail: { tool: 'command_execution', input: capText(cmd, MAX_IN), output: capText(item.aggregated_output ?? ''), exitCode: code }
        })
      }
      case 'file_change':
        for (const c of item.changes ?? []) {
          if (!c?.path) continue
          emit({
            t: 'activity',
            id: `${item.id}:${c.path}`,
            type: 'write',
            target: c.path,
            status: done ? (item.status === 'failed' ? 'error' : 'done') : 'running',
            detail: { tool: `file_change · ${c.kind ?? 'update'}` }
          })
          if (done && IMAGE_RE.test(c.path) && c.kind !== 'delete') emit({ t: 'output', path: c.path })
        }
        return
      case 'web_search':
        return emit({ t: 'activity', id: item.id, type: 'search', target: String(item.query ?? ''), status: done ? 'done' : 'running', detail: { tool: 'web_search', input: capJson(item.query ?? item) } })
      case 'mcp_tool_call':
        return emit({
          t: 'activity',
          id: item.id,
          type: 'tool',
          target: item.server === 'agentswitch' && (item.tool === 'read_thread' || item.tool === 'search_thread')
            ? t('main.threadHistory') : `${item.server ?? 'mcp'}.${item.tool ?? ''}`,
          status: done ? (item.error || item.status === 'failed' ? 'error' : 'done') : 'running',
          detail: {
            tool: 'mcp_tool_call',
            input: capJson(item.arguments ?? {}),
            output: item.result !== undefined || item.error ? capText(item.error ? item.error : item.result) : undefined
          }
        })
      case 'todo_list':
        return emit({
          t: 'activity',
          id: item.id,
          type: 'tool',
          target: t('main.updateTodos'),
          status: 'done',
          detail: { tool: 'todo_list', output: capText((item.items ?? []).map((x: any) => `${x.completed ? '☑' : '☐'} ${x.text}`).join('\n')) }
        })
      case 'error':
        if (done) emit({ t: 'notice', message: String(item.message ?? 'error') })
        return
      default:
        if (done || phase === 'started') emit(other(`item.${phase}:${item?.type ?? '?'}`, item))
    }
  }
  const updateModelFromEvent = (d: any): void => {
    const found = extractCodexStreamModel(d)
    if (found.model) {
      streamModel = true
      model = joinSpec(found.model, found.effort ?? splitSpec(model, 'codex').effort ?? fallbackEffort) ?? fallbackModel
    } else if (found.effort) {
      const cur = splitSpec(model, 'codex')
      if (cur.model) model = joinSpec(cur.model, found.effort) ?? model
    }
  }
  const useRolloutModelAsync = async (): Promise<void> => {
    if (streamModel || !session) return
    const path = await codexRolloutAsync(codexHome, session)
    const foundModel = await codexRolloutModelAsync(path, path === resumedRollout ? rolloutStart : 0, session === s.resume)
    if (!foundModel) return
    const spec = splitSpec(foundModel, 'codex')
    model = joinSpec(spec.model, spec.effort ?? splitSpec(model, 'codex').effort) ?? model
  }
  return {
    args,
    stdin: full(s),
    prepare: async () => {
      if (!s.resume) return
      resumedRollout = await codexRolloutAsync(codexHome, s.resume)
      if (!resumedRollout) return
      totalsBefore = await codexTotalsBeforeAsync(resumedRollout)
      try {
        rolloutStart = (await stat(resumedRollout)).size
      } catch {
        // An unavailable rollout should not prevent the run.
      }
    },
    sessionId: () => session,
    model: () => model,
    result: () => result,
    onLine: (d, emit) => {
      updateModelFromEvent(d)
      switch (d.type) {
        case 'thread.started':
          session = d.thread_id ?? session
          emit({ t: 'session', id: session ?? '', model })
          break
        case 'turn.started':
          turnStartAt = Date.now()
          break
        case 'item.started':
          itemEvent('started', d.item, emit)
          break
        case 'item.updated':
          itemEvent('updated', d.item, emit)
          break
        case 'item.completed':
          itemEvent('completed', d.item, emit)
          break
        case 'turn.completed': {
          reported = true
          const turnUsage = codexTurnUsage(d.usage ?? {}, totalsBefore)
          emit({ t: 'usage', usage: turnUsage })
          turnIndex++
          const req = { usage: turnUsage, startedAt: turnStartAt, endedAt: Date.now(), turnIndex, rawUsage: d.usage }
          if (streamModel || !session) {
            emit({ t: 'request_usage', model, ...req, firstTokenAt: null, streaming: false })
          } else {
            pendingReqs.push(req)
          }
          result = { ok: true, error: null }
          break
        }
        case 'turn.failed':
        case 'error': {
          const error = String(d.error?.message ?? d.message ?? (d.type === 'error' ? 'error' : 'turn failed'))
          if (d.type === 'turn.failed' || d.message || d.error?.message) result = { ok: false, error }
          emitLimitError(emit, error, d, d.error?.code ?? d.code)
          break
        }
        default:
          emit(other(String(d.type ?? 'unknown'), d))
      }
    },
    // Built-in image generation lands in $CODEX_HOME/generated_images/<thread>/: copy new files into the project.
    finish: async (emit) => {
      if (!session) return
      await useRolloutModelAsync()
      for (const req of pendingReqs) {
        emit({ t: 'request_usage', model, ...req, firstTokenAt: null, streaming: false })
      }
      pendingReqs.length = 0
      // stopped / failed turn (no turn.completed): the rollout still has the running totals
      if (!reported) {
        const after = await codexTotalsBeforeAsync(await codexRolloutAsync(codexHome, session))
        const u = after ? codexTurnUsage(after, totalsBefore) : null
        if (u && (u.input || u.output || u.cacheRead)) emit({ t: 'usage', usage: u })
      }
      // `exec --json` only reports the turn's summed usage; the session log has the last request
      const ctx = await codexContextAsync(codexHome, session)
      if (ctx) emit({ t: 'usage', usage: { context: ctx.context, contextWindow: ctx.window } })
      const dir = join(codexHome, 'generated_images', session)
      let files: string[]
      try {
        files = await readdir(dir)
      } catch {
        return
      }
      for (const f of files) {
        const src = join(dir, f)
        try {
          if (!IMAGE_RE.test(f) || (await stat(src)).mtimeMs < startedAt - 1000) continue
          await mkdir(s.outDir, { recursive: true })
          const dst = join(s.outDir, basename(f))
          await copyFile(src, dst)
          emit({ t: 'activity', type: 'write', target: dst, status: 'done', detail: { tool: 'image_generation' } })
          emit({ t: 'output', path: dst })
        } catch {
          /* ignore unreadable */
        }
      }
    }
  }
}

// ---- agy -----------------------------------------------------------------------------------

export function agyAdapter(s: RunSpec, home = agyHome(s.cfg), runStartedAt = Date.now()): Adapter {
  let session: string | null = s.resume
  /** The conversation's totals before this run (`result.usage` is the conversation's running total); null: unknown. */
  let totalsBefore: AgyTotals | null = s.resume ? null : { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  let generationStart = -1
  let model: string | null = null
  let sessionModel: string | null = null
  const pending: Extract<AgentEvent, { t: 'request_usage' }>[] = []
  let databaseModel: string | null = null
  const resolvedModel = () => resolveRunModel(s.cfg, model ?? sessionModel ?? databaseModel, s.model)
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
  const spec = splitSpec(s.model)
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
        databaseModel = await readAgyLatestModel(s.cfg, session, home, session === s.resume ? generationStart : -1)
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
          sessionModel = cleanModelName(d.init?.model) ?? cleanModelName(d.init?.usage?.model) ?? cleanModelName(d.model) ?? sessionModel
          emit({ t: 'session', id: session ?? '', model: resolveRunModel(s.cfg, sessionModel, s.model) })
          break
        case 'step_update': {
          const u = d.step_update ?? {}
          const requestModel = cleanModelName(u.model) ?? cleanModelName(u.usage?.model) ?? cleanModelName(d.model)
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
          model = cleanModelName(r.model) ?? cleanModelName(r.usage?.model) ?? cleanModelName(d.model) ?? model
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

// ---- reasonix ------------------------------------------------------------------------------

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

export function reasonixAdapter(s: RunSpec, runStartedAt = Date.now()): Adapter {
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

export function kiroAdapter(spec: RunSpec, startedAt = Date.now(), key?: string, v3 = false): Adapter {
  const redact = kiroRedactor(key)
  const { model, effort } = splitSpec(spec.model || spec.cfg.defaultModel, 'kiro')
  const args = ['chat', '--no-interactive', '--output-format', 'stream-json']
  if (v3) args.push('--v3')
  if (spec.resume) args.push('--resume-id', spec.resume)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (!spec.readOnly && spec.cfg.autoApprove === 'full' && !spec.ephemeralProbe) args.push('--trust-all-tools')
  else args.push('--trust-tools=')
  const prompt = full(spec)
  let id = spec.resume
  let selectedModel = model
  let emitEvent: Emit = () => {}
  let textSeen = false
  let result: ReturnType<Adapter['result']> = null
  const events = kiroTurnEvents((event) => {
    if (event.t === 'text') textSeen = true
    emitEvent(event)
  }, key)
  return {
    args, stdin: prompt, sessionId: () => id, model: () => selectedModel, result: () => result,
    onLine(record, emit) {
      emitEvent = emit
      const data = record?.data ?? record?.params ?? record
      if (!data || typeof data !== 'object') return
      if (typeof data.sessionId === 'string' && data.sessionId && (id !== data.sessionId || record.type === 'runStarted')) {
        id = redact(data.sessionId)
        emit({ t: 'session', id, model: selectedModel })
      }
      selectedModel = cleanModelName(typeof (data.modelId ?? data.model) === 'string' ? redact(data.modelId ?? data.model) : null) ?? selectedModel
      const update = data.update ?? (data.sessionUpdate ? data : null)
      if (update && typeof update === 'object') events.update(update)
      if (record.type === 'runError') {
        result = { ok: false, error: typeof data.message === 'string' ? redact(data.message) : t('main.kiroRunFailed') }
      }
      if (record.type === 'runInterrupted') result = { ok: false, error: t('main.acpStopReason', { reason: 'cancelled' }) }
      if (record.type !== 'runFinished') return
      if (!textSeen && typeof data.finalText === 'string' && data.finalText) {
        events.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: data.finalText } })
      }
      selectedModel = events.model() ?? selectedModel
      const usage = events.finish(data, prompt)
      emit({ t: 'usage', usage })
      const ok = !data.stopReason || data.stopReason === 'end_turn'
      if (ok) emit({ t: 'request_usage', model: selectedModel, usage, startedAt, firstTokenAt: events.firstTokenAt(), endedAt: Date.now(), streaming: true, rawUsage: usage })
      result = { ok, error: ok ? null : t('main.acpStopReason', { reason: redact(String(data.stopReason)) }) }
    }
  }
}

function redactReasonixPayload(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((entry) => redactReasonixPayload(entry, redact))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactReasonixPayload(entry, redact)]))
  return value
}

/** Sends CLI diagnostics to the debug drawer. */
export function runAgent(spec: RunSpec, emit: Emit, rawOnLog: (text: string) => void): RunHandle {
  const cfg = getConfig(spec.cfg.id)
  let others = 0
  // A silent engine is usually blocked on one MCP server (e.g. npx fetching a package): say so.
  const watchdog = spec.ephemeralProbe ? null : createStartupWatchdog({
    onSlow: ({ seconds, servers }) => emit({
      t: 'notice',
      message: servers.length
        ? t('main.slowStartupMcp', { engine: cfg.name, seconds, servers: servers.join(', ') })
        : t('main.slowStartup', { engine: cfg.name, seconds })
    })
  })
  const onLog = (text: string) => {
    watchdog?.log(text)
    rawOnLog(text)
  }
  const wrapped: Emit = (e) => {
    watchdog?.event(e)
    if (e.t === 'other_event' && ++others > 200) {
      if (others === 201) emit({ t: 'other_event', kind: 'agentswitch', payload: t('main.othersCapped') })
      return
    }
    emit(e)
  }
  const handle = startAgent(spec, cfg, wrapped, onLog)
  if (!watchdog) return handle
  void handle.done.then(watchdog.dispose, watchdog.dispose)
  return { done: handle.done, kill: (force) => { watchdog.dispose(); handle.kill(force) } }
}

function startAgent(spec: RunSpec, cfg: ProfileConfig, wrapped: Emit, onLog: (text: string) => void): RunHandle {
  const kiro = cfg.kind === 'kiro'
  const useAcp = kiro ? !spec.ephemeralProbe && !kiroAcpPool.disabled(cfg.id)
    : cfg.kind === 'gemini' && cfg.agyTransport === 'acp' && !agyAcpPool.disabled(cfg.id)
  const print = () => kiro ? runKiroPrintAgent(spec, cfg, wrapped, onLog) : runPrintAgent(spec, cfg, wrapped, onLog)
  if (!useAcp) return print()

  const acp = kiro ? runKiroAcp({ ...spec, cfg }, wrapped, onLog) : runAgyAcp({ ...spec, cfg }, wrapped, onLog)
  let active = acp
  let stopped = false
  const done = acp.done.catch((error: unknown) => {
    if (!(error instanceof AgyAcpStartupError || error instanceof KiroAcpStartupError)) throw error
    const stoppedResult: RunResult = { ok: false, stopped: true, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false }
    if (stopped) return stoppedResult
    onLog(`[ACP startup] ${error.message}\n`)
    wrapped({ t: 'notice', message: t('main.acpFallback') })
    if (stopped) return stoppedResult
    active = print()
    if (stopped) active.kill()
    return active.done
  })
  return { done, kill: (force) => { stopped = true; active.kill(force) } }
}

function runKiroPrintAgent(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: (text: string) => void): RunHandle {
  let stopped = false
  let active: RunHandle | undefined
  const done = Promise.resolve().then(() => cliVersion('kiro')).catch(() => null).then((version): Promise<RunResult> | RunResult => {
    if (stopped) return { ok: false, stopped, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false }
    active = runPrintAgent(spec, cfg, emit, onLog, Number(version?.split('.')[0]) >= 3)
    return active.done
  })
  return { done, kill(force) { stopped = true; active?.kill(force) } }
}

function runPrintAgent(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: (text: string) => void, kiroV3 = false): RunHandle {
  const bin = kindBinaryPath(cfg.kind)
  const reasonix = cfg.kind === 'reasonix'
  const kiro = cfg.kind === 'kiro'
  const managedHome = reasonix ? reasonixManagedProfilePath(cfg) : null
  let env: NodeJS.ProcessEnv
  try {
    env = buildSpawnSpec(cfg.id, 'run', undefined, !reasonix).env
  } catch (err) {
    return {
      done: Promise.resolve({
        ok: false, stopped: false, text: '', sessionId: spec.resume, model: spec.model,
        error: err instanceof Error ? err.message : String(err), rateLimited: false
      }),
      kill: () => {}
    }
  }
  const startedAt = Date.now()
  const redact = reasonix ? reasonixRedactor(managedHome) : kiro ? kiroRedactor(env.KIRO_API_KEY) : (text: string) => text
  const adapter =
    cfg.kind === 'claude' ? claudeAdapter(spec, startedAt) : cfg.kind === 'codex' ? codexAdapter(spec, env.CODEX_HOME ?? expandHome(cfg.configDir), startedAt)
      : reasonix ? reasonixAdapter({ ...spec, cfg }, startedAt) : kiro ? kiroAdapter({ ...spec, cfg }, startedAt, env.KIRO_API_KEY, kiroV3) : agyAdapter(spec, env.HOME ?? expandHome(cfg.configDir), startedAt)

  let child: ChildProcess | null = null
  let stopped = false
  let rateLimited = false
  let killTimer: NodeJS.Timeout | null = null
  let group: ReturnType<typeof trackAgentProcess>
  const wrapped: Emit = (e) => {
    if (e.t === 'rate_limited') rateLimited = true
    emit(e)
  }

  const done = new Promise<RunResult>((resolve) => {
    let finished = false
    const finish = async (ok: boolean, error: string | null): Promise<void> => {
      if (finished) return
      finished = true
      if (killTimer) clearTimeout(killTimer)
      try {
        await group?.finish()
        await adapter.finish?.(wrapped)
      } catch (e) {
        onLog(redact(`[finish] ${String(e)}\n`))
      }
      if (error && kiro) error = redact(error)
      if (error && reasonix) {
        error = redact(error)
        if (/no stored key for/i.test(error)) error = t('reasonix.noKey')
      }
      if (error && !rateLimited && !stopped) emitLimitError(wrapped, error)
      if (error && (cfg.apiKey || reasonix) && isInvalidKeyError(error)) error = `${error}\n${t('apikey.checkKey')}`
      resolve({ ok: ok && !stopped, stopped, text: '', sessionId: adapter.sessionId(), model: resolveRunModel(cfg, adapter.model(), spec.model), error: stopped ? null : error, rateLimited })
    }
    if (!bin) { void finish(false, t('main.cliNotInstalled', { kind: cfg.kind })); return }
    if (kiro && cfg.apiKey && !env.KIRO_API_KEY) { void finish(false, t('main.kiroNoKey')); return }
    if (reasonix && !cfg.imported && !managedHome) { void finish(false, t('reasonix.noKey')); return }

    const startChild = (): void => {
      if (stopped) { void finish(false, null); return }
      onLog(redact(`\n── ${cfg.name} · ${spec.model ?? t('wb.defaultModel')} · cwd ${spec.cwd}\n$ ${bin} ${adapter.args.map((a) => (a.length > 80 ? JSON.stringify(a.slice(0, 80) + '…') : JSON.stringify(a))).join(' ')}\n`))
      const spawnedAt = Date.now()
      try {
        // detached: own process group, so stop() can take down the CLI's children too
        child = spawn(bin, adapter.args, { cwd: spec.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (e) {
        void finish(false, e instanceof Error ? e.message : String(e))
        return
      }
      if (!spec.ephemeralProbe) {
        group = trackAgentProcess(child.pid, bin, {
          threadId: spec.ref?.threadId ?? null,
          stepId: spec.ref?.stepId ?? null,
          profileKind: cfg.kind,
          startedAt: spawnedAt
        }, KILL_GRACE_MS)
      }
      const maxLineChars = 16 * 1024 * 1024
      let out = ''
      let discardingLine = false
      let errTail = ''
      child.stdout!.setEncoding('utf8')
      child.stderr!.setEncoding('utf8')
      const handleLine = (raw: string): void => {
        const line = raw.trim()
        if (!line) return
        if (!line.startsWith('{')) {
          // Plain-text stdout can carry a CLI warning.
          wrapped({ t: 'other_event', kind: 'stdout', payload: capText(redact(line), 4096) })
          return
        }
        let obj: unknown
        try {
          obj = JSON.parse(line)
        } catch (e) {
          onLog(redact(`[parse] ${String(e)}\n`))
          wrapped({ t: 'other_event', kind: 'unparsed', payload: capText(redact(line), 4096) })
          return
        }
        try {
          adapter.onLine(reasonix ? redactReasonixPayload(obj, redact) : obj, wrapped)
        } catch (e) {
          onLog(redact(`[adapter] ${String(e)}\n`))
          wrapped({ t: 'other_event', kind: 'adapter-error', payload: capText(`${redact(String(e))}\n${redact(line)}`, 4096) })
        }
      }
      child.stdout!.on('data', (chunk: string) => {
        // Reasonix may include credentials in provider diagnostics.
        if (!reasonix && !kiro) onLog(chunk)
        let start = 0
        while (start < chunk.length) {
          const newline = chunk.indexOf('\n', start)
          const end = newline < 0 ? chunk.length : newline
          if (!discardingLine) {
            if (out.length + end - start <= maxLineChars) {
              out += chunk.slice(start, end)
              if (newline >= 0) handleLine(out)
            } else {
              onLog('[stdout] skipped a line exceeding the buffer limit\n')
              discardingLine = true
            }
          }
          if (newline < 0) {
            if (discardingLine) out = ''
            break
          }
          out = ''
          discardingLine = false
          start = newline + 1
        }
      })
      child.stderr!.on('data', (chunk: string) => {
        if (!reasonix && !kiro) onLog(chunk)
        // Claude Code warns on stderr about every third-party model id; that's not an error.
        const kept = cfg.apiKey ? chunk.split('\n').filter((l) => !isClaudeModelWarning(l)).join('\n') : chunk
        errTail = (errTail + kept).slice(kiro ? -65536 : -4000)
        if (!rateLimited || readRateLimitResetAt(null, kept)) {
          const line = errTail.split(/\r?\n/).at(-1) ?? ''
          if (RATE_LIMIT_RE.test(kept) || RATE_LIMIT_RE.test(line)) emitLimitError(wrapped, redact(RATE_LIMIT_RE.test(kept) ? kept : line))
        }
      })
      child.on('error', (e) => void finish(false, e.message))
      child.on('close', (code, signal) => {
        if ((reasonix || kiro) && out.trim()) handleLine(out)
        onLog(`── exited (code ${code}${signal ? `, ${signal}` : ''})\n`)
        const r = adapter.result()
        if (r && (!kiro || !r.ok || code === 0)) { void finish(r.ok, r.error); return }
        const lastErr = errTail.trim().split('\n').filter(Boolean).pop() ?? null
        void finish(code === 0, code === 0 ? null : lastErr ?? t('main.exitCode', { code: String(code) }))
      })
      child.stdin!.on('error', () => {})
      if (adapter.stdin !== null) child.stdin!.end(adapter.stdin)
      else child.stdin!.end()
    }

    if (adapter.prepare) {
      void adapter.prepare().catch(() => {}).finally(startChild)
    } else {
      startChild()
    }
  })

  const kill = (force = false): void => {
    stopped = true
    if (group) { group.stop(force); return }
    const c = child as ChildProcess | null
    if (!c?.pid || c.exitCode !== null) return
    const signal = force ? 'SIGKILL' : 'SIGTERM'
    try {
      process.kill(-c.pid, signal)
    } catch {
      c.kill(signal)
    }
    if (force) return
    killTimer = setTimeout(() => {
      try {
        process.kill(-c.pid!, 'SIGKILL')
      } catch {
        /* gone */
      }
    }, KILL_GRACE_MS)
  }

  return { done, kill }
}
