import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { estimateTokens } from '@shared/contextBudget'
import { formatComposerFileRef, formatInlineCodePath } from '@shared/fileReferences'
import type { TranscriptEntry } from '@shared/transcript'
import type { AgentEvent, ChatEvent, RunRequest } from '@shared/types'
import type { RunSpec } from './agentRunner'
import { nativeSessionEntries, type NativeSessions } from './historyResume'
import { cleanupAllPersistentThreadHistory, upsertPersistentThreadHistory } from './threadHistoryConfig'
import { loadThreadHistory } from './threadHistoryTools'
import { Orchestrator } from './orchestrator'
import { Checkpoints } from './checkpoints'
import { DispatchWorktreeBatch } from './dispatchWorktree'
import { clearAccountRateLimitState } from './usage'

let data: string
const runAgent = vi.hoisted(() => vi.fn())
const getConfig = vi.hoisted(() => vi.fn())
const acpDisabled = vi.hoisted(() => vi.fn(() => false))
vi.mock('electron', () => ({ app: { getPath: () => data, getPreferredSystemLanguages: () => ['en'] }, safeStorage: {} }))
vi.mock('./legacy', () => ({ LEGACY_PROJECT_DIR: '.agentmux', LEGACY_USER_DATA: '/tmp/agentswitch-nonexistent' }))
vi.mock('./fileProtocol', () => ({ allowRoot: vi.fn() }))
vi.mock('./usage', () => ({ clearAccountRateLimitState: vi.fn(), recordLimited: vi.fn(), recordQuota: vi.fn(), recordRun: vi.fn(), refreshPostRunQuota: vi.fn() }))
vi.mock('./agentRunner', () => ({ runAgent }))
vi.mock('./acp/pool', () => ({ agyAcpPool: { disabled: acpDisabled } }))
vi.mock('./threadHistoryConfig', async (original) => {
  const actual = await original<typeof import('./threadHistoryConfig')>()
  return { ...actual, upsertPersistentThreadHistory: vi.fn(actual.upsertPersistentThreadHistory) }
})
vi.mock('./profiles', () => ({
  KIND_LABEL: { codex: 'Codex', gemini: 'Gemini', claude: 'Claude' },
  getConfig,
  getKindConfig: (kind: string) => ({
    models:
      kind === 'claude'
        ? ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5']
        : kind === 'gemini'
          ? ['gemini-3-pro', 'gemini-3-flash']
          : ['gpt-5.4']
  }),
  hasProfile: () => true,
  listConfigs: () => [],
  claudeDirs: () => [],
  expandHome: (p: string) => p,
  resolveProfileDir: (c: { configDir?: string; kind: string }) => c.configDir || join(data, `.${c.kind}`)
}))

const entry = (n: number, text: string, profileId: string | null): TranscriptEntry => ({
  id: `m${n}`, turnId: `turn-${n}`, profileId, speaker: profileId ?? '用户', time: n, text
})
const userText = 'CURRENT-START ' + '🌏'.repeat(50_000) + ' CURRENT-END'

function request(transcript: TranscriptEntry[], sessionScope?: string): RunRequest {
  return {
    threadId: 'fixture', turnId: 'new-turn', projectDir: null, text: userText, attachments: [],
    driver: { profileId: 'a', model: 'small' }, mentions: [], participants: [], transcript, sessionScope
  }
}

function start(req: RunRequest, onEvent?: (event: ChatEvent) => void) {
  return new Promise<void>((resolve) => {
    const orchestrator = new Orchestrator((event) => {
      onEvent?.(event)
      if (event.kind === 'turn-end') resolve()
    }, vi.fn(), vi.fn())
    orchestrator.start(req)
  })
}

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'agentswitch-orchestrator-test-'))
  mkdirSync(join(data, 'threads'))
  writeFileSync(join(data, 'threads', 'fixture.json'), JSON.stringify({ sessions: { a: 'previous-session' }, models: { a: 'small' } }))
  runAgent.mockReset()
  getConfig.mockReset().mockReturnValue({ id: 'a', kind: 'codex', name: 'Codex', defaultModel: 'small' })
  acpDisabled.mockReset().mockReturnValue(false)
  vi.mocked(upsertPersistentThreadHistory).mockClear()
})

afterEach(() => {
  cleanupAllPersistentThreadHistory()
  rmSync(data, { recursive: true, force: true })
})

it('expires runtime limits and clears every source after a successful turn', async () => {
  const clearPtyLimit = vi.fn()
  vi.mocked(clearAccountRateLimitState).mockClear()
  const now = Date.now()
  let finish!: () => void
  const finished = new Promise<void>((resolve) => { finish = resolve })
  const orchestrator = new Orchestrator((event) => {
    if (event.kind === 'turn-end') finish()
  }, vi.fn(), vi.fn(), undefined, clearPtyLimit)
  orchestrator.markRateLimited('a', now + 1000, 'five_hour', now)
  expect(orchestrator.isRateLimited('a', now)).toBe(true)
  expect(orchestrator.nextRateLimitExpiry(now)).toBe(now + 1000)
  orchestrator.markRateLimited('a', null, null, now + 500)
  expect(orchestrator.getRateLimit('a', now + 500)).toEqual({ until: now + 1000, reason: 'five_hour' })
  orchestrator.pruneExpiredRateLimits(now + 1000)
  expect(orchestrator.isRateLimited('a', now + 1000)).toBe(false)
  expect(orchestrator.nextRateLimitExpiry(now + 1000)).toBeNull()

  orchestrator.markRateLimited('a')
  runAgent.mockReturnValue({ done: Promise.resolve({ ok: true, sessionId: 'fixture-session' }), kill: vi.fn() })
  orchestrator.start({ ...request([]), text: 'Hello' })
  await finished
  expect(orchestrator.isRateLimited('a')).toBe(false)
  expect(clearAccountRateLimitState).toHaveBeenCalledWith('a')
  expect(clearPtyLimit).toHaveBeenCalledWith('a')
})

