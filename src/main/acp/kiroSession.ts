import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { cleanModelName, effortRank, joinSpec, splitSpec } from '@shared/modelSpec'
import { readRateLimitResetAt } from '@shared/rateLimit'
import type { AgentEvent, AutoApprove, ModelOption, ProfileId, Usage } from '@shared/types'
import { RATE_LIMIT_RE, type RunHandle, type RunResult, type RunSpec } from '../agentRunner'
import { t } from '../i18n'
import { kiroRedactor, kiroSecretStream, redactKiroPayload } from '../kiro'
import { buildSpawnSpec } from '../profiles'
import { estimateTextTokens } from '../usageDelta'
import { resolveRunModel, updateKiroCachedModels } from '../models'
import { ACP_SETUP_TIMEOUT } from './acpProcess'
import { insideProject, optionValues, permissionDetail, permissionOptions, promptBlocks, toolPaths, turnEvents } from './agySession'
import { JsonRpcError } from './jsonrpc'
import { kiroAcpPool, type AcpConnection, type AcpFields } from './pool'
import { cancelledPermission, permissions, PERMISSION_TIMEOUT, type PermissionReply } from './permissions'
import { sanitize } from './stderr'

type Emit = (event: AgentEvent) => void
const config = (options: AcpFields[], id: 'model' | 'effortLevel') =>
  options.find((option) => option?.id === id || option?.category === (id === 'model' ? 'model' : 'thought_level'))

export function kiroModelCatalog(options: AcpFields[], redact?: (value: string) => string): { models: ModelOption[]; defaultModel?: string } {
  if (redact) options = redactKiroPayload(options, redact)
  const model = config(options, 'model')
  const effort = config(options, 'effortLevel')
  const efforts = [...new Set(optionValues(effort))].sort((a, b) => effortRank(a) - effortRank(b))
  const defaultEffort = cleanModelName(effort?.currentValue) ?? undefined
  const choices: AcpFields[] = Array.isArray(model?.options)
    ? model.options.flatMap((item) => Array.isArray(item?.options) ? item.options : [item])
    : []
  const models = new Map<string, ModelOption>()
  for (const choice of choices) {
    const id = cleanModelName(choice?.value)
    if (id && !models.has(id)) models.set(id, {
      id, label: cleanModelName(choice.name) ?? id, group: 'main',
      ...(efforts.length && { efforts, defaultEffort })
    })
  }
  return { models: [...models.values()], defaultModel: joinSpec(cleanModelName(model?.currentValue), defaultEffort ?? null) ?? undefined }
}

export async function configureKiroSession(conn: AcpConnection, id: string, model: string | null, effort: string | null): Promise<void> {
  const session = conn.session(id)
  for (const [configId, value] of [['model', model], ['effortLevel', effort]] as const) {
    if (!value) continue
    const option = config(session.options, configId)
    if (option?.currentValue === value) continue
    if (configId === 'effortLevel' && !option) continue
    const revision = session.revision
    try {
      const updated = await conn.process.rpc.request<AcpFields>('session/set_config_option',
        { sessionId: id, configId: option?.id ?? configId, value }, ACP_SETUP_TIMEOUT)
      if (Array.isArray(updated?.configOptions) && session.revision === revision) session.options = updated.configOptions
    } catch (error) {
      // Old builds can advertise a model catalog without the standard configuration method.
      if (!(error instanceof JsonRpcError) || error.code !== -32601) throw error
      if (value !== 'auto') throw new KiroAcpStartupError(error.message)
    }
  }
}

const number = (...values: unknown[]): number | undefined =>
  values.find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)

function normalizeUsage(raw: AcpFields): Usage {
  return {
    input: number(raw.uncachedInputTokens, raw.inputTokens, raw.input),
    output: number(raw.outputTokens, raw.output),
    cacheRead: number(raw.cacheReadInputTokens, raw.cachedReadTokens, raw.cacheReadTokens, raw.cachedTokens),
    cacheWrite: number(raw.cacheWriteInputTokens, raw.cacheWriteTokens),
    reasoning: number(raw.thoughtTokens, raw.reasoningTokens)
  }
}

