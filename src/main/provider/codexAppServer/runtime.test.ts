import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ProfileConfig } from '@shared/types'
import type { RunSpec } from '../types'

const stubs = vi.hoisted(() => {
  class CodexAppServerStartupError extends Error {}
  return {
    CodexAppServerStartupError,
    acquire: vi.fn(),
    retire: vi.fn(),
    release: vi.fn(),
    copyImages: vi.fn(async () => {})
  }
})

vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../apiKey', () => ({ isInvalidKeyError: () => false }))
vi.mock('../../models', () => ({ resolveRunModel: (_cfg: unknown, _found: unknown, model: string | null) => model }))
vi.mock('../../attachmentInline', () => ({ prepareAdapterPrompt: (s: RunSpec) => s.prompt }))
vi.mock('../codex', () => ({
  codexRunPolicy: (s: RunSpec) => (s.readOnly ? { sandbox: 'read-only', approval: 'never' } : { sandbox: 'workspace-write', approval: 'never' }),
  copyCodexGeneratedImages: stubs.copyImages,
  resolveCodexFallbackModel: () => 'gpt-default:medium'
}))
vi.mock('./pool', () => ({
  CodexAppServerStartupError: stubs.CodexAppServerStartupError,
  codexAppServerPool: { acquire: stubs.acquire, retire: stubs.retire },
  declineRequest: (method: string) => ({ declined: method })
}))

const { runCodexAppServer, codexThreadParams } = await import('./runtime')
const { permissions } = await import('../../acp/permissions')

type Listener = { notification: (method: string, params: any) => void; request: (method: string, params: any, id?: number) => unknown }

/** Scripted stand-in for a running `codex app-server`. */
function fakeServer(handlers: Record<string, (params: any) => unknown> = {}) {
  const listeners = new Map<string, Listener>()
  let exit!: (reason: string) => void
  const requests: { method: string; params: any }[] = []
  const server = {
    codexHome: '/home/.codex',
    isAlive: true,
    loaded: new Map<string, any>(),
    unload: vi.fn(async (id: string) => {
      server.loaded.delete(id)
      if (!server.isAlive) return
      await server.rpc.request('thread/unsubscribe', { threadId: id })
    }),
    trimIdle: vi.fn(),
    exited: new Promise<string>((resolve) => { exit = resolve }),
    watch: vi.fn((id: string, l: Listener) => { listeners.set(id, l); return () => listeners.delete(id) }),
    rpc: {
      request: vi.fn(async (method: string, params: any) => {
        requests.push({ method, params })
        const h = handlers[method]
        if (h) return h(params)
        if (method === 'thread/start') return { thread: { id: 'th-1' }, model: 'gpt-x', reasoningEffort: 'high' }
        if (method === 'thread/resume') return { thread: { id: params.threadId }, model: 'gpt-x', reasoningEffort: 'high' }
        if (method === 'turn/start') return { turn: { id: 'turn-1', status: 'inProgress' } }
        return {}
      })
    }
  }
  const notify = (method: string, params: any) => listeners.get('th-1')?.notification(method, { threadId: 'th-1', turnId: 'turn-1', ...params })
  return { server, requests, notify, listeners, exit: (reason: string) => { server.isAlive = false; exit(reason) } }
}

