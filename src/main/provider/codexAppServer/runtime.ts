import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanModelName, joinSpec, splitSpec } from '@shared/modelSpec'
import { isInvalidKeyError } from '../../apiKey'
import { sanitize } from '../../acp/stderr'
import { t } from '../../i18n'
import { resolveRunModel } from '../../models'
import { codexTurnUsage, type CodexTotals } from '../../usageDelta'
import { codexRunPolicy, copyCodexGeneratedImages, resolveCodexFallbackModel } from '../codex'
import { codexCompactLimit, codexProjectDocMaxBytes, codexTopKeys } from '../../compactGuard'
import { readSettings } from '../../appSettings'
import { codexMcpOverride } from '../../capabilities/runtime'
import { capJson, capText, emitLimitError, full, IMAGE_RE, MAX_IN, RATE_LIMIT_RE, unwrapShell } from '../stream'
import type { Emit, Log, RunHandle, RunResult, RunSpec } from '../types'
import { askApproval, askInteraction, cancelApproval, cancelTurnApprovals } from '../approval'
import { codexApprovalPrompt, codexApprovalReply, codexQuestionReply, codexQuestions, USER_INPUT_METHOD } from './approval'
import { CodexAppServerStartupError, codexAppServerPool, declineRequest, type CodexAppServer, type Fields, type LoadedThread } from './pool'

export { CodexAppServerStartupError }

/**
 * One Codex turn on the account's persistent `codex app-server`.
 *
 * A turn opens its thread (thread/start or thread/resume) and runs turn/start. A cleanly finished
 * thread stays loaded: the next turn on it skips thread/resume (and the MCP server restarts it
 * implies) when its overrides are identical and none of the files the thread was built from changed.
 * Otherwise the thread is unloaded — awaited — before thread/resume, since resuming a loaded thread
 * would keep its old sandbox, approval policy, model and MCP config. Every turn therefore runs under
 * exactly its own settings, the same semantics as `codex exec`.
 *
 * Anything that fails before turn/start is accepted is a startup error: the registry then runs the
 * turn on `codex exec` instead.
 */

const SETUP_TIMEOUT_MS = 60_000
const STEER_TIMEOUT_MS = 10_000
/** A stop the server has not acknowledged by then kills the process. */
const INTERRUPT_GRACE_MS = 5_000

type TokenBreakdown = { inputTokens?: number; cachedInputTokens?: number; cacheWriteInputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number }

type Totals = Required<CodexTotals>

const totals = (b: TokenBreakdown | undefined): Totals => ({
  input_tokens: Number(b?.inputTokens) || 0,
  cached_input_tokens: Number(b?.cachedInputTokens) || 0,
  cache_write_input_tokens: Number(b?.cacheWriteInputTokens) || 0,
  output_tokens: Number(b?.outputTokens) || 0,
  reasoning_output_tokens: Number(b?.reasoningOutputTokens) || 0
})

const addTotals = (a: Totals, b: Totals): Totals => ({
  input_tokens: a.input_tokens + b.input_tokens,
  cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
  cache_write_input_tokens: a.cache_write_input_tokens + b.cache_write_input_tokens,
  output_tokens: a.output_tokens + b.output_tokens,
  reasoning_output_tokens: a.reasoning_output_tokens + b.reasoning_output_tokens
})

/** codexErrorInfo variants that mean "out of quota / throttled". */
const LIMIT_INFOS = new Set(['usageLimitExceeded', 'rateLimitExceeded'])

const errorInfoName = (info: unknown): string | null =>
  typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] ?? null : null

