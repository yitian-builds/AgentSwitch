import { app } from 'electron'
import { isDeepStrictEqual } from 'node:util'
import type { ProfileId } from '@shared/types'
import { t } from '../i18n'
import { kiroRedactor, startKiroAcp } from '../kiro'
import { buildSpawnSpec, kindBinaryPath } from '../profiles'
import { realHome } from '../shellEnv'
import { ACP_FORCE_TERMINATION, startAcpProcess, type AcpProcess } from './acpProcess'
import { JsonRpcError } from './jsonrpc'
import { cancelledPermission, permissions, type PermissionReply } from './permissions'

/** A retired process loses the warm session: the next turn resumes it and agy's prompt cache starts cold. */
export const IDLE_MS = 30 * 60_000
const MAX_IDLE_DEFERRAL = 90 * 60_000
const MAX_START_FAILURES = 3

export type AcpFields = Record<string, any>

type Log = (text: string) => void
interface Listener {
  update: (update: AcpFields) => void
  permission: (request: AcpFields) => PermissionReply | Promise<PermissionReply>
}

interface SessionState {
  active: boolean
  cwd?: string
  system: string | null
  hasThreadHistory: boolean
  threadHistoryPath?: string
  options: AcpFields[]
  /** Last legacy model alias written on this session and the value the agent reported after it. */
  appliedModel?: { requested: string; current: unknown }
  revision: number
  turns: number
  lastPromptAt?: number
}

export class AcpConnection {
  private readonly sessions = new Map<string, SessionState>()
  private readonly listeners = new Map<string, Listener>()
  private readonly turns = new Map<string, Promise<void>>()
  private readonly commands = new Map<string, Map<string, boolean>>()

  constructor(readonly process: AcpProcess, readonly home: string, readonly engine?: 'v3' | 'v2') {}

  session(id: string): SessionState {
    let session = this.sessions.get(id)
    if (!session) {
      session = { active: false, system: null, hasThreadHistory: false, options: [], revision: 0, turns: 0 }
      this.sessions.set(id, session)
    }
    return session
  }

  inOrder<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (this.turns.get(id) ?? Promise.resolve()).then(run)
    const tail = result.then(() => {}, () => {})
    this.turns.set(id, tail)
    void tail.then(() => {
      if (this.turns.get(id) === tail) this.turns.delete(id)
    })
    return result
  }

  watch(id: string, listener: Listener): () => void {
    this.listeners.set(id, listener)
    return () => { this.listeners.delete(id) }
  }

  update(id: string, update: AcpFields): void {
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      const session = this.session(id)
      // agy can echo the previous response while the next option is already being set.
      if (!isDeepStrictEqual(session.options, update.configOptions)) {
        session.options = update.configOptions
        session.revision++
      }
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.trackCommand(id, update)
    }
    this.listeners.get(id)?.update(update)
  }

  permission(request: AcpFields): PermissionReply | Promise<PermissionReply> {
    if (!this.process.alive) return cancelledPermission()
    return this.listeners.get(request.sessionId)?.permission(request) ?? cancelledPermission()
  }

  hasRunningCommands(): boolean {
    return [...this.commands.values()].some((calls) => [...calls.values()].includes(true))
  }

  private trackCommand(id: string, update: AcpFields): void {
    const callId = update.toolCallId
    if (typeof callId !== 'string') return
    let calls = this.commands.get(id)
    if (update.kind !== 'execute' && !calls?.has(callId)) return
    if (['completed', 'failed', 'cancelled'].includes(update.status)) {
      calls?.delete(callId)
      if (calls?.size === 0) this.commands.delete(id)
      return
    }
    if (!calls) {
      calls = new Map()
      this.commands.set(id, calls)
    }
    if (update.status === 'in_progress' || update.status === 'pending' || !calls.has(callId)) {
      calls.set(callId, update.status === 'in_progress')
    }
  }
}