it('serializes workspace and staged attachment paths and forwards the image payloads', async () => {
  const projectDir = join(data, 'project')
  const staging = join(data, 'staging')
  mkdirSync(join(projectDir, 'docs'), { recursive: true })
  mkdirSync(staging)
  const label = 'docs/my @review `spec`.md'
  const workspace = join(projectDir, label)
  const layout = join(projectDir, 'layout.png')
  const screenshot = join(staging, 'unique-clipboard.png')
  const external = join(data, 'outside notes.txt')
  for (const path of [workspace, screenshot, layout, external]) writeFileSync(path, path === screenshot ? 'clipboard fixture' : 'file')
  const raw = 'Compare ' + formatComposerFileRef(label) + ' against #capture.png'
  const req: RunRequest = { ...request([]), projectDir, text: raw, attachments: [
    { name: 'my @review `spec`.md', path: workspace, isImage: false, source: 'workspace-file', relativePath: label },
    { name: 'capture.png', path: screenshot, isImage: true, source: 'chat-attachment', refLabel: 'capture.png' },
    { name: 'layout.png', path: layout, isImage: true, source: 'workspace-file', relativePath: 'layout.png' },
    { name: 'outside notes.txt', path: external, isImage: false }
  ] }
  runAgent.mockReturnValue({ done: Promise.resolve({ ok: true, sessionId: 'fixture-session' }), kill: vi.fn() })
  const events: ChatEvent[] = []
  await start(req, (event) => events.push(event))
  const runDir = join(projectDir, '.agentswitch', 'runs', req.turnId)
  const archived = join(runDir, 'attachments', 'capture.png')
  const spec: RunSpec = runAgent.mock.calls[0][0]
  const text = 'Compare ' + formatInlineCodePath(label) + ' against ' + formatInlineCodePath(archived) +
    '\n\n附带文件：\n- `layout.png`\n- ' + formatInlineCodePath(realpathSync(external))
  expect(spec.prompt).toContain(text)
  expect(spec.prompt).not.toContain('#capture.png')
  expect(spec.prompt).not.toContain('## 用户附件')
  expect(spec.images).toEqual([archived, realpathSync(layout)])
  expect(spec.attachments?.map(({ scope, absPath }) => [scope, absPath])).toEqual([
    ['workspace', realpathSync(workspace)], ['external', archived], ['workspace', realpathSync(layout)], ['external', realpathSync(external)]
  ])
  expect(readFileSync(archived, 'utf8')).toBe('clipboard fixture')
  expect(events.find((event) => event.kind === 'turn-start')).toMatchObject({ archivedAttachments: [{ from: screenshot, to: archived }] })
  const task = JSON.parse(readFileSync(join(runDir, 'task.json'), 'utf8'))
  expect(task.userText).toBe(text)
  expect(task.attachments).toEqual(spec.attachments?.map((item) => item.absPath))

  rmSync(screenshot)
  await start({ ...req, turnId: 'resent', text: '#capture.png', attachments: [{ ...req.attachments[1], path: archived }] })
  const resend: RunSpec = runAgent.mock.calls[1][0]
  expect(resend.attachments?.[0]).toMatchObject({ scope: 'external', absPath: realpathSync(archived) })
  expect(resend.prompt).toContain(formatInlineCodePath(realpathSync(archived)))
})

it('filters CLI output events and disk-discovered files without excluding the current output directory', async () => {
  const projectDir = join(data, 'project')
  mkdirSync(join(projectDir, '.godot'), { recursive: true })
  writeFileSync(join(projectDir, '.gitignore'), '.agentswitch/\n*.ignored\n')
  const received: string[] = []
  runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
    writeFileSync(join(projectDir, '.godot', 'shader.index'), 'cache')
    writeFileSync(join(projectDir, 'ignored.ignored'), 'ignored')
    writeFileSync(join(projectDir, 'source.ts'), 'export {}')
    writeFileSync(join(spec.outDir, 'asset.bin'), 'explicit deliverable')
    writeFileSync(join(spec.outDir, 'work.tmp'), 'temporary')
    for (const path of ['.godot/shader.index', 'ignored.ignored', join(spec.outDir, 'work.tmp'), join(spec.outDir, 'asset.bin')]) {
      emit({ t: 'output', path })
    }
    return { done: Promise.resolve({ ok: true, sessionId: 'new-session' }), kill: vi.fn() }
  })

  const req = { ...request([]), projectDir, text: 'Create outputs' }
  await start(req, (event) => {
    if (event.kind === 'agent' && event.event.t === 'output') received.push(event.event.path)
  })
  expect(received).toEqual([
    join(projectDir, '.agentswitch/outputs', req.turnId, 'asset.bin'),
    join(projectDir, 'source.ts')
  ])
})