export function kiroTurnEvents(emit: Emit, key?: string) {
  const redact = kiroRedactor(key)
  const message = kiroSecretStream(key, redact)
  const thought = kiroSecretStream(key, redact)
  const events = turnEvents(emit, 'kiro')
  let output = ''
  let context: Pick<Usage, 'context' | 'contextWindow'> = {}
  let usage: Usage = {}
  let usageModel: string | null = null
  return {
    tool: events.tool,
    firstTokenAt: events.firstTokenAt,
    model: () => usageModel,
    update(update: AcpFields): void {
      const meta = update._meta?.kiro
      if (meta?.replay === true || update.sessionUpdate === 'user_message_chunk') return
      if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content?.type === 'text') {
        if (typeof update.content.text !== 'string') return
        const stream = update.sessionUpdate === 'agent_message_chunk' ? message : thought
        const visible = stream.push(update.content.text)
        if (update.sessionUpdate === 'agent_message_chunk') output += visible
        events.update({ ...redactKiroPayload(update, redact), content: { type: 'text', text: visible } })
        return
      }
      if (update.sessionUpdate === 'usage_update') {
        context = { context: number(update.used), contextWindow: number(update.size) }
        usage = { ...usage, ...Object.fromEntries(Object.entries(normalizeUsage(update.usage ?? update)).filter(([, value]) => value !== undefined)) }
        emit({ t: 'usage', usage: { ...usage, ...context } })
      }
      if (meta?.kind === 'turn_completion' && Array.isArray(meta.promptTurnSummaries)) {
        const summaries = meta.promptTurnSummaries.filter((item: unknown): item is AcpFields => !!item && typeof item === 'object')
        const totals: Usage = {}
        for (const summary of summaries) {
          const name = cleanModelName(summary.modelId ?? summary.model)
          usageModel = (name && redact(name)) ?? usageModel
          const counts = normalizeUsage(summary.tokenUsage ?? summary.usage ?? summary)
          for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) {
            if (counts[key] !== undefined) totals[key] = (totals[key] ?? 0) + counts[key]
          }
        }
        usage = { ...usage, ...totals }
      }
      events.update(redactKiroPayload(update, redact))
    },
    finish(response: AcpFields, prompt: string): Usage {
      const messageTail = message.flush()
      if (messageTail) {
        output += messageTail
        events.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: messageTail } })
      }
      const thoughtTail = thought.flush()
      if (thoughtTail) events.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thoughtTail } })
      const reported = normalizeUsage(response.tokenUsage ?? response.usage ?? response)
      const input = reported.input ?? usage.input
      const generated = reported.output ?? usage.output
      return {
        ...context,
        input: input ?? (output ? estimateTextTokens(prompt) : undefined),
        output: generated ?? (output ? estimateTextTokens(output) : undefined),
        cacheRead: reported.cacheRead ?? usage.cacheRead,
        cacheWrite: reported.cacheWrite ?? usage.cacheWrite,
        reasoning: reported.reasoning ?? usage.reasoning,
        ...(input === undefined && output && { estimated: true })
      }
    }
  }
}

export function kiroAutoApprove(request: AcpFields, level: AutoApprove, cwd: string, readOnly = false): boolean {
  const tool = request.toolCall
  if (readOnly) {
    if (tool?.kind !== 'read' && tool?.kind !== 'search') return false
    const consent = request._meta?.kiro?.consent
    const paths = toolPaths(tool)
    if (typeof consent?.resource === 'string' && consent.resource) paths.push(consent.resource)
    return !paths.length || insideProject(paths, cwd)
  }
  if (level === 'full') return true
  if (level !== 'edits' || !['read', 'edit'].includes(tool?.kind)) return false
  const consent = request._meta?.kiro?.consent
  const paths = toolPaths(tool)
  if (typeof consent?.resource === 'string' && consent.resource) paths.push(consent.resource)
  return insideProject(paths, cwd)
}

