import { spawn, type ChildProcess } from 'node:child_process'
import type { ProfileConfig } from '@shared/types'
import { readRateLimitResetAt } from '@shared/rateLimit'
import { buildSpawnSpec, kindBinaryPath } from '../profiles'
import { resolveRunModel } from '../models'
import { t } from '../i18n'
import { trackAgentProcess } from '../processRegistry'
import { isClaudeModelWarning, isInvalidKeyError } from '../apiKey'
import { capText, emitLimitError, RATE_LIMIT_RE } from './stream'
import type { Emit, Log, RunHandle, RunResult, RunSpec, StreamAdapter } from './types'

/**
 * Print runtime: runs one non-interactive CLI turn through pipes (no PTY: clean NDJSON, no
 * ANSI/line wrapping) and feeds each stdout line to the provider's StreamAdapter. Args are passed
 * as an array, never through a shell, so prompt text can't be interpreted as commands.
 */

const KILL_GRACE_MS = 3000
const identity = (text: string): string => text

/** What one provider's print turn needs beyond the shared process handling. */
export interface PrintTurn {
  adapter: StreamAdapter
  /** Scrubs secrets from logs, errors and (with redactPayload) parsed stream objects. */
  redact?: (text: string) => string
  /** Fails the turn before spawning (e.g. a missing API key). Checked after the binary lookup. */
  preflight?: () => string | null
  /** Keep raw stdout/stderr out of the debug log: it may carry credentials. */
  privateLogs?: boolean
  /** Run every string in a parsed stream object through redact before the adapter sees it. */
  redactPayload?: (payload: unknown, redact: (text: string) => string) => unknown
  /** Parse a final stdout line that has no trailing newline when the process exits. */
  flushTrailingLine?: boolean
  /** How much stderr to keep for the final error message (default 4000 chars). */
  stderrTail?: number
  /** Only trust a successful adapter result when the CLI also exits 0. */
  requireCleanExit?: boolean
  /** Rewrites the final error (after redaction by the caller's choice). */
  mapError?: (error: string) => string
}

export interface PrintDriver {
  /** buildSpawnSpec's `prepare` flag (false: the provider manages its own profile directory). */
  prepareProfile?: boolean
  open(spec: RunSpec, cfg: ProfileConfig, env: NodeJS.ProcessEnv, startedAt: number): PrintTurn
}

export function runPrintAgent(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log, driver: PrintDriver): RunHandle {
  const bin = kindBinaryPath(cfg.kind)
  let env: NodeJS.ProcessEnv
  try {
    env = buildSpawnSpec(cfg.id, 'run', undefined, driver.prepareProfile ?? true).env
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
  const turn = driver.open(spec, cfg, env, startedAt)
  const { adapter } = turn
  const redact = turn.redact ?? identity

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
      if (error && turn.mapError) error = turn.mapError(error)
      if (error && !rateLimited && !stopped) emitLimitError(wrapped, error)
      if (error && (cfg.apiKey || cfg.kind === 'reasonix') && isInvalidKeyError(error)) error = `${error}\n${t('apikey.checkKey')}`
      resolve({ ok: ok && !stopped, stopped, text: '', sessionId: adapter.sessionId(), model: resolveRunModel(cfg, adapter.model(), spec.model), error: stopped ? null : error, rateLimited })
    }
    if (!bin) { void finish(false, t('main.cliNotInstalled', { kind: cfg.kind })); return }
    const blocked = turn.preflight?.()
    if (blocked) { void finish(false, blocked); return }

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
          startedAt: spawnedAt,
          cwd: spec.cwd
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
          adapter.onLine(turn.redactPayload ? turn.redactPayload(obj, redact) : obj, wrapped)
        } catch (e) {
          onLog(redact(`[adapter] ${String(e)}\n`))
          wrapped({ t: 'other_event', kind: 'adapter-error', payload: capText(`${redact(String(e))}\n${redact(line)}`, 4096) })
        }
      }
      child.stdout!.on('data', (chunk: string) => {
        if (!turn.privateLogs) onLog(chunk)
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
        if (!turn.privateLogs) onLog(chunk)
        // Claude Code warns on stderr about every third-party model id; that's not an error.
        const kept = cfg.apiKey ? chunk.split('\n').filter((l) => !isClaudeModelWarning(l)).join('\n') : chunk
        errTail = (errTail + kept).slice(-(turn.stderrTail ?? 4000))
        if (!rateLimited || readRateLimitResetAt(null, kept)) {
          const line = errTail.split(/\r?\n/).at(-1) ?? ''
          if (RATE_LIMIT_RE.test(kept) || RATE_LIMIT_RE.test(line)) emitLimitError(wrapped, redact(RATE_LIMIT_RE.test(kept) ? kept : line))
        }
      })
      child.on('error', (e) => void finish(false, e.message))
      child.on('close', (code, signal) => {
        if (turn.flushTrailingLine && out.trim()) handleLine(out)
        onLog(`── exited (code ${code}${signal ? `, ${signal}` : ''})\n`)
        const r = adapter.result()
        if (r && (!turn.requireCleanExit || !r.ok || code === 0)) { void finish(r.ok, r.error); return }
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
