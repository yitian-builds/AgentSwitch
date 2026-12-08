import type { ProfileConfig, ProfileKind } from '@shared/types'
import { t } from '../i18n'
import { AgyAcpStartupError, runAgyAcp } from '../acp/agySession'
import { KiroAcpStartupError, runKiroAcp } from '../acp/kiroSession'
import { agyAcpPool, kiroAcpPool } from '../acp/pool'
import { agyPrintDriver } from './agy'
import { claudePrintDriver } from './claude'
import { codexPrintDriver } from './codex'
import { runKiroPrintAgent } from './kiro'
import { runPrintAgent, type PrintDriver } from './printRuntime'
import { reasonixPrintDriver } from './reasonix'
import { NO_CAPABILITIES, type Emit, type Log, type Provider, type ProviderRuntime, type RunHandle, type RunResult, type RunSpec } from './types'

const printRuntime = (driver: PrintDriver): ProviderRuntime => ({
  id: 'print',
  capabilities: NO_CAPABILITIES,
  available: () => true,
  start: (spec, cfg, emit, onLog) => runPrintAgent(spec, cfg, emit, onLog, driver)
})

// Built on first use: provider modules sit in an import cycle with acp/history, so their drivers
// may not be initialised yet while this module loads.
let providers: Record<ProfileKind, Provider> | null = null
const buildProviders = (): Record<ProfileKind, Provider> => ({
  claude: { kind: 'claude', runtimes: [printRuntime(claudePrintDriver)] },
  codex: { kind: 'codex', runtimes: [printRuntime(codexPrintDriver)] },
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
  const chain = providerFor(cfg.kind).runtimes.filter((runtime) => runtime.available(spec, cfg))
  return startChain(chain, spec, cfg, emit, onLog)
}

function startChain(chain: readonly ProviderRuntime[], spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log): RunHandle {
  const [runtime, ...rest] = chain
  const first = runtime.start(spec, cfg, emit, onLog)
  if (!rest.length || !runtime.isStartupError) return first

  let active = first
  let stopped = false
  const done = first.done.catch((error: unknown) => {
    if (!runtime.isStartupError!(error)) throw error
    const stoppedResult: RunResult = { ok: false, stopped: true, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false }
    if (stopped) return stoppedResult
    onLog(`[${runtime.id.toUpperCase()} startup] ${error.message}\n`)
    emit({ t: 'notice', message: t('main.acpFallback') })
    if (stopped) return stoppedResult
    active = startChain(rest, spec, cfg, emit, onLog)
    if (stopped) active.kill()
    return active.done
  })
  return { done, kill: (force) => { stopped = true; active.kill(force) } }
}
