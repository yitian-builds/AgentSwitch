import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ActiveProcEntry, ProfileKind } from '@shared/types'

import type { SentinelProcessEntry } from '@shared/sentinel'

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
  ppid?: number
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
  workingDirs: (pids: number[]) => Promise<Map<number, string>>
  signal: (target: number, signal: NodeJS.Signals | 0) => boolean
  wait: (ms: number) => Promise<void>
}

function inspectProcesses(): Promise<ProcessIdentity[]> {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'command='], {
      env: { ...process.env, LC_ALL: 'C' }, timeout: 1000, maxBuffer: 16 * 1024 * 1024
    }, (error, stdout) => {
      if (error) { reject(error); return }
      const processes: ProcessIdentity[] = []
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line)
        if (!match) continue
        processes.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), startedAt: Date.parse(match[4]), command: match[5] })
      }
      resolve(processes)
    })
  })
}

function inspectWorkingDirs(pids: number[]): Promise<Map<number, string>> {
  if (!pids.length) return Promise.resolve(new Map())
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], {
      timeout: 1000, maxBuffer: 1024 * 1024
    }, (error, stdout) => {
      const result = new Map<number, string>()
      // lsof returns 1 if some of the requested processes have already exited.
      if (error && error.code !== 1) { resolve(result); return }
      let pid = 0
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        if (pid && line.startsWith('n/')) result.set(pid, line.slice(1))
      }
      resolve(result)
    })
  })
}

interface StepWindow {
  threadId: string
  stepId: string
  cwd: string
  startedAt: number
  endedAt?: number
  descendants: Map<number, ProcessIdentity>
}
const sameIdentity = (a: ProcessIdentity | undefined, b: ProcessIdentity): boolean =>
  a?.pid === b.pid && a.startedAt === b.startedAt && a.command === b.command
const sameProcess = (a: ProcessIdentity | undefined, b: ProcessIdentity): boolean =>
  a?.pgid === b.pgid && sameIdentity(a, b)
const within = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const external = (path: string): boolean => path.startsWith('/Volumes/')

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

interface LeftoverProcess {
  entry: SentinelProcessEntry
  identity: ProcessIdentity
  step: StepWindow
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
  private readonly windows = new Map<string, StepWindow>()
  private readonly leftovers = new Map<number, LeftoverProcess>()
  private readonly cleaned = new Map<string, number>()
  private scanning: Promise<void> | undefined
  private changed: () => void = () => {}

  constructor(userData: string, overrides: Partial<RegistryDeps> = {}) {
    this.file = join(userData, 'active-procs.json')
    this.deps = {
      read: readFileSync, write: writeFileSync, rename: renameSync, remove: rmSync,
      inspect: inspectProcesses, workingDirs: inspectWorkingDirs, signal: signalProcess, wait: sleep, ...overrides
    }
  }

  onSentinelChange(changed: () => void): void { this.changed = changed }

  beginStep(ref: Pick<StepWindow, 'threadId' | 'stepId' | 'cwd' | 'startedAt'>): void {
    this.windows.set(ref.stepId, { ...ref, descendants: new Map() })
    void this.scanLeftovers()
  }

  endStep(stepId: string, endedAt = Date.now()): void {
    const step = this.windows.get(stepId)
    if (!step) return
    step.endedAt = endedAt
    if (this.scanning) void this.scanning.then(() => this.scanLeftovers())
    else void this.scanLeftovers()
  }

  private countCleaned(threadId: string | null): void {
    if (!threadId) return
    this.cleaned.set(threadId, (this.cleaned.get(threadId) ?? 0) + 1)
    if (this.cleaned.size > 500) this.cleaned.delete(this.cleaned.keys().next().value!)
  }

  cleanedCount(threadId: string): number { return this.cleaned.get(threadId) ?? 0 }

  processes(stalled: ReadonlySet<string>): SentinelProcessEntry[] {
    return [
      ...[...this.entries.values()].map((entry): SentinelProcessEntry => ({
        pid: entry.pid, pgid: entry.pgid, threadId: entry.threadId ?? '', stepId: entry.stepId ?? undefined,
        cwd: entry.cwd ?? '', command: entry.commandHint, startedAt: entry.startedAt,
        isExternalVolume: external(entry.cwd ?? ''), status: entry.stepId && stalled.has(entry.stepId) ? 'stalled' : 'running'
      })),
      ...[...this.leftovers.values()].map(({ entry }) => entry)
    ]
  }

  scanLeftovers(): Promise<void> {
    if (this.scanning) return this.scanning
    if (!this.windows.size) return Promise.resolve()
    this.scanning = this.scan().catch(() => {}).finally(() => { this.scanning = undefined })
    return this.scanning
  }

