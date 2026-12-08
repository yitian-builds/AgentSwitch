import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProfileConfig } from '@shared/types'
import type { RunHandle, RunResult, RunSpec } from './types'

const stubs = vi.hoisted(() => {
  class AgyAcpStartupError extends Error {}
  class KiroAcpStartupError extends Error {}
  class CodexAppServerStartupError extends Error {}
  class ClaudeStreamStartupError extends Error {}
  return {
    ClaudeStreamStartupError,
    runClaudeStream: vi.fn(),
    claudeDisabled: vi.fn(() => false),
    AgyAcpStartupError,
    KiroAcpStartupError,
    CodexAppServerStartupError,
    runCodexAppServer: vi.fn(),
    codexDisabled: vi.fn(() => false),
    runAgyAcp: vi.fn(),
    runKiroAcp: vi.fn(),
    runPrintAgent: vi.fn(),
    runKiroPrintAgent: vi.fn(),
    agyDisabled: vi.fn(() => false),
    kiroDisabled: vi.fn(() => false)
  }
})

vi.mock('../i18n', () => ({ t: (key: string) => key }))
vi.mock('../acp/agySession', () => ({ AgyAcpStartupError: stubs.AgyAcpStartupError, runAgyAcp: stubs.runAgyAcp }))
vi.mock('../acp/kiroSession', () => ({ KiroAcpStartupError: stubs.KiroAcpStartupError, runKiroAcp: stubs.runKiroAcp }))
vi.mock('../acp/pool', () => ({ agyAcpPool: { disabled: stubs.agyDisabled }, kiroAcpPool: { disabled: stubs.kiroDisabled } }))
vi.mock('./codexAppServer/runtime', () => ({ CodexAppServerStartupError: stubs.CodexAppServerStartupError, runCodexAppServer: stubs.runCodexAppServer }))
vi.mock('./codexAppServer/pool', () => ({ codexAppServerPool: { disabled: stubs.codexDisabled } }))
vi.mock('./claudeStream/runtime', () => ({ ClaudeStreamStartupError: stubs.ClaudeStreamStartupError, runClaudeStream: stubs.runClaudeStream }))
vi.mock('./claudeStream/pool', () => ({ claudeStreamPool: { disabled: stubs.claudeDisabled } }))
vi.mock('./printRuntime', () => ({ runPrintAgent: stubs.runPrintAgent }))
vi.mock('./kiro', () => ({ runKiroPrintAgent: stubs.runKiroPrintAgent }))
vi.mock('./claude', () => ({ claudePrintDriver: { name: 'claude' } }))
vi.mock('./codex', () => ({ codexPrintDriver: { name: 'codex' } }))
vi.mock('./agy', () => ({ agyPrintDriver: { name: 'agy' } }))
vi.mock('./reasonix', () => ({ reasonixPrintDriver: { name: 'reasonix' } }))

const { providerFor, startProvider } = await import('./registry')

const ok = (text: string): RunResult => ({ ok: true, stopped: false, text, sessionId: 's', model: 'm', error: null, rateLimited: false })
const handle = (done: Promise<RunResult>) => ({ done, kill: vi.fn<RunHandle['kill']>() })
const cfg = (kind: ProfileConfig['kind'], extra: Partial<ProfileConfig> = {}) => ({ id: `${kind}-1`, kind, ...extra }) as ProfileConfig
const spec = (c: ProfileConfig, extra: Partial<RunSpec> = {}) => ({ cfg: c, resume: 'r', model: 'x', ...extra }) as RunSpec

