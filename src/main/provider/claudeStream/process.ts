import { spawn } from 'node:child_process'
import { trackAgentProcess } from '../../processRegistry'
import { StderrTail } from '../../acp/stderr'

/**
 * One persistent `claude -p --input-format stream-json --output-format stream-json` process: the
 * unmodified CLI the user installed and signed in to, kept alive between turns of one session.
 *
 * Wire format (newline-delimited JSON on stdin/stdout):
 * - client → CLI: `{type:'user', message}` starts a turn; `{type:'control_request', request_id,
 *   request:{subtype:'initialize'|'interrupt'|…}}` controls the session.
 * - CLI → client: the same stream events as `claude -p` (system/init, stream_event, assistant,
 *   user, result…), `control_response` to our requests, and `control_request` (can_use_tool) when
 *   `--permission-prompt-tool stdio` asks us to approve a tool call.
 */

const MAX_LINE_CHARS = 16 * 1024 * 1024
const KILL_GRACE_MS = 3000

type Log = (text: string) => void
export type Fields = Record<string, any>

export class ClaudeStreamStartupError extends Error {}
export class ClaudeStreamControlError extends Error {}

export interface StreamListener {
  /** Every stdout object except control traffic. */
  line: (obj: Fields) => void
  /** CLI → client control request; returns the `response` payload (throw to answer with an error). */
  control: (request: Fields, requestId: string) => unknown
  /** The CLI withdrew a control request it sent (e.g. the turn was interrupted). */
  cancel?: (requestId: string) => void
}

interface Pending {
  resolve: (response: Fields) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface ClaudeStreamSpawn {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  log: Log
}

export class ClaudeStreamProcess {
  /** Session this process holds (known after its first `result`). */
  sessionId: string | null = null
  /** Cumulative cost the CLI last reported: the next turn's baseline. */
  totalCost: number | null = null
  /** Transcript file of the session, once known. */
  transcript: string | null = null
  /** Stamp of the watched files when the last turn ended. */
  stamp: string | null = null
  usedAt = Date.now()
  busy = false
  idleTimer?: NodeJS.Timeout

  private listener: StreamListener | null = null
  private readonly pending = new Map<string, Pending>()
  private nextId = 1
  private alive = true
  private exitReason = ''
  private readonly stderr: StderrTail
  /** Debug-drawer sink of the turn currently using the process. */
  private log: Log
  readonly exited: Promise<string>