interface Entry {
  id: ProfileId
  starting: Promise<AcpConnection>
  connection?: AcpConnection
  abort: AbortController
  active: number
  log: Log
  timer?: NodeJS.Timeout
  retireAfterTurn?: boolean
  disposed?: boolean
}

export interface AcpRetireSummary {
  retired: number
  deferred: number
}

export interface AcpLease {
  connection: AcpConnection
  release: () => void
}

class AcpPool {
  private readonly entries = new Map<ProfileId, Entry>()
  private readonly retiring = new Set<Entry>()
  private readonly failures = new Map<ProfileId, number>()
  private shuttingDown = false

  constructor(private readonly kind: 'gemini' | 'kiro') {}

  disabled(id: ProfileId): boolean {
    return (this.failures.get(id) ?? 0) >= MAX_START_FAILURES
  }

  async acquire(id: ProfileId, onLog: Log): Promise<AcpLease> {
    if (this.shuttingDown) throw new Error('ACP pool is shutting down')
    let entry = this.entries.get(id)
    if (entry && (entry.retireAfterTurn || (entry.connection && !entry.connection.process.alive))) {
      if (entry.retireAfterTurn) this.markOrRetireEntry(entry)
      else this.disposeEntry(entry)
      entry = undefined
    }
    if (!entry) {
      if (this.disabled(id)) throw new Error('ACP startup disabled for this account')
      entry = this.start(id, onLog)
    }
    entry.log = onLog
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.active++
    const acquired = entry
    let connection: AcpConnection
    try {
      connection = await acquired.starting
    } catch (error) {
      if (--acquired.active === 0 && acquired.retireAfterTurn) this.disposeEntry(acquired)
      throw error
    }
    let released = false
    return {
      connection,
      release: () => {
        if (released) return
        released = true
        if (--acquired.active > 0) return
        if (acquired.retireAfterTurn) this.disposeEntry(acquired)
        else if (this.entries.get(id) === acquired) this.scheduleIdle(id, acquired, 0)
      }
    }
  }

  /** Borrows an already-running healthy connection without spawning a new process. */
  borrowExisting(id: ProfileId, requireEngine?: 'v3' | 'v2'): AcpLease | null {
    if (this.shuttingDown) return null
    const entry = this.entries.get(id)
    const connection = entry?.connection
    if (!entry || entry.retireAfterTurn || entry.disposed || !connection || !connection.process.alive) return null
    if (requireEngine && connection.engine !== requireEngine) return null
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.active++
    let released = false
    return {
      connection,
      release: () => {
        if (released) return
        released = true
        if (--entry.active > 0) return
        if (entry.retireAfterTurn) this.disposeEntry(entry)
        else if (this.entries.get(id) === entry) this.scheduleIdle(id, entry, 0)
      }
    }
  }

  retire(id: ProfileId, expected?: AcpConnection, force = false): void {
    const entry = this.entries.get(id)
    if (entry && (!expected || entry.connection === expected)) this.disposeEntry(entry, force)
    for (const retiring of [...this.retiring]) {
      if (retiring.id === id && (!expected || retiring.connection === expected)) this.disposeEntry(retiring, force)
    }
  }

  private disposeEntry(entry: Entry, force = false): void {
    if (entry.disposed && !force) return
    entry.disposed = true
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    this.retiring.delete(entry)
    if (entry.connection) permissions.cancelAll((request) => request.connection === entry.connection)
    entry.abort.abort(force ? ACP_FORCE_TERMINATION : undefined)
    entry.connection?.process.terminate(force)
  }

  private markOrRetireEntry(entry: Entry): 'retired' | 'deferred' {
    if (entry.active === 0) {
      this.disposeEntry(entry)
      return 'retired'
    }
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.retireAfterTurn = true
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    this.retiring.add(entry)
    return 'deferred'
  }

  /** Like retire(), but never interrupts a running turn: an active process is restarted after it goes idle. */
  retireWhenIdle(id: ProfileId): void {
    const entry = this.entries.get(id)
    if (entry) this.markOrRetireEntry(entry)
  }