describe('provider registry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubs.agyDisabled.mockReturnValue(false)
    stubs.kiroDisabled.mockReturnValue(false)
    stubs.codexDisabled.mockReturnValue(false)
    stubs.claudeDisabled.mockReturnValue(false)
  })

  it('lists runtimes best first with print as the last resort', () => {
    expect(providerFor('claude').runtimes.map((r) => r.id)).toEqual(['stream', 'print'])
    expect(providerFor('codex').runtimes.map((r) => r.id)).toEqual(['app-server', 'print'])
    expect(providerFor('reasonix').runtimes.map((r) => r.id)).toEqual(['print'])
    expect(providerFor('gemini').runtimes.map((r) => r.id)).toEqual(['acp', 'print'])
    expect(providerFor('kiro').runtimes.map((r) => r.id)).toEqual(['acp', 'print'])
    for (const kind of ['claude', 'codex', 'reasonix', 'gemini', 'kiro'] as const)
      for (const runtime of providerFor(kind).runtimes)
        expect(runtime.capabilities).toEqual({ steer: (kind === 'codex' && runtime.id === 'app-server') || (kind === 'claude' && runtime.id === 'stream'), interrupt: false, setAutoApprove: false })
  })

  it('runs print-only providers through their own driver', async () => {
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('print'))))
    const c = cfg('codex')
    await expect(startProvider(spec(c), c, vi.fn(), vi.fn()).done).resolves.toMatchObject({ text: 'print' })
    expect(stubs.runPrintAgent.mock.calls[0][4]).toEqual({ name: 'codex' })
  })

  it('uses agy print unless the ACP transport is selected and healthy', async () => {
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('print'))))
    const printCfg = cfg('gemini', { agyTransport: 'print' })
    await startProvider(spec(printCfg), printCfg, vi.fn(), vi.fn()).done
    stubs.agyDisabled.mockReturnValue(true)
    const acpCfg = cfg('gemini', { agyTransport: 'acp' })
    await startProvider(spec(acpCfg), acpCfg, vi.fn(), vi.fn()).done
    expect(stubs.runAgyAcp).not.toHaveBeenCalled()
    expect(stubs.runPrintAgent).toHaveBeenCalledTimes(2)
    expect(stubs.agyDisabled).toHaveBeenCalledWith('gemini-1')
  })

  it('skips Kiro ACP for ephemeral probes', async () => {
    stubs.runKiroPrintAgent.mockReturnValue(handle(Promise.resolve(ok('kiro-print'))))
    const c = cfg('kiro')
    await expect(startProvider(spec(c, { ephemeralProbe: true }), c, vi.fn(), vi.fn()).done).resolves.toMatchObject({ text: 'kiro-print' })
    expect(stubs.runKiroAcp).not.toHaveBeenCalled()
  })

  it('passes the live config into ACP sessions', async () => {
    stubs.runKiroAcp.mockReturnValue(handle(Promise.resolve(ok('acp'))))
    const stale = cfg('kiro', { name: 'old' })
    const live = cfg('kiro', { name: 'new' })
    await expect(startProvider(spec(stale), live, vi.fn(), vi.fn()).done).resolves.toMatchObject({ text: 'acp' })
    expect(stubs.runKiroAcp.mock.calls[0][0].cfg).toBe(live)
  })

  it('falls back to print when ACP fails to start', async () => {
    stubs.runAgyAcp.mockReturnValue(handle(Promise.reject(new stubs.AgyAcpStartupError('no handshake'))))
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('print'))))
    const emit = vi.fn()
    const log = vi.fn()
    const c = cfg('gemini', { agyTransport: 'acp' })
    await expect(startProvider(spec(c), c, emit, log).done).resolves.toMatchObject({ text: 'print' })
    expect(log).toHaveBeenCalledWith('[ACP startup] no handshake\n')
    expect(emit).toHaveBeenCalledWith({ t: 'notice', message: 'main.acpFallback' })
    expect(stubs.runPrintAgent.mock.calls[0][4]).toEqual({ name: 'agy' })
  })

  it('does not fall back on errors after startup', async () => {
    stubs.runKiroAcp.mockReturnValue(handle(Promise.reject(new Error('boom'))))
    const c = cfg('kiro')
    await expect(startProvider(spec(c), c, vi.fn(), vi.fn()).done).rejects.toThrow('boom')
    expect(stubs.runKiroPrintAgent).not.toHaveBeenCalled()
  })

  it('returns a stopped result when stopped before the fallback starts', async () => {
    let fail!: (error: Error) => void
    const acp = handle(new Promise<RunResult>((_resolve, reject) => { fail = reject }))
    stubs.runKiroAcp.mockReturnValue(acp)
    const c = cfg('kiro')
    const run = startProvider(spec(c), c, vi.fn(), vi.fn())
    run.kill(true)
    expect(acp.kill).toHaveBeenCalledWith(true)
    fail(new stubs.KiroAcpStartupError('late'))
    await expect(run.done).resolves.toEqual({ ok: false, stopped: true, text: '', sessionId: 'r', model: 'x', error: null, rateLimited: false })
    expect(stubs.runKiroPrintAgent).not.toHaveBeenCalled()
  })

  it('keeps Codex on exec unless app-server is selected, healthy and not a probe', async () => {
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('exec'))))
    const execCfg = cfg('codex', { codexTransport: 'exec' })
    await startProvider(spec(execCfg), execCfg, vi.fn(), vi.fn()).done
    const appCfg = cfg('codex', { codexTransport: 'app-server' })
    await startProvider(spec(appCfg, { ephemeralProbe: true }), appCfg, vi.fn(), vi.fn()).done
    stubs.codexDisabled.mockReturnValue(true)
    await startProvider(spec(appCfg), appCfg, vi.fn(), vi.fn()).done
    expect(stubs.runCodexAppServer).not.toHaveBeenCalled()
    expect(stubs.runPrintAgent).toHaveBeenCalledTimes(3)
  })

  it('names the runtime of each turn in the debug log', async () => {
    stubs.runCodexAppServer.mockReturnValue(handle(Promise.resolve(ok('app'))))
    const log = vi.fn()
    const c = cfg('codex', { codexTransport: 'app-server' })
    await expect(startProvider(spec(c), c, vi.fn(), log).done).resolves.toMatchObject({ text: 'app' })
    expect(log.mock.calls[0][0]).toContain('runtime: codex · app-server')
    expect(stubs.runCodexAppServer.mock.calls[0][0].cfg).toBe(c)
  })

  it('falls back from app-server to exec and says so', async () => {
    stubs.runCodexAppServer.mockReturnValue(handle(Promise.reject(new stubs.CodexAppServerStartupError('no thread'))))
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('exec'))))
    const emit = vi.fn()
    const log = vi.fn()
    const c = cfg('codex', { codexTransport: 'app-server' })
    await expect(startProvider(spec(c), c, emit, log).done).resolves.toMatchObject({ text: 'exec' })
    expect(log).toHaveBeenCalledWith('[APP-SERVER startup] no thread\n')
    expect(emit).toHaveBeenCalledWith({ t: 'notice', message: 'main.runtimeFallback' })
    expect(log.mock.calls.map((c) => c[0]).join('')).toContain('runtime: codex · exec (fallback from app-server)')
  })

  it('keeps Claude on print unless stream is selected, healthy and not a probe', async () => {
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('print'))))
    const printCfg = cfg('claude', { claudeTransport: 'print' })
    await startProvider(spec(printCfg), printCfg, vi.fn(), vi.fn()).done
    const streamCfg = cfg('claude', { claudeTransport: 'stream' })
    await startProvider(spec(streamCfg, { ephemeralProbe: true }), streamCfg, vi.fn(), vi.fn()).done
    stubs.claudeDisabled.mockReturnValue(true)
    await startProvider(spec(streamCfg), streamCfg, vi.fn(), vi.fn()).done
    expect(stubs.runClaudeStream).not.toHaveBeenCalled()
    expect(stubs.runPrintAgent).toHaveBeenCalledTimes(3)
  })

  it('runs Claude on stream-json and falls back to print when it fails to start', async () => {
    const c = cfg('claude', { claudeTransport: 'stream' })
    stubs.runClaudeStream.mockReturnValueOnce(handle(Promise.resolve(ok('stream'))))
    const log = vi.fn()
    await expect(startProvider(spec(c), c, vi.fn(), log).done).resolves.toMatchObject({ text: 'stream' })
    expect(log.mock.calls[0][0]).toContain('runtime: claude · stream-json')
    stubs.runClaudeStream.mockReturnValueOnce(handle(Promise.reject(new stubs.ClaudeStreamStartupError('no init'))))
    stubs.runPrintAgent.mockReturnValue(handle(Promise.resolve(ok('print'))))
    const log2 = vi.fn()
    await expect(startProvider(spec(c), c, vi.fn(), log2).done).resolves.toMatchObject({ text: 'print' })
    expect(log2.mock.calls.map((x) => x[0]).join('')).toContain('runtime: claude · print (fallback from stream-json)')
  })

  it('never falls back to executing a Claude planning turn in print mode', async () => {
    const c = cfg('claude', { claudeTransport: 'stream' })
    stubs.runClaudeStream.mockReturnValueOnce(handle(Promise.reject(new stubs.ClaudeStreamStartupError('no init'))))
    await expect(startProvider(spec(c, { planFirst: true }), c, vi.fn(), vi.fn()).done).rejects.toThrow('no init')
    stubs.claudeDisabled.mockReturnValue(true)
    await expect(startProvider(spec(c, { planFirst: true }), c, vi.fn(), vi.fn()).done).resolves.toMatchObject({ ok: false })
    expect(stubs.runPrintAgent).not.toHaveBeenCalled()
  })

  it('forwards steering to whichever runtime is running the turn', async () => {
    const c = cfg('codex', { codexTransport: 'app-server' })
    const steer = vi.fn(async () => true)
    stubs.runCodexAppServer.mockReturnValueOnce({ ...handle(new Promise(() => {})), canSteer: () => true, steer })
    const run = startProvider(spec(c), c, vi.fn(), vi.fn())
    expect(run.canSteer!()).toBe(true)
    await expect(run.steer!('hi')).resolves.toBe(true)
    expect(steer).toHaveBeenCalledWith('hi')
    run.kill()
    expect(run.canSteer!()).toBe(false)
    await expect(run.steer!('late')).resolves.toBe(false)
  })

  it('cannot steer an exec turn after app-server failed to start', async () => {
    const c = cfg('codex', { codexTransport: 'app-server' })
    stubs.runCodexAppServer.mockReturnValueOnce(handle(Promise.reject(new stubs.CodexAppServerStartupError('x'))))
    stubs.runPrintAgent.mockReturnValueOnce(handle(new Promise(() => {})))
    const run = startProvider(spec(c), c, vi.fn(), vi.fn())
    await new Promise((r) => setTimeout(r, 0))
    expect(run.canSteer!()).toBe(false)
    await expect(run.steer!('x')).resolves.toBe(false)
  })
})