/** Thread-level overrides shared by thread/start and thread/resume. */
export function codexThreadParams(spec: RunSpec, codexHome: string): Fields {
  const { sandbox, approval } = codexRunPolicy(spec, codexHome, true)
  const picked = splitSpec(spec.model)
  const config: Fields = { model_reasoning_summary: 'detailed' }
  if (picked.effort) config.model_reasoning_effort = picked.effort
  const topKeys = codexTopKeys(codexHome)
  const guardEnabled = readSettings().compactGuard !== false
  const compactLimit = codexCompactLimit(topKeys, guardEnabled)
  if (compactLimit) config.model_auto_compact_token_limit = compactLimit
  const projectDocMax = codexProjectDocMaxBytes(topKeys, guardEnabled)
  if (projectDocMax) config.project_doc_max_bytes = projectDocMax
  const history = spec.threadHistory
  if (spec.capabilities) {
    // One table replaces config.toml's servers for this thread: the global set plus history.
    config.mcp_servers = codexMcpOverride(spec.capabilities, history)
  } else if (history) {
    const key = 'mcp_servers.agentswitch'
    config[`${key}.command`] = history.command
    config[`${key}.args`] = history.args
    config[`${key}.env`] = history.env
    config[`${key}.enabled`] = true
  }
  return {
    cwd: spec.cwd,
    ...(sandbox ? { sandbox } : {}),
    ...(approval ? { approvalPolicy: approval } : {}),
    ...(picked.model ? { model: picked.model } : {}),
    config
  }
}

/** mtime+size of each file ('-' when missing): any change marks a loaded thread stale. */
export async function fileStamp(paths: string[]): Promise<string> {
  const parts = await Promise.all(paths.map((p) => stat(p).then((s) => `${s.mtimeMs}:${s.size}`, () => '-')))
  return parts.join('|')
}

const SANDBOX_TYPES: Record<string, string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }

/** Describes how the opened thread's effective policy differs from the requested one, if it does. */
export function policyMismatch(requested: Fields, opened: Fields): string | null {
  const sandbox = requested.sandbox ? SANDBOX_TYPES[requested.sandbox] : undefined
  const got = opened.sandbox?.type
  if (sandbox && got !== undefined && got !== sandbox) return `sandbox ${String(got)} (wanted ${sandbox})`
  const approval = requested.approvalPolicy
  if (approval && opened.approvalPolicy !== undefined && JSON.stringify(opened.approvalPolicy) !== JSON.stringify(approval)) {
    return `approval policy ${JSON.stringify(opened.approvalPolicy)} (wanted ${JSON.stringify(approval)})`
  }
  return null
}

export function codexTurnInput(spec: RunSpec): Fields[] {
  return [
    { type: 'text', text: full(spec), text_elements: [] },
    ...spec.images.map((path) => ({ type: 'localImage', path }))
  ]
}

/** Normalises app-server thread items and deltas into AgentEvents for one turn. */
export class CodexTurnEvents {
  private text = ''
  private thought = ''
  /** Items whose text already streamed through deltas. */
  private readonly streamed = new Set<string>()
  private lastThoughtKey: string | null = null

  constructor(private readonly emit: Emit) {}

  get hasText(): boolean {
    return this.text.length > 0
  }

  textDelta(itemId: string, delta: string): void {
    if (!delta) return
    const first = !this.streamed.has(itemId)
    this.streamed.add(itemId)
    const out = (first && this.text ? '\n\n' : '') + delta
    this.text += out
    this.emit({ t: 'text', delta: out })
  }

  thinkingDelta(itemId: string, summaryIndex: number, delta: string): void {
    if (!delta) return
    const key = `${itemId}:${summaryIndex}`
    const out = (key !== this.lastThoughtKey && this.thought ? '\n\n' : '') + delta
    this.lastThoughtKey = key
    this.streamed.add(itemId)
    this.thought += out
    this.emit({ t: 'thinking', delta: out })
  }

