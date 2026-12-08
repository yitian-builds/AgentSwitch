import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ProfileConfig } from '@shared/types'
import type { RunSpec } from '../types'

const stubs = vi.hoisted(() => {
  class ClaudeStreamStartupError extends Error {}
  return { ClaudeStreamStartupError, acquire: vi.fn(), release: vi.fn(async () => {}), costBefore: vi.fn(async () => null) }
})

vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../apiKey', () => ({ isInvalidKeyError: () => false, isClaudeModelWarning: () => false }))
vi.mock('../../models', () => ({ resolveRunModel: (_c: unknown, found: string | null, model: string | null) => found ?? model, claudeConfigDir: () => '/home/.claude' }))
vi.mock('../../attachmentInline', () => ({ prepareAdapterPrompt: (s: RunSpec) => s.prompt }))
vi.mock('../../threadHistoryConfig', () => ({ threadHistoryArgs: () => [] }))
vi.mock('../../profiles', () => ({ buildSpawnSpec: () => ({ env: {} }), kindBinaryPath: () => '/bin/claude' }))
vi.mock('../../usageDelta', async (orig) => ({ ...(await orig<object>()), claudeCostBeforeAsync: stubs.costBefore }))
vi.mock('./process', () => ({ ClaudeStreamStartupError: stubs.ClaudeStreamStartupError }))
vi.mock('./pool', () => ({ claudeStreamPool: { acquire: stubs.acquire } }))

const { runClaudeStream, streamArgs } = await import('./runtime')

type Listener = { line: (obj: any) => void; control: (request: any) => unknown }

/** Scripted stand-in for a warm `claude --input-format stream-json` process. */
function fakeProc() {
  let exit!: (reason: string) => void
  const sent: any[] = []
  const controls: string[] = []
  const proc = {
    sessionId: null as string | null,
    totalCost: null as number | null,
    isAlive: true,
    exitError: '',
    listener: null as Listener | null,
    exited: new Promise<string>((resolve) => { exit = resolve }),
    setListener: vi.fn((l: Listener | null) => { proc.listener = l }),
    send: vi.fn((obj: any) => { sent.push(obj); return proc.isAlive }),
    control: vi.fn(async (subtype: string) => { controls.push(subtype); return {} }),
    terminate: vi.fn(() => { proc.isAlive = false })
  }
  const emitLine = (obj: any) => proc.listener?.line(obj)
  const die = (reason: string) => { proc.isAlive = false; proc.exitError = reason; exit(reason) }
  return { proc, sent, controls, emitLine, die }
}

const init = { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-x' }
const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } })
const result = (extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 2 }, ...extra })

const cfg = { id: 'claude-1', kind: 'claude', name: 'Claude', configDir: '~/.claude', extraEnv: {}, autoApprove: 'off' } as unknown as ProfileConfig
const spec = (extra: Partial<RunSpec> = {}): RunSpec => ({ cfg, model: null, prompt: 'hello', system: null, cwd: '/proj', images: [], resume: null, outDir: '/proj/out', ...extra })
const flush = () => new Promise((r) => setTimeout(r, 0))

async function startTurn(reused = false, extra: Partial<RunSpec> = {}) {
  const fake = fakeProc()
  if (reused) fake.proc.totalCost = 0.4
  stubs.acquire.mockResolvedValueOnce({ proc: fake.proc, reused, release: stubs.release })
  const events: AgentEvent[] = []
  const handle = runClaudeStream(spec(extra), (e) => events.push(e), () => {})
  await flush(); await flush()
  return { ...fake, events, handle }
}

