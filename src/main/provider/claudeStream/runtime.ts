import { join } from 'node:path'
import { isInvalidKeyError } from '../../apiKey'
import { t } from '../../i18n'
import { claudeConfigDir, resolveRunModel } from '../../models'
import { buildSpawnSpec, kindBinaryPath } from '../../profiles'
import { claudeAdapter } from '../claude'
import { capText, emitLimitError } from '../stream'
import type { Usage } from '@shared/types'
import type { Emit, Log, RunHandle, RunResult, RunSpec } from '../types'
import { askApproval, askInteraction, cancelApproval, cancelTurnApprovals } from '../approval'
import { ASK_IN_REPLY_MESSAGE, READ_ONLY_MESSAGE, claudeApprovalPrompt, claudeApprovalReply, claudeDeny, claudePlan, claudeQuestionReply, claudeQuestions, isClaudeQuestion } from './approval'
import { claudeStreamPool, type ClaudeStreamLease } from './pool'
import { ClaudeStreamStartupError, type ClaudeStreamProcess, type Fields } from './process'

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
  // Replayed user messages show when the CLI picks up a steer; state events mark the real end of a turn.
  out.push('--permission-prompt-tool', 'stdio', '--replay-user-messages')
  return out
}

const currentModes = new WeakMap<ClaudeStreamProcess, string>()
const MODE_TIMEOUT_MS = 5_000

const DENIED_STOPPED = 'The turn was stopped.'
/** `idle` normally follows `result` within milliseconds. */
const IDLE_AFTER_RESULT_MS = 10_000

/** Token counts add up across the CLI turns of one AgentSwitch turn; cost (cumulative) and context are the latest. */
export function addTurnUsage(acc: Usage | null, next: Usage): Usage {
  if (!acc) return next
  const sum = (a?: number, b?: number): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0))
  return {
    ...acc,
    ...next,
    input: sum(acc.input, next.input),
    output: sum(acc.output, next.output),
    cacheRead: sum(acc.cacheRead, next.cacheRead),
    cacheWrite: sum(acc.cacheWrite, next.cacheWrite),
    cacheWrite1h: sum(acc.cacheWrite1h, next.cacheWrite1h),
    reasoning: sum(acc.reasoning, next.reasoning)
  }
}

const stoppedResult = (spec: RunSpec): RunResult => ({ ok: false, stopped: true, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false })