  private constructor(
    readonly profileId: string,
    /** Process settings (cwd, args, account env): a different one needs a new process. */
    public signature: string,
    /** Files whose change makes the in-memory session stale (transcript, CLAUDE.md, settings…). */
    readonly watch: string[],
    private readonly child: ReturnType<typeof spawn>,
    private readonly group: ReturnType<typeof trackAgentProcess>,
    opts: ClaudeStreamSpawn
  ) {
    this.log = opts.log
    this.stderr = new StderrTail(opts.env.HOME, (text) => this.log(text))
    let resolveExit!: (reason: string) => void
    this.exited = new Promise((resolve) => { resolveExit = resolve })
    const finish = (reason: string): void => {
      if (this.exitReason) return
      this.alive = false
      this.stderr.end()
      const tail = this.stderr.tail.trim()
      this.exitReason = reason + (tail ? `\n${tail}` : '')
      this.log(`── ${reason}\n`)
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new ClaudeStreamControlError(this.exitReason))
      }
      this.pending.clear()
      clearTimeout(this.idleTimer)
      resolveExit(this.exitReason)
    }
    child.on('error', (error) => finish(error.message))
    child.on('close', (code, signal) => finish(`claude exited (code ${code}${signal ? `, ${signal}` : ''})`))
    child.stdin!.on('error', () => {})
    child.stderr!.on('data', (chunk: Buffer) => {
      if (!this.exitReason) this.stderr.push(chunk)
    })
    let out = ''
    let discarding = false
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      this.log(chunk)
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf('\n', start)
        const end = newline < 0 ? chunk.length : newline
        if (!discarding) {
          if (out.length + end - start <= MAX_LINE_CHARS) out += chunk.slice(start, end)
          else {
            this.log('[stdout] skipped a line exceeding the buffer limit\n')
            discarding = true
            out = ''
          }
        }
        if (newline < 0) break
        if (!discarding) this.handleLine(out)
        out = ''
        discarding = false
        start = newline + 1
      }
    })
  }

  static async start(profileId: string, signature: string, watch: string[], opts: ClaudeStreamSpawn, initTimeoutMs: number): Promise<ClaudeStreamProcess> {
    let child: ReturnType<typeof spawn>
    try {
      // detached: own process group, so terminate() also takes down the CLI's tool children
      child = spawn(opts.bin, opts.args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      throw new ClaudeStreamStartupError(error instanceof Error ? error.message : String(error))
    }
    const group = trackAgentProcess(child.pid, opts.bin, { profileKind: 'claude', startedAt: Date.now(), threadId: null, stepId: null, cwd: opts.cwd }, KILL_GRACE_MS)
    const proc = new ClaudeStreamProcess(profileId, signature, watch, child, group, opts)
    try {
      await proc.control('initialize', {}, initTimeoutMs)
      return proc
    } catch (error) {
      proc.terminate(true)
      throw new ClaudeStreamStartupError(error instanceof Error ? error.message : String(error))
    }
  }

  get isAlive(): boolean {
    return this.alive
  }

  get exitError(): string {
    return this.exitReason
  }

  setLog(log: Log): void {
    this.log = log
  }

  setListener(listener: StreamListener | null): void {
    this.listener = listener
  }

  send(obj: Fields): boolean {
    if (!this.alive || !this.child.stdin?.writable) return false
    this.child.stdin.write(JSON.stringify(obj) + '\n')
    return true
  }

  /** Sends a control request and resolves with its `response` payload. */
  control(subtype: string, fields: Fields, timeoutMs: number): Promise<Fields> {
    const requestId = `as-${this.nextId++}`
    return new Promise((resolve, reject) => {
      if (!this.alive) { reject(new ClaudeStreamControlError(this.exitReason || 'claude is not running')); return }
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new ClaudeStreamControlError(`${subtype} timed out`))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timer })
      if (!this.send({ type: 'control_request', request_id: requestId, request: { subtype, ...fields } })) {
        clearTimeout(timer)
        this.pending.delete(requestId)
        reject(new ClaudeStreamControlError('claude stdin is closed'))
      }
    })
  }

  terminate(force = false): void {
    this.alive = false
    clearTimeout(this.idleTimer)
    if (this.group) { this.group.stop(force); return }
    const pid = this.child.pid
    if (!pid || this.child.exitCode !== null) return
    try {
      process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
    } catch {
      this.child.kill(force ? 'SIGKILL' : 'SIGTERM')
    }
    if (!force) setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
    }, KILL_GRACE_MS).unref()
  }

  private handleLine(raw: string): void {
    const line = raw.trim()
    if (!line.startsWith('{')) {
      if (line) this.listener?.line({ type: 'stdout_text', text: line })
      return
    }
    let obj: Fields
    try {
      obj = JSON.parse(line)
    } catch (error) {
      this.log(`[parse] ${String(error)}\n`)
      return
    }
    if (obj.type === 'control_response') {
      const response = obj.response ?? {}
      const pending = this.pending.get(String(response.request_id))
      if (!pending) return
      this.pending.delete(String(response.request_id))
      clearTimeout(pending.timer)
      if (response.subtype === 'success') pending.resolve(response.response ?? {})
      else pending.reject(new ClaudeStreamControlError(String(response.error ?? 'control request failed')))
      return
    }
    if (obj.type === 'control_request') {
      void this.answer(obj)
      return
    }
    if (obj.type === 'control_cancel_request') {
      this.listener?.cancel?.(String(obj.request_id))
      return
    }
    this.listener?.line(obj)
  }

  /** Answers a CLI → client control request; with no turn listening, tool use is denied. */
  private async answer(obj: Fields): Promise<void> {
    const requestId = obj.request_id
    const request: Fields = obj.request ?? {}
    try {
      const response = this.listener
        ? await this.listener.control(request, String(requestId))
        : denyControl(request)
      this.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
    } catch (error) {
      this.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: error instanceof Error ? error.message : String(error) } })
    }
  }
}

/** Safe answer when nobody can decide: deny tool use, refuse anything else. */
export function denyControl(request: Fields, message = 'Denied: approvals are not available in this session.'): unknown {
  if (request.subtype === 'can_use_tool') return { behavior: 'deny', message }
  throw new Error(`Unsupported control request: ${String(request.subtype)}`)
}
