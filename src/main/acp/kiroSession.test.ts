import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ProfileConfig } from '@shared/types'
import { kiroAdapter, runAgent, type RunSpec } from '../agentRunner'
import { startAcpProcess } from './acpProcess'
import { JsonRpc } from './jsonrpc'
import { configureKiroSession, listKiroAcpSessions, runKiroAcp } from './kiroSession'
import { kiroAutoApprove } from '../provider/policy'
import { kiroAcpPool } from './pool'
import { permissions } from './permissions'

const stubs = vi.hoisted(() => ({ cache: vi.fn(), build: vi.fn(), spawn: vi.fn() }))
vi.mock('electron', () => ({ app: { getVersion: () => '0.1.1', getPreferredSystemLanguages: () => ['en'] } }))
vi.mock('../legacy', () => ({ LEGACY_USER_DATA: '/unused' }))
vi.mock('../profiles', () => ({
  buildSpawnSpec: stubs.build,
  cliVersion: async () => '3.8.0',
  kindBinaryPath: () => '/fake/kiro-cli',
  getConfig: () => cfg
}))
vi.mock('../models', () => ({
  resolveRunModel: (_cfg: ProfileConfig, runtime: string | null, explicit: string | null) => runtime ?? explicit,
  updateKiroCachedModels: stubs.cache
}))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: stubs.spawn }))
vi.mock('./acpProcess', async (original) => ({ ...await original<typeof import('./acpProcess')>(), startAcpProcess: vi.fn() }))

const cfg: ProfileConfig = {
  id: 'kiro-test', kind: 'kiro', name: 'Test', configDir: '/tmp/kiro-test',
  imported: false, autoApprove: 'cli', extraEnv: {}, defaultModel: '', createdAt: 0,
  loginCommand: 'kiro-cli login', runCommand: 'kiro-cli'
}
const spec: RunSpec = { cfg, model: 'sonnet:high', prompt: 'Hello', system: null, cwd: '/tmp/project', images: [], resume: null, outDir: '/tmp/output' }
const options = [
  { id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }, { value: 'sonnet', name: 'Sonnet' }] },
  { id: 'effortLevel', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] }
]
type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown }

function fakeKiro(capabilities = { loadSession: true, sessionCapabilities: { list: {} } }) {
  const sent: Frame[] = []
  let write!: (frame: Frame) => void
  vi.mocked(startAcpProcess).mockImplementationOnce(async (opts) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rpc = new JsonRpc(stdin, stdout, opts.onLog, opts.onRequest, opts.onNotification)
    stdin.on('data', (chunk: Buffer) => sent.push(JSON.parse(chunk.toString())))
    write = (frame) => { stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n') }
    let alive = true
    let close!: (reason: string) => void
    const exited = new Promise<string>((resolve) => { close = resolve })
    return {
      rpc, initializeResult: { agentCapabilities: capabilities }, exited, get alive() { return alive },
      terminate: () => { alive = false; rpc.close(new Error('exited')); close('exited') }
    }
  })
  const request = async (method: string, n = 0) => {
    await vi.waitFor(() => expect(sent.filter((frame) => frame.method === method).length).toBeGreaterThan(n))
    return sent.filter((frame) => frame.method === method)[n]
  }
  return {
    sent, request,
    respond: (frame: Frame, result: unknown) => write({ id: frame.id, result }),
    update: (update: object) => write({ method: 'session/update', params: { sessionId: 'session-1', update } }),
    ask: (params: Record<string, unknown>) => write({ id: 99, method: 'session/request_permission', params: { sessionId: 'session-1', ...params } })
  }
}

beforeEach(() => {
  stubs.build.mockReturnValue({ env: { KIRO_API_KEY: 'ksk_test_secret' } })
})
afterEach(() => {
  kiroAcpPool.retire(cfg.id)
  permissions.cancelAll(() => true)
  vi.clearAllMocks()
})

