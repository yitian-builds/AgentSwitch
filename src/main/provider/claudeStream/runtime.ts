import { join } from 'node:path'
import { isInvalidKeyError } from '../../apiKey'
import { t } from '../../i18n'
import { claudeConfigDir, resolveRunModel } from '../../models'
import { buildSpawnSpec, kindBinaryPath } from '../../profiles'
import { claudeAdapter } from '../claude'
import { capText, emitLimitError } from '../stream'
import type { Emit, Log, RunHandle, RunResult, RunSpec } from '../types'
import { askApproval, cancelApproval, cancelTurnApprovals } from '../approval'
import { ASK_IN_REPLY_MESSAGE, READ_ONLY_MESSAGE, claudeApprovalPrompt, claudeApprovalReply, claudeDeny, isClaudeQuestion } from './approval'
import { claudeStreamPool, type ClaudeStreamLease } from './pool'
import { ClaudeStreamStartupError, type Fields } from './process'

export { ClaudeStreamStartupError }

/**
 * One Claude turn on a persistent `claude -p --input-format stream-json` process.
 *
 * The process is the same CLI and flags as the print runtime (so the same stream parser applies),
 * plus stream-json input and stdio permission prompts. A session's process stays warm after a
 * clean turn; the next turn of that session reuses it when the flags (cwd, permission mode, model,
 * system prompt, history MCP), account settings and watched files are unchanged.
 *
 * Anything that fails before the CLI reports `system/init` for the turn is a startup error: the
 * registry then runs the turn on `claude -p` instead.
 */

/** A stop the CLI has not finished by then kills the process. */
const INTERRUPT_GRACE_MS = 5_000

/** Files the CLI reads at startup: a change means the warm process would run on stale context. */
function watchedFiles(cwd: string, configDir: string): string[] {
  return [
    join(cwd, 'CLAUDE.md'),
    join(cwd, 'CLAUDE.local.md'),
    join(cwd, '.claude', 'CLAUDE.md'),
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
    join(cwd, '.mcp.json'),
    join(configDir, 'CLAUDE.md'),
    join(configDir, 'settings.json')
  ]
}

/** Print-mode args → persistent stream-json args (without `--resume`, which the pool adds). */
export function streamArgs(printArgs: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < printArgs.length; i++) {
    if (printArgs[i] === '--resume') { i++; continue }
    out.push(printArgs[i])
    if (printArgs[i] === '-p') out.push('--input-format', 'stream-json')
  }
  out.push('--permission-prompt-tool', 'stdio')
  return out
}

const DENIED_STOPPED = 'The turn was stopped.'

const stoppedResult = (spec: RunSpec): RunResult => ({ ok: false, stopped: true, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false })

