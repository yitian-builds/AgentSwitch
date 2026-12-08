import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stubs = vi.hoisted(() => ({ sessionLog: vi.fn(async (): Promise<string | null> => null) }))
vi.mock('../../usageDelta', () => ({ claudeSessionLogAsync: stubs.sessionLog }))
vi.mock('../../processRegistry', () => ({ trackAgentProcess: () => undefined }))

const { ClaudeStreamPool, MAX_IDLE } = await import('./pool')

type Fake = ReturnType<typeof fakeProc>
function fakeProc(profileId: string, signature: string, watch: string[]) {
  let exit!: (reason: string) => void
  const proc = {
    profileId, signature, watch,
    sessionId: null as string | null,
    transcript: null as string | null,
    stamp: null as string | null,
    usedAt: Date.now(),
    busy: false,
    idleTimer: undefined as NodeJS.Timeout | undefined,
    isAlive: true,
    args: [] as string[],
    exited: new Promise<string>((resolve) => { exit = resolve }),
    setLog: vi.fn(),
    terminate: vi.fn(() => { proc.isAlive = false; exit('terminated') })
  }
  return proc
}

describe('claude stream pool', () => {
  let dir: string
  let started: Fake[]
  let pool: InstanceType<typeof ClaudeStreamPool>
  const start = vi.fn(async (profileId: string, signature: string, watch: string[], opts: { args: string[] }) => {
    const p = fakeProc(profileId, signature, watch)
    p.args = opts.args
    started.push(p)
    return p as any
  })
  const req = (resume: string | null, extra: Record<string, unknown> = {}) => ({
    profileId: 'claude-1' as any,
    configDir: dir,
    resume,
    signature: 'sig-a',
    watch: [join(dir, 'CLAUDE.md')],
    spawn: { bin: 'claude', args: ['-p'], cwd: dir, env: {} },
    ...extra
  })
  const turn = async (resume: string | null, session: string, extra: Record<string, unknown> = {}) => {
    const lease = await pool.acquire(req(resume, extra) as any, () => {})
    lease.proc.sessionId = session
    await lease.release(true)
    return lease
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-pool-'))
    started = []
    start.mockClear()
    stubs.sessionLog.mockImplementation(async () => join(dir, 'session.jsonl'))
    writeFileSync(join(dir, 'session.jsonl'), '{}\n')
    pool = new ClaudeStreamPool(start as any)
  })
  afterEach(() => {
    pool.shutdownAll()
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts a new session without --resume and resumes a cold one with it', async () => {
    await turn(null, 's1')
    expect(started[0].args).toEqual(['-p'])
    pool.shutdownAll()
    pool = new ClaudeStreamPool(start as any)
    await turn('s1', 's1')
    expect(started[1].args).toEqual(['-p', '--resume', 's1'])
  })

  it('reuses the warm process when settings and files are unchanged', async () => {
    await turn(null, 's1')
    const second = await turn('s1', 's1')
    expect(second.reused).toBe(true)
    expect(started).toHaveLength(1)
  })

  it('restarts when the settings change', async () => {
    await turn(null, 's1')
    const second = await turn('s1', 's1', { signature: 'sig-b' })
    expect(second.reused).toBe(false)
    expect(started[0].terminate).toHaveBeenCalled()
    expect(started[1].args).toContain('--resume')
  })

  it('restarts when a watched file appears or the transcript changes elsewhere', async () => {
    await turn(null, 's1')
    writeFileSync(join(dir, 'CLAUDE.md'), 'new rules')
    expect((await turn('s1', 's1')).reused).toBe(false)
    const later = new Date(Date.now() + 5000)
    writeFileSync(join(dir, 'session.jsonl'), '{}\n{"more":1}\n')
    utimesSync(join(dir, 'session.jsonl'), later, later)
    expect((await turn('s1', 's1')).reused).toBe(false)
    expect(started).toHaveLength(3)
  })

  it('closes a process whose turn failed', async () => {
    const lease = await pool.acquire(req(null) as any, () => {})
    lease.proc.sessionId = 's1'
    await lease.release(false)
    expect(started[0].terminate).toHaveBeenCalled()
    expect((await turn('s1', 's1')).reused).toBe(false)
  })

  it('refuses a second concurrent turn on the same session', async () => {
    const first = await pool.acquire(req('s1') as any, () => {})
    first.proc.sessionId = 's1'
    await expect(pool.acquire(req('s1') as any, () => {})).rejects.toThrow('already running')
    await first.release(true)
  })

  it('keeps at most MAX_IDLE idle processes', async () => {
    for (let i = 0; i <= MAX_IDLE; i++) await turn(null, `s${i}`)
    expect(pool.size).toBe(MAX_IDLE)
    expect(started[0].terminate).toHaveBeenCalled()
    expect(started[MAX_IDLE].terminate).not.toHaveBeenCalled()
  })

  it('evicts by last use, not by start order', async () => {
    for (let i = 0; i < MAX_IDLE; i++) await turn(null, `s${i}`)
    // touch s0 again: s1 becomes the least recently used
    expect((await turn('s0', 's0')).reused).toBe(true)
    await turn(null, 'new')
    expect(started[0].terminate).not.toHaveBeenCalled()
    expect(started[1].terminate).toHaveBeenCalled()
  })

  it('stops starting processes after repeated startup failures', async () => {
    const failing = new ClaudeStreamPool(vi.fn(async () => { throw new Error('boom') }) as any)
    for (let i = 0; i < 3; i++) await expect(failing.acquire(req(null) as any, () => {})).rejects.toThrow('boom')
    expect(failing.disabled('claude-1' as any)).toBe(true)
  })

  it('on CLI update closes idle processes and retires busy ones after their turn', async () => {
    await turn(null, 's1')
    const busy = await pool.acquire(req(null) as any, () => {})
    busy.proc.sessionId = 's2'
    expect(pool.retireOnCliUpdate()).toEqual({ retired: 1, deferred: 1 })
    await busy.release(true)
    expect(started[1].terminate).toHaveBeenCalled()
    expect(pool.size).toBe(0)
  })
})