describe('orchestrator history handoff', () => {
  it('uses fresh budgeted history for a portable import and sends the entire current user message once', async () => {
    const transcript = [
      entry(1, 'ORIGINAL', null), entry(2, 'old'.repeat(60_000), 'a'),
      entry(3, 'RECENT REQUEST', null), entry(4, 'RECENT REPLY', 'a')
    ]
    let snapshot = ''
    runAgent.mockImplementation((spec: RunSpec) => {
      expect(spec.resume).toBeNull()
      expect(spec.prompt.split('## 用户消息\n')[1].startsWith(userText)).toBe(true)
      expect(spec.prompt.indexOf(userText)).toBe(spec.prompt.lastIndexOf(userText))
      expect(spec.prompt).toContain('ORIGINAL')
      expect(spec.prompt).toContain('RECENT REQUEST')
      expect(spec.prompt).toContain('RECENT REPLY')
      expect(spec.prompt).toContain('第 2 条')
      expect(spec.prompt).toContain('read_thread')
      expect(spec.prompt).not.toContain('old'.repeat(100))
      snapshot = spec.threadHistory!.args[1]
      expect(loadThreadHistory(snapshot, 'fixture')).toEqual(transcript)
      return { done: Promise.resolve({ ok: true, sessionId: 'new-session' }), kill: vi.fn() }
    })
    await start(request(transcript, 'portable-import'))
    expect(existsSync(snapshot)).toBe(false)
  })

  it('applies the cutoff before selecting history and leaves the server out when everything fits', async () => {
    runAgent.mockImplementation((spec: RunSpec) => {
      expect(spec.resume).toBe('previous-session')
      expect(spec.prompt).toContain('## 你上次回复之后的对话')
      expect(spec.prompt).toContain('第 3 条')
      expect(spec.prompt).not.toContain('ALREADY SEEN')
      expect(spec.prompt).not.toContain('read_thread')
      expect(spec.threadHistory).toBeUndefined()
      return { done: Promise.resolve({ ok: true, sessionId: 'previous-session' }), kill: vi.fn() }
    })
    await start(request([entry(1, 'ALREADY SEEN', null), entry(2, 'Last reply', 'a'), entry(3, 'New history', 'b')]))
  })

  it('gives an ACP resume an incremental prompt and a fresh-session handoff within the history budget', async () => {
    getConfig.mockReturnValue({ id: 'a', kind: 'gemini', name: 'Gemini', defaultModel: 'small', agyTransport: 'acp' })
    const transcript = [
      entry(1, 'ORIGINAL REQUEST', null), entry(2, 'old'.repeat(60_000), 'a'),
      entry(3, 'RECENT REQUEST', null), entry(4, 'RECENT REPLY', 'a'), entry(5, 'NEW UPDATE', 'b')
    ]
    runAgent.mockReturnValueOnce({ done: Promise.resolve({ ok: true, sessionId: 'previous-session' }), kill: vi.fn() })
    await start(request(transcript))

    const spec: RunSpec = runAgent.mock.calls[0][0]
    expect(spec.resume).toBe('previous-session')
    expect(spec.prompt).toContain('你上次回复之后的对话')
    expect(spec.prompt).toContain('NEW UPDATE')
    expect(spec.prompt).not.toContain('ORIGINAL REQUEST')
    expect(spec.prompt).not.toContain('RECENT REPLY')
    const fresh = spec.freshPrompt!()
    expect(fresh).toContain('之前的对话')
    expect(fresh).toContain('ORIGINAL REQUEST')
    expect(fresh).toContain('RECENT REPLY')
    expect(fresh).toContain('NEW UPDATE')
    expect(fresh).toContain('read_thread')
    expect(spec.freshPrompt!(false)).not.toContain('read_thread')
    const handoff = fresh.split('\n\n## 用户消息\n')[0].split('\n').slice(1).join('\n')
    expect(estimateTokens(handoff)).toBeLessThanOrEqual(16_000)
    expect(fresh.indexOf(userText)).toBeGreaterThanOrEqual(0)
    expect(fresh.indexOf(userText)).toBe(fresh.lastIndexOf(userText))
  })

  it('mounts ACP history from the first turn and refreshes it at the same path when the recap grows', async () => {
    getConfig.mockReturnValue({ id: 'a', kind: 'gemini', name: 'Gemini', defaultModel: 'small', agyTransport: 'acp' })
    runAgent.mockImplementation(() => ({ done: Promise.resolve({ ok: true, sessionId: 'first-session' }), kill: vi.fn() }))
    const first = request([entry(1, 'FIRST QUESTION', null)], 'fresh-acp')
    await start(first)
    const opened: RunSpec = runAgent.mock.calls[0][0]
    expect(opened.resume).toBeNull()
    expect(opened.prompt).not.toContain('read_thread')
    const path = opened.threadHistory!.args[1]
    expect(loadThreadHistory(path, first.threadId)).toEqual(first.transcript)

    const transcript = [
      ...first.transcript, entry(2, 'FIRST REPLY', 'a'), entry(3, 'large'.repeat(50_000), 'b'), entry(4, 'FOLLOW UP', null)
    ]
    await start({ ...first, transcript, turnId: 'next-turn' })
    const resumed: RunSpec = runAgent.mock.calls[1][0]
    expect(resumed.resume).toBe('first-session')
    expect(resumed.threadHistory).toEqual(opened.threadHistory)
    expect(loadThreadHistory(path, first.threadId)).toEqual(transcript)
    expect(resumed.prompt).toContain('read_thread')
    expect(resumed.promptWithoutThreadHistory!()).not.toContain('read_thread')
    expect(resumed.system).toBe(opened.system)
  })

  it.each(['write failure', 'print', 'ACP disabled'] as const)('omits unavailable history tooling when %s', async (reason) => {
    getConfig.mockReturnValue({
      id: 'a', kind: 'gemini', name: 'Gemini', defaultModel: 'small', agyTransport: reason === 'print' ? 'print' : 'acp'
    })
    acpDisabled.mockReturnValue(reason === 'ACP disabled')
    if (reason === 'write failure') vi.mocked(upsertPersistentThreadHistory).mockImplementationOnce(() => { throw new Error('Disk full') })
    runAgent.mockReturnValueOnce({ done: Promise.resolve({ ok: true, sessionId: 'previous-session' }), kill: vi.fn() })
    const transcript = [entry(1, 'FIRST QUESTION', null), entry(2, 'FIRST REPLY', 'a'), entry(3, 'old'.repeat(65_000), 'b')]
    await start(request(transcript))
    const spec: RunSpec = runAgent.mock.calls[0][0]
    expect(spec.threadHistory).toBeUndefined()
    expect(spec.prompt).toContain('已省略')
    expect(spec.prompt).not.toContain('read_thread')
    if (reason === 'write failure') {
      expect(upsertPersistentThreadHistory).toHaveBeenCalledOnce()
      expect(spec.freshPrompt!()).toContain('FIRST QUESTION')
      expect(spec.freshPrompt!(true)).not.toContain('read_thread')
    } else {
      expect(upsertPersistentThreadHistory).not.toHaveBeenCalled()
      expect(spec.freshPrompt).toBeUndefined()
    }
  })

  it('keeps the system text byte-identical across turns and puts per-turn lines at the end of the prompt', async () => {
    const specs: RunSpec[] = []
    runAgent.mockImplementation((spec: RunSpec) => {
      specs.push(spec)
      return { done: Promise.resolve({ ok: true, sessionId: 'previous-session' }), kill: vi.fn() }
    })
    const req = { ...request([]), text: '你好', participants: ['a', 'b'] }
    await start({ ...req, turnId: 'turn-one' })
    await start({ ...req, turnId: 'turn-two', text: 'hello in English please' })
    const [one, two] = specs
    expect(one.system).toBeTruthy()
    expect(two.system).toBe(one.system)
    for (const s of specs) {
      expect(s.system).not.toMatch(/turn-one|turn-two|runs\/|outputs\//)
      expect(s.system).not.toContain('回复使用 Markdown')
      expect(s.system).not.toContain('agentswitch:task')
      expect(s.prompt).toContain('<!-- agentswitch:task:当前任务进度总结 -->')
    }
    const env = (p: string) => p.slice(p.lastIndexOf('## 本轮环境'))
    expect(env(one.prompt)).toContain('runs/turn-one/')
    expect(env(one.prompt)).toContain('outputs/turn-one/')
    expect(env(one.prompt)).toContain('用中文回复')
    expect(env(two.prompt)).toContain('runs/turn-two/')
    expect(two.prompt.trimEnd().endsWith('Language: the user writes in English. Reply in English.')).toBe(true)
  })

  it('streams only the display text and delivers hidden progress with the completed reply', async () => {
    const events: ChatEvent[] = []
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      for (const delta of ['已完成。\n<', '!-- agentswitch:ta', 'sk:下一步验证 --', '>']) emit({ t: 'text', delta })
      return { done: Promise.resolve({ ok: true, sessionId: 'new-session' }), kill: vi.fn() }
    })

    await start({ ...request([]), text: '核对缓存' }, (event) => events.push(event))

    expect(runAgent).toHaveBeenCalledOnce()
    expect(events.flatMap((e) => e.kind === 'agent' && e.event.t === 'text' ? [e.event.delta] : [])).toEqual(['已完成。\n'])
    expect(events.find((e) => e.kind === 'step-end')).toMatchObject({ status: 'done', marks: { task: '下一步验证' } })
  })

  it.each(['stopped', 'error'] as const)('records a new %s session on disk without offering it for resume', async (status) => {
    const req = request([], 'portable-import')
    runAgent.mockReturnValueOnce({
      done: Promise.resolve({ ok: false, stopped: status === 'stopped', error: status === 'error' ? 'Fixture failure' : null, sessionId: 'unconfirmed-session' }),
      kill: vi.fn()
    })
    await start(req)
    const state: NativeSessions = JSON.parse(readFileSync(join(data, 'threads', 'fixture.json'), 'utf8'))
    expect(nativeSessionEntries(state)).toContainEqual(['a', 'unconfirmed-session'])
    expect(state.sessions).toEqual({ a: 'previous-session' })
    expect(state.models).toEqual({ a: 'small' })

    runAgent.mockReturnValueOnce({ done: Promise.resolve({ ok: true, sessionId: 'next-session' }), kill: vi.fn() })
    await start({ ...req, turnId: 'retry-turn' })
    expect(runAgent.mock.calls[1][0].resume).toBeNull()
  })

})