describe('Kiro ACP transport', () => {
  it('tries the minimal V3 argv, then retries legacy ACP after a startup failure', async () => {
    vi.mocked(startAcpProcess).mockRejectedValueOnce(new Error('unknown argument --agent-engine'))
    const fake = fakeKiro()
    const listing = listKiroAcpSessions(cfg.id, spec.cwd)
    const list = await fake.request('session/list')
    fake.respond(list, { sessions: [{ sessionId: 'old' }], nextCursor: 'next-page' })
    await expect(listing).resolves.toEqual({ sessions: [{ sessionId: 'old' }], nextCursor: 'next-page' })
    const launches = vi.mocked(startAcpProcess).mock.calls.map(([args]) => args.args)
    expect(launches).toEqual([['acp', '--agent-engine=v3'], ['acp']])
    for (const flag of ['--agent', '--model', '--effort', '--trust-all-tools', '--trust-tools']) {
      expect(launches[0]).not.toContain(flag)
    }
  })

  it('sets advertised model and effort, maps streaming updates, and returns the selected approval option', async () => {
    const fake = fakeKiro()
    const events: AgentEvent[] = []
    const run = runKiroAcp(spec, (e) => events.push(e), () => {})
    fake.respond(await fake.request('session/new'), { sessionId: 'session-1', configOptions: options })
    const model = await fake.request('session/set_config_option', 0)
    expect(model.params).toEqual({ sessionId: 'session-1', configId: 'model', value: 'sonnet' })
    const updatedModel = [{ ...options[0], currentValue: 'sonnet' }, options[1]]
    fake.respond(model, { configOptions: updatedModel })
    const effort = await fake.request('session/set_config_option', 1)
    expect(effort.params).toEqual({ sessionId: 'session-1', configId: 'effortLevel', value: 'high' })
    const updated = [updatedModel[0], { ...options[1], currentValue: 'high' }]
    fake.respond(effort, { configOptions: updated })
    const prompt = await fake.request('session/prompt')
    expect(fake.sent.map((frame) => frame.method)).not.toContain('session/set_model')
    fake.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } })
    fake.update({ sessionUpdate: 'config_option_update', configOptions: updated })
    fake.update({ sessionUpdate: 'tool_call', toolCallId: 'shell:ksk_test_secret', title: 'Run tests', kind: 'execute', status: 'pending' })
    fake.ask({ toolCall: { toolCallId: 'shell:ksk_test_secret', title: 'Run tests', rawInput: { command: 'echo ksk_test_secret' } },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] })
    await vi.waitFor(() => expect(events.some((e) => e.t === 'permission')).toBe(true))
    const approval = events.find((e) => e.t === 'permission')!
    expect(approval).toMatchObject({ title: 'Run tests', detail: 'echo [redacted]', activityId: 'kiro:shell:[redacted]' })
    expect(permissions.reply(approval.requestId, 'yes', 'user')).toBe(true)
    await vi.waitFor(() => expect(fake.sent).toContainEqual(expect.objectContaining({ id: 99, result: { outcome: { outcome: 'selected', optionId: 'yes' } } })))
    fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell:ksk_test_secret', status: 'completed' })
    fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from Kiro' } })
    fake.update({ sessionUpdate: 'usage_update', used: 100, size: 200_000 })
    fake.update({ sessionUpdate: 'session_info_update', title: 'Project tests',
      _meta: { kiro: { kind: 'turn_completion', promptTurnSummaries: [{ modelId: 'sonnet', inputTokens: 18, outputTokens: 4 }] } } })
    fake.respond(prompt, { stopReason: 'end_turn' })
    await expect(run.done).resolves.toMatchObject({ ok: true, sessionId: 'session-1', model: 'sonnet' })
    expect(events).toEqual(expect.arrayContaining([
      { t: 'text', delta: 'Hello from Kiro' },
      { t: 'thinking', delta: 'Thinking' },
      { t: 'title', title: 'Project tests' },
      expect.objectContaining({ t: 'activity', id: 'kiro:shell:[redacted]', status: 'done' }),
      expect.objectContaining({ t: 'request_usage', usage: expect.objectContaining({ input: 18, output: 4, context: 100, contextWindow: 200_000 }) })
    ]))
    expect(JSON.stringify(events)).not.toContain('ksk_test_secret')
    expect(stubs.cache).toHaveBeenCalledWith(cfg.id, updated)
  })

  it('loads old sessions, skips replay, and sends ACP cancellation for the active turn', async () => {
    const fake = fakeKiro()
    const seen: AgentEvent[] = []
    const run = runKiroAcp({ ...spec, model: null, resume: 'session-1' }, (e) => seen.push(e), () => {})
    const load = await fake.request('session/load')
    expect(load.params).toEqual({ sessionId: 'session-1', cwd: spec.cwd, mcpServers: [] })
    fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Previously delivered' } })
    fake.respond(load, {})
    const prompt = await fake.request('session/prompt')
    run.kill()
    expect((await fake.request('session/cancel')).params).toEqual({ sessionId: 'session-1' })
    fake.respond(prompt, { stopReason: 'cancelled' })
    await expect(run.done).resolves.toMatchObject({ stopped: true, sessionId: 'session-1' })
    expect(seen.some((event) => event.t === 'text')).toBe(false)
  })

  it('restores handoff context when loading is unsupported', async () => {
    const fake = fakeKiro({ loadSession: false, sessionCapabilities: { list: {} } })
    const run = runKiroAcp({ ...spec, model: null, resume: 'old', freshPrompt: () => 'Handoff and new message', freshSystem: 'Instructions' }, () => {}, () => {})
    fake.respond(await fake.request('session/new'), { sessionId: 'session-1' })
    const prompt = await fake.request('session/prompt')
    expect(prompt.params?.prompt).toEqual([{ type: 'text', text: 'Instructions\n\n---\n\nHandoff and new message' }])
    fake.respond(prompt, { stopReason: 'end_turn' })
    await expect(run.done).resolves.toMatchObject({ ok: true, sessionId: 'session-1' })
  })

  it('approves edits mode only for known in-project read and edit paths', () => {
    const request = (kind: string, path: string) => ({ toolCall: { kind, locations: [{ path }] } })
    expect(kiroAutoApprove(request('read', 'src/file.ts'), 'edits', spec.cwd)).toBe(true)
    expect(kiroAutoApprove(request('edit', '../file.ts'), 'edits', spec.cwd)).toBe(false)
    expect(kiroAutoApprove(request('execute', 'src/file.ts'), 'edits', spec.cwd)).toBe(false)
    expect(kiroAutoApprove(request('execute', 'src/file.ts'), 'full', spec.cwd)).toBe(true)
    expect(kiroAutoApprove(request('read', 'src/file.ts'), 'cli', spec.cwd)).toBe(false)
  })

  it('leaves a current configuration untouched', async () => {
    const rpc = { request: vi.fn() }
    const conn = { process: { rpc }, session: () => ({ options }) }
    await configureKiroSession(conn as unknown as Parameters<typeof configureKiroSession>[0], 'session-1', 'auto', 'medium')
    expect(rpc.request).not.toHaveBeenCalled()
  })
})