const cfg = { id: 'codex-1', kind: 'codex', name: 'Codex', configDir: '~/.codex', extraEnv: {}, defaultModel: null } as unknown as ProfileConfig
const spec = (extra: Partial<RunSpec> = {}): RunSpec => ({
  cfg, model: null, prompt: 'hello', system: null, cwd: '/proj', images: [], resume: null, outDir: '/proj/out', ...extra
})
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('codex app-server runtime', () => {
  beforeEach(() => vi.clearAllMocks())

  it('answers requestUserInput with the original Codex question IDs and withdraws resolved cards', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValueOnce({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec(), (event) => events.push(event), vi.fn())
    await flush()
    const request = {
      threadId: 'th-1', turnId: 'turn-1', itemId: 'item-1', isBlocking: true,
      questions: [
        { id: 'native-format', header: 'Format', question: 'Which?', options: [{ label: 'JSON', description: 'Structured' }] },
        { id: 'native-name', header: 'Name', question: 'Name?', options: null }
      ]
    }
    const listener = fake.listeners.get('th-1')!
    const reply = listener.request('item/tool/requestUserInput', request, 1)
    const card = events.find((event) => event.t === 'permission')!
    expect(card).toMatchObject({
      kind: 'question', activityId: 'item-1',
      questions: [{ id: 'q0', options: [{ id: 'q0o0', label: 'JSON' }] }, { id: 'q1', options: [], allowOther: true }]
    })
    permissions.answer(card.requestId, {
      kind: 'answers', answers: { q0: { optionIds: ['q0o0'] }, q1: { optionIds: [], other: 'Sample' } }
    }, 'user')
    await expect(reply).resolves.toEqual({ answers: { 'native-format': { answers: ['JSON'] }, 'native-name': { answers: ['Sample'] } } })

    const withdrawn = listener.request('item/tool/requestUserInput', request, 2)
    fake.notify('serverRequest/resolved', { requestId: 2 })
    await expect(withdrawn).resolves.toEqual({ answers: {} })
    await expect(listener.request('item/tool/requestUserInput', { ...request, questions: [{ ...request.questions[0], isSecret: true }] }, 3))
      .resolves.toEqual({ answers: {} })
    expect(events.filter((event) => event.t === 'permission_resolved').map((event) => event.outcome)).toEqual(['selected', 'cancelled'])
    fake.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } })
    await run.done
  })

  it('streams a turn and reports usage, session and the final result', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec({ images: ['/tmp/a.png'] }), (e) => events.push(e), vi.fn())
    await flush()

    fake.notify('item/started', { item: { type: 'reasoning', id: 'r1', summary: [] } })
    fake.notify('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: 'think' })
    fake.notify('item/completed', { item: { type: 'reasoning', id: 'r1', summary: ['think'] } })
    fake.notify('item/agentMessage/delta', { itemId: 'm1', delta: 'Hel' })
    fake.notify('item/agentMessage/delta', { itemId: 'm1', delta: 'lo' })
    fake.notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Hello' } })
    fake.notify('item/completed', { item: { type: 'agentMessage', id: 'm2', text: 'Again' } })
    fake.notify('item/completed', { item: { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'ls'", exitCode: 0, status: 'completed', aggregatedOutput: 'a' } })
    fake.notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 5 }, modelContextWindow: 1000 } })
    fake.notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 200, cachedInputTokens: 100, outputTokens: 10 }, modelContextWindow: 1000 } })
    fake.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', error: null } })

    await expect(run.done).resolves.toEqual({ ok: true, stopped: false, text: '', sessionId: 'th-1', model: 'gpt-x:high', error: null, rateLimited: false })
    const text = events.filter((e) => e.t === 'text').map((e) => (e as { delta: string }).delta).join('')
    expect(text).toBe('Hello\n\nAgain')
    expect(events).toContainEqual({ t: 'thinking', delta: 'think' })
    expect(events).toContainEqual({ t: 'session', id: 'th-1', model: 'gpt-x:high' })
    expect(events.find((e) => e.t === 'activity')).toMatchObject({ type: 'run', target: 'ls', status: 'done' })
    expect(events.filter((e) => e.t === 'request_usage')).toHaveLength(2)
    expect(events).toContainEqual({ t: 'usage', usage: { input: 160, output: 15, cacheRead: 140, cacheWrite: undefined, reasoning: 0 } })
    expect(events).toContainEqual({ t: 'usage', usage: { context: 210, contextWindow: 1000 } })

    const turnStart = fake.requests.find((r) => r.method === 'turn/start')!.params
    expect(turnStart.input).toEqual([{ type: 'text', text: 'hello', text_elements: [] }, { type: 'localImage', path: '/tmp/a.png' }])
    // A cleanly finished thread stays loaded for the next turn.
    expect(fake.requests.some((r) => r.method === 'thread/unsubscribe')).toBe(false)
    expect(fake.server.loaded.get('th-1')).toMatchObject({ busy: false, model: 'gpt-x', reasoningEffort: 'high' })
    expect(fake.server.trimIdle).toHaveBeenCalledOnce()
    expect(stubs.release).toHaveBeenCalledOnce()
    expect(stubs.copyImages).toHaveBeenCalledWith('/home/.codex', 'th-1', '/proj/out', expect.any(Number), expect.any(Function))
  })

  it('resumes the previous thread', async () => {
    const fake = fakeServer({ 'thread/resume': () => ({ thread: { id: 'th-1' }, model: 'gpt-x' }) })
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const run = runCodexAppServer(spec({ resume: 'th-1' }), vi.fn(), vi.fn())
    await flush()
    fake.notify('turn/completed', { turn: { status: 'completed' } })
    await expect(run.done).resolves.toMatchObject({ ok: true, sessionId: 'th-1' })
    expect(fake.requests[0]).toMatchObject({ method: 'thread/resume', params: { threadId: 'th-1', cwd: '/proj', sandbox: 'workspace-write' } })
  })

  it('treats failures before the turn starts as startup errors', async () => {
    stubs.acquire.mockRejectedValueOnce(new Error('spawn failed'))
    await expect(runCodexAppServer(spec(), vi.fn(), vi.fn()).done).rejects.toBeInstanceOf(stubs.CodexAppServerStartupError)

    const fake = fakeServer({ 'thread/resume': () => { throw new Error('no rollout found') } })
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    await expect(runCodexAppServer(spec({ resume: 'gone' }), vi.fn(), vi.fn()).done).rejects.toThrow('no rollout found')
    expect(stubs.release).toHaveBeenCalledOnce()
  })

  it('reports a failed turn and recognises usage limits', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec(), (e) => events.push(e), vi.fn())
    await flush()
    fake.notify('error', { error: { message: 'Reconnecting… 1/5', codexErrorInfo: null }, willRetry: true })
    fake.notify('error', { error: { message: 'You have reached your plan limit', codexErrorInfo: 'usageLimitExceeded' }, willRetry: false })
    fake.notify('turn/completed', { turn: { status: 'failed', error: { message: 'You have reached your plan limit' } } })
    await expect(run.done).resolves.toMatchObject({ ok: false, error: 'You have reached your plan limit', rateLimited: true })
    expect(events).toContainEqual({ t: 'notice', message: 'Reconnecting… 1/5' })
  })

  it('ends the turn when the process dies', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const run = runCodexAppServer(spec(), vi.fn(), vi.fn())
    await flush()
    fake.exit('app-server exited (code 1)')
    await expect(run.done).resolves.toMatchObject({ ok: false, stopped: false, error: 'app-server exited (code 1)' })
    expect(fake.requests.some((r) => r.method === 'thread/unsubscribe')).toBe(false)
  })

  it('interrupts the turn on stop and keeps the process', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const run = runCodexAppServer(spec(), vi.fn(), vi.fn())
    await flush()
    run.kill()
    expect(fake.requests.at(-1)).toEqual({ method: 'turn/interrupt', params: { threadId: 'th-1', turnId: 'turn-1' } })
    fake.notify('turn/completed', { turn: { status: 'interrupted' } })
    await expect(run.done).resolves.toMatchObject({ ok: false, stopped: true, error: null })
    expect(stubs.retire).not.toHaveBeenCalled()
  })

  it('kills the process when a stop is not acknowledged', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeServer()
      stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
      const run = runCodexAppServer(spec(), vi.fn(), vi.fn())
      await vi.advanceTimersByTimeAsync(0)
      run.kill()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(stubs.retire).toHaveBeenCalledWith('codex-1', fake.server)
      await expect(run.done).resolves.toMatchObject({ stopped: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks the user in the chat and answers with the choice', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec(), (e) => events.push(e), vi.fn())
    await flush()
    const answer = fake.listeners.get('th-1')!.request('item/commandExecution/requestApproval', { threadId: 'th-1', itemId: 'call-1', command: "bash -lc 'curl example.com'", cwd: '/proj', reason: 'needs network' }) as Promise<unknown>
    const card = events.find((e) => e.t === 'permission') as Extract<AgentEvent, { t: 'permission' }>
    expect(card).toMatchObject({ kind: 'approval', activityId: 'call-1', title: 'permission.codexRun' })
    expect(card.detail).toContain('curl example.com')
    expect(card.detail).toContain('needs network')
    expect(card.options.map((o) => o.role)).toEqual(['allow_once', 'allow_always', 'reject_once'])
    expect(permissions.reply(card.requestId, 'allow_always', 'user')).toBe(true)
    await expect(answer).resolves.toEqual({ decision: 'acceptForSession' })
    expect(events).toContainEqual(expect.objectContaining({ t: 'permission_resolved', requestId: card.requestId, outcome: 'selected', by: 'user' }))
    fake.notify('turn/completed', { turn: { status: 'completed' } })
    await run.done
  })

  it('declines when the user rejects, and withdraws open cards on stop', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec(), (e) => events.push(e), vi.fn())
    await flush()
    const ask = () => fake.listeners.get('th-1')!.request('item/fileChange/requestApproval', { threadId: 'th-1', itemId: 'p1', grantRoot: '/etc' }) as Promise<unknown>
    const first = ask()
    const card1 = events.filter((e) => e.t === 'permission').at(-1) as Extract<AgentEvent, { t: 'permission' }>
    expect(card1.title).toBe('permission.codexEdit')
    permissions.reply(card1.requestId, 'reject_once', 'user')
    await expect(first).resolves.toEqual({ decision: 'decline' })
    const second = ask()
    run.kill()
    await expect(second).resolves.toEqual({ decision: 'decline' })
    expect(permissions.pending()).toEqual([])
    fake.notify('turn/completed', { turn: { status: 'interrupted' } })
    await run.done
  })

  it('declines without asking in read-only turns and for requests that have no card', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const run = runCodexAppServer(spec({ readOnly: true }), (e) => events.push(e), vi.fn())
    await flush()
    const listener = fake.listeners.get('th-1')!
    await expect(listener.request('item/commandExecution/requestApproval', { threadId: 'th-1', command: 'rm -rf x' })).resolves.toEqual({ declined: 'item/commandExecution/requestApproval' })
    await expect(listener.request('item/permissions/requestApproval', { threadId: 'th-1', reason: 'more' })).resolves.toEqual({ declined: 'item/permissions/requestApproval' })
    expect(events.some((e) => e.t === 'permission')).toBe(false)
    expect(events).toContainEqual({ t: 'notice', message: 'main.codexApprovalDeclined' })
    fake.notify('turn/completed', { turn: { status: 'completed' } })
    await run.done
  })

  it('steers the running turn with turn/steer, only while it runs', async () => {
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const run = runCodexAppServer(spec(), () => {}, vi.fn())
    await flush()
    await flush()
    expect(run.canSteer!()).toBe(true)
    await expect(run.steer!('also add tests')).resolves.toBe(true)
    expect(fake.requests.find((r) => r.method === 'turn/steer')?.params).toEqual({
      threadId: 'th-1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'also add tests', text_elements: [] }]
    })
    fake.notify('turn/completed', { turn: { status: 'completed' } })
    await run.done
    expect(run.canSteer!()).toBe(false)
    await expect(run.steer!('too late')).resolves.toBe(false)
  })

  it('reports a rejected steer (e.g. the turn just ended on the server)', async () => {
    const fake = fakeServer({ 'turn/steer': () => { throw new Error('no active turn') } })
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const run = runCodexAppServer(spec(), () => {}, vi.fn())
    await flush()
    await flush()
    await expect(run.steer!('x')).resolves.toBe(false)
    fake.notify('turn/completed', { turn: { status: 'completed' } })
    await run.done
  })

  describe('keeping threads loaded', () => {
    let dir: string
    let rollout: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'codex-loaded-'))
      rollout = join(dir, 'rollout.jsonl')
      writeFileSync(rollout, 'turn 1\n')
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    /** Server whose threads report `rollout` as their file; `opened` overrides the open response. */
    const server = (opened: Record<string, unknown> = {}) => {
      const sandboxes: Record<string, string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite' }
      const open = (params: any) => ({ thread: { id: params.threadId ?? 'th-1', path: rollout }, model: 'gpt-x', reasoningEffort: 'high', sandbox: { type: sandboxes[params.sandbox] }, approvalPolicy: params.approvalPolicy, ...opened })
      const fake = fakeServer({ 'thread/start': open, 'thread/resume': open })
      stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
      return fake
    }
    /** Starts a turn and resolves once it is running (or has already ended). */
    const begin = async (fake: ReturnType<typeof server>, extra: Partial<RunSpec> = {}) => {
      const watched = fake.server.watch.mock.calls.length
      const run = runCodexAppServer(spec({ cwd: dir, ...extra }), vi.fn(), vi.fn())
      let ended = false
      run.done.then(() => { ended = true }, () => { ended = true })
      await vi.waitFor(() => { if (!ended && fake.server.watch.mock.calls.length === watched) throw new Error('not running yet') })
      await flush()
      return run
    }
    const turn = async (fake: ReturnType<typeof server>, extra: Partial<RunSpec> = {}) => {
      const run = await begin(fake, extra)
      fake.notify('turn/completed', { turn: { status: 'completed' } })
      return run.done
    }
    const methods = (fake: ReturnType<typeof server>) => fake.requests.map((r) => r.method)

    it('reuses the loaded thread when nothing changed', async () => {
      const fake = server()
      await turn(fake)
      await expect(turn(fake, { resume: 'th-1' })).resolves.toMatchObject({ ok: true, sessionId: 'th-1', model: 'gpt-x:high' })
      expect(methods(fake)).toEqual(['thread/start', 'turn/start', 'turn/start'])
    })

    it('reloads when the rollout changed outside this process', async () => {
      const fake = server()
      await turn(fake)
      writeFileSync(rollout, 'turn 1\nturn from codex exec\n')
      await turn(fake, { resume: 'th-1' })
      expect(methods(fake)).toEqual(['thread/start', 'turn/start', 'thread/unsubscribe', 'thread/resume', 'turn/start'])
    })

    it('reloads when AGENTS.md appears in the project', async () => {
      const fake = server()
      await turn(fake)
      writeFileSync(join(dir, 'AGENTS.md'), 'be terse')
      utimesSync(rollout, new Date(), new Date(Date.now() - 1000))
      await turn(fake, { resume: 'th-1' })
      expect(methods(fake)).toContain('thread/resume')
    })

    it('unloads before resuming with different settings', async () => {
      const fake = server()
      await turn(fake)
      await turn(fake, { resume: 'th-1', readOnly: true, model: 'gpt-y' })
      expect(methods(fake)).toEqual(['thread/start', 'turn/start', 'thread/unsubscribe', 'thread/resume', 'turn/start'])
      expect(fake.requests[3].params).toMatchObject({ sandbox: 'read-only', model: 'gpt-y' })
    })

    it('falls back when the server applied another policy, and unloads the thread', async () => {
      const fake = server({ sandbox: { type: 'dangerFullAccess' } })
      await expect(turn(fake)).rejects.toThrow('sandbox dangerFullAccess (wanted workspaceWrite)')
      expect(methods(fake)).toEqual(['thread/start', 'thread/unsubscribe'])
      expect(fake.server.loaded.size).toBe(0)
    })

    it('unloads after a failed turn', async () => {
      const fake = server()
      const run = await begin(fake)
      fake.notify('turn/completed', { turn: { status: 'failed', error: { message: 'boom' } } })
      await expect(run.done).resolves.toMatchObject({ ok: false, error: 'boom' })
      expect(methods(fake).at(-1)).toBe('thread/unsubscribe')
      expect(fake.server.loaded.size).toBe(0)
    })

    it('sends a second concurrent turn on the same thread to exec', async () => {
      const fake = server()
      await turn(fake)
      const first = await begin(fake, { resume: 'th-1' })
      await expect(runCodexAppServer(spec({ cwd: dir, resume: 'th-1' }), vi.fn(), vi.fn()).done).rejects.toThrow('already running')
      await flush()
      fake.notify('turn/completed', { turn: { status: 'completed' } })
      await expect(first.done).resolves.toMatchObject({ ok: true })
      expect(fake.server.loaded.get('th-1')).toMatchObject({ busy: false })
    })
  })

  it('passes sandbox, model, effort and the history MCP as thread overrides', () => {
    const params = codexThreadParams(spec({
      readOnly: true,
      model: 'gpt-y:low',
      threadHistory: { command: 'node', args: ['srv.js', '/h.json', 't'], env: { AGENTSWITCH_HISTORY_OWNER_PID: '1' } }
    }), '/home/.codex')
    expect(params).toEqual({
      cwd: '/proj',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      model: 'gpt-y',
      config: {
        model_reasoning_summary: 'detailed',
        model_reasoning_effort: 'low',
        model_auto_compact_token_limit: 150_000,
        project_doc_max_bytes: 16_384,
        'mcp_servers.agentswitch.command': 'node',
        'mcp_servers.agentswitch.args': ['srv.js', '/h.json', 't'],
        'mcp_servers.agentswitch.env': { AGENTSWITCH_HISTORY_OWNER_PID: '1' },
        'mcp_servers.agentswitch.enabled': true
      }
    })
  })

  it('reports single-request last_token_usage as usage.context without tripping DispatchGuard on high cumulative totals', async () => {
    const { DISPATCH_LIMITS, DispatchGuard } = await import('../../dispatchGuard')
    const fake = fakeServer()
    stubs.acquire.mockResolvedValue({ server: fake.server, release: stubs.release })
    const events: AgentEvent[] = []
    const guard = new DispatchGuard(DISPATCH_LIMITS.read)
    const run = runCodexAppServer(spec({ readOnly: true }), (e) => {
      events.push(e)
      guard.observe(e)
    }, vi.fn())
    await flush()

    // 7 tool-call requests accumulating 403k total input+cacheRead while single-request context stays <= 62k
    const calls = [
      { inputTokens: 50_000, cachedInputTokens: 42_000, outputTokens: 800 },
      { inputTokens: 55_000, cachedInputTokens: 48_000, outputTokens: 900 },
      { inputTokens: 58_000, cachedInputTokens: 50_000, outputTokens: 900 },
      { inputTokens: 60_000, cachedInputTokens: 52_000, outputTokens: 1_000 },
      { inputTokens: 60_000, cachedInputTokens: 53_000, outputTokens: 1_000 },
      { inputTokens: 60_000, cachedInputTokens: 53_000, outputTokens: 1_000 },
      { inputTokens: 60_000, cachedInputTokens: 52_000, outputTokens: 2_000 }
    ]
    for (const last of calls) {
      fake.notify('thread/tokenUsage/updated', { tokenUsage: { last, modelContextWindow: 258_400 } })
    }
    fake.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', error: null } })
    await expect(run.done).resolves.toMatchObject({ ok: true })

    const reqUsages = events.filter((e): e is Extract<AgentEvent, { t: 'request_usage' }> => e.t === 'request_usage')
    expect(reqUsages).toHaveLength(7)
    expect(reqUsages.at(-1)?.usage.context).toBe(62_000)
    expect(reqUsages.at(-1)?.usage.contextWindow).toBe(258_400)
    expect(events).toContainEqual({ t: 'usage', usage: { input: 53_000, output: 7_600, cacheRead: 350_000, cacheWrite: undefined, reasoning: 0 } })
    expect(events).toContainEqual({ t: 'usage', usage: { context: 62_000, contextWindow: 258_400 } })
    expect(guard.context).toBe(62_000)
    expect(guard.trip).toBeNull()
  })
})