describe('orchestrator steering', () => {
  it('steers the single running step and shows the added text in its reply', async () => {
    const release = deferred<void>()
    const steer = vi.fn(async () => true)
    let steerable = true
    runAgent.mockImplementation(() => ({
      done: release.promise.then(() => ({ ok: true, stopped: false, text: '', sessionId: 's', model: null, error: null, rateLimited: false })),
      kill: vi.fn(),
      canSteer: () => steerable,
      steer
    }))
    const events: ChatEvent[] = []
    let orchestrator!: Orchestrator
    const ended = new Promise<void>((resolve) => {
      orchestrator = new Orchestrator((event) => {
        events.push(event)
        if (event.kind === 'turn-end') resolve()
      }, vi.fn(), vi.fn())
    })
    expect(orchestrator.canSteer('fixture')).toBe(false)
    orchestrator.start(request([]))
    await vi.waitFor(() => expect(orchestrator.canSteer('fixture')).toBe(true))
    await expect(orchestrator.steer('fixture', 'also handle errors')).resolves.toBe(true)
    expect(steer).toHaveBeenCalledWith('also handle errors')
    expect(events).toContainEqual(expect.objectContaining({ kind: 'agent', event: { t: 'notice', message: expect.stringContaining('also handle errors') } }))
    steerable = false
    await expect(orchestrator.steer('fixture', 'late')).resolves.toBe(false)
    expect(steer).toHaveBeenCalledTimes(1)
    release.resolve()
    await ended
    expect(orchestrator.canSteer('fixture')).toBe(false)
  })
})

describe('orchestrator checkpoints', () => {
  it('captures before running the model and publishes after it has finished', async () => {
    const repo = join(data, 'project')
    mkdirSync(repo)
    const file = join(repo, 'notes.txt')
    writeFileSync(file, 'before')
    const checkpoints = new Checkpoints(data)
    runAgent.mockImplementation(() => {
      writeFileSync(file, 'after')
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })

    await new Promise<void>((resolve) => {
      const orchestrator = new Orchestrator((event) => { if (event.kind === 'turn-end') resolve() }, vi.fn(), vi.fn(), checkpoints)
      orchestrator.start({ ...request([]), projectDir: repo })
    })
    const req = request([])
    const plan = await checkpoints.action(req.threadId, req.turnId, () => false)
    expect(plan).toMatchObject({ kind: 'plan', files: ['notes.txt'], conflicts: [] })
    if (plan.kind !== 'plan') throw new Error('Checkpoint missing')
    await expect(checkpoints.action(req.threadId, req.turnId, () => false, plan.token, 'skip')).resolves.toMatchObject({ kind: 'undone' })
    expect(readFileSync(file, 'utf8')).toBe('before')
  })

  it('continues the turn when checkpoint creation fails', async () => {
    const checkpoints = new Checkpoints(data)
    vi.spyOn(checkpoints, 'begin').mockRejectedValueOnce(new Error('Snapshot unavailable'))
    runAgent.mockReturnValueOnce({ done: Promise.resolve({ ok: true }), kill: vi.fn() })
    await new Promise<void>((resolve) => {
      const orchestrator = new Orchestrator((event) => { if (event.kind === 'turn-end' && event.status === 'done') resolve() }, vi.fn(), vi.fn(), checkpoints)
      orchestrator.start(request([]))
    })
    expect(runAgent).toHaveBeenCalledOnce()
  })
})

describe('orchestrator compact sessions', () => {
  it('unbinds only the named accounts, keeps the history ids, and the next turn hands off instead of resuming', async () => {
    writeFileSync(join(data, 'threads', 'fixture.json'), JSON.stringify({ sessions: { a: 'long-session', b: 'other-session' }, models: { a: 'small', b: null } }))
    const orchestrator = new Orchestrator(vi.fn(), vi.fn(), vi.fn())
    expect(orchestrator.compactThreadSessions('fixture', ['a'])).toBe(true)
    const state: NativeSessions = JSON.parse(readFileSync(join(data, 'threads', 'fixture.json'), 'utf8'))
    expect(state.sessions).toEqual({ b: 'other-session' })
    expect(nativeSessionEntries(state)).toContainEqual(['a', 'long-session'])
    // nothing bound any more: no-op
    expect(orchestrator.compactThreadSessions('fixture', ['a'])).toBe(false)

    runAgent.mockImplementationOnce((spec: RunSpec) => {
      expect(spec.resume).toBeNull()
      expect(spec.prompt).toContain('## 之前的对话')
      expect(spec.prompt).toContain('EARLIER WORK')
      return { done: Promise.resolve({ ok: true, sessionId: 'fresh-session' }), kill: vi.fn() }
    })
    await start(request([entry(1, 'EARLIER WORK', null), entry(2, 'Reply', 'a')]))
    expect(runAgent).toHaveBeenCalledOnce()
  })
})

describe('orchestrator native titles', () => {
  it('forwards native title events only when wantTitle is requested', async () => {
    const collect = (wantTitle: boolean) => new Promise<unknown[]>((resolve) => {
      const events: unknown[] = []
      runAgent.mockImplementationOnce((_spec: RunSpec, emit: (event: unknown) => void) => {
        emit({ t: 'title', title: 'Native Title' })
        return { done: Promise.resolve({ ok: true, sessionId: 's1' }), kill: vi.fn() }
      })
      const orchestrator = new Orchestrator((event) => {
        events.push(event)
        if (event.kind === 'turn-end') resolve(events)
      }, vi.fn(), vi.fn())
      orchestrator.start({ ...request([]), wantTitle })
    })

    const withTitle = await collect(true)
    expect(withTitle).toContainEqual(expect.objectContaining({ kind: 'agent', event: { t: 'title', title: 'Native Title' } }))

    const withoutTitle = await collect(false)
    expect(withoutTitle).not.toContainEqual(expect.objectContaining({ kind: 'agent', event: { t: 'title', title: 'Native Title' } }))
  })
})