const sessionParams = (cwd: string) => ({ cwd, mcpServers: [] })
type SessionPage = { sessions?: AcpFields[]; nextCursor?: string }

export async function listKiroAcpSessions(id: ProfileId, cwd: string, cursor?: string): Promise<SessionPage> {
  const { connection, release } = await kiroAcpPool.acquire(id, () => {})
  try {
    if (!connection.process.initializeResult.agentCapabilities?.sessionCapabilities?.list) return { sessions: [] }
    return await connection.process.rpc.request<SessionPage>('session/list',
      { cwd, ...(cursor && { cursor }) }, ACP_SETUP_TIMEOUT)
  } finally {
    release()
  }
}

export async function probeKiroAcpOptions(id: ProfileId, cwd: string): Promise<AcpFields[]> {
  const { connection, release } = await kiroAcpPool.acquire(id, () => {})
  try {
    const response = await connection.process.rpc.request<AcpFields>('session/new', sessionParams(cwd), ACP_SETUP_TIMEOUT)
    return responseOptions(connection, response?.sessionId, response, 0)
  } finally {
    release()
  }
}

function responseOptions(conn: AcpConnection, id: string, result: AcpFields, revision: number): AcpFields[] {
  if (typeof id !== 'string' || !id) return []
  const session = conn.session(id)
  if (Array.isArray(result?.configOptions) && session.revision === revision) session.options = result.configOptions
  return session.options
}

export class KiroAcpStartupError extends Error {}

