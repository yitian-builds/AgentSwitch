import { spawn } from 'node:child_process'
import { app } from 'electron'
import type { ProfileConfig, ProfileId } from '@shared/types'
import { t } from '../../i18n'
import { buildSpawnSpec, expandHome, kindBinaryPath } from '../../profiles'
import { trackAgentProcess } from '../../processRegistry'
import { realHome } from '../../shellEnv'
import { JsonRpc, JsonRpcError } from '../../acp/jsonrpc'
import { sanitize, StderrTail } from '../../acp/stderr'
import type { AcpRetireSummary } from '../../acp/pool'

/**
 * One persistent `codex app-server` per account. A turn leases the process, subscribes to its
 * thread's notifications, and releases it afterwards; an idle process is retired after IDLE_MS.
 */

export const IDLE_MS = 30 * 60_000
const SETUP_TIMEOUT_MS = 60_000
const UNLOAD_TIMEOUT_MS = 10_000
const MAX_START_FAILURES = 3

type Log = (text: string) => void
export type Fields = Record<string, any>

export interface ThreadListener {
  notification: (method: string, params: Fields) => void
  /** Server → client request (approvals, user input). Returns the JSON-RPC result. */
  request: (method: string, params: Fields, id?: string | number | null) => unknown
}

export class CodexAppServerStartupError extends Error {}

/** Threads kept loaded beyond this many idle ones are unloaded, least recently used first. */
export const MAX_IDLE_THREADS = 8

/** A thread this process still holds in memory, reusable by the next turn if nothing changed. */
export interface LoadedThread {
  /** Thread overrides (cwd, sandbox, approvals, model, MCP) it was opened with. */
  signature: string
  model: unknown
  reasoningEffort: unknown
  /** Files whose change makes the in-memory thread stale (rollout, config.toml, AGENTS.md…). */
  watch: string[]
  /** Stamp of `watch` when the last turn ended; null while a turn runs. */
  stamp: string | null
  busy: boolean
  usedAt: number
}

export class CodexAppServer {
  private readonly listeners = new Map<string, ThreadListener>()
  private alive = true
  readonly loaded = new Map<string, LoadedThread>()

  constructor(
    readonly rpc: JsonRpc,
    readonly exited: Promise<string>,
    readonly codexHome: string,
    private readonly kill: (force?: boolean) => void
  ) {
    void exited.then(() => { this.alive = false })
  }

  get isAlive(): boolean {
    return this.alive
  }

  watch(threadId: string, listener: ThreadListener): () => void {
    this.listeners.set(threadId, listener)
    return () => {
      if (this.listeners.get(threadId) === listener) this.listeners.delete(threadId)
    }
  }

  notification(method: string, params: Fields | null): void {
    const threadId = typeof params?.threadId === 'string' ? params.threadId : params?.thread?.id
    if (typeof threadId === 'string') this.listeners.get(threadId)?.notification(method, params!)
  }

  request(method: string, params: Fields | null, id?: string | number | null): unknown {
    const threadId = params?.threadId ?? params?.conversationId
    const listener = typeof threadId === 'string' ? this.listeners.get(threadId) : undefined
    if (listener) return listener.request(method, params!, id)
    return declineRequest(method)
  }

  /**
   * Unloads a thread so the next thread/resume re-applies its overrides. A server that cannot
   * confirm the unload is killed: reusing it could run a turn under the previous policy.
   */
  async unload(threadId: string): Promise<void> {
    this.loaded.delete(threadId)
    if (!this.alive) return
    try {
      await this.rpc.request('thread/unsubscribe', { threadId }, UNLOAD_TIMEOUT_MS)
    } catch {
      this.terminate(true)
    }
  }

  /** Unloads idle threads beyond MAX_IDLE_THREADS, least recently used first. */
  trimIdle(): void {
    const idle = [...this.loaded].filter(([, t]) => !t.busy).sort((a, b) => b[1].usedAt - a[1].usedAt)
    for (const [id] of idle.slice(MAX_IDLE_THREADS)) void this.unload(id)
  }

  terminate(force = false): void {
    this.alive = false
    this.kill(force)
  }
}

/** Safe answer to a server request nobody is waiting for: refuse whatever it asks. */
export function declineRequest(method: string): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'denied' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'item/tool/requestUserInput':
      return { answers: {} }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null }
    default:
      throw new JsonRpcError(-32601, `Method not supported: ${method}`)
  }
}

interface Entry {
  id: ProfileId
  /** Account settings the process was started with: a change restarts it on the next turn. */
  signature: string
  starting: Promise<CodexAppServer>
  server?: CodexAppServer
  active: number
  log: Log
  timer?: NodeJS.Timeout
  disposed?: boolean
}

export interface CodexAppServerLease {
  server: CodexAppServer
  release: () => void
}

const signatureOf = (cfg: ProfileConfig): string => JSON.stringify([cfg.configDir, cfg.extraEnv, !!cfg.apiKey])