  retireOnCliUpdate(): AcpRetireSummary {
    this.failures.clear()
    const summary: AcpRetireSummary = { retired: 0, deferred: 0 }
    for (const entry of [...this.retiring, ...this.entries.values()]) {
      summary[this.markOrRetireEntry(entry)]++
    }
    return summary
  }

  owns(id: ProfileId, connection: AcpConnection): boolean {
    return this.entries.get(id)?.connection === connection
  }

  hasActive(id?: ProfileId): boolean {
    return [...this.entries.values(), ...this.retiring].some((entry) => entry.active > 0 && (id === undefined || entry.id === id))
  }

  shutdownAll(): void {
    this.shuttingDown = true
    this.terminateAll()
  }

  terminateAll(): void {
    for (const entry of [...this.entries.values(), ...this.retiring]) this.disposeEntry(entry)
  }

  private start(id: ProfileId, log: Log): Entry {
    const abort = new AbortController()
    // Defer startup until the entry is installed, including synchronous spawn-spec failures.
    const starting = Promise.resolve().then(async () => {
      abort.signal.throwIfAborted()
      const bin = kindBinaryPath(this.kind)
      if (!bin) throw new Error(t('main.cliNotInstalled', { kind: this.kind }))
      const { env } = buildSpawnSpec(id, 'run')
      const start = (args: string[]) => startAcpProcess({
        bin, args, env, cwd: realHome, version: app.getVersion(), signal: abort.signal, profileKind: this.kind,
        ...(this.kind === 'kiro' && { redact: kiroRedactor(env.KIRO_API_KEY) }),
        onLog: (text) => entry.log(text),
        onNotification: (method, params) => {
          const p = params as AcpFields | null
          if (method === 'session/update' && typeof p?.sessionId === 'string' && p.update && typeof p.update === 'object') {
            entry.connection?.update(p.sessionId, p.update)
          }
        },
        onRequest: (method, params) => {
          if (method !== 'session/request_permission') throw new JsonRpcError(-32601, 'Method not found')
          const p = params as AcpFields | null
          if (typeof p?.sessionId !== 'string') return cancelledPermission()
          return entry.connection?.permission(p) ?? cancelledPermission()
        }
      })
      let kiroEngine: 'v3' | 'v2' | undefined
      const process = this.kind === 'kiro'
        ? await startKiroAcp(async (args) => {
            const started = await start(args)
            kiroEngine = args.includes('--agent-engine=v3') ? 'v3' : 'v2'
            return started
          }, abort.signal)
        : await start(['acp'])
      abort.signal.throwIfAborted()
      const connection = new AcpConnection(process, env.HOME ?? realHome, kiroEngine)
      entry.connection = connection
      if (this.entries.get(id) === entry) this.failures.delete(id)
      void process.exited.then(() => this.disposeEntry(entry))
      return connection
    }).catch((error: unknown) => {
      this.retiring.delete(entry)
      if (this.entries.get(id) === entry) {
        this.entries.delete(id)
        if (!abort.signal.aborted) this.failures.set(id, (this.failures.get(id) ?? 0) + 1)
      }
      throw error
    })
    const entry: Entry = { id, starting, abort, active: 0, log }
    this.entries.set(id, entry)
    return entry
  }

  private scheduleIdle(id: ProfileId, entry: Entry, deferred: number): void {
    if (this.entries.get(id) !== entry) return
    entry.timer = setTimeout(() => {
      if (entry.active > 0 || this.entries.get(id) !== entry) return
      if (deferred < MAX_IDLE_DEFERRAL && entry.connection?.hasRunningCommands()) {
        this.scheduleIdle(id, entry, deferred + IDLE_MS)
      } else {
        this.disposeEntry(entry)
      }
    }, IDLE_MS).unref()
  }
}

export const agyAcpPool = new AcpPool('gemini')
export const kiroAcpPool = new AcpPool('kiro')