export function runClaudeStream(spec: RunSpec, emit: Emit, onLog: Log): RunHandle {
  const cfg = spec.cfg
  let stopped = false
  /** Stop hooks of the running turn (set once its message is sent). */
  const control: { interrupt?: () => void; forceKill?: () => void } = {}

  const done = (async (): Promise<RunResult> => {
    const bin = kindBinaryPath('claude')
    if (!bin) throw new ClaudeStreamStartupError(t('main.cliNotInstalled', { kind: 'claude' }))
    let env: NodeJS.ProcessEnv
    try {
      env = buildSpawnSpec(cfg.id, 'run').env
    } catch (error) {
      throw new ClaudeStreamStartupError(error instanceof Error ? error.message : String(error))
    }
    const configDir = claudeConfigDir(cfg)
    const args = streamArgs(claudeAdapter(spec, Date.now(), { interactive: true }).args)
    const signature = JSON.stringify([spec.cwd, args, cfg.configDir, cfg.extraEnv, !!cfg.apiKey])
    if (stopped) return stoppedResult(spec)
    onLog(`\n── ${cfg.name} · ${spec.model ?? t('wb.defaultModel')} · cwd ${spec.cwd}\n$ ${bin} ${args.map((a) => (a.length > 80 ? JSON.stringify(a.slice(0, 80) + '…') : JSON.stringify(a))).join(' ')}${spec.resume ? ` --resume ${spec.resume}` : ''}\n`)
    const lease: ClaudeStreamLease = await claudeStreamPool.acquire({
      profileId: cfg.id,
      configDir,
      resume: spec.resume,
      signature,
      watch: watchedFiles(spec.cwd, configDir),
      spawn: { bin, args, cwd: spec.cwd, env }
    }, onLog)
    const { proc } = lease
    if (stopped) {
      await lease.release(true)
      return stoppedResult(spec)
    }

    const startedAt = Date.now()
    const adapter = claudeAdapter(spec, startedAt, lease.reused ? { costBefore: proc.totalCost, interactive: true } : { interactive: true })
    await adapter.prepare?.().catch(() => {})

    let rateLimited = false
    const wrapped: Emit = (e) => {
      if (e.t === 'rate_limited') rateLimited = true
      emit(e)
    }

    const turn = Symbol('claude turn')
    /** CLI control request id → open approval card. */
    const cards = new Map<string, string>()
    const outcome = await new Promise<{ error: string | null; initSeen: boolean; healthy: boolean }>((resolve) => {
      let settled = false
      let initSeen = false
      let graceTimer: NodeJS.Timeout | undefined
      const settle = (value: { error: string | null; initSeen: boolean; healthy: boolean }): void => {
        if (settled) return
        settled = true
        clearTimeout(graceTimer)
        proc.setListener(null)
        resolve(value)
      }
      proc.setListener({
        line: (obj) => {
          if (obj.type === 'stdout_text') {
            wrapped({ t: 'other_event', kind: 'stdout', payload: capText(String(obj.text), 4096) })
            return
          }
          if (obj.type === 'system' && obj.subtype === 'init') initSeen = true
          try {
            adapter.onLine(obj, wrapped)
          } catch (error) {
            onLog(`[adapter] ${String(error)}\n`)
            wrapped({ t: 'other_event', kind: 'adapter-error', payload: capText(String(error), 4096) })
          }
          if (obj.type === 'result') settle({ error: null, initSeen: true, healthy: true })
        },
        control: async (request: Fields, requestId: string) => {
          if (request.subtype !== 'can_use_tool') throw new Error(`Unsupported control request: ${String(request.subtype)}`)
          if (stopped || settled) return claudeDeny(request, DENIED_STOPPED)
          if (spec.readOnly) return claudeDeny(request, READ_ONLY_MESSAGE)
          if (isClaudeQuestion(request)) return claudeDeny(request, ASK_IN_REPLY_MESSAGE)
          const pending = askApproval(spec, wrapped, proc, turn, claudeApprovalPrompt(request))
          cards.set(requestId, pending.requestId)
          try {
            return claudeApprovalReply(request, await pending.answer)
          } finally {
            cards.delete(requestId)
          }
        },
        cancel: (requestId) => {
          const card = cards.get(requestId)
          if (card) cancelApproval(card)
        }
      })
      void proc.exited.then((reason) => settle({ error: reason || t('main.exitCode', { code: '?' }), initSeen, healthy: false }))
      control.interrupt = () => {
        control.interrupt = undefined
        cancelTurnApprovals(turn)
        void proc.control('interrupt', {}, INTERRUPT_GRACE_MS).catch(() => proc.terminate(true))
        graceTimer = setTimeout(() => {
          proc.terminate(true)
          settle({ error: null, initSeen, healthy: false })
        }, INTERRUPT_GRACE_MS + 1000)
      }
      control.forceKill = () => {
        cancelTurnApprovals(turn)
        proc.terminate(true)
        settle({ error: null, initSeen, healthy: false })
      }
      if (!proc.send({ type: 'user', message: { role: 'user', content: adapter.stdin ?? '' }, parent_tool_use_id: null, session_id: '' })) {
        settle({ error: proc.exitError || 'claude stdin is closed', initSeen: false, healthy: false })
      }
    })
    control.interrupt = undefined
    control.forceKill = undefined
    cancelTurnApprovals(turn)

    const r = adapter.result()
    proc.sessionId = adapter.sessionId() ?? proc.sessionId
    proc.totalCost = adapter.totalCost?.() ?? proc.totalCost
    // An interrupted turn leaves the session usable; a failed one does not stay warm.
    const healthy = outcome.healthy && (r?.ok === true || stopped)
    await adapter.finish?.(wrapped)
    await lease.release(healthy)

    if (!stopped && !outcome.initSeen && outcome.error) throw new ClaudeStreamStartupError(outcome.error)
    let error = stopped ? null : r ? r.error : outcome.error
    if (error && !rateLimited) emitLimitError(wrapped, error)
    if (error && cfg.apiKey && isInvalidKeyError(error)) error = `${error}\n${t('apikey.checkKey')}`
    return {
      ok: !!r?.ok && !stopped,
      stopped,
      text: '',
      sessionId: adapter.sessionId() ?? spec.resume,
      model: resolveRunModel(cfg, adapter.model(), spec.model),
      error,
      rateLimited
    }
  })()

  const kill = (force = false): void => {
    stopped = true
    if (force) control.forceKill?.()
    else control.interrupt?.()
  }

  return { done, kill }
}