describe('Kiro headless stream', () => {
  it('falls back to headless only when setup fails before a prompt', async () => {
    vi.mocked(startAcpProcess).mockRejectedValueOnce(new Error('failed to initialize V3'))
      .mockRejectedValueOnce(new Error('failed to initialize legacy ACP'))
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
    })
    stubs.spawn.mockReturnValueOnce(child)
    const logs: string[] = []
    const events: AgentEvent[] = []
    const run = runAgent(spec, (event) => events.push(event), (log) => logs.push(log))
    await vi.waitFor(() => expect(stubs.spawn).toHaveBeenCalledTimes(1))
    expect(stubs.spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(['--v3', '--output-format', 'stream-json']))
    child.stdout.write('{"type":"runStarted","data":{"sessionId":"headless"}}\n')
    child.stdout.write('{"type":"sessionUpdate","data":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Value ksk_test"}}}}\n')
    child.stdout.write('{"type":"sessionUpdate","data":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"_secret"}}}}\n')
    child.stdout.write('{"type":"runFinished","data":{"stopReason":"end_turn"}}')
    child.emit('close', 0, null)
    await expect(run.done).resolves.toMatchObject({ ok: true, sessionId: 'headless' })
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toBe('Value [redacted]')
    expect(logs.join('')).not.toContain('ksk_test_secret')
  })

  it('maps the JSONL envelope and does not duplicate runFinished.finalText', () => {
    const adapter = kiroAdapter(spec)
    const events: AgentEvent[] = []
    const emit = (event: AgentEvent) => { events.push(event) }
    adapter.onLine({ type: 'runStarted', data: { sessionId: 'headless' } }, emit)
    adapter.onLine({ type: 'sessionUpdate', data: { sessionId: 'headless', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } } } }, emit)
    adapter.onLine({ type: 'runFinished', data: { sessionId: 'headless', finalText: 'Hello', stopReason: 'end_turn' } }, emit)
    expect(adapter.args).toContain('--trust-tools=')
    expect(events.filter((e) => e.t === 'text')).toEqual([{ t: 'text', delta: 'Hello' }])
    expect(adapter.result()).toEqual({ ok: true, error: null })
    expect(adapter.sessionId()).toBe('headless')
  })
})
