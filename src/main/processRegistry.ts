import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ActiveProcEntry, ProfileKind } from '@shared/types'

const engines: Record<ProfileKind, readonly string[]> = {
  claude: ['claude'],
  gemini: ['agy', 'gemini'],
  codex: ['codex', 'codex-aarch64-apple-darwin', 'codex-x86_64-apple-darwin', 'codex-aarch64-unknown-linux-musl', 'codex-x86_64-unknown-linux-musl'],
  reasonix: ['reasonix'],
  kiro: ['kiro-cli', 'kiro-cli-chat']
}
const interpreters = new Set(['node', 'nodejs', 'bun', 'deno', 'sh', 'bash', 'zsh', 'python', 'python3'])

interface ProcessIdentity {
  pid: number
  pgid: number
  startedAt: number
  command: string
}

interface RegistryDeps {
  read: typeof readFileSync
  write: typeof writeFileSync
  rename: typeof renameSync
  remove: typeof rmSync
  inspect: () => Promise<ProcessIdentity[]>
  signal: (target: number, signal: NodeJS.Signals | 0) => boolean
  wait: (ms: number) => Promise<void>
}

function inspectProcesses(): Promise<ProcessIdentity[]> {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-A', '-ww', '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'command='], {
      env: { ...process.env, LC_ALL: 'C' }, timeout: 1000, maxBuffer: 16 * 1024 * 1024
    }, (error, stdout) => {
      if (error) { reject(error); return }
      const processes: ProcessIdentity[] = []
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line)
        if (!match) continue
        processes.push({ pid: Number(match[1]), pgid: Number(match[2]), startedAt: Date.parse(match[3]), command: match[4] })
      }
      resolve(processes)
    })
  })
}