describe('claude stream runtime', () => {
  beforeEach(() => vi.clearAllMocks())

  it('turns print args into persistent stream-json args', () => {
    expect(streamArgs(['-p', '--output-format', 'stream-json', '--resume', 's1', '--model', 'opus']))
      .toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'opus', '--permission-prompt-tool', 'stdio'])
  })

  it('sends the prompt as a user message and streams the reply', async () => {
    const t = await startTurn()
    expect(t.sent[0]).toMatchObject({ type: 'user', message: { role: 'user', content: 'hello' } })
    t.emitLine(init)
    t.emitLine(delta('hi '))
    t.emitLine(delta('there'))
    t.emitLine(result())
    const r = await t.handle.done
    expect(r).toMatchObject({ ok: true, stopped: false, sessionId: 'sess-1', error: null })
    expect(t.events.filter((e) => e.t === 'text').map((e: any) => e.delta).join('')).toBe('hi there')
    expect(t.proc.sessionId).toBe('sess-1')
    expect(t.proc.totalCost).toBe(0.5)
    expect(stubs.release).toHaveBeenCalledWith(true)
  })

  it('bills a reused turn from the process total, not the session log', async () => {
    const t = await startTurn(true, { resume: 'sess-1' })
    t.emitLine(init)
    t.emitLine(result({ total_cost_usd: 0.55 }))
    await t.handle.done
    expect(stubs.costBefore).not.toHaveBeenCalled()
    const usage = t.events.find((e) => e.t === 'usage') as any
    expect(usage.usage.costUsd).toBeCloseTo(0.15)
  })

  it('treats a process that dies before init as a startup error', async () => {
    const t = await startTurn()
    t.die('claude exited (code 1)')
    await expect(t.handle.done).rejects.toBeInstanceOf(stubs.ClaudeStreamStartupError)
    expect(stubs.release).toHaveBeenCalledWith(false)
  })

  it('reports a crash after init as a turn error, not a fallback', async () => {
    const t = await startTurn()
    t.emitLine(init)
    t.die('claude exited (code 1)')
    const r = await t.handle.done
    expect(r.ok).toBe(false)
    expect(r.error).toContain('claude exited')
    expect(stubs.release).toHaveBeenCalledWith(false)
  })

  it('does not keep a session whose turn failed', async () => {
    const t = await startTurn()
    t.emitLine(init)
    t.emitLine(result({ subtype: 'error_during_execution', is_error: true, result: 'boom' }))
    const r = await t.handle.done
    expect(r).toMatchObject({ ok: false, error: 'boom' })
    expect(stubs.release).toHaveBeenCalledWith(false)
  })

  it('interrupts on stop and keeps the process warm', async () => {
    const t = await startTurn()
    t.emitLine(init)
    t.handle.kill()
    expect(t.controls).toEqual(['interrupt'])
    t.emitLine(result({ subtype: 'error_during_execution', is_error: true }))
    const r = await t.handle.done
    expect(r).toMatchObject({ ok: false, stopped: true, error: null })
    expect(t.proc.terminate).not.toHaveBeenCalled()
    expect(stubs.release).toHaveBeenCalledWith(true)
  })

  it('kills the process on a forced stop', async () => {
    const t = await startTurn()
    t.emitLine(init)
    t.handle.kill(true)
    const r = await t.handle.done
    expect(r.stopped).toBe(true)
    expect(t.proc.terminate).toHaveBeenCalledWith(true)
    expect(stubs.release).toHaveBeenCalledWith(false)
  })

  it('declines tool approval requests until the approval UI exists', async () => {
    const t = await startTurn()
    t.emitLine(init)
    const answer = await t.proc.listener!.control({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm x' } })
    expect(answer).toMatchObject({ behavior: 'deny' })
    expect(() => t.proc.listener!.control({ subtype: 'mystery' })).toThrow()
    t.emitLine(result())
    await t.handle.done
  })

  it('returns a stopped result when stopped before the process is ready', async () => {
    const fake = fakeProc()
    let resolve!: (v: unknown) => void
    stubs.acquire.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    const handle = runClaudeStream(spec(), () => {}, () => {})
    await flush()
    handle.kill()
    resolve({ proc: fake.proc, reused: false, release: stubs.release })
    const r = await handle.done
    expect(r.stopped).toBe(true)
    expect(fake.sent).toHaveLength(0)
  })
})
