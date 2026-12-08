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
const { permissions } = await import('../../acp/permissions')

type Listener = { line: (obj: any) => void; control: (request: any, requestId: string) => unknown; cancel?: (requestId: string) => void }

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
    control: vi.fn(async (subtype: string, _fields?: unknown, _timeout?: number) => { controls.push(subtype); return {} }),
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
      .toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'opus', '--permission-prompt-tool', 'stdio', '--replay-user-messages'])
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

  it('asks the user for tool use and answers the CLI with the choice', async () => {
    const t = await startTurn()
    t.emitLine(init)
    const request = { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-1', title: 'Claude wants to run rm x', input: { command: 'rm x' }, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }], behavior: 'allow', destination: 'localSettings' }] }
    const answer = t.proc.listener!.control(request, 'cli-1') as Promise<any>
    const card = t.events.find((e) => e.t === 'permission') as Extract<AgentEvent, { t: 'permission' }>
    expect(card).toMatchObject({ kind: 'approval', activityId: 'tu-1', title: 'Claude wants to run rm x', detail: 'rm x' })
    expect(card.options.map((o) => o.role)).toEqual(['allow_once', 'allow_always', 'reject_once'])
    permissions.reply(card.requestId, 'allow_always', 'user')
    // "always" is scoped to the session, never written to the user's settings files
    await expect(answer).resolves.toEqual({
      behavior: 'allow', updatedInput: { command: 'rm x' }, toolUseID: 'tu-1',
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }], behavior: 'allow', destination: 'session' }]
    })
    t.emitLine(result())
    await t.handle.done
  })

  it('denies when the user rejects, when the CLI withdraws the request, and on stop', async () => {
    const t = await startTurn()
    t.emitLine(init)
    const ask = (id: string) => t.proc.listener!.control({ subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: id, input: { file_path: '/etc/x' } }, id) as Promise<any>
    const cards = () => t.events.filter((e) => e.t === 'permission') as Extract<AgentEvent, { t: 'permission' }>[]
    const first = ask('a')
    expect(cards()[0].options.map((o) => o.role)).toEqual(['allow_once', 'reject_once'])
    permissions.reply(cards()[0].requestId, 'reject_once', 'user')
    await expect(first).resolves.toMatchObject({ behavior: 'deny', toolUseID: 'a' })
    const second = ask('b')
    t.proc.listener!.cancel!('b')
    await expect(second).resolves.toMatchObject({ behavior: 'deny' })
    const third = ask('c')
    t.handle.kill()
    await expect(third).resolves.toMatchObject({ behavior: 'deny' })
    expect(permissions.pending()).toEqual([])
    t.emitLine(result({ subtype: 'error_during_execution', is_error: true }))
    await t.handle.done
  })

  it('denies without asking in read-only turns, for questions and for other requests', async () => {
    const t = await startTurn(false, { readOnly: true })
    t.emitLine(init)
    await expect(t.proc.listener!.control({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } }, 'x')).resolves.toMatchObject({ behavior: 'deny' })
    await expect(t.proc.listener!.control({ subtype: 'mystery' }, 'y')).rejects.toThrow()
    expect(t.events.some((e) => e.t === 'permission')).toBe(false)
    t.emitLine(result())
    await t.handle.done
    const q = await startTurn()
    q.emitLine(init)
    await expect(q.proc.listener!.control({ subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: {} }, 'z')).resolves.toMatchObject({ behavior: 'deny' })
    expect(q.events.some((e) => e.t === 'permission')).toBe(false)
    q.emitLine(result())
    await q.handle.done
  })

  const question = (question: string, multiSelect = false) => ({
    question, header: 'Format', multiSelect, options: [{ label: 'JSON', description: 'Structured' }, { label: 'Text', description: 'Plain' }]
  })
  const askTool = (t: Awaited<ReturnType<typeof startTurn>>, tool: string, input: object, id = 'u1') =>
    t.proc.listener!.control({ subtype: 'can_use_tool', tool_name: tool, tool_use_id: id, input }, id)
  const lastCard = (t: Awaited<ReturnType<typeof startTurn>>) =>
    t.events.filter((event) => event.t === 'permission').at(-1) as Extract<AgentEvent, { t: 'permission' }>

  it('answers a Claude question with the untouched question list and its selected label', async () => {
    const t = await startTurn()
    const questions = [question('Format?')]
    const reply = askTool(t, 'AskUserQuestion', { questions, ignored: 'internal' })
    const card = lastCard(t)
    expect(card).toMatchObject({ kind: 'question', questions: [{ id: 'q0', options: [{ id: 'q0o0', label: 'JSON' }, { id: 'q0o1', label: 'Text' }] }] })
    permissions.answer(card.requestId, { kind: 'answers', answers: { q0: { optionIds: ['q0o0'] } } }, 'user')
    await expect(reply).resolves.toEqual({ behavior: 'allow', updatedInput: { questions, answers: { 'Format?': 'JSON' } }, toolUseID: 'u1' })
    t.emitLine(result())
    await t.handle.done
  })

  it('joins multiple labels and maps custom text in a batch back to the provider’s question', async () => {
    const t = await startTurn()
    const questions = [question('Formats?', true), question('Name?')]
    const reply = askTool(t, 'AskUserQuestion', { questions })
    permissions.answer(lastCard(t).requestId, { kind: 'answers', answers: {
      q0: { optionIds: ['q0o0', 'q0o1'] }, q1: { optionIds: [], other: 'Custom name' }
    } }, 'user')
    await expect(reply).resolves.toMatchObject({ behavior: 'allow', updatedInput: { questions, answers: { 'Formats?': 'JSON, Text', 'Name?': 'Custom name' } } })
    t.emitLine(result())
    await t.handle.done
  })

  it('denies a withdrawn or expired question, leaving no pending card', async () => {
    const t = await startTurn()
    vi.useFakeTimers()
    try {
      const inputs = { questions: [question('Format?')] }
      const cancelled = askTool(t, 'AskUserQuestion', inputs, 'withdraw')
      t.proc.listener!.cancel!('withdraw')
      await expect(cancelled).resolves.toMatchObject({ behavior: 'deny' })
      const expired = askTool(t, 'AskUserQuestion', inputs, 'expire')
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      await expect(expired).resolves.toMatchObject({ behavior: 'deny' })
      expect(t.events.filter((event) => event.t === 'permission_resolved').map((event) => event.outcome)).toEqual(['cancelled', 'timeout'])
    } finally {
      vi.useRealTimers()
      t.emitLine(result())
      await t.handle.done
    }
  })

  it('starts in plan mode and restores the captured execution mode before allowing ExitPlanMode', async () => {
    const t = await startTurn(false, { planFirst: true, cfg: { ...cfg, autoApprove: 'full' } })
    expect(stubs.acquire.mock.calls[0][0].spawn.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--allow-dangerously-skip-permissions']))
    const reply = askTool(t, 'ExitPlanMode', { plan: '# Plan', allowedPrompts: [{ tool: 'Bash', prompt: 'Old rule' }] })
    expect(lastCard(t)).toMatchObject({ kind: 'plan', plan: { markdown: '# Plan', requiresFullAccess: true } })
    permissions.answer(lastCard(t).requestId, { kind: 'plan', decision: 'approve' }, 'user')
    await expect(reply).resolves.toEqual({ behavior: 'allow', updatedInput: { plan: '# Plan' }, toolUseID: 'u1' })
    expect(t.proc.control).toHaveBeenCalledExactlyOnceWith('set_permission_mode', { mode: 'bypassPermissions' }, 5000)
    t.emitLine(result())
    await t.handle.done
  })

  it('keeps plan mode for revision and rejects plan exits and questions in read-only steps', async () => {
    const t = await startTurn(false, { planFirst: true })
    const markdown = '界'.repeat(25_000)
    const reply = askTool(t, 'ExitPlanMode', { plan: markdown })
    const plan = lastCard(t).plan!
    expect(plan.truncated).toBe(true)
    expect(Buffer.byteLength(plan.markdown)).toBeLessThanOrEqual(64 * 1024)
    expect(plan.markdown).not.toContain('�')
    permissions.answer(lastCard(t).requestId, { kind: 'plan', decision: 'revise', feedback: 'Use a fixture.' }, 'user')
    await expect(reply).resolves.toMatchObject({ behavior: 'deny', message: expect.stringContaining('Use a fixture.') })
    expect(t.proc.control).not.toHaveBeenCalled()
    t.emitLine(result())
    await t.handle.done

    const read = await startTurn(false, { readOnly: true, planFirst: true })
    await expect(askTool(read, 'ExitPlanMode', { plan: '# Plan' })).resolves.toMatchObject({ behavior: 'deny' })
    await expect(askTool(read, 'AskUserQuestion', { questions: [question('Format?')] })).resolves.toMatchObject({ behavior: 'deny' })
    expect(lastCard(read)).toBeUndefined()
    expect(read.proc.control).not.toHaveBeenCalled()
    read.emitLine(result())
    await read.handle.done
  })

  it('switches a warm process into plan and restores normal permissions before the following turn', async () => {
    const t = await startTurn()
    t.emitLine(result())
    await t.handle.done
    const launch = async (planFirst: boolean) => {
      stubs.acquire.mockResolvedValueOnce({ proc: t.proc, reused: true, release: stubs.release })
      const turn = runClaudeStream(spec({ planFirst }), vi.fn(), vi.fn())
      await flush(); await flush()
      t.emitLine(result())
      await turn.done
    }
    await launch(true)
    await launch(false)
    expect(t.proc.control.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ['set_permission_mode', { mode: 'plan' }], ['set_permission_mode', { mode: 'auto' }]
    ])
    expect(new Set(stubs.acquire.mock.calls.map(([opts]) => opts.signature)).size).toBe(1)
  })

  describe('with session state events', () => {
    const running = { type: 'system', subtype: 'session_state_changed', state: 'running' }
    const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' }

    it('ends the turn on idle after the result, not on the result', async () => {
      const t = await startTurn()
      t.emitLine(running)
      t.emitLine(init)
      t.emitLine(result())
      await flush()
      expect(stubs.release).not.toHaveBeenCalled()
      t.emitLine(idle)
      await expect(t.handle.done).resolves.toMatchObject({ ok: true })
      expect(stubs.release).toHaveBeenCalledWith(true)
    })

    it('steers while running and keeps one reply across the extra CLI turn it causes', async () => {
      const t = await startTurn()
      expect(t.handle.canSteer!()).toBe(false)
      t.emitLine(running)
      t.emitLine(init)
      expect(t.handle.canSteer!()).toBe(true)
      await expect(t.handle.steer!('in French please')).resolves.toBe(true)
      expect(t.sent.at(-1)).toEqual({ type: 'user', message: { role: 'user', content: 'in French please' }, parent_tool_use_id: null, session_id: '', priority: 'next' })
      t.emitLine(delta('one two'))
      t.emitLine(result({ total_cost_usd: 0.1, usage: { input_tokens: 10, output_tokens: 2 } }))
      // the steer was not folded in: the CLI runs it as its own turn
      t.emitLine(running)
      t.emitLine(init)
      t.emitLine({ type: 'user', isReplay: true, message: { role: 'user', content: 'in French please' } })
      t.emitLine(delta('un deux'))
      t.emitLine(result({ total_cost_usd: 0.25, usage: { input_tokens: 30, output_tokens: 4 } }))
      t.emitLine(idle)
      const r = await t.handle.done
      expect(r.ok).toBe(true)
      expect(t.events.filter((e) => e.t === 'text').map((e: any) => e.delta).join('')).toContain('un deux')
      const usage = (t.events.filter((e) => e.t === 'usage').at(-1) as any).usage
      expect(usage).toMatchObject({ input: 40, output: 6, costUsd: 0.25 })
      expect(t.handle.canSteer!()).toBe(false)
      await expect(t.handle.steer!('late')).resolves.toBe(false)
    })

    it('closes the process when idle never follows the result', async () => {
      const t = await startTurn()
      t.emitLine(running)
      t.emitLine(init)
      vi.useFakeTimers()
      try {
        t.emitLine(result())
        await vi.advanceTimersByTimeAsync(10_000)
        await expect(t.handle.done).resolves.toMatchObject({ ok: true })
        expect(stubs.release).toHaveBeenCalledWith(false)
      } finally {
        vi.useRealTimers()
      }
    })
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