describe('orchestrator parallel dispatch & parseDispatchSpec', () => {
  it('parses legacy serial arrays, all-read parallel arrays, and object mode specs with backward compatibility', async () => {
    const { parseDispatchSpec } = await import('./orchestrator')

    const legacy = parseDispatchSpec(
      '```agentswitch:dispatch\n[{"account":"b","task":"task 1"},{"account":"c","task":"task 2"}]\n```'
    )
    expect(legacy).toEqual({
      mode: 'serial',
      tasks: [
        { account: 'b', task: 'task 1', access: 'write', files: [] },
        { account: 'c', task: 'task 2', access: 'write', files: [] }
      ]
    })

    const allReadArray = parseDispatchSpec(
      '```agentswitch:dispatch\n[{"account":"b","task":"audit 1","access":"read"},{"account":"c","task":"audit 2","access":"read"}]\n```'
    )
    expect(allReadArray.mode).toBe('parallel')

    const parallelObj = parseDispatchSpec(
      '```agentswitch:dispatch\n{"mode":"parallel","tasks":[{"account":"b","model":"o3","task":"edit ui","access":"write","files":["src/renderer"],"mcp":["figma"]},{"account":"c","task":"review","access":"read"}]}\n```'
    )
    expect(parallelObj).toEqual({
      mode: 'parallel',
      tasks: [
        { account: 'b', model: 'o3', task: 'edit ui', access: 'write', files: ['src/renderer'], mcp: ['figma'] },
        { account: 'c', task: 'review', access: 'read', files: [] }
      ]
    })
  })

  it('runs isolated dispatch subtasks in slim mode without threadHistory, while honoring MCP escape hatch', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const childSpecs: RunSpec[] = []
    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      if (runAgent.mock.calls.length === 1) {
        emit({
          t: 'text',
          delta: '```agentswitch:dispatch\n{"mode":"parallel","tasks":[{"account":"b","task":"audit utils","access":"read"},{"account":"c","task":"check figma layout","access":"read","mcp":["figma"]}]}\n```'
        })
        return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
      }
      if (spec.cfg.id !== 'a') childSpecs.push(spec)
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })

    const longTranscript = [entry(1, 'Q1', null), entry(2, 'x'.repeat(60_000), 'a'), entry(3, 'Q2', null)]
    await start({ ...request(longTranscript), text: 'Run slim dispatch', participants: ['a', 'b', 'c'] })
    expect(childSpecs).toHaveLength(2)
    for (const child of childSpecs) {
      expect(child.threadHistory).toBeUndefined()
      expect(child.capabilities?.mode).toBe('slim')
    }
  })

  it('executes parallel dispatch concurrently, isolates child sessions, tolerates partial failure via allSettled, and supports stopStep', async () => {
    const profiles: Record<string, { id: string; kind: string; name: string; defaultModel: string }> = {
      a: { id: 'a', kind: 'codex', name: 'LeadCodex', defaultModel: 'small' },
      b: { id: 'b', kind: 'codex', name: 'WorkerB', defaultModel: 'small' },
      c: { id: 'c', kind: 'codex', name: 'WorkerC', defaultModel: 'small' },
      d: { id: 'd', kind: 'codex', name: 'WorkerD', defaultModel: 'small' }
    }
    getConfig.mockImplementation((id: string) => profiles[id])
    writeFileSync(
      join(data, 'threads', 'fixture.json'),
      JSON.stringify({ sessions: { a: 'lead-session', b: 'b-main-session', c: 'c-main-session' }, models: { a: 'small', b: 'small', c: 'small' } })
    )

    let activeCount = 0
    let maxConcurrent = 0
    const childSpecs: RunSpec[] = []
    let orchestrator!: Orchestrator
    const events: ChatEvent[] = []

    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      if (spec.cfg.id === 'a' && !spec.prompt.includes('以上是本轮其他模型的结果')) {
        const block = JSON.stringify({
          mode: 'parallel',
          tasks: [
            { account: 'b', task: 'inspect module B', access: 'read' },
            { account: 'c', task: 'inspect module C', access: 'read' },
            { account: 'd', task: 'inspect module D', access: 'read' }
          ]
        })
        emit({ t: 'text', delta: `派发并行调研：\n\`\`\`agentswitch:dispatch\n${block}\n\`\`\`` })
        return { done: Promise.resolve({ ok: true, sessionId: 'lead-session' }), kill: vi.fn() }
      }

      if (spec.cfg.id !== 'a') {
        emit({ t: 'session', id: `${spec.cfg.id}-child-sess`, model: 'small' })
        childSpecs.push(spec)
        activeCount++
        maxConcurrent = Math.max(maxConcurrent, activeCount)
        let killed = false
        const done = new Promise<{ ok: boolean; stopped?: boolean; error?: string | null; sessionId?: string }>((resolve) => {
          setTimeout(() => {
            activeCount--
            if (killed) {
              resolve({ ok: false, stopped: true, sessionId: `${spec.cfg.id}-child-sess` })
            } else if (spec.cfg.id === 'c') {
              emit({ t: 'error', message: 'WorkerC failed' })
              resolve({ ok: false, error: 'WorkerC failed', sessionId: 'c-child-sess' })
            } else {
              emit({ t: 'text', delta: `Result from ${spec.cfg.id}` })
              resolve({ ok: true, sessionId: `${spec.cfg.id}-child-sess` })
            }
          }, 25)
        })
        return {
          done,
          kill: () => {
            killed = true
          }
        }
      }

      emit({ t: 'text', delta: '汇总完成' })
      return { done: Promise.resolve({ ok: true, sessionId: 'lead-session' }), kill: vi.fn() }
    })

    await new Promise<void>((resolve) => {
      orchestrator = new Orchestrator((event) => {
        events.push(event)
        if (event.kind === 'step-start' && events.some((e) => e.kind === 'step-add' && e.stepId === event.stepId && e.profileId === 'd')) {
          orchestrator.stopStep('fixture', event.stepId)
        }
        if (event.kind === 'turn-end') resolve()
      }, vi.fn(), vi.fn())
      orchestrator.start({
        ...request([]),
        text: '请同时让 B、C、D 并行调研',
        participants: ['a', 'b', 'c', 'd']
      })
    })

    expect(maxConcurrent).toBeGreaterThanOrEqual(2)
    expect(childSpecs).toHaveLength(3)
    for (const s of childSpecs) {
      expect(s.readOnly).toBe(true)
      expect(s.resume).toBeNull()
    }

    const savedState: NativeSessions = JSON.parse(readFileSync(join(data, 'threads', 'fixture.json'), 'utf8'))
    expect(savedState.sessions?.b).toBe('b-main-session')
    expect(savedState.sessions?.c).toBe('c-main-session')

    const summarySpec: RunSpec = runAgent.mock.calls.at(-1)![0]
    expect(summarySpec.cfg.id).toBe('a')
    expect(summarySpec.prompt).toContain('Result from b')
    expect(summarySpec.prompt).toContain('WorkerC failed')
  })
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((finish) => { resolve = finish })
  return { promise, resolve }
}

it('keeps the turn active until a worktree created during shutdown is cleaned up', async () => {
  getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
  const creating = deferred<void>()
  const created = deferred<DispatchWorktreeBatch>()
  const cleaning = deferred<void>()
  const cleaned = deferred<void>()
  const batch = Object.assign(Object.create(DispatchWorktreeBatch.prototype) as DispatchWorktreeBatch, {
    cleanup: vi.fn(() => {
      cleaning.resolve()
      return cleaned.promise
    })
  })
  const create = vi.spyOn(DispatchWorktreeBatch, 'create').mockImplementationOnce(() => {
    creating.resolve()
    return created.promise
  })
  runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
    emit({
      t: 'text',
      delta: '```agentswitch:dispatch\n{"mode":"parallel","tasks":[{"account":"b","task":"edit b","access":"write","files":["b.txt"]},{"account":"c","task":"edit c","access":"write","files":["c.txt"]}]}\n```'
    })
    return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
  })

  const events = vi.fn()
  const orchestrator = new Orchestrator(events, vi.fn(), vi.fn())
  try {
    await orchestrator.start({ ...request([]), text: 'Dispatch these edits', participants: ['a', 'b', 'c'] })
    await creating.promise
    expect(orchestrator.active()).toEqual([expect.objectContaining({ threadId: 'fixture', running: [] })])
    const finished = vi.fn()
    const stopping = orchestrator.stopAllAndWait().then(finished)
    created.resolve(batch)
    await cleaning.promise
    expect(finished).not.toHaveBeenCalled()
    expect(orchestrator.active()).toHaveLength(1)
    expect(runAgent).toHaveBeenCalledTimes(1)
    cleaned.resolve()
    await stopping
    expect(orchestrator.active()).toEqual([])
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ kind: 'turn-end', status: 'stopped' }))
  } finally {
    create.mockRestore()
    created.resolve(batch)
    cleaned.resolve()
    await orchestrator.stopAllAndWait()
  }
})

