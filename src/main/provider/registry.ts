import type { ProfileConfig, ProfileKind } from '@shared/types'
import { t } from '../i18n'
import { AgyAcpStartupError, runAgyAcp } from '../acp/agySession'
import { KiroAcpStartupError, runKiroAcp } from '../acp/kiroSession'
import { agyAcpPool, kiroAcpPool } from '../acp/pool'
import { agyPrintDriver } from './agy'
import { claudePrintDriver } from './claude'
import { codexPrintDriver } from './codex'
import { ClaudeStreamStartupError, runClaudeStream } from './claudeStream/runtime'
import { claudeStreamPool } from './claudeStream/pool'
import { CodexAppServerStartupError, runCodexAppServer } from './codexAppServer/runtime'
import { codexAppServerPool } from './codexAppServer/pool'
import { runKiroPrintAgent } from './kiro'
import { runPrintAgent, type PrintDriver } from './printRuntime'
import { reasonixPrintDriver } from './reasonix'
import { NO_CAPABILITIES, type Emit, type Log, type Provider, type ProviderRuntime, type RunHandle, type RunResult, type RunSpec } from './types'

const printRuntime = (driver: PrintDriver, label?: string): ProviderRuntime => ({
  id: 'print',
  label,
  capabilities: NO_CAPABILITIES,
  available: () => true,
  start: (spec, cfg, emit, onLog) => runPrintAgent(spec, cfg, emit, onLog, driver)
})

// Built on first use: provider modules sit in an import cycle with acp/history, so their drivers
// may not be initialised yet while this module loads.
let providers: Record<ProfileKind, Provider> | null = null
const buildProviders = (): Record<ProfileKind, Provider> => ({
  claude: {
    kind: 'claude',
    runtimes: [
      {
        id: 'stream',
        label: 'stream-json',
        capabilities: { steer: true, interrupt: false, setAutoApprove: false },
        // Opt-in per account; lightweight probes stay on one-shot print.
        available: (spec, cfg) => cfg.claudeTransport === 'stream' && !spec.ephemeralProbe && !claudeStreamPool.disabled(cfg.id),
        start: (spec, cfg, emit, onLog) => runClaudeStream({ ...spec, cfg }, emit, onLog),
        isStartupError: (error): error is Error => error instanceof ClaudeStreamStartupError
      },
      printRuntime(claudePrintDriver)
    ]
  },
  codex: {
    kind: 'codex',
    runtimes: [
      {
        id: 'app-server',
        capabilities: { steer: true, interrupt: false, setAutoApprove: false },
        // Opt-in per account; lightweight probes stay on one-shot exec.
        available: (spec, cfg) => cfg.codexTransport === 'app-server' && !spec.ephemeralProbe && !codexAppServerPool.disabled(cfg.id),
        start: (spec, _cfg, emit, onLog) => runCodexAppServer(spec, emit, onLog),
        isStartupError: (error): error is Error => error instanceof CodexAppServerStartupError
      },
      printRuntime(codexPrintDriver, 'exec')
    ]
  },
  reasonix: { kind: 'reasonix', runtimes: [printRuntime(reasonixPrintDriver)] },
  gemini: {
    kind: 'gemini',
    runtimes: [
      {
        id: 'acp',
        capabilities: NO_CAPABILITIES,
        available: (_spec, cfg) => cfg.agyTransport === 'acp' && !agyAcpPool.disabled(cfg.id),
        start: (spec, cfg, emit, onLog) => runAgyAcp({ ...spec, cfg }, emit, onLog),
        isStartupError: (error): error is Error => error instanceof AgyAcpStartupError
      },
      printRuntime(agyPrintDriver)
    ]
  },
  kiro: {
    kind: 'kiro',
    runtimes: [
      {
        id: 'acp',
        capabilities: NO_CAPABILITIES,
        available: (spec, cfg) => !spec.ephemeralProbe && !kiroAcpPool.disabled(cfg.id),
        start: (spec, cfg, emit, onLog) => runKiroAcp({ ...spec, cfg }, emit, onLog),
        isStartupError: (error): error is Error => error instanceof KiroAcpStartupError
      },
      {
        id: 'print',
        capabilities: NO_CAPABILITIES,
        available: () => true,
        // The print flags depend on the installed CLI's major version.
        start: runKiroPrintAgent
      }
    ]
  }
})

export function providerFor(kind: ProfileKind): Provider {
  providers ??= buildProviders()
  return providers[kind]
}

/**
 * Starts the provider's first available runtime. If it fails to start, the next available one
 * takes over the same turn (the user sees a notice; a stop request is honoured throughout).
 */
export function startProvider(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log): RunHandle {
  const planFirst = spec.planFirst === true && !spec.readOnly && cfg.kind === 'claude' && cfg.claudeTransport === 'stream'
  const chain = providerFor(cfg.kind).runtimes.filter((runtime) => (!planFirst || runtime.id === 'stream') && runtime.available(spec, cfg))
  if (!chain.length) {
    return {
      done: Promise.resolve({ ok: false, stopped: false, text: '', sessionId: spec.resume, model: spec.model, error: t('permission.planUnavailable'), rateLimited: false }),
      kill: () => {}
    }
  }
  return startChain(chain, spec, cfg, emit, onLog)
}

export const runtimeLabel = (runtime: ProviderRuntime): string => runtime.label ?? runtime.id

/** Debug-drawer line naming the runtime that runs this turn (dim cyan, like other run headers). */
export const runtimeLogLine = (cfg: ProfileConfig, runtime: ProviderRuntime, fallbackFrom?: ProviderRuntime): string =>
  `\n\x1b[36m── runtime: ${cfg.kind} · ${runtimeLabel(runtime)}${fallbackFrom ? ` (fallback from ${runtimeLabel(fallbackFrom)})` : ''}\x1b[0m\n`

function startChain(chain: readonly ProviderRuntime[], spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log, fallbackFrom?: ProviderRuntime): RunHandle {
  const [runtime, ...rest] = chain
  onLog(runtimeLogLine(cfg, runtime, fallbackFrom))
  const first = runtime.start(spec, cfg, emit, onLog)
  if (!rest.length || !runtime.isStartupError) return first

  let active = first
  let stopped = false
  const done = first.done.catch((error: unknown) => {
    if (!runtime.isStartupError!(error)) throw error
    const stoppedResult: RunResult = { ok: false, stopped: true, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false }
    if (stopped) return stoppedResult
    onLog(`[${runtimeLabel(runtime).toUpperCase()} startup] ${error.message}\n`)
    emit({
      t: 'notice',
      message: runtime.id === 'acp'
        ? t('main.acpFallback')
        : t('main.runtimeFallback', { from: runtimeLabel(runtime), to: runtimeLabel(rest[0]) })
    })
    if (stopped) return stoppedResult
    active = startChain(rest, spec, cfg, emit, onLog, runtime)
    if (stopped) active.kill()
    return active.done
  })
  return {
    done,
    kill: (force) => { stopped = true; active.kill(force) },
    canSteer: () => !stopped && !!active.canSteer?.(),
    steer: (text) => (stopped || !active.steer ? Promise.resolve(false) : active.steer(text))
  }
}