export function runKiroAcp(spec: RunSpec, emit: Emit, onLog: (text: string) => void): RunHandle {
  let stopped = false
  let finished = false
  let prompting = false
  let conn: AcpConnection | undefined
  let sessionId = spec.resume
  let model = resolveRunModel(spec.cfg, null, spec.model)
  let cancelTimer: NodeJS.Timeout | undefined
  let turn: symbol | undefined
  let stop!: (result: RunResult) => void
  const stopSignal = new Promise<RunResult>((resolve) => { stop = resolve })
  const result = (ok: boolean, error: string | null = null, rateLimited = false): RunResult =>
    ({ ok: ok && !stopped, stopped, text: '', sessionId, model, error: stopped ? null : error, rateLimited })
  let key: string | undefined
  let redact = kiroRedactor()
  const safe = (error: unknown) => redact(sanitize(error instanceof Error ? error.message : String(error), spec.cfg.configDir))

  async function run(): Promise<RunResult> {
    if (stopped) return result(false)
    let lease
    try {
      key = buildSpawnSpec(spec.cfg.id, 'run', undefined, false).env.KIRO_API_KEY
      redact = kiroRedactor(key)
      lease = await kiroAcpPool.acquire(spec.cfg.id, (text) => onLog(redact(text)))
    } catch (error) {
      if (stopped) return result(false)
      throw new KiroAcpStartupError(safe(error))
    }
    const connection = conn = lease.connection
    const { rpc, initializeResult } = connection.process
    const cap = initializeResult.agentCapabilities

    async function prompt(id: string, resumed: boolean): Promise<RunResult> {
      if (stopped) return result(false)
      const state = connection.session(id)
      sessionId = id
      const resolved = splitSpec(spec.model || spec.cfg.defaultModel, 'kiro')
      const events = kiroTurnEvents(emit, key)
      const currentTurn = turn = Symbol('kiro turn')
      const cacheOptions = () => {
        if (!stopped && kiroAcpPool.owns(spec.cfg.id, connection)) updateKiroCachedModels(spec.cfg.id, redactKiroPayload(state.options, redact))
      }
      const unwatch = connection.watch(id, {
        update: (update) => {
          if (update.sessionUpdate === 'config_option_update') cacheOptions()
          if (prompting && !stopped) events.update(update)
        },
        permission: (request): PermissionReply | Promise<PermissionReply> => {
          if (stopped || !prompting) return cancelledPermission()
          const suppliedId = request.toolCall?.toolCallId
          const toolId = typeof suppliedId === 'string' ? redact(suppliedId) : undefined
          const tool = { ...(toolId ? events.tool(toolId) : undefined), ...request.toolCall }
          const consent = request._meta?.kiro?.consent
          const workspaceRoot = consent?.workspaceRoot
          const resource = consent?.resource
          const persistent = consent?.persistableConsent === true && typeof workspaceRoot === 'string' && isAbsolute(workspaceRoot) &&
            resolve(workspaceRoot) === resolve(spec.cwd) && typeof resource === 'string' && resource.length > 0 &&
            !/[?*\[\]]/.test(resource) && redact(resource) === resource
          const options = permissionOptions(request, false).filter((option) => redact(option.id) === option.id &&
            (!option.role.endsWith('_always') || consent === undefined || persistent))
            .map((option) => redactKiroPayload(option, redact))
          if (spec.readOnly) {
            if (kiroAutoApprove({ ...request, toolCall: tool }, spec.cfg.autoApprove, spec.cwd, true)) {
              const allow = options.find((option) => option.role === 'allow_once')
              if (allow) return { outcome: { outcome: 'selected', optionId: allow.id } }
            }
            const reject = options.find((option) => option.role === 'reject_once')
            return reject && !stopped ? { outcome: { outcome: 'selected', optionId: reject.id } } : cancelledPermission()
          }
          if (kiroAutoApprove({ ...request, toolCall: tool }, spec.cfg.autoApprove, spec.cwd)) {
            const allow = options.find((option) => option.role === 'allow_once')
            if (allow) return { outcome: { outcome: 'selected', optionId: allow.id } }
          }
          if (!options.length) return cancelledPermission()
          if (toolId && !events.tool(toolId)) events.update({ ...redactKiroPayload(tool, redact), sessionUpdate: 'tool_call', status: 'pending' })
          const event = {
            t: 'permission' as const, requestId: randomUUID(), kind: 'approval' as const,
            activityId: toolId ? `kiro:${toolId}` : undefined,
            title: typeof tool.title === 'string' ? redact(tool.title).slice(0, 4096) : t('permission.tool'),
            detail: permissionDetail(redactKiroPayload(tool, redact)),
            options,
            expiresAt: Date.now() + PERMISSION_TIMEOUT
          }
          return new Promise<PermissionReply>((resolve) => {
            permissions.register({ ref: spec.ref, connection, turn: currentTurn, event, resolve, emit })
            emit(event)
          }).then((reply) => {
            if (!persistent || reply.outcome.outcome !== 'selected') return reply
            const selected = reply.outcome.optionId
            if (!options.some((option) => option.id === selected && option.role.endsWith('_always'))) return reply
            return { ...reply, _meta: { kiro: { consent: { scope: 'workspace', workspaceRoot, resource } } } }
          })
        }
      })
      try {
        emit({ t: 'session', id: redact(id), model })
        cacheOptions()
        await configureKiroSession(connection, id, resolved.model, resolved.effort)
        cacheOptions()
        if (stopped) return result(false)
        model = kiroModelCatalog(state.options, redact).defaultModel ?? model
        emit({ t: 'session', id: redact(id), model })
        const turnSpec = !resumed && spec.resume && spec.freshPrompt ? { ...spec, prompt: spec.freshPrompt(false), system: spec.freshSystem ?? spec.system } : spec
        const blocks = await promptBlocks(turnSpec, false, cap?.promptCapabilities?.image === true, () => stopped)
        if (stopped) return result(false)
        const startedAt = Date.now()
        prompting = true
        const response = await rpc.request<AcpFields>('session/prompt', { sessionId: id, prompt: blocks })
        const usage = events.finish(response ?? {}, blocks[0]?.type === 'text' ? blocks[0].text : turnSpec.prompt)
        if (Object.values(usage).some((value) => value !== undefined)) emit({ t: 'usage', usage })
        model = events.model() ?? model
        if (stopped || response?.stopReason === 'cancelled') {
          stopped = true
          return result(false)
        }
        if (response?.stopReason !== 'end_turn') return result(false, t('main.acpStopReason', { reason: safe(response?.stopReason ?? '?') }))
        emit({ t: 'request_usage', model, usage, startedAt, firstTokenAt: events.firstTokenAt(), endedAt: Date.now(), streaming: true, rawUsage: usage })
        return result(true)
      } finally {
        prompting = false
        unwatch()
        permissions.cancelAll((request) => request.turn === currentTurn)
        clearTimeout(cancelTimer)
      }
    }

    async function create(): Promise<RunResult> {
      if (stopped) return result(false)
      let response: AcpFields
      try {
        response = await rpc.request<AcpFields>('session/new', sessionParams(spec.cwd), ACP_SETUP_TIMEOUT)
        if (typeof response?.sessionId !== 'string' || !response.sessionId || response.sessionId === spec.resume || redact(response.sessionId) !== response.sessionId) throw new Error('Kiro ACP returned no session ID')
      } catch (error) {
        if (stopped) return result(false)
        throw new KiroAcpStartupError(safe(error))
      }
      const id = response.sessionId as string
      responseOptions(connection, id, response, 0)
      const sessionState = connection.session(id)
      sessionState.active = true
      sessionState.cwd = spec.cwd
      return connection.inOrder(id, () => prompt(id, false))
    }

    try {
      const id = spec.resume
      if (!id) return await create()
      return await connection.inOrder(id, async () => {
        if (stopped) return result(false)
        const state = connection.session(id)
        if (state.active && state.cwd && state.cwd !== spec.cwd) {
          state.active = false
        }
        if (!state.active) {
          if (!cap?.loadSession) return create()
          const revision = state.revision
          try {
            const response = await rpc.request<AcpFields>('session/load', { ...sessionParams(spec.cwd), sessionId: id }, ACP_SETUP_TIMEOUT)
            if (response?.sessionId && response.sessionId !== id) throw new Error('Kiro ACP loaded a different session ID')
            responseOptions(connection, id, response, revision)
            state.active = true
            state.cwd = spec.cwd
          } catch (error) {
            if (stopped) return result(false)
            onLog(`[Kiro ACP load] ${safe(error)}\n`)
            emit({ t: 'notice', message: t('main.acpResumeFailed') })
            return create()
          }
        }
        return prompt(id, true)
      })
    } catch (error) {
      if (stopped) return result(false)
      if (error instanceof KiroAcpStartupError) throw new KiroAcpStartupError(safe(error))
      const message = safe(error)
      const limited = RATE_LIMIT_RE.test(message)
      if (limited) emit({ t: 'rate_limited', resetAt: readRateLimitResetAt(null, message), reason: 'rate_limited' })
      return result(false, message, limited)
    } finally {
      lease.release()
    }
  }

  const done = Promise.race([Promise.resolve().then(run), stopSignal]).finally(() => { finished = true })
  return { done, kill(force = false) {
    if (stopped || finished) return
    stopped = true
    if (turn) permissions.cancelAll((request) => request.turn === turn)
    if (force && conn) kiroAcpPool.retire(spec.cfg.id, conn, true)
    if (!prompting || !conn || !sessionId || force) {
      stop(result(false))
      return
    }
    const connection = conn
    const id = sessionId
    queueMicrotask(() => {
      if (!prompting) return
      try { connection.process.rpc.notify('session/cancel', { sessionId: id }) } catch { /* The process is closing. */ }
    })
    cancelTimer = setTimeout(() => {
      kiroAcpPool.retire(spec.cfg.id, connection, true)
      stop(result(false))
    }, 15_000).unref()
  } }
}