it('persists the scoped native session before the CLI turn ends', async () => {
  const sessionEvent = deferred<void>()
  const done = deferred<{ ok: boolean; sessionId: string }>()
  runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
    emit({ t: 'session', id: 'early-session', model: 'small' })
    sessionEvent.resolve()
    return { done: done.promise, kill: vi.fn() }
  })
  const turn = start({ ...request([], 'workspace-scope'), text: 'Save the native session early' })
  try {
    await sessionEvent.promise
    expect(JSON.parse(readFileSync(join(data, 'threads', 'fixture.json'), 'utf8'))).toMatchObject({
      scope: 'workspace-scope', sessions: { a: 'early-session' }, models: { a: 'small' }
    })
  } finally {
    done.resolve({ ok: true, sessionId: 'early-session' })
    await turn
  }
})

describe('dispatch hard ceiling', () => {
  const tools = (emit: (event: AgentEvent) => void, n: number): void => {
    for (let i = 0; i < n; i++) {
      emit({ t: 'activity', id: `tool-${i}`, type: 'run', target: 'ls', status: 'running' })
      emit({ t: 'activity', id: `tool-${i}`, type: 'run', target: 'ls', status: 'done' })
    }
  }

  it('stops a runaway dispatched step, keeps the driver and summary unlimited, and hands the cap to the summary', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const events: ChatEvent[] = []
    const kills: ReturnType<typeof vi.fn>[] = []
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      const call = runAgent.mock.calls.length
      const kill = vi.fn()
      kills.push(kill)
      if (call === 1) {
        tools(emit, 80)
        emit({ t: 'text', delta: '```agentswitch:dispatch\n{"mode":"serial","tasks":[{"account":"b","task":"Edit","access":"write"}]}\n```' })
        return { done: Promise.resolve({ ok: true }), kill }
      }
      if (call === 2) {
        emit({ t: 'text', delta: 'partial work' })
        tools(emit, 61)
        return { done: Promise.resolve({ ok: false, stopped: true, error: null }), kill }
      }
      tools(emit, 80)
      return { done: Promise.resolve({ ok: true }), kill }
    })
    await start({ ...request([]), text: 'Delegate', participants: ['a', 'b'] }, (event) => events.push(event))
    expect(runAgent).toHaveBeenCalledTimes(3)
    expect(kills[0]).not.toHaveBeenCalled()
    expect(kills[1]).toHaveBeenCalled()
    expect(kills[2]).not.toHaveBeenCalled()
    const summary = runAgent.mock.calls[2][0] as RunSpec
    expect(summary.prompt).toContain('[状态：触顶中止 · 工具调用达到 60 次（上限 60）')
    expect(summary.prompt).toContain('触顶前已改文件：')
    expect(events).toContainEqual(expect.objectContaining({ kind: 'agent', event: expect.objectContaining({ t: 'notice' }) }))
    expect(events.filter((e) => e.kind === 'turn-end')).toEqual([expect.objectContaining({ status: 'done' })])
  })

  it('uses the tighter read-only ceiling on context', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const kills: ReturnType<typeof vi.fn>[] = []
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      const call = runAgent.mock.calls.length
      const kill = vi.fn()
      kills.push(kill)
      if (call === 1) emit({ t: 'text', delta: '```agentswitch:dispatch\n{"account":"b","task":"Audit","access":"read"}\n```' })
      if (call === 2) emit({ t: 'usage', usage: { context: 181_000 } })
      return { done: Promise.resolve(call === 2 ? { ok: false, stopped: true, error: null } : { ok: true }), kill }
    })
    await start({ ...request([]), text: 'Delegate', participants: ['a', 'b'] })
    expect(kills[1]).toHaveBeenCalled()
    expect((runAgent.mock.calls[2][0] as RunSpec).prompt).toContain('上下文达到 181k（上限 180k）')
  })

  it('does not cap a codex dispatch subtask when cumulative input + cacheRead exceeds ceiling but single-request context is low', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const kills: ReturnType<typeof vi.fn>[] = []
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      const call = runAgent.mock.calls.length
      const kill = vi.fn()
      kills.push(kill)
      if (call === 1) emit({ t: 'text', delta: '```agentswitch:dispatch\n{"account":"b","task":"Audit","access":"read"}\n```' })
      if (call === 2) {
        emit({ t: 'request_usage', model: 'small', usage: { input: 53_000, cacheRead: 350_000, output: 1_500 }, startedAt: 1, endedAt: 2, firstTokenAt: null, streaming: false })
        emit({ t: 'usage', usage: { input: 53_000, cacheRead: 350_000, output: 1_500 } })
        emit({ t: 'usage', usage: { context: 62_000, contextWindow: 258_400 } })
        emit({ t: 'text', delta: 'audit complete' })
      }
      return { done: Promise.resolve({ ok: true }), kill }
    })
    await start({ ...request([]), text: 'Delegate', participants: ['a', 'b'] })
    expect(kills[1]).not.toHaveBeenCalled()
    const summaryPrompt = (runAgent.mock.calls[2][0] as RunSpec).prompt
    expect(summaryPrompt).toContain('audit complete')
    expect(summaryPrompt).not.toContain('触顶中止')
  })

  it('marks capped parallel worktree changes unverified, avoids auto-merge, and reports cap reason and files to summary', async () => {
    const project = join(data, 'project')
    const isolated = join(data, 'isolated-capped')
    mkdirSync(project)
    mkdirSync(isolated)
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const mergeCalls: Parameters<DispatchWorktreeBatch['mergeWave']>[2][] = []
    const batch = Object.assign(Object.create(DispatchWorktreeBatch.prototype) as DispatchWorktreeBatch, {
      prepareStepWorktree: async () => ({ stepCwd: isolated }),
      collectStepChanges: async (stepId: string, accountName: string) => ({
        stepId, accountName, wtRoot: isolated,
        changes: [{ path: accountName === 'b' ? 'src/capped.ts' : 'src/ok.ts', status: 'M' as const, before: null, after: null, diff: '' }]
      }),
      mergeWave: async (batchId: string, mode: 'parallel', collected: Parameters<DispatchWorktreeBatch['mergeWave']>[2]) => {
        mergeCalls.push(collected)
        const capped = collected.filter((c) => c.unverified)
        const clean = collected.filter((c) => !c.unverified)
        return {
          report: {
            batchId, mode, isolated: true,
            appliedFiles: clean.flatMap((c) => c.changes.map((f) => f.path)),
            conflicts: capped.flatMap((c) => c.changes.map((f) => ({
              path: f.path, reason: 'capped' as const, stepIds: [c.stepId], accounts: [c.accountName],
              savedCopies: [{ stepId: c.stepId, accountName: c.accountName, diffPath: join(project, '.agentswitch', 'runs', 'new-turn', 'conflicts', c.stepId, `${f.path}.diff`) }]
            })))
          },
          stepModifiedFiles: new Map(clean.map((c) => [c.stepId, c.changes.map((f) => f.path)]))
        }
      },
      cleanup: async () => {}
    })
    const create = vi.spyOn(DispatchWorktreeBatch, 'create').mockResolvedValue(batch)
    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      const kill = vi.fn()
      if (runAgent.mock.calls.length === 1) {
        emit({ t: 'text', delta: '```agentswitch:dispatch\n{"mode":"parallel","tasks":[{"account":"b","task":"Edit capped","access":"write","files":["src/capped.ts"]},{"account":"c","task":"Edit ok","access":"write","files":["src/ok.ts"]}]}\n```' })
        return { done: Promise.resolve({ ok: true }), kill }
      }
      if (spec.cfg.id === 'b') {
        emit({ t: 'text', delta: 'halfway edits' })
        tools(emit, 60)
        return { done: Promise.resolve({ ok: false, stopped: true, error: null }), kill }
      }
      return { done: Promise.resolve({ ok: true }), kill }
    })
    try {
      await start({ ...request([]), text: 'Parallel write', projectDir: project, participants: ['a', 'b', 'c'] })
      expect(mergeCalls).toHaveLength(1)
      expect(mergeCalls[0].find((c) => c.accountName === 'b')?.unverified).toBe(true)
      expect(mergeCalls[0].find((c) => c.accountName === 'c')?.unverified).toBeUndefined()
      const summary = runAgent.mock.calls.at(-1)![0] as RunSpec
      expect(summary.prompt).toContain('触顶中止 · 工具调用达到 60 次（上限 60）')
      expect(summary.prompt).toContain('改动未自动合并')
      expect(summary.prompt).toContain('触顶前已改文件：\n- src/capped.ts (M)')
      expect(summary.prompt).toContain('子任务触顶中止，改动未经验证，未自动合并')
    } finally {
      create.mockRestore()
    }
  })
})

