import { stat } from 'node:fs/promises'
import type { ProfileId } from '@shared/types'
import type { AcpRetireSummary } from '../../acp/pool'
import { claudeSessionLogAsync } from '../../usageDelta'
import { ClaudeStreamProcess, ClaudeStreamStartupError, type ClaudeStreamSpawn } from './process'

/**
 * Warm Claude processes, one per (account, session). A turn that resumes a session whose process
 * is idle, started with the same settings, and whose watched files have not changed since its
 * last turn reuses it; otherwise a fresh process resumes the session from its transcript.
 */

export const IDLE_MS = 15 * 60_000
/** Idle processes kept beyond this many are closed, least recently used first. */
export const MAX_IDLE = 6
const INIT_TIMEOUT_MS = 60_000
const MAX_START_FAILURES = 3

type Log = (text: string) => void

export interface ClaudeStreamRequest {
  profileId: ProfileId
  configDir: string
  /** Session to continue; null starts a new one (never reuses a process). */
  resume: string | null
  signature: string
  watch: string[]
  /** Spawn options without `--resume` (added here for a fresh process). */
  spawn: Omit<ClaudeStreamSpawn, 'log'>
}

export interface ClaudeStreamLease {
  proc: ClaudeStreamProcess
  reused: boolean
  /** Ends the turn: a healthy process stays warm for the session it now holds. */
  release: (healthy: boolean) => Promise<void>
}

const keyOf = (profileId: string, session: string): string => `${profileId}\0${session}`

/** mtime and size of each watched file ('-' if missing). */
export async function stampFiles(files: readonly string[]): Promise<string> {
  const parts = await Promise.all(files.map(async (file) => {
    try {
      const s = await stat(file)
      return `${s.mtimeMs}:${s.size}`
    } catch {
      return '-'
    }
  }))
  return parts.join('|')
}

export class ClaudeStreamPool {
  private readonly idle = new Map<string, ClaudeStreamProcess>()
  private readonly all = new Set<ClaudeStreamProcess>()
  private readonly failures = new Map<ProfileId, number>()
  private shuttingDown = false

  constructor(private readonly startProcess = ClaudeStreamProcess.start) {}

  disabled(id: ProfileId): boolean {
    return (this.failures.get(id) ?? 0) >= MAX_START_FAILURES
  }

  /** Number of live processes (tests / diagnostics). */
  get size(): number {
    return this.all.size
  }

  async acquire(req: ClaudeStreamRequest, onLog: Log): Promise<ClaudeStreamLease> {
    if (this.shuttingDown) throw new ClaudeStreamStartupError('claude stream pool is shutting down')
    if (req.resume) {
      const key = keyOf(req.profileId, req.resume)
      const warm = this.idle.get(key)
      if (warm) {
        this.idle.delete(key)
        clearTimeout(warm.idleTimer)
        const files = [...warm.watch, ...(warm.transcript ? [warm.transcript] : [])]
        const why = !warm.isAlive ? 'process exited'
          : warm.signature !== req.signature ? 'settings changed'
          : (await stampFiles(files)) !== warm.stamp ? 'session files changed'
          : null
        if (!why && warm.isAlive) {
          warm.busy = true
          warm.setLog(onLog)
          onLog('[stream] session reused\n')
          return this.lease(warm, true, req.configDir)
        }
        onLog(`[stream] restarting session (${why ?? 'process exited'})\n`)
        this.close(warm)
      } else if ([...this.all].some((p) => p.busy && p.profileId === req.profileId && p.sessionId === req.resume)) {
        throw new ClaudeStreamStartupError('this session is already running a turn')
      }
    }
    if (this.disabled(req.profileId)) throw new ClaudeStreamStartupError('claude stream startup disabled for this account')
    const args = req.resume ? [...req.spawn.args, '--resume', req.resume] : req.spawn.args
    let proc: ClaudeStreamProcess
    try {
      proc = await this.startProcess(req.profileId, req.signature, req.watch, { ...req.spawn, args, log: onLog }, INIT_TIMEOUT_MS)
    } catch (error) {
      this.failures.set(req.profileId, (this.failures.get(req.profileId) ?? 0) + 1)
      throw error
    }
    this.failures.delete(req.profileId)
    if (this.shuttingDown) {
      proc.terminate(true)
      throw new ClaudeStreamStartupError('claude stream pool is shutting down')
    }
    proc.sessionId = req.resume
    proc.busy = true
    this.all.add(proc)
    void proc.exited.then(() => this.close(proc))
    onLog(req.resume ? '[stream] session resumed\n' : '[stream] session started\n')
    return this.lease(proc, false, req.configDir)
  }

  private lease(proc: ClaudeStreamProcess, reused: boolean, configDir: string): ClaudeStreamLease {
    let released = false
    return {
      proc,
      reused,
      release: async (healthy) => {
        if (released) return
        released = true
        proc.busy = false
        if (!healthy || !proc.isAlive || !proc.sessionId || proc.signature === '' || this.shuttingDown) {
          this.close(proc)
          return
        }
        if (!proc.transcript) proc.transcript = await claudeSessionLogAsync(configDir, proc.sessionId).catch(() => null)
        proc.stamp = await stampFiles([...proc.watch, ...(proc.transcript ? [proc.transcript] : [])])
        if (!proc.isAlive || proc.busy) return
        proc.usedAt = Date.now()
        const key = keyOf(proc.profileId, proc.sessionId)
        const previous = this.idle.get(key)
        if (previous && previous !== proc) this.close(previous)
        // Re-insert at the end: the map's order is least recently used first.
        this.idle.delete(key)
        this.idle.set(key, proc)
        proc.idleTimer = setTimeout(() => this.close(proc), IDLE_MS)
        proc.idleTimer.unref?.()
        this.trimIdle()
      }
    }
  }

  /** Closes the least recently used idle processes beyond MAX_IDLE (insertion order, not clock time). */
  private trimIdle(): void {
    const excess = this.idle.size - MAX_IDLE
    if (excess <= 0) return
    for (const proc of [...this.idle.values()].slice(0, excess)) this.close(proc)
  }

  private close(proc: ClaudeStreamProcess, force = false): void {
    for (const [key, p] of this.idle) if (p === proc) this.idle.delete(key)
    this.all.delete(proc)
    if (proc.isAlive) proc.terminate(force)
  }

  /** Account removed / signed in again: close all of its processes, running turns included. */
  retire(id: ProfileId): void {
    for (const proc of [...this.all]) if (proc.profileId === id) this.close(proc, true)
  }

  shutdownAll(): void {
    this.shuttingDown = true
    for (const proc of [...this.all]) this.close(proc)
  }

  /** CLI updated: idle processes close now, busy ones after their turn. */
  retireOnCliUpdate(): AcpRetireSummary {
    this.failures.clear()
    const summary: AcpRetireSummary = { retired: 0, deferred: 0 }
    for (const proc of [...this.all]) {
      if (proc.busy) {
        proc.signature = ''
        summary.deferred++
      } else {
        this.close(proc)
        summary.retired++
      }
    }
    return summary
  }
}

export const claudeStreamPool = new ClaudeStreamPool()