  item(phase: 'started' | 'completed', item: Fields | undefined): void {
    const done = phase === 'completed'
    const emit = this.emit
    switch (item?.type) {
      case 'userMessage':
      case 'hookPrompt':
        return
      case 'agentMessage':
        if (done && item.text && !this.streamed.has(item.id)) this.textDelta(item.id, String(item.text))
        return
      case 'reasoning': {
        if (!done) return emit({ t: 'thinking', delta: '' })
        if (this.streamed.has(item.id)) return
        const text = [...(item.summary ?? []), ...(item.summary?.length ? [] : item.content ?? [])].map(String).join('\n\n').trim()
        if (text) this.thinkingDelta(item.id, 0, text)
        return
      }
      case 'commandExecution': {
        const cmd = unwrapShell(String(item.command ?? ''))
        const code = typeof item.exitCode === 'number' ? item.exitCode : null
        const failed = item.status === 'failed' || item.status === 'declined' || (code !== null && code !== 0)
        return emit({
          t: 'activity',
          id: item.id,
          type: 'run',
          target: cmd.slice(0, 300),
          status: done || code !== null ? (failed ? 'error' : 'done') : 'running',
          detail: { tool: 'command_execution', input: capText(cmd, MAX_IN), output: capText(item.aggregatedOutput ?? ''), exitCode: code }
        })
      }
      case 'fileChange':
        for (const c of item.changes ?? []) {
          if (!c?.path) continue
          const kind = String(c.kind?.type ?? 'update')
          emit({
            t: 'activity',
            id: `${item.id}:${c.path}`,
            type: 'write',
            target: c.path,
            status: done ? (item.status === 'failed' || item.status === 'declined' ? 'error' : 'done') : 'running',
            detail: { tool: `file_change · ${kind}` }
          })
          if (done && item.status === 'completed' && IMAGE_RE.test(c.path) && kind !== 'delete') emit({ t: 'output', path: c.path })
        }
        return
      case 'webSearch':
        return emit({ t: 'activity', id: item.id, type: 'search', target: String(item.query ?? ''), status: done ? 'done' : 'running', detail: { tool: 'web_search', input: capJson(item.query ?? item) } })
      case 'mcpToolCall':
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
            output: item.result != null || item.error ? capText(item.error ? item.error.message ?? item.error : item.result) : undefined
          }
        })
      default:
        if (done || phase === 'started') emit({ t: 'other_event', kind: `item.${phase}:${item?.type ?? '?'}`, payload: capText(item, 2000) })
    }
  }

  plan(params: Fields): void {
    const steps: Fields[] = Array.isArray(params.plan) ? params.plan : []
    this.emit({
      t: 'activity',
      id: `plan:${params.turnId ?? ''}`,
      type: 'tool',
      target: t('main.updateTodos'),
      status: 'done',
      detail: { tool: 'todo_list', output: capText(steps.map((s) => `${s.status === 'completed' ? '☑' : '☐'} ${s.step}`).join('\n')) }
    })
  }
}