describe('Agent Relay routing', () => {
  it('keeps the same-account short predecessor block byte-identical while consuming the cross-account packet', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    const events: ChatEvent[] = []
    const text = 'Leading text with  two spaces.\n\nSecond paragraph.\n'
    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      if (runAgent.mock.calls.length === 1) {
        emit({ t: 'text', delta: 'Lead notes\n```agentswitch:dispatch\n{"mode":"serial","tasks":[{"account":"b","task":"First"},{"account":"b","task":"Second"}]}\n```' })
      } else if (runAgent.mock.calls.length === 2) emit({ t: 'text', delta: text })
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })
    await start({ ...request([]), text: 'Delegate the fixture', participants: ['a', 'b'] }, (event) => events.push(event))
    const third = runAgent.mock.calls[2][0] as RunSpec
    const section = third.prompt.split('### 第 2 步 · ')[1].split('\n## ')[0]
    // The original path joins a header, the complete reply and one empty separator.
    expect(section).toBe(['b（small）：First', text, ''].join('\n'))
    const second = runAgent.mock.calls[1][0] as RunSpec
    expect(second.prompt).toContain('/step-1.md')
    expect(second.prompt).toContain('Lead notes')
    const first = events.find((event) => event.kind === 'step-add')
    expect(events).toContainEqual(expect.objectContaining({ kind: 'relay-consumed', stepId: first && 'stepId' in first ? first.stepId : '' }))
    const runDir = join(data, 'workspaces', 'fixture', '.agentswitch', 'runs', 'new-turn')
    expect(existsSync(join(runDir, 'relay-' + (first && 'stepId' in first ? first.stepId : '') + '.json'))).toBe(true)
  })

  it('replaces overlong predecessor output with a packet and a short excerpt', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      if (runAgent.mock.calls.length === 1) {
        emit({ t: 'text', delta: 'Excerpt start ' + 'y'.repeat(4100) + ' EXCERPT_END\n```agentswitch:dispatch\n{"account":"b","task":"Follow up"}\n```' })
      }
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })
    await start({ ...request([]), text: 'Review the fixture', participants: ['a', 'b'] })
    const spec = runAgent.mock.calls[1][0] as RunSpec
    expect(spec.prompt).toContain('Excerpt start')
    expect(spec.prompt).toContain('/step-1.md')
    expect(spec.prompt).not.toContain('EXCERPT_END')
    expect(spec.prompt).not.toContain('y'.repeat(1500))
  })
})

it('refreshes an isolated step Relay with its parallel merge conflicts before the summary', async () => {
  const project = join(data, 'project')
  const isolated = join(data, 'isolated')
  mkdirSync(project)
  mkdirSync(isolated)
  getConfig.mockImplementation((id: string) => ({ id, kind: 'codex', name: id, defaultModel: 'small' }))
  const batch = Object.assign(Object.create(DispatchWorktreeBatch.prototype) as DispatchWorktreeBatch, {
    prepareStepWorktree: async () => ({ stepCwd: isolated }),
    collectStepChanges: async (stepId: string) => ({
      stepId, accountName: 'b', wtRoot: isolated,
      changes: [{ path: 'fixture.ts', status: 'A' as const, before: null, after: null, diff: '' }]
    }),
    mergeWave: async (batchId: string) => ({
      report: { batchId, mode: 'parallel' as const, isolated: true, appliedFiles: [], conflicts: [
        { path: 'fixture.ts', reason: 'overlap' as const, stepIds: [isolatedStep], accounts: ['b'], savedCopies: [] }
      ] },
      stepModifiedFiles: new Map()
    }),
    cleanup: async () => {}
  })
  let isolatedStep = ''
  const create = vi.spyOn(DispatchWorktreeBatch, 'create').mockResolvedValue(batch)
  const worker = { profileId: 'b', model: 'small' }
  // The lead dispatches two isolated steps. Their results are then consumed by the lead's summary,
  // including the merge report that was unavailable when the source packet was first saved.
  runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
    if (runAgent.mock.calls.length === 1) {
      emit({ t: 'text', delta: '```agentswitch:dispatch\n{"mode":"parallel","tasks":[{"account":"b","task":"edit one","files":["fixture.ts"]},{"account":"b","task":"edit two","files":["other.ts"]}]}\n```' })
    } else if (spec.cfg.id === worker.profileId) {
      isolatedStep ||= spec.ref!.stepId
      emit({ t: 'text', delta: 'Isolated result' })
    }
    return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
  })
  try {
    await start({ ...request([]), text: 'Dispatch isolated work', projectDir: project, participants: ['a', 'b'] })
    expect(isolatedStep).toBeTruthy()
    const spec = runAgent.mock.calls.at(-1)![0] as RunSpec
    expect(spec.prompt).toContain('Isolated result')
    expect(spec.prompt).toContain('检测到写冲突')
    const packetPath = join(project, '.agentswitch', 'runs', 'new-turn', `relay-${isolatedStep}.json`)
    expect(JSON.parse(readFileSync(packetPath, 'utf8'))).toMatchObject({
      to: { reason: 'worktree' }, changes: { conflictDir: '.agentswitch/runs/new-turn/conflicts/',
        files: [{ path: 'fixture.ts', status: 'A' }] }
    })
  } finally { create.mockRestore() }
})