async function startServer(cfg: ProfileConfig, log: () => Log): Promise<CodexAppServer> {
  const bin = kindBinaryPath('codex')
  if (!bin) throw new CodexAppServerStartupError(t('main.cliNotInstalled', { kind: 'codex' }))
  const { env } = buildSpawnSpec(cfg.id, 'run')
  const codexHome = env.CODEX_HOME ?? expandHome(cfg.configDir)
  const startedAt = Date.now()
  const child = spawn(bin, ['app-server'], { env, cwd: realHome, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const group = trackAgentProcess(child.pid, bin, { profileKind: 'codex', startedAt, threadId: null, stepId: null, cwd: realHome }, 1000)
  const write = (text: string) => log()(sanitize(text, env.HOME))
  const stderr = new StderrTail(env.HOME, (text) => log()(text))
  let server: CodexAppServer | null = null
  const rpc = new JsonRpc(
    child.stdin, child.stdout, write,
    (method, params, id) => server ? server.request(method, params as Fields | null, id) : declineRequest(method),
    (method, params) => server?.notification(method, params as Fields | null),
    'app-server',
    true
  )

  let resolveExit!: (reason: string) => void
  const exited = new Promise<string>((resolve) => { resolveExit = resolve })
  let exitReason = ''
  const finish = (reason: string): void => {
    if (exitReason) return
    exitReason = reason
    stderr.end()
    const tail = stderr.tail.trim()
    const full = sanitize(reason, env.HOME) + (tail ? `\n${tail}` : '')
    write(`── ${reason}\n`)
    rpc.close(new Error(full))
    resolveExit(full)
  }
  const kill = (force = false): void => {
    if (group) { group.stop(force); return }
    try {
      if (child.pid) process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
    } catch {
      /* gone */
    }
  }
  child.stderr.on('data', (chunk: Buffer) => { if (!exitReason) stderr.push(chunk) })
  child.on('error', (error) => finish(error.message))
  child.on('close', (code, signal) => finish(`app-server exited (code ${code}${signal ? `, ${signal}` : ''})`))
  child.stdin.on('error', () => {})

  try {
    write(`$ ${bin} app-server\n`)
    await rpc.request('initialize', {
      clientInfo: { name: 'agentswitch', title: 'AgentSwitch', version: app.getVersion() },
      capabilities: { experimentalApi: true, requestAttestation: false }
    }, SETUP_TIMEOUT_MS)
    rpc.notify('initialized', undefined)
    server = new CodexAppServer(rpc, exited, codexHome, kill)
    return server
  } catch (error) {
    kill(true)
    throw new CodexAppServerStartupError(error instanceof Error ? error.message : String(error))
  }
}

class CodexAppServerPool {
  private readonly entries = new Map<ProfileId, Entry>()
  private readonly failures = new Map<ProfileId, number>()
  private shuttingDown = false

  disabled(id: ProfileId): boolean {
    return (this.failures.get(id) ?? 0) >= MAX_START_FAILURES
  }

  async acquire(cfg: ProfileConfig, onLog: Log): Promise<CodexAppServerLease> {
    if (this.shuttingDown) throw new CodexAppServerStartupError('app-server pool is shutting down')
    const signature = signatureOf(cfg)
    let entry = this.entries.get(cfg.id)
    if (entry && ((entry.server && !entry.server.isAlive) || (entry.signature !== signature && entry.active === 0))) {
      this.dispose(entry)
      entry = undefined
    }
    if (!entry) {
      if (this.disabled(cfg.id)) throw new CodexAppServerStartupError('app-server startup disabled for this account')
      entry = this.start(cfg, signature, onLog)
    }
    entry.log = onLog
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.active++
    const acquired = entry
    let server: CodexAppServer
    try {
      server = await acquired.starting
    } catch (error) {
      acquired.active--
      throw error
    }
    let released = false
    return {
      server,
      release: () => {
        if (released) return
        released = true
        if (--acquired.active > 0 || this.entries.get(acquired.id) !== acquired) return
        acquired.timer = setTimeout(() => {
          if (acquired.active === 0) this.dispose(acquired)
        }, IDLE_MS)
        acquired.timer.unref()
      }
    }
  }

  /** Kills the account's process (e.g. a stop that the server did not honour). */
  retire(id: ProfileId, expected?: CodexAppServer): void {
    const entry = this.entries.get(id)
    if (entry && (!expected || entry.server === expected)) this.dispose(entry, true)
  }

  shutdownAll(): void {
    this.shuttingDown = true
    for (const entry of [...this.entries.values()]) this.dispose(entry)
  }

  /** CLI updated: let the next turn start the new binary (running turns keep the old one). */
  retireOnCliUpdate(): AcpRetireSummary {
    this.failures.clear()
    const summary: AcpRetireSummary = { retired: 0, deferred: 0 }
    for (const entry of [...this.entries.values()]) {
      if (entry.active === 0) {
        this.dispose(entry)
        summary.retired++
      } else {
        entry.signature = ''
        summary.deferred++
      }
    }
    return summary
  }

  private start(cfg: ProfileConfig, signature: string, log: Log): Entry {
    const entry: Entry = { id: cfg.id, signature, active: 0, log, starting: null! }
    entry.starting = startServer(cfg, () => entry.log).then(
      (server) => {
        entry.server = server
        this.failures.delete(cfg.id)
        void server.exited.then(() => this.dispose(entry))
        if (entry.disposed) server.terminate()
        return server
      },
      (error: unknown) => {
        if (this.entries.get(cfg.id) === entry) {
          this.entries.delete(cfg.id)
          this.failures.set(cfg.id, (this.failures.get(cfg.id) ?? 0) + 1)
        }
        throw error
      }
    )
    this.entries.set(cfg.id, entry)
    return entry
  }

  private dispose(entry: Entry, force = false): void {
    if (entry.disposed && !force) return
    entry.disposed = true
    clearTimeout(entry.timer)
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    entry.server?.terminate(force)
  }
}

export const codexAppServerPool = new CodexAppServerPool()
