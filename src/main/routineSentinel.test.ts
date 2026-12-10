import { mkdtempSync, readdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoutineScheduler, StallWatchdog } from './routineSentinel'
import type { RoutineTaskSpec } from '@shared/sentinel'

const ref = { threadId: 'example-thread', turnId: 'example-turn', stepId: 'example-step' }
const epoch = 1_800_000_000_000
const example: RoutineTaskSpec = {
  id: 'example', name: 'Sample checks', projectDir: '/fixtures/example', profileId: 'claude-fixture',
  prompt: 'Run example checks', schedule: { kind: 'interval', intervalMinutes: 2 },
  enabled: true, expectedChecks: ['vitest']
}
let dir: string

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentswitch-sentinel-')) })
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

describe('StallWatchdog', () => {
  it('pauses for approval, resumes timing, clears progress and alerts once', () => {
    vi.useFakeTimers()
    let now = epoch
    const emit = vi.fn()
    const alert = vi.fn()
    const watch = new StallWatchdog(emit, alert, 180_000, () => now)
    watch.start(ref)
    watch.touch(ref.stepId, { t: 'activity', id: 'call', target: 'example', type: 'tool', status: 'running', detail: { tool: 'mcp__fixture__read' } })
    now += 170_000
    watch.touch(ref.stepId, { t: 'permission', requestId: 'example', kind: 'approval', title: 'fixture', options: [], expiresAt: now + 500_000 })
    now += 360_000
    watch.scan()
    expect(emit).not.toHaveBeenCalled()
    watch.touch(ref.stepId, { t: 'permission_resolved', requestId: 'example', by: 'user', outcome: 'selected' })
    now += 179_999
    watch.scan()
    expect(emit).not.toHaveBeenCalled()
    now++
    watch.scan()
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ activeTool: 'mcp__fixture__read', silentMs: 180_000 }))
    watch.touch(ref.stepId, { t: 'text', delta: 'Resumed' })
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ silentMs: 0 }))
    now += 180_000
    watch.scan()
    expect(alert).toHaveBeenCalledTimes(1)
    watch.finish(ref.stepId, true)
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ silentMs: 0, aborted: true }))
    expect(watch.current()).toEqual([])
  })
})

function fixture(now: () => number, outcome: 'passed' | 'missing' | 'failed' | 'stalled' | 'checkFailed' = 'passed') {
  const alert = vi.fn()
  const acquire = vi.fn()
  const release = vi.fn()
  const launch = vi.fn(async (_spec, threadId: string, turnId: string) => {
    const ids = { ...ref, threadId, turnId }
    if (outcome === 'passed' || outcome === 'checkFailed') scheduler.observe({ kind: 'agent', ...ids, event: {
      t: 'activity', type: 'run', target: 'fixture', status: 'done',
      detail: { input: 'npx vitest run', exitCode: outcome === 'checkFailed' ? 1 : 0 }
    } })
    if (outcome === 'stalled') {
      scheduler.observe({ kind: 'sentinel-stall', ...ids, activeTool: null, since: now() - 180_000, silentMs: 180_000 })
      scheduler.observe({ kind: 'sentinel-stall', ...ids, activeTool: null, since: now() - 180_000, silentMs: 0, aborted: true })
    }
    scheduler.observe({ kind: 'turn-end', threadId, turnId, status: outcome === 'failed' ? 'error' : outcome === 'stalled' ? 'stopped' : 'done' })
  })
  const scheduler = new RoutineScheduler(dir, {
    now, launch, alert, acquire, release, changed: () => {}, stopPaused: () => {}, orphanCleanedCount: () => 2
  })
  return { scheduler, launch, alert, acquire, release }
}

describe('RoutineScheduler', () => {
  it('runs a due schedule only once, checks commands even without claims, and persists a private receipt', async () => {
    let now = epoch
    const { scheduler, launch, alert, acquire, release } = fixture(() => now)
    scheduler.save(example)
    scheduler.tick()
    expect(launch).not.toHaveBeenCalled()
    now += 120_000
    scheduler.tick()
    scheduler.tick()
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
    expect(launch).toHaveBeenCalledTimes(1)
    expect(release.mock.calls).toEqual(acquire.mock.calls)
    expect(alert).not.toHaveBeenCalled()
    expect(scheduler.receipts(example.id)[0]).toMatchObject({
      threadId: launch.mock.calls[0][1], startedAt: now, outcome: 'confirmed-success', orphanCleanedCount: 2,
      verification: { status: 'verified', claims: [] }
    })
    const receipts = join(dir, 'sentinel', 'receipts')
    expect(readdirSync(receipts)).toEqual(['example.json'])
    expect(JSON.parse(readFileSync(join(receipts, 'example.json'), 'utf8'))).toHaveLength(1)
  })

  it('marks an elapsed startup schedule missed once without making a conversation', () => {
    let now = epoch
    const { scheduler } = fixture(() => now)
    scheduler.save(example)
    now += 600_000
    const restarted = fixture(() => now)
    restarted.scheduler.tick(true)
    restarted.scheduler.tick(true)
    expect(restarted.launch).not.toHaveBeenCalled()
    expect(restarted.alert).toHaveBeenCalledTimes(1)
    expect(restarted.scheduler.receipts(example.id)).toEqual([expect.objectContaining({ outcome: 'missed', threadId: '' })])
  })

  it.each([['missing', 'unverified-success'], ['failed', 'failed'], ['checkFailed', 'failed'], ['stalled', 'stalled-aborted']] as const)(
    'records and alerts when the run is %s', async (mode, outcome) => {
      const { scheduler, alert } = fixture(() => epoch, mode)
      scheduler.save(example)
      expect(await scheduler.run(example.id)).toMatchObject({ outcome })
      expect(alert).toHaveBeenCalledTimes(1)
    })

  it('keeps only the newest 50 receipts and retains them when a routine is removed', async () => {
    let now = epoch
    const { scheduler } = fixture(() => now)
    scheduler.save(example)
    for (let i = 0; i < 53; i++) { now += 1000; await scheduler.run(example.id) }
    expect(scheduler.receipts(example.id)).toHaveLength(50)
    expect(scheduler.receipts(example.id)[0].finishedAt).toBe(now)
    expect(scheduler.remove(example.id)).toBe(true)
    expect(scheduler.receipts(example.id)).toHaveLength(50)
  })
})
