import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { atomicWrite } from './chatStore'
import { boundedEvidence, checkedCommandMatches, collectRunActivity, executionCommands } from '@shared/executionVerify'
import type { ExecutionVerification, RoutineExecutionReceipt, RoutineTaskSpec, StallState } from '@shared/sentinel'
import type { AgentEvent, ChatEvent } from '@shared/types'

type StepRef = Pick<StallState, 'threadId' | 'turnId' | 'stepId'>
type WatchState = StepRef & {
  lastEventAt: number
  permissions: Set<string>
  tools: Map<string, string>
  stall: StallState | null
  alerted: boolean
}

export class StallWatchdog {
  private readonly steps = new Map<string, WatchState>()
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly emit: (state: StallState) => void,
    private readonly alert: (state: StallState) => void,
    private readonly thresholdMs = 180_000,
    private readonly now = Date.now,
    private readonly inspect?: () => void
  ) {}

  start(ref: StepRef): void {
    this.steps.set(ref.stepId, { ...ref, lastEventAt: this.now(), permissions: new Set(), tools: new Map(), stall: null, alerted: false })
    if (this.timer) return
    this.timer = setInterval(() => { this.scan(); this.inspect?.() }, 15_000)
    this.timer.unref()
  }

  touch(stepId: string, event: AgentEvent): void {
    const state = this.steps.get(stepId)
    if (!state) return
    if (event.t === 'permission') state.permissions.add(event.requestId)
    if (event.t === 'permission_resolved') state.permissions.delete(event.requestId)
    if (event.t === 'activity') {
      if (event.status === 'running') state.tools.set(event.id ?? event.target, (event.detail?.tool ?? event.type).slice(0, 100))
      else state.tools.delete(event.id ?? event.target)
    }
    // Telemetry and control frames can continue while a model or tool is stuck.
    if (event.t === 'activity' || event.t === 'permission' || event.t === 'permission_resolved' ||
        event.t === 'output' || event.t === 'other_event' && event.kind !== 'stdout' && event.kind !== 'unparsed' || event.t === 'error' ||
        ((event.t === 'text' || event.t === 'thinking') && event.delta)) {
      state.lastEventAt = this.now()
      this.clear(state)
    }
  }

  private clear(state: WatchState, aborted = false): void {
    if (!state.stall) return
    const cleared: StallState = { ...state.stall, activeTool: null, silentMs: 0, ...(aborted ? { aborted: true } : {}) }
    state.stall = null
    this.emit(cleared)
  }

  scan(at = this.now()): void {
    for (const state of this.steps.values()) {
      const silentMs = at - state.lastEventAt
      if (state.permissions.size || state.stall || silentMs < this.thresholdMs) continue
      const { threadId, turnId, stepId } = state
      const stall = { threadId, turnId, stepId, silentMs, activeTool: [...state.tools.values()].at(-1) ?? null, since: state.lastEventAt }
      state.stall = stall
      this.emit(stall)
      if (!state.alerted) {
        state.alerted = true
        this.alert(stall)
      }
    }
  }

  current(): StallState[] {
    return [...this.steps.values()].flatMap((step) => step.stall ? [{ ...step.stall, silentMs: this.now() - step.lastEventAt }] : [])
  }

  finish(stepId: string, aborted = false): void {
    const state = this.steps.get(stepId)
    if (!state) return
    this.clear(state, aborted)
    this.steps.delete(stepId)
    if (!this.steps.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}

const ROUTINE_ID = /^[a-zA-Z0-9_-]{1,80}$/
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const TICK_MS = 30_000
const MAX_RECEIPTS = 50
type StoredRoutine = RoutineTaskSpec & { scheduleSince: number }
type RunActivities = Parameters<typeof collectRunActivity>[0]

export function parseRoutineSpec(value: unknown): RoutineTaskSpec {
  const s = value as Partial<RoutineTaskSpec> | null
  const schedule = s?.schedule
  if (!s || typeof s.id !== 'string' || !ROUTINE_ID.test(s.id) ||
      typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120 ||
      typeof s.profileId !== 'string' || !s.profileId || s.profileId.length > 120 ||
      typeof s.projectDir !== 'string' || !isAbsolute(s.projectDir) || s.projectDir.length > 4096 || s.projectDir.includes('\0') ||
      typeof s.prompt !== 'string' || !s.prompt.trim() || s.prompt.length > 100_000 ||
      typeof s.enabled !== 'boolean' || (s.model != null && (typeof s.model !== 'string' || s.model.length > 200)) ||
      (s.expectedChecks !== undefined && (!Array.isArray(s.expectedChecks) || s.expectedChecks.length > 20 ||
        s.expectedChecks.some((check) => typeof check !== 'string' || !check.trim() || check.length > 200))) ||
      !schedule || !['manual', 'daily', 'interval'].includes(schedule.kind) ||
      (schedule.kind === 'daily' && (typeof schedule.timeHHMM !== 'string' || !CLOCK.test(schedule.timeHHMM))) ||
      (schedule.kind === 'interval' && (!Number.isSafeInteger(schedule.intervalMinutes) ||
        schedule.intervalMinutes! < 1 || schedule.intervalMinutes! > 525600))) throw new Error('Invalid routine')
  return {
    id: s.id, name: s.name.trim(), projectDir: s.projectDir, profileId: s.profileId, model: s.model ?? null,
    prompt: s.prompt.trim(), enabled: s.enabled, expectedChecks: s.expectedChecks?.map((check) => check.trim()),
    schedule: schedule.kind === 'interval' ? { kind: 'interval', intervalMinutes: schedule.intervalMinutes } :
      schedule.kind === 'daily' ? { kind: 'daily', timeHHMM: schedule.timeHHMM } : { kind: 'manual' }
  }
}

export function nextRoutineDue(schedule: RoutineTaskSpec['schedule'], anchor: number): number | null {
  if (schedule.kind === 'manual') return null
  if (schedule.kind === 'interval') return anchor + schedule.intervalMinutes! * 60_000
  const [hour, minute] = schedule.timeHHMM!.split(':').map(Number)
  const day = new Date(anchor)
  day.setHours(hour, minute, 0, 0)
  if (day.getTime() <= anchor) {
    day.setDate(day.getDate() + 1)
    day.setHours(hour, minute, 0, 0)
  }
  return day.getTime()
}

const priority = { verified: 0, unverified: 1, contradicted: 2 } as const
type RoutineStep = { status?: string; verification?: ExecutionVerification; runs: RunActivities }
type ActiveRoutine = {
  turnId: string
  resolve: (status: 'done' | 'stopped' | 'error') => void
  steps: Map<string, RoutineStep>
  stalled: Set<string>
  stalledAborted: boolean
  paused: boolean
}
interface RoutineOptions {
  launch(spec: RoutineTaskSpec, threadId: string, turnId: string): Promise<unknown>
  acquire(token: string): void
  release(token: string): void
  alert(receipt: RoutineExecutionReceipt, name: string): void
  changed(): void
  stopPaused(threadId: string): void
  orphanCleanedCount(threadId: string): number
  now?: () => number
  redact?: (cmd: string) => string
}

export class RoutineScheduler {
  private readonly dir: string
  private readonly file: string
  private readonly now: () => number
  private readonly active = new Map<string, ActiveRoutine>()
  private readonly running = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private shuttingDown = false

  constructor(userData: string, private readonly deps: RoutineOptions) {
    this.dir = join(userData, 'sentinel')
    this.file = join(this.dir, 'routines.json')
    this.now = deps.now ?? Date.now
  }

  private read(path: string): unknown[] {
    try {
      const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!Array.isArray(data)) throw new Error('Invalid routine storage')
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private write(path: string, data: unknown): void {
    mkdirSync(path === this.file ? this.dir : join(this.dir, 'receipts'), { recursive: true })
    atomicWrite(path, JSON.stringify(data))
  }

  private stored(): StoredRoutine[] {
    return this.read(this.file).map((value) => {
      const spec = parseRoutineSpec(value)
      const raw = value as Partial<StoredRoutine>
      const lastRunAt = Number.isSafeInteger(raw.lastRunAt) && raw.lastRunAt! > 0 ? raw.lastRunAt : undefined
      return { ...spec, lastRunAt, scheduleSince: Number.isSafeInteger(raw.scheduleSince) && raw.scheduleSince! > 0
        ? raw.scheduleSince! : lastRunAt ?? this.now() }
    })
  }

  routines(): RoutineTaskSpec[] {
    return this.stored().map(({ scheduleSince: _, ...spec }) => spec)
  }

  save(value: unknown): RoutineTaskSpec {
    const spec = parseRoutineSpec(value)
    const entries = this.stored()
    const prior = entries.find((item) => item.id === spec.id)
    const scheduleSince = prior && prior.enabled === spec.enabled && JSON.stringify(prior.schedule) === JSON.stringify(spec.schedule)
      ? prior.scheduleSince : this.now()
    const result = { ...spec, lastRunAt: prior?.lastRunAt }
    this.write(this.file, [...entries.filter((item) => item.id !== spec.id), { ...result, scheduleSince }])
    this.deps.changed()
    return result
  }

  remove(id: string): boolean {
    if (this.running.has(id)) return false
    const entries = this.stored()
    if (!entries.some((spec) => spec.id === id)) return false
    this.write(this.file, entries.filter((spec) => spec.id !== id))
    // Retain historical receipts if the routine is removed.
    this.deps.changed()
    return true
  }

  receipts(id: string): RoutineExecutionReceipt[] {
    if (!ROUTINE_ID.test(id)) throw new Error('Invalid routine ID')
    return this.read(join(this.dir, 'receipts', id + '.json')) as RoutineExecutionReceipt[]
  }

  private record(spec: RoutineTaskSpec, receipt: RoutineExecutionReceipt): RoutineExecutionReceipt {
    this.write(join(this.dir, 'receipts', spec.id + '.json'), [receipt, ...this.receipts(spec.id)].slice(0, MAX_RECEIPTS))
    if (receipt.outcome !== 'confirmed-success') this.deps.alert(receipt, spec.name)
    this.deps.changed()
    return receipt
  }

  start(): void {
    if (this.timer) return
    const tick = (startup: boolean) => {
      try { this.tick(startup) } catch (error) { console.warn('[sentinel] routine schedule:', error) }
    }
    tick(true)
    this.timer = setInterval(() => tick(false), TICK_MS)
    this.timer.unref()
  }

  stop(): void {
    this.shuttingDown = true
    clearInterval(this.timer)
    this.timer = undefined
  }

  tick(startup = false): void {
    if (this.shuttingDown) return
    const now = this.now()
    for (const spec of this.stored()) {
      if (!spec.enabled || this.running.has(spec.id) || spec.schedule.kind === 'manual') continue
      const prior = this.receipts(spec.id)[0]
      const anchor = Math.max(spec.scheduleSince, spec.lastRunAt ?? 0, prior?.outcome === 'missed' ? prior.finishedAt : 0)
      const due = nextRoutineDue(spec.schedule, anchor)
      if (due === null || now < due) continue
      if (startup || now - due > 2 * TICK_MS) {
        const runId = randomUUID()
        this.record(spec, { runId, routineId: spec.id, threadId: '', startedAt: due, finishedAt: now,
          outcome: 'missed', verification: this.summarize(runId, [], [], false), orphanCleanedCount: 0, summary: 'sentinel.outcome.missed' })
      } else {
        void this.run(spec.id).catch((error) => console.warn('[sentinel] routine run:', error))
      }
    }
  }

  observe(event: ChatEvent): void {
    const run = this.active.get(event.threadId)
    if (!run || run.turnId !== event.turnId) return
    if (event.kind === 'sentinel-stall') {
      if (event.silentMs > 0) run.stalled.add(event.stepId)
      else {
        run.stalled.delete(event.stepId)
        if (event.aborted) run.stalledAborted = true
      }
    }
    if (event.kind === 'paused') {
      run.paused = true
      this.deps.stopPaused(event.threadId)
    }
    if (event.kind === 'turn-end') {
      run.resolve(event.status)
      return
    }
    if (event.kind !== 'agent' && event.kind !== 'step-end') return
    const step: RoutineStep = run.steps.get(event.stepId) ?? { runs: new Map() }
    run.steps.set(event.stepId, step)
    if (event.kind === 'agent') collectRunActivity(step.runs, event.event)
    else {
      step.status = event.status
      step.verification = event.verification
      if (event.status === 'stopped' && run.stalled.has(event.stepId)) run.stalledAborted = true
    }
  }

  private summarize(
    stepId: string, steps: ExecutionVerification[], commands: ReturnType<typeof executionCommands>, checksPassed: boolean
  ): ExecutionVerification {
    const status = steps.reduce<ExecutionVerification['status']>((worst, step) =>
      priority[step.status] > priority[worst] ? step.status : worst, 'verified')
    return {
      stepId, claims: [...new Set(steps.flatMap((step) => step.claims))],
      evidence: { commands: boundedEvidence(commands, this.deps.redact), modifiedFilesCount: steps.reduce((n, s) => n + s.evidence.modifiedFilesCount, 0) },
      status: status === 'contradicted' ? status : checksPassed && (!steps.length || status === 'verified') ? 'verified' : 'unverified',
      mismatchReasons: [...new Set([...steps.flatMap((step) => step.mismatchReasons),
        ...(!checksPassed ? ['sentinel.reason.expected'] : [])])]
    }
  }

  async run(id: string): Promise<RoutineExecutionReceipt> {
    if (this.shuttingDown || this.running.has(id)) throw new Error('Routine unavailable or already running')
    const entries = this.stored()
    const spec = entries.find((item) => item.id === id)
    if (!spec) throw new Error('Unknown routine')
    const startedAt = this.now()
    const threadId = randomUUID()
    const runId = randomUUID()
    const token = 'routine:' + runId
    let resolve!: ActiveRoutine['resolve']
    const done = new Promise<'done' | 'stopped' | 'error'>((complete) => { resolve = complete })
    const run: ActiveRoutine = { turnId: runId, resolve, steps: new Map(), stalled: new Set(), stalledAborted: false, paused: false }
    this.running.add(id)
    this.active.set(threadId, run)
    try {
      this.write(this.file, entries.map((item) => item.id === id ? { ...item, lastRunAt: startedAt } : item))
      this.deps.acquire(token)
      this.deps.changed()
      let status: 'done' | 'stopped' | 'error'
      try {
        await this.deps.launch(spec, threadId, runId)
        status = await done
      } catch {
        status = 'error'
      }
      const steps = [...run.steps.values()]
      const evidence = steps.flatMap((step) => step.verification ? [step.verification] : [])
      const commands = steps.flatMap((step) => executionCommands(step.runs.values()))
      const expected = spec.expectedChecks ?? []
      const expectedExits = expected.map((check) =>
        commands.filter((command) => checkedCommandMatches(command.cmd, check)).at(-1)?.exitCode)
      const requiredFailed = expectedExits.some((code) => typeof code === 'number' && code !== 0)
      const checksPassed = expected.length ? expectedExits.every((code) => code === 0) : evidence.length > 0
      const verification = this.summarize(runId, evidence, commands, checksPassed)
      if (requiredFailed) {
        verification.status = 'contradicted'
        verification.mismatchReasons = verification.mismatchReasons.filter((reason) => reason !== 'sentinel.reason.expected')
        verification.mismatchReasons.push('sentinel.reason.expectedFailed')
      }
      const outcome = run.stalledAborted || (status === 'stopped' && run.stalled.size) ? 'stalled-aborted' :
        status !== 'done' || run.paused || verification.status === 'contradicted' || steps.some((step) => step.status === 'error' || step.status === 'stopped') ? 'failed' :
          verification.status === 'verified' ? 'confirmed-success' : 'unverified-success'
      return this.record(spec, { runId, routineId: id, threadId, startedAt, finishedAt: this.now(), outcome, verification,
        orphanCleanedCount: this.deps.orphanCleanedCount(threadId), summary: 'sentinel.outcome.' + outcome })
    } finally {
      this.deps.release(token)
      this.running.delete(id)
      this.active.delete(threadId)
      this.deps.changed()
    }
  }
}