export function runClaudeStream(spec: RunSpec, emit: Emit, onLog: Log): RunHandle {
  const cfg = spec.cfg
  let stopped = false
  /** Stop hooks of the running turn (set once its message is sent). */
  const control: { interrupt?: () => void; forceKill?: () => void; steer?: (text: string) => boolean; canSteer?: () => boolean } = {}

  const done = (async (): Promise<RunResult> => {
    const bin = kindBinaryPath('claude')
    if (!bin) throw new ClaudeStreamStartupError(t('main.cliNotInstalled', { kind: 'claude' }))
    let env: NodeJS.ProcessEnv
    try {
      env = { ...buildSpawnSpec(cfg.id, 'run').env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }
    } catch (error) {
      throw new ClaudeStreamStartupError(error instanceof Error ? error.message : String(error))
    }
    const configDir = claudeConfigDir(cfg)
    const args = streamArgs(claudeAdapter(spec, Date.now(), { interactive: true }).args)
    const modeIndex = args.indexOf('--permission-mode') + 1
    const normalMode = args[modeIndex]
    const planFirst = spec.planFirst === true && !spec.readOnly
    const initialMode = planFirst ? 'plan' : normalMode
    const signature = JSON.stringify([spec.cwd, args, cfg.configDir, cfg.extraEnv, !!cfg.apiKey])
    const launchArgs = [...args]
    launchArgs[modeIndex] = initialMode
    // A full-access account starting in plan must still be allowed to enter its authorized mode later.
    if (planFirst && normalMode === 'bypassPermissions') launchArgs.push('--allow-dangerously-skip-permissions')
    if (stopped) return stoppedResult(spec)
    onLog(`\n── ${cfg.name} · ${spec.model ?? t('wb.defaultModel')} · cwd ${spec.cwd}\n$ ${bin} ${launchArgs.map((a) => (a.length > 80 ? JSON.stringify(a.slice(0, 80) + '…') : JSON.stringify(a))).join(' ')}${spec.resume ? ` --resume ${spec.resume}` : ''}\n`)
    const lease: ClaudeStreamLease = await claudeStreamPool.acquire({
      profileId: cfg.id,
      configDir,
      resume: spec.resume,
      signature,
      watch: watchedFiles(spec.cwd, configDir),
      spawn: { bin, args: launchArgs, cwd: spec.cwd, env }
    }, onLog)
    const { proc } = lease
    if (stopped) {
      await lease.release(true)
      return stoppedResult(spec)
    }

    const setMode = async (mode: string): Promise<void> => {
      await proc.control('set_permission_mode', { mode }, MODE_TIMEOUT_MS)
      currentModes.set(proc, mode)
    }
    if (!lease.reused) currentModes.set(proc, initialMode)
    else if (currentModes.get(proc) !== initialMode) {
      try {
        await setMode(initialMode)
      } catch (error) {
        await lease.release(false)
        if (stopped) return stoppedResult(spec)
        throw new ClaudeStreamStartupError(error instanceof Error ? error.message : String(error))
      }
    }

    if (stopped) {
      await lease.release(true)
      return stoppedResult(spec)
    }
    const startedAt = Date.now()
    const adapter = claudeAdapter(spec, startedAt, lease.reused ? { costBefore: proc.totalCost, interactive: true } : { interactive: true })
    await adapter.prepare?.().catch(() => {})

    let rateLimited = false
    /** Usage of the turn so far: a steer the turn could not fold in runs as one more CLI turn with its own `result`. */
    let usage: Usage | null = null
    const wrapped: Emit = (e) => {
      if (e.t === 'rate_limited') rateLimited = true
      if (e.t === 'usage') {
        usage = addTurnUsage(usage, e.usage)
        emit({ t: 'usage', usage })
        return
      }
      emit(e)
    }

    const turn = Symbol('claude turn')
    /** CLI control request id → open approval card. */
    const cards = new Map<string, string>()
    const cancelledControls = new Set<string>()
    control.canSteer = () => !stopped && !settled && initSeen
    control.steer = (text) => {
      if (!control.canSteer?.()) return false
      if (!proc.send({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', priority: 'next' })) return false
      onLog('[stream] steer sent\n')
      return true
    }
    let settled = false
    let initSeen = false
    const outcome = await new Promise<{ error: string | null; initSeen: boolean; healthy: boolean }>((resolve) => {
      let graceTimer: NodeJS.Timeout | undefined
      /** The CLI reports session state (`running` / `idle`); older CLIs do not, and end on `result`. */
      let stateEvents = false
      let resultSeen = false
      let idleCeiling: NodeJS.Timeout | undefined
      const settle = (value: { error: string | null; initSeen: boolean; healthy: boolean }): void => {
        if (settled) return
        settled = true
        clearTimeout(graceTimer)
        clearTimeout(idleCeiling)
        proc.setListener(null)
        resolve(value)
      }
      proc.setListener({
        line: (obj) => {
          if (obj.type === 'stdout_text') {
            wrapped({ t: 'other_event', kind: 'stdout', payload: capText(String(obj.text), 4096) })
            return
          }
          if (obj.type === 'system' && obj.subtype === 'session_state_changed') {
            stateEvents = true
            if (obj.state === 'idle') {
              if (resultSeen) settle({ error: null, initSeen: true, healthy: true })
            } else {
              // another CLI turn started (a steer it could not fold into the last one)
              resultSeen = false
              clearTimeout(idleCeiling)
            }
            return
          }
          if (obj.type === 'user' && obj.isReplay) {
            onLog('[stream] user message picked up\n')
            return
          }
          if (obj.type === 'system') {
            if (obj.subtype === 'init') initSeen = true
            if (typeof obj.permissionMode === 'string') currentModes.set(proc, obj.permissionMode)
          }
          try {
            adapter.onLine(obj, wrapped)
          } catch (error) {
            onLog(`[adapter] ${String(error)}\n`)
            wrapped({ t: 'other_event', kind: 'adapter-error', payload: capText(String(error), 4096) })
          }
          if (obj.type === 'result') {
            if (!stateEvents) return settle({ error: null, initSeen: true, healthy: true })
            resultSeen = true
            // `idle` should follow at once; a CLI that never sends it must not hang the turn (nor be reused).
            clearTimeout(idleCeiling)
            idleCeiling = setTimeout(() => {
              onLog('[stream] no idle after result; closing the process\n')
              settle({ error: null, initSeen: true, healthy: false })
            }, IDLE_AFTER_RESULT_MS)
          }
        },
        control: async (request: Fields, requestId: string) => {
          if (request.subtype !== 'can_use_tool') throw new Error(`Unsupported control request: ${String(request.subtype)}`)
          if (stopped || settled) return claudeDeny(request, DENIED_STOPPED)
          if (spec.readOnly) return claudeDeny(request, READ_ONLY_MESSAGE)
          const activityId = typeof request.tool_use_id === 'string' ? request.tool_use_id : undefined
          if (isClaudeQuestion(request)) {
            const questions = claudeQuestions(request)
            if (!questions) return claudeDeny(request, ASK_IN_REPLY_MESSAGE)
            const pending = askInteraction(spec, wrapped, proc, turn, { kind: 'question', title: t('permission.question'), activityId, questions })
            cards.set(requestId, pending.requestId)
            try {
              const answer = await pending.answer
              return stopped || settled ? claudeDeny(request, DENIED_STOPPED) : claudeQuestionReply(request, questions, answer)
            } finally {
              cards.delete(requestId)
              cancelledControls.delete(requestId)
            }
          }
          if (request.tool_name === 'ExitPlanMode') {
            const executionMode = normalMode === 'plan' ? 'default' : normalMode
            const plan = claudePlan(request, executionMode === 'bypassPermissions')
            if (!plan) return claudeDeny(request, 'No plan text was supplied. Show the plan to the user in your reply and stay in plan mode.')
            const pending = askInteraction(spec, wrapped, proc, turn, { kind: 'plan', title: t('permission.plan'), activityId, plan })
            cards.set(requestId, pending.requestId)
            try {
              const answer = await pending.answer
              if (stopped || settled) return claudeDeny(request, DENIED_STOPPED)
              if (answer?.kind !== 'plan') return claudeApprovalReply(request, null)
              if (answer.decision === 'revise') {
                const feedback = answer.feedback ? ` User feedback: ${answer.feedback}` : ''
                return claudeDeny(request, `The user asked to revise the plan. Stay in plan mode and submit the revised plan for approval.${feedback}`)
              }
              try {
                // Restore the captured turn mode before granting the tool. No permission suggestions are installed.
                await setMode(executionMode)
              } catch {
                proc.terminate(true)
                return claudeDeny(request, 'Could not restore the execution permissions. The turn was stopped.')
              }
              if (stopped || settled || cancelledControls.has(requestId)) {
                proc.terminate(true)
                return claudeDeny(request, DENIED_STOPPED)
              }
              const { allowedPrompts: _oldPermissionGrants, ...updatedInput } = request.input
              return { ...claudeApprovalReply(request, 'allow_once'), updatedInput }
            } finally {
              cards.delete(requestId)
              cancelledControls.delete(requestId)
            }
          }
          const pending = askApproval(spec, wrapped, proc, turn, claudeApprovalPrompt(request))
          cards.set(requestId, pending.requestId)
          try {
            return claudeApprovalReply(request, await pending.answer)
          } finally {
            cards.delete(requestId)
            cancelledControls.delete(requestId)
          }
        },
        cancel: (requestId) => {
          const card = cards.get(requestId)
          if (card) {
            cancelledControls.add(requestId)
            cancelApproval(card)
          }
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
    control.steer = undefined
    control.canSteer = undefined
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

  return {
    done,
    kill,
    canSteer: () => !!control.canSteer?.(),
    steer: async (text) => !!text.trim() && !!control.steer?.(text)
  }
}