describe('Auto sub-model routing', () => {
  it('routes Turn 1 dynamically, locks the model across warm resumed turns, and re-routes after unbindSessions', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'claude', name: id, defaultModel: 'auto' }))
    const events: ChatEvent[] = []
    let turnDone: (() => void) | null = null
    const orchestrator = new Orchestrator((event) => {
      events.push(event)
      if (event.kind === 'turn-end') turnDone?.()
    }, vi.fn(), vi.fn())

    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      emit({ t: 'session', id: 'sess-claude-1', model: spec.model ?? null })
      emit({ t: 'text', delta: 'ok' })
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })

    const runTurn = (req: RunRequest) => new Promise<void>((resolve) => {
      turnDone = resolve
      orchestrator.start(req)
    })

    // Turn 1: lightweight translation task -> fast (haiku)
    await runTurn({
      ...request([]),
      threadId: 'auto-thread-1',
      turnId: 'turn-1',
      text: '帮我把这几条 i18n 词条翻译成英文',
      driver: { profileId: 'a', model: 'auto' },
      participants: ['a']
    })
    const spec1 = runAgent.mock.calls[0][0] as RunSpec
    expect(spec1.model).toBeTruthy()
    expect(spec1.model).not.toBe('auto')
    expect(spec1.model).toMatch(/haiku/i)
    const add1 = events.find((e) => e.kind === 'step-add' && e.turnId === 'turn-1')
    expect(add1 && 'autoRouted' in add1 ? add1.autoRouted : null).toEqual({
      tier: 'fast',
      reason: 'lightweight_task'
    })

    // Turn 2: warm resume with deep architecture keywords -> MUST stay locked to Turn 1 model
    await runTurn({
      ...request([]),
      threadId: 'auto-thread-1',
      turnId: 'turn-2',
      text: '现在帮我做一次完整的架构设计和并发死锁根因排查',
      driver: { profileId: 'a', model: 'auto' },
      participants: ['a']
    })
    const spec2 = runAgent.mock.calls[1][0] as RunSpec
    expect(spec2.resume).toBe('sess-claude-1')
    expect(spec2.model).toBe(spec1.model)
    const add2 = events.find((e) => e.kind === 'step-add' && e.turnId === 'turn-2')
    expect(add2 && 'autoRouted' in add2 ? add2.autoRouted : null).toEqual({
      tier: 'fast',
      reason: 'lightweight_task'
    })

    // Unbind sessions (e.g., after compaction) -> Turn 3 re-routes freshly to deep (opus)
    orchestrator.compactThreadSessions('auto-thread-1', ['a'])
    await runTurn({
      ...request([]),
      threadId: 'auto-thread-1',
      turnId: 'turn-3',
      text: '现在帮我做一次完整的架构设计和并发死锁根因排查',
      driver: { profileId: 'a', model: 'auto' },
      participants: ['a']
    })
    const spec3 = runAgent.mock.calls[2][0] as RunSpec
    expect(spec3.resume).toBeFalsy()
    expect(spec3.model).toMatch(/opus/i)
    const add3 = events.find((e) => e.kind === 'step-add' && e.turnId === 'turn-3')
    expect(add3 && 'autoRouted' in add3 ? add3.autoRouted : null).toEqual({
      tier: 'deep',
      reason: 'deep_reasoning'
    })
  })

  it('routes cold-start dispatch subtasks independently and reuses lead locked model for summary', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'claude', name: id, defaultModel: 'auto' }))
    const events: ChatEvent[] = []
    runAgent.mockImplementation((spec: RunSpec, emit: (event: AgentEvent) => void) => {
      if (runAgent.mock.calls.length === 1) {
        emit({ t: 'session', id: 'sess-lead', model: spec.model ?? null })
        emit({
          t: 'text',
          delta: 'Lead plan\n```agentswitch:dispatch\n{"mode":"serial","tasks":[{"account":"b","access":"read","task":"查找所有引用"},{"account":"b","access":"write","files":["a.ts","b.ts","c.ts","d.ts","e.ts"],"task":"批量修改这 5 个文件"}]}\n```'
        })
      } else {
        emit({ t: 'text', delta: `done ${spec.cfg.id}` })
      }
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })

    await start({
      ...request([]),
      threadId: 'auto-thread-2',
      text: '给按钮组件加一个 tooltip 并补两条测试，确保样式对齐设计规范和深浅色主题切换正常。',
      driver: { profileId: 'a', model: 'auto' },
      participants: ['a', 'b']
    }, (e) => events.push(e))

    expect(runAgent.mock.calls.length).toBe(4)
    const leadSpec = runAgent.mock.calls[0][0] as RunSpec
    const readSpec = runAgent.mock.calls[1][0] as RunSpec
    const writeSpec = runAgent.mock.calls[2][0] as RunSpec
    const summarySpec = runAgent.mock.calls[3][0] as RunSpec

    expect(leadSpec.model).toMatch(/sonnet/i)
    expect(readSpec.model).toMatch(/haiku/i)
    expect(writeSpec.model).toMatch(/opus/i)
    expect(summarySpec.model).toBe(leadSpec.model)
    for (const call of runAgent.mock.calls) {
      expect((call[0] as RunSpec).model).not.toBe('auto')
    }
  })

  it('bypasses auto routing when an explicit concrete model is selected', async () => {
    getConfig.mockImplementation((id: string) => ({ id, kind: 'claude', name: id, defaultModel: 'auto' }))
    const events: ChatEvent[] = []
    runAgent.mockImplementation((_spec: RunSpec, emit: (event: AgentEvent) => void) => {
      emit({ t: 'text', delta: 'ok' })
      return { done: Promise.resolve({ ok: true }), kill: vi.fn() }
    })

    await start({
      ...request([]),
      threadId: 'auto-thread-3',
      text: '帮我翻译一句文案',
      driver: { profileId: 'a', model: 'claude-opus-4-6' },
      participants: ['a']
    }, (e) => events.push(e))

    const spec = runAgent.mock.calls[0][0] as RunSpec
    expect(spec.model).toBe('claude-opus-4-6')
    const add = events.find((e) => e.kind === 'step-add')
    expect(add && 'autoRouted' in add ? add.autoRouted : undefined).toBeUndefined()
  })
})