function signalProcess(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(target, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function validEntry(value: unknown): value is ActiveProcEntry {
  const entry = value as Partial<ActiveProcEntry> | null
  return typeof entry?.pid === 'number' && Number.isSafeInteger(entry.pid) && entry.pid > 1 &&
    entry.pgid === entry.pid && entry.pid !== process.pid &&
    typeof entry.profileKind === 'string' && Object.hasOwn(engines, entry.profileKind) &&
    typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt > 0 &&
    typeof entry.commandHint === 'string' && (isAbsolute(entry.commandHint) || /^[\w.+-]+$/.test(entry.commandHint)) &&
    !/[\r\n\x00]/.test(entry.commandHint) &&
    (entry.threadId === null || typeof entry.threadId === 'string') &&
    (entry.stepId === null || typeof entry.stepId === 'string')
}

function matchesCommand(entry: ActiveProcEntry, command: string): boolean {
  const argv = command.trim()
  const [first = ''] = argv.split(/\s+/, 1)
  const executable = basename(first)
  const interpreted = interpreters.has(executable)
  const launch = interpreted ? argv.slice(first.length).trimStart() : argv
  const hint = basename(entry.commandHint)
  if (isAbsolute(entry.commandHint) && !interpreters.has(hint) &&
      (launch === entry.commandHint || launch.startsWith(entry.commandHint + ' '))) return true
  const candidate = interpreted ? basename(launch.split(/\s+/, 1)[0]) : executable
  return !!candidate && !interpreters.has(candidate) &&
    (candidate === hint || engines[entry.profileKind].some((engine) =>
      candidate === engine || /\.(?:js|cjs|mjs)$/.test(candidate) && candidate.replace(/\.[^.]+$/, '') === engine))
}

interface TrackedGroup {
  stop(force?: boolean): void
  finish(): Promise<void>
}

export class ProcessRegistry {
  private readonly file: string
  private readonly deps: RegistryDeps
  private readonly entries = new Map<number, ActiveProcEntry>()
  private readonly groups = new Set<TrackedGroup>()

  constructor(userData: string, overrides: Partial<RegistryDeps> = {}) {
    this.file = join(userData, 'active-procs.json')
    this.deps = {
      read: readFileSync, write: writeFileSync, rename: renameSync, remove: rmSync,
      inspect: inspectProcesses, signal: signalProcess, wait: sleep, ...overrides
    }
  }

  private writeEntries(): void {
    const tmp = join(dirname(this.file), `active-procs.${randomUUID()}.tmp`)
    try {
      this.deps.write(tmp, JSON.stringify([...this.entries.values()]), { flag: 'wx', mode: 0o600, flush: true })
      this.deps.rename(tmp, this.file)
    } catch (error) {
      try { this.deps.remove(tmp, { force: true }) } catch { /* Preserve the original error. */ }
      console.warn('[processRegistry] could not save process registry', error)
    }
  }

  register(entry: ActiveProcEntry): void {
    if (!validEntry(entry)) return
    this.entries.set(entry.pid, entry)
    this.writeEntries()
  }

  unregister(entry: ActiveProcEntry): void {
    if (this.entries.get(entry.pid) !== entry) return
    this.entries.delete(entry.pid)
    this.writeEntries()
  }

  private async waitForExit(pgid: number, timeout: number): Promise<boolean> {
    for (let remaining = timeout; this.deps.signal(-pgid, 0); remaining -= 50) {
      if (remaining <= 0) return false
      await this.deps.wait(Math.min(50, remaining))
    }
    return true
  }

  track(entry: ActiveProcEntry, graceMs: number): TrackedGroup {
    this.register(entry)
    let termination: Promise<void> | undefined
    const send = (signal: NodeJS.Signals | 0) => this.deps.signal(-entry.pgid, signal)
    const group: TrackedGroup = {
      stop: (force = false) => {
        // A forced stop can escalate an existing graceful stop immediately.
        if (termination) {
          if (force && this.groups.has(group)) {
            try { send('SIGKILL') } catch (error) { console.warn('[processRegistry] force stop failed', error) }
          }
          return
        }
        termination = (async () => {
          try {
            if (send(force ? 'SIGKILL' : 'SIGTERM') && !await this.waitForExit(entry.pgid, force ? 500 : graceMs) && !force) {
              if (send('SIGKILL')) await this.waitForExit(entry.pgid, 500)
            }
            if (!send(0)) this.unregister(entry)
          } catch (error) {
            console.warn('[processRegistry] process group cleanup failed', error)
          } finally {
            this.groups.delete(group)
          }
        })()
      },
      finish: () => {
        group.stop()
        return termination!
      }
    }
    this.groups.add(group)
    return group
  }

  async drain(): Promise<void> {
    await Promise.all([...this.groups].map((group) => group.finish()))
  }

  async reapOrphans(): Promise<void> {
    let entries: ActiveProcEntry[]
    try {
      const raw: unknown = JSON.parse(this.deps.read(this.file, 'utf8') as string)
      entries = Array.isArray(raw) ? raw.filter(validEntry) : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      entries = []
    }
    try {
      if (!entries.length) return
      const before = await this.deps.inspect()
      const reaping = new Map<number, ProcessIdentity>()
      for (const entry of entries) {
        if (reaping.has(entry.pgid)) continue
        const leader = before.find((candidate) => candidate.pid === entry.pid && candidate.pgid === entry.pgid)
        // ps exposes whole seconds. Allow for exec crossing the next second after spawn.
        if (!leader || !Number.isFinite(leader.startedAt) || Math.abs(leader.startedAt - entry.startedAt) >= 1000 || !matchesCommand(entry, leader.command)) continue
        try {
          if (this.deps.signal(leader.pid, 0) && this.deps.signal(-leader.pgid, 'SIGTERM')) reaping.set(leader.pgid, leader)
        } catch (error) {
          console.warn('[processRegistry] orphan termination failed', error)
        }
      }
      if (!reaping.size) return
      await this.deps.wait(1000)
      const after = await this.deps.inspect()
      const forced: Promise<boolean>[] = []
      for (const [pgid, leader] of reaping) {
        const currentLeader = after.find((candidate) => candidate.pid === leader.pid)
        if (currentLeader && (currentLeader.pgid !== pgid || currentLeader.startedAt !== leader.startedAt ||
            currentLeader.command !== leader.command)) continue
        // Once TERM removes the leader, require a surviving member observed in the original group.
        const sameGroup = !!currentLeader || after.some((candidate) => candidate.pgid === pgid &&
          Number.isFinite(candidate.startedAt) && before.some((prior) => prior.pgid === pgid &&
            prior.pid === candidate.pid && prior.startedAt === candidate.startedAt && prior.command === candidate.command))
        if (!sameGroup) continue
        try {
          if (this.deps.signal(-pgid, 'SIGKILL')) forced.push(this.waitForExit(pgid, 500))
        } catch (error) {
          console.warn('[processRegistry] orphan force stop failed', error)
        }
      }
      await Promise.all(forced)
    } catch (error) {
      console.warn('[processRegistry] could not inspect orphan process groups', error)
    } finally {
      this.writeEntries()
    }
  }
}

let registry: ProcessRegistry | undefined

export function initProcessRegistry(userData: string): ProcessRegistry {
  registry = new ProcessRegistry(userData)
  return registry
}

export function trackAgentProcess(
  pid: number | undefined, bin: string, metadata: Pick<ActiveProcEntry, 'threadId' | 'stepId' | 'profileKind' | 'startedAt'>, graceMs: number
): TrackedGroup | undefined {
  if (!registry || !pid || pid <= 1 || process.platform === 'win32') return
  // Preserve a trusted executable path with spaces so ps's flattened argv can still be matched.
  const commandHint = isAbsolute(bin) && /\s/.test(bin) ? bin : basename(bin)
  return registry.track({ pid, pgid: pid, commandHint, ...metadata }, graceMs)
}