  private async scan(): Promise<void> {
    const snapshot = await this.deps.inspect()
    const byPid = new Map(snapshot.map((proc) => [proc.pid, proc]))
    const tracked = new Set([...this.entries.values()].map((entry) => entry.pgid))
    const roots = new Map([...this.entries.values()].flatMap((entry) => {
      const process = byPid.get(entry.pid)
      const step = entry.stepId ? this.windows.get(entry.stepId) : undefined
      return step && !step.endedAt && process?.pgid === entry.pgid &&
        Math.abs(process.startedAt - entry.startedAt) < 1000 && matchesCommand(entry, process.command)
        ? [[entry.pid, step] as const] : []
    }))
    // A time/cwd match alone cannot tell an agent subprocess from a user's terminal.
    // Require observed ancestry to a registered step while the child was still attached.
    for (const process of snapshot) {
      if (process.pid <= 1 || process.ppid === 1 || !Number.isFinite(process.startedAt)) continue
      let parent = process.ppid
      for (let depth = 0; parent && parent > 1 && depth < 64; depth++) {
        const step = roots.get(parent)
        if (step) {
          if (process.startedAt >= Math.floor(step.startedAt / 1000) * 1000 && step.descendants.size < 1024) {
            step.descendants.set(process.pid, process)
          }
          break
        }
        parent = byPid.get(parent)?.ppid
      }
    }

    const candidates: { identity: ProcessIdentity; step: StepWindow }[] = []
    for (const [id, step] of this.windows) {
      if (!step.endedAt) continue
      for (const identity of step.descendants.values()) {
        const current = byPid.get(identity.pid)
        if (!current || current.ppid !== 1 || current.pgid !== current.pid || tracked.has(current.pgid) ||
            !sameIdentity(identity, current) || identity.startedAt > step.endedAt || identity.pid === process.pid) continue
        candidates.push({ identity: current, step })
      }
      if (Date.now() - step.endedAt > 60 * 60_000 && !candidates.some((candidate) => candidate.step === step)) {
        this.windows.delete(id)
      }
    }
    const cwds = await this.deps.workingDirs(candidates.map(({ identity }) => identity.pid).slice(0, 128))
    const pending = new Map<number, LeftoverProcess>()
    for (const { identity, step } of candidates) {
      const cwd = cwds.get(identity.pid)
      if (!cwd || (!within(step.cwd, cwd) && !external(cwd))) continue
      pending.set(identity.pid, { identity, step, entry: {
        pid: identity.pid, pgid: identity.pgid, threadId: step.threadId, stepId: step.stepId, cwd,
        command: identity.command.trim().split(/\s+/, 1)[0].slice(0, 200),
        startedAt: identity.startedAt, isExternalVolume: external(cwd), status: 'orphan'
      } })
    }
    const changed = pending.size !== this.leftovers.size ||
      [...pending].some(([pid, candidate]) => !sameProcess(this.leftovers.get(pid)?.identity, candidate.identity))
    this.leftovers.clear()
    for (const [pid, candidate] of pending) this.leftovers.set(pid, candidate)
    if (changed) this.changed()
  }

  async cleanOrphans(pids: readonly number[]): Promise<number> {
    const requested = [...new Set(pids)].flatMap((pid) => this.leftovers.get(pid) ?? [])
    if (!requested.length) return 0
    const cwds = await this.deps.workingDirs(requested.map(({ entry }) => entry.pid))
    const current = await this.deps.inspect()
    const exiting: Promise<boolean>[] = []
    for (const item of requested) {
      const { entry, identity, step } = item
      const leader = current.find((candidate) => candidate.pid === entry.pid)
      if (this.leftovers.get(entry.pid) !== item || !leader || leader.ppid !== 1 || !sameProcess(leader, identity) ||
          cwds.get(entry.pid) !== entry.cwd || this.entries.has(entry.pgid)) continue
      // The negative group signal is safe only if every member has verified step ancestry.
      if (current.some((member) => member.pgid === entry.pgid &&
          !sameIdentity(step.descendants.get(member.pid), member))) continue
      try {
        if (!this.deps.signal(-entry.pgid, 'SIGTERM')) continue
        this.leftovers.delete(entry.pid)
        exiting.push(this.waitForExit(entry.pgid, 500).then((gone) => {
          if (gone) this.countCleaned(entry.threadId)
          return gone
        }).catch(() => false))
      } catch { /* Permissions or process identity can change while selecting entries. */ }
    }
    if (!exiting.length) return 0
    const cleaned = (await Promise.all(exiting)).filter(Boolean).length
    if (cleaned < exiting.length) await this.scanLeftovers()
    this.changed()
    return cleaned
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
    this.changed()
    if (entry.stepId) void this.scanLeftovers()
  }

  unregister(entry: ActiveProcEntry): void {
    if (this.entries.get(entry.pid) !== entry) return
    this.entries.delete(entry.pid)
    this.writeEntries()
    this.changed()
  }

  private async waitForExit(pgid: number, timeout: number): Promise<boolean> {
    for (let remaining = timeout; this.deps.signal(-pgid, 0); remaining -= 50) {
      if (remaining <= 0) return false
      await this.deps.wait(Math.min(50, remaining))
    }
    return true
  }

  track(entry: ActiveProcEntry, graceMs: number): TrackedGroup {
    if (!validEntry(entry)) return { stop: () => {}, finish: async () => {} }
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
            const signaled = send(0) && send(force ? 'SIGKILL' : 'SIGTERM')
            if (signaled && !await this.waitForExit(entry.pgid, force ? 500 : graceMs) && !force) {
              if (send('SIGKILL')) await this.waitForExit(entry.pgid, 500)
            }
            if (!send(0)) {
              if (signaled) this.countCleaned(entry.threadId)
              this.unregister(entry)
            }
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

export const activeProcessRegistry = (): ProcessRegistry | undefined => registry

export function initProcessRegistry(userData: string): ProcessRegistry {
  registry = new ProcessRegistry(userData)
  return registry
}

export function trackAgentProcess(
  pid: number | undefined, bin: string, metadata: Pick<ActiveProcEntry, 'threadId' | 'stepId' | 'profileKind' | 'startedAt' | 'cwd'>, graceMs: number
): TrackedGroup | undefined {
  if (!registry || !pid || pid <= 1 || process.platform === 'win32') return
  // Preserve a trusted executable path with spaces so ps's flattened argv can still be matched.
  const commandHint = isAbsolute(bin) && /\s/.test(bin) ? bin : basename(bin)
  return registry.track({ pid, pgid: pid, commandHint, ...metadata }, graceMs)
}
