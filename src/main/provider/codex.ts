import { readFileSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Usage } from '@shared/types'
import { cleanModelName, joinSpec, splitSpec } from '@shared/modelSpec'
import { expandHome } from '../profiles'
import { codexDefaultModel, readCodexConfig, resolveEffectiveDefaultModel, resolveRunModel } from '../models'
import { t } from '../i18n'
import { threadHistoryArgs } from '../threadHistoryConfig'
import { codexRuntimeLaunch } from '../capabilities/runtime'
import { codexTotalsBeforeAsync, codexTurnUsage, type CodexTotals } from '../usageDelta'
import { capJson, capText, emitLimitError, full, IMAGE_RE, MAX_IN, other, unwrapShell } from './stream'
import type { Emit, RunSpec, StreamAdapter } from './types'
import type { PrintDriver } from './printRuntime'
import { codexCompactLimit, codexProjectDocMaxBytes, codexTopKeys } from '../compactGuard'
import { readSettings } from '../appSettings'

/** Codex: `codex exec --json` (item-level events; no token deltas). */

/**
 * Sandbox and approval policy for a turn; null leaves the user's own config.toml choice in place
 * (only with autoApprove "cli"). Shared by `codex exec` and the app-server runtime.
 */
/**
 * Sandbox and approval policy of a Codex turn. `interactive` (app-server, approvals answered in the
 * chat): the sandboxed agent may ask to go beyond the sandbox (`on-request`) instead of the
 * request failing (`never`, the only option for `codex exec`, which cannot ask anyone).
 */
export function codexRunPolicy(s: RunSpec, codexHome: string, interactive = false): { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access' | null; approval: 'never' | 'on-request' | null } {
  if (s.readOnly) return { sandbox: 'read-only', approval: 'never' }
  if (s.cfg.autoApprove === 'full') return { sandbox: 'danger-full-access', approval: 'never' }
  const own = s.cfg.autoApprove === 'cli' ? codexTopKeys(codexHome) : new Set<string>()
  return { sandbox: own.has('sandbox_mode') ? null : 'workspace-write', approval: own.has('approval_policy') ? null : interactive ? 'on-request' : 'never' }
}

/** Built-in image generation lands in $CODEX_HOME/generated_images/<thread>/: copy this turn's files into the project. */
export async function copyCodexGeneratedImages(codexHome: string, session: string, outDir: string, startedAt: number, emit: Emit): Promise<void> {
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
      await mkdir(outDir, { recursive: true })
      const dst = join(outDir, basename(f))
      await copyFile(src, dst)
      emit({ t: 'activity', type: 'write', target: dst, status: 'done', detail: { tool: 'image_generation' } })
      emit({ t: 'output', path: dst })
    } catch {
      /* ignore unreadable */
    }
  }
}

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

/**
 * `env` is the Codex process environment; MCP secrets are added to it instead of the command line.
 * Without it (tests) the secrets land in a throwaway object.
 */
export function codexAdapter(s: RunSpec, codexHome: string, startedAt: number, env: NodeJS.ProcessEnv = {}): StreamAdapter {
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
  // `exec resume` reports the session's running totals: remember where this turn starts
  let resumedRollout: string | null = null
  let totalsBefore: CodexTotals | null = null
  let rolloutStart = 0
  let reported = false
  let turnStartAt = startedAt
  let turnIndex = 0
  const pendingReqs: { usage: Usage; startedAt: number; endedAt: number; turnIndex: number; rawUsage: unknown }[] = []
  const { sandbox, approval } = codexRunPolicy(s, codexHome)
  const policy = [
    ...(sandbox ? ['-c', `sandbox_mode="${sandbox}"`] : []),
    ...(approval ? ['-c', `approval_policy="${approval}"`] : [])
  ]
  const spec = splitSpec(s.model)
  const topKeys = codexTopKeys(codexHome)
  const guardEnabled = readSettings().compactGuard !== false
  const compactLimit = codexCompactLimit(topKeys, guardEnabled)
  const projectDocMax = codexProjectDocMaxBytes(topKeys, guardEnabled)
  let mcpArgs: string[]
  if (s.capabilities) {
    const launch = codexRuntimeLaunch(s.capabilities, s.threadHistory, env)
    Object.assign(env, launch.env)
    mcpArgs = launch.args
  } else mcpArgs = threadHistoryArgs('codex', s.threadHistory)
  const common = [
    '--json',
    '--skip-git-repo-check',
    ...policy,
    ...mcpArgs,
    ...(spec.model ? ['-m', spec.model] : []),
    ...(spec.effort ? ['-c', `model_reasoning_effort="${spec.effort}"`] : []),
    ...(compactLimit ? ['-c', `model_auto_compact_token_limit=${compactLimit}`] : []),
    ...(projectDocMax ? ['-c', `project_doc_max_bytes=${projectDocMax}`] : []),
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
      await copyCodexGeneratedImages(codexHome, session, s.outDir, startedAt, emit)
    }
  }
}

export const codexPrintDriver: PrintDriver = {
  open: (spec, cfg, env, startedAt) => ({ adapter: codexAdapter(spec, env.CODEX_HOME ?? expandHome(cfg.configDir), startedAt, env) })
}