export function runCodexAppServer(spec: RunSpec, emit: Emit, onLog: Log): RunHandle {
  const cfg = spec.cfg
  const startedAt = Date.now()
  let stopped = false
  let forceStop = false
  let rateLimited = false
  let server: CodexAppServer | undefined
  let threadId: string | null = spec.resume
  let turnId: string | null = null
  let interruptTimer: NodeJS.Timeout | undefined
  let model = resolveRunModel(cfg, null, spec.model)
  let wakeStop: (() => void) | undefined
  /** Owner of this turn's approval cards; `settled` once the turn is over (late requests are declined). */
  const approvalTurn = Symbol('codex turn')
  const inputCards = new Map<string | number, string>()
  let settled = false
  let log: Log = (text) => onLog(sanitize(text, cfg.configDir))

  const wrapped: Emit = (e) => {
    if (e.t === 'rate_limited') rateLimited = true
    emit(e)
  }
  const result = (ok: boolean, error: string | null = null): RunResult => {
    if (error && !stopped && !rateLimited) emitLimitError(wrapped, error)
    if (error && cfg.apiKey && isInvalidKeyError(error)) error = `${error}\n${t('apikey.checkKey')}`
    return { ok: ok && !stopped, stopped, text: '', sessionId: threadId, model, error: stopped ? null : error, rateLimited }
  }

  const interrupt = (): void => {
    if (!server || !threadId || !turnId || interruptTimer) return
    const target = server
    target.rpc.request('turn/interrupt', { threadId, turnId }, INTERRUPT_GRACE_MS).catch((e) => log(`[app-server interrupt] ${String(e)}\n`))
    interruptTimer = setTimeout(() => {
      log('[app-server] stop not acknowledged; restarting the process\n')
      codexAppServerPool.retire(cfg.id, target)
      wakeStop?.()
    }, INTERRUPT_GRACE_MS)
  }

  async function run(): Promise<RunResult> {
    log(`\n── ${cfg.name} · ${spec.model ?? t('wb.defaultModel')} · cwd ${spec.cwd}\n`)
    if (stopped) return result(false)
    let lease
    try {
      lease = await codexAppServerPool.acquire(cfg, onLog)
    } catch (e) {
      if (stopped) return result(false)
      throw e instanceof CodexAppServerStartupError ? e : new CodexAppServerStartupError(String(e))
    }
    const srv = lease.server
    server = srv
    log = (text) => onLog(sanitize(text, srv.codexHome))
    const events = new CodexTurnEvents(wrapped)
    const fallbackModel = resolveCodexFallbackModel({ model: cleanModelName(spec.model) ?? cleanModelName(cfg.defaultModel), codexHome: srv.codexHome })
    model = fallbackModel
    let unwatch: (() => void) | undefined
    let turnTotals: Totals | null = null
    let requests = 0
    let lastRequestEnd = startedAt
    let context = null as { context: number; window?: number } | null
    let turnError: string | null = null
    let resolveTurn!: (turn: Fields | null) => void
    const turnDone = new Promise<Fields | null>((resolve) => { resolveTurn = resolve })
    wakeStop = () => resolveTurn(null)
    if (forceStop) codexAppServerPool.retire(cfg.id, srv)

    const onNotification = (method: string, params: Fields): void => {
      if (params.turnId && turnId && params.turnId !== turnId) return
      switch (method) {
        case 'item/agentMessage/delta':
          return events.textDelta(String(params.itemId), String(params.delta ?? ''))
        case 'item/reasoning/summaryTextDelta':
          return events.thinkingDelta(String(params.itemId), Number(params.summaryIndex) || 0, String(params.delta ?? ''))
        case 'item/started':
          return events.item('started', params.item)
        case 'item/completed':
          return events.item('completed', params.item)
        case 'turn/plan/updated':
          return events.plan(params)
        case 'thread/tokenUsage/updated': {
          const usage = params.tokenUsage as Fields | undefined
          if (!usage?.last) return
          const last = totals(usage.last)
          turnTotals = turnTotals ? addTotals(turnTotals, last) : last
          const ctx = last.input_tokens + last.output_tokens
          const window = Number(usage.modelContextWindow) || undefined
          if (ctx > 0) context = { context: ctx, window }
          const endedAt = Date.now()
          requests++
          const reqUsage = codexTurnUsage(last, null)
          if (ctx > 0) {
            reqUsage.context = ctx
            if (window) reqUsage.contextWindow = window
          }
          wrapped({ t: 'request_usage', model, usage: reqUsage, startedAt: lastRequestEnd, endedAt, firstTokenAt: null, streaming: true, turnIndex: requests, rawUsage: usage.last })
          lastRequestEnd = endedAt
          return
        }
        case 'error': {
          const error = params.error as Fields | undefined
          const message = String(error?.message ?? 'error')
          const info = errorInfoName(error?.codexErrorInfo)
          emitLimitError(wrapped, message, params, info && LIMIT_INFOS.has(info) ? '429' : info)
          if (params.willRetry) wrapped({ t: 'notice', message })
          else turnError = message
          return
        }
        case 'turn/started':
          lastRequestEnd = Date.now()
          return
        case 'turn/completed':
          return resolveTurn((params.turn as Fields | undefined) ?? null)
        case 'serverRequest/resolved': {
          const card = inputCards.get(params.requestId)
          if (card) cancelApproval(card)
          return
        }
        case 'thread/started':
        case 'thread/status/changed':
        case 'hook/started':
        case 'hook/completed':
        case 'turn/diff/updated':
        case 'item/commandExecution/outputDelta':
        case 'item/fileChange/outputDelta':
        case 'item/fileChange/patchUpdated':
        case 'item/reasoning/summaryPartAdded':
        case 'item/reasoning/textDelta':
        case 'thread/closed':
          return
        default:
          wrapped({ t: 'other_event', kind: method, payload: capText(params, 2000) })
      }
    }
    const onRequest = async (method: string, params: Fields, id?: string | number | null): Promise<unknown> => {
      if (method === USER_INPUT_METHOD) {
        const questions = codexQuestions(params)
        if (!questions || stopped || settled || spec.readOnly || (turnId && params.turnId !== turnId)) return { answers: {} }
        const pending = askInteraction(spec, wrapped, srv, approvalTurn, {
          kind: 'question', title: t('permission.question'),
          activityId: typeof params.itemId === 'string' ? params.itemId : undefined,
          questions: questions.map(({ question }) => question)
        })
        if (id != null) inputCards.set(id, pending.requestId)
        try {
          const answer = await pending.answer
          return codexQuestionReply(questions, stopped || settled ? null : answer)
        } finally {
          if (id != null) inputCards.delete(id)
        }
      }
      const prompt = codexApprovalPrompt(method, params)
      if (prompt && !spec.readOnly && !stopped && !settled) {
        log(`[app-server] asking the user: ${method}\n`)
        const choice = await askApproval(spec, wrapped, srv, approvalTurn, prompt).answer
        log(`[app-server] ${method} → ${choice ?? 'cancelled'}\n`)
        return codexApprovalReply(choice)
      }
      log(`[app-server] declined ${method}\n`)
      if (method.includes('requestApproval') || method.endsWith('Approval')) {
        wrapped({ t: 'notice', message: t('main.codexApprovalDeclined', { what: String(params.command ?? params.reason ?? method) }) })
      }
      return declineRequest(method)
    }

    // The loaded-thread record this turn holds (busy) and whether to keep it loaded afterwards.
    let held: LoadedThread | undefined
    let keepLoaded = false
    try {
      // ---- open the thread (startup phase: any failure falls back to exec) ----
      const base = codexThreadParams(spec, srv.codexHome)
      const signature = JSON.stringify(base)
      let opened: Fields
      let reused = false
      try {
        if (spec.resume) {
          const cached = srv.loaded.get(spec.resume)
          if (cached?.busy) throw new CodexAppServerStartupError('thread is already running on app-server')
          // Claim the id before any await so a concurrent turn on the same thread falls back instead.
          held = { signature, model: null, reasoningEffort: null, watch: [], stamp: null, busy: true, usedAt: Date.now() }
          srv.loaded.set(spec.resume, held)
          if (cached && cached.signature === signature && cached.stamp !== null && cached.stamp === await fileStamp(cached.watch)) {
            held = Object.assign(cached, { busy: true, stamp: null })
            srv.loaded.set(spec.resume, held)
            reused = true
          } else if (cached) {
            await srv.unload(spec.resume)
            if (!srv.isAlive) throw new CodexAppServerStartupError('app-server could not unload the thread')
            srv.loaded.set(spec.resume, held)
          }
        }
        if (reused) {
          opened = { thread: { id: spec.resume }, model: held!.model, reasoningEffort: held!.reasoningEffort }
        } else {
          opened = spec.resume
            ? await srv.rpc.request<Fields>('thread/resume', { threadId: spec.resume, excludeTurns: true, ...base }, SETUP_TIMEOUT_MS)
            : await srv.rpc.request<Fields>('thread/start', base, SETUP_TIMEOUT_MS)
        }
      } catch (e) {
        if (held && srv.loaded.get(spec.resume!) === held) {
          srv.loaded.delete(spec.resume!)
          held = undefined
        }
        if (stopped) return result(false)
        throw e instanceof CodexAppServerStartupError ? e : new CodexAppServerStartupError(e instanceof Error ? e.message : String(e))
      }
      const id = opened?.thread?.id
      if (typeof id !== 'string' || !id) throw new CodexAppServerStartupError('app-server returned no thread id')
      threadId = id
      if (spec.resume && spec.resume !== id && held && srv.loaded.get(spec.resume) === held) srv.loaded.delete(spec.resume)
      if (!reused) {
        const watch = [
          ...(typeof opened.thread?.path === 'string' ? [opened.thread.path] : []),
          join(srv.codexHome, 'config.toml'),
          join(spec.cwd, 'AGENTS.md'),
          ...(Array.isArray(opened.instructionSources) ? opened.instructionSources.filter((p: unknown): p is string => typeof p === 'string') : [])
        ]
        held = { signature, model: opened.model, reasoningEffort: opened.reasoningEffort, watch: [...new Set(watch)], stamp: null, busy: true, usedAt: Date.now() }
        srv.loaded.set(id, held)
        const mismatch = policyMismatch(base, opened)
        if (mismatch) throw new CodexAppServerStartupError(`app-server opened the thread with ${mismatch}`)
      }
      log(`[app-server] thread ${reused ? 'reused (still loaded)' : spec.resume ? 'resumed' : 'started'}\n`)
      unwatch = srv.watch(id, { notification: onNotification, request: onRequest })
      const effort = splitSpec(spec.model).effort ?? cleanModelName(opened.reasoningEffort) ?? splitSpec(fallbackModel, 'codex').effort
      model = joinSpec(cleanModelName(opened.model) ?? splitSpec(fallbackModel, 'codex').model, effort) ?? fallbackModel
      if (stopped) return result(false)

      let started: Fields
      try {
        started = await srv.rpc.request<Fields>('turn/start', { threadId: id, input: codexTurnInput(spec), summary: 'detailed', ...(effort ? { effort } : {}) }, SETUP_TIMEOUT_MS)
      } catch (e) {
        if (stopped) return result(false)
        throw new CodexAppServerStartupError(e instanceof Error ? e.message : String(e))
      }
      // ---- the turn is running: from here on errors end the turn instead of falling back ----
      wrapped({ t: 'session', id, model })
      turnId = typeof started?.turn?.id === 'string' ? started.turn.id : null
      if (stopped) {
        if (turnId) interrupt()
        else return result(false)
      }

      const turn = await Promise.race([turnDone, srv.exited.then((reason) => { throw new Error(reason) })])
      if (turnTotals) wrapped({ t: 'usage', usage: codexTurnUsage(turnTotals, null) })
      if (context) wrapped({ t: 'usage', usage: { context: context.context, contextWindow: context.window } })
      if (!turn) return result(false)
      const status = String(turn.status ?? '')
      const error = (turn.error as Fields | null)?.message ?? turnError
      keepLoaded = (status === 'completed' || status === 'interrupted') && !forceStop
      if (status === 'completed') return result(true)
      if (status === 'interrupted') return result(false, stopped ? null : error ?? 'turn interrupted')
      return result(false, error ? String(error) : 'turn failed')
    } catch (e) {
      if (e instanceof CodexAppServerStartupError) throw e
      if (stopped) return result(false)
      const message = sanitize(e instanceof Error ? e.message : String(e), srv.codexHome)
      if (RATE_LIMIT_RE.test(message)) emitLimitError(wrapped, message)
      return result(false, message)
    } finally {
      settled = true
      cancelTurnApprovals(approvalTurn)
      clearTimeout(interruptTimer)
      unwatch?.()
      // Keep a cleanly finished thread loaded for the next turn; unload anything else (awaited, so
      // a following turn can never resume it under this turn's settings).
      const loadedId = threadId
      if (held && loadedId && srv.loaded.get(loadedId) === held) {
        if (keepLoaded && srv.isAlive) {
          held.stamp = await fileStamp(held.watch).catch(() => null)
          held.usedAt = Date.now()
          held.busy = false
          srv.trimIdle()
        } else {
          await srv.unload(loadedId)
        }
      }
      lease.release()
      if (threadId) await copyCodexGeneratedImages(srv.codexHome, threadId, spec.outDir, startedAt, wrapped).catch(() => {})
    }
  }

  const canSteer = (): boolean => !!server?.isAlive && !!threadId && !!turnId && !stopped && !settled
  const steer = async (text: string): Promise<boolean> => {
    if (!canSteer() || !text.trim()) return false
    try {
      await server!.rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] }, STEER_TIMEOUT_MS)
      log('[app-server] steered the running turn\n')
      return true
    } catch (e) {
      log(`[app-server steer] ${String(e)}\n`)
      return false
    }
  }

  const done = run()
  return {
    done,
    canSteer,
    steer,
    kill: (force = false) => {
      stopped = true
      cancelTurnApprovals(approvalTurn)
      if (force) {
        forceStop = true
        if (server) codexAppServerPool.retire(cfg.id, server)
        wakeStop?.()
        return
      }
      interrupt()
    }
  }
}
