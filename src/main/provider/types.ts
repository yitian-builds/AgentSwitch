import type { AgentEvent, ProfileConfig, ResolvedRunAttachment, StepRef } from '@shared/types'
import type { ThreadHistoryConfig } from '../threadHistoryConfig'
import type { RunCapabilityPlan } from '../capabilities/runtime'

/**
 * Shared contracts for running one agent turn.
 *
 * A provider (one per CLI kind) lists the runtimes it can run a turn on, best first. The registry
 * starts the first available runtime and falls back to the next one when it fails to start.
 */

export type Emit = (e: AgentEvent) => void
export type Log = (text: string) => void

export interface RunSpec {
  ref?: StepRef
  cfg: ProfileConfig
  model: string | null
  prompt: string
  /** Rebuild the handoff only if ACP resume falls back to a new session. */
  freshPrompt?: (hasThreadHistory?: boolean) => string
  freshSystem?: string
  /** Rebuild the current handoff when the runtime cannot use the history tools. */
  promptWithoutThreadHistory?: () => string
  /** Extra instructions (claude: --append-system-prompt; others: prefixed to the prompt). */
  system: string | null
  cwd: string
  /** Absolute image paths for Codex -i and Gemini ACP image blocks. */
  images: string[]
  attachments?: ResolvedRunAttachment[]
  supportsFileTools?: boolean
  /** Session to continue (claude --resume / codex exec resume / agy --conversation). */
  resume: string | null
  /** Where generated files must end up (codex built-in image gen is copied here). */
  outDir: string
  threadHistory?: ThreadHistoryConfig
  /** Global capability library resolved for this run (MCP / hooks injected without touching CLI config files). */
  capabilities?: RunCapabilityPlan
  /** Opt-in lightweight probe: skip session persistence, user MCP servers, hooks, and tools. */
  ephemeralProbe?: boolean
  /** Hard read-only privilege reduction for read-only dispatched subtasks. */
  readOnly?: boolean
  planFirst?: boolean
}

export interface RunResult {
  ok: boolean
  stopped: boolean
  text: string
  sessionId: string | null
  model: string | null
  error: string | null
  rateLimited: boolean
}

export interface RunHandle {
  done: Promise<RunResult>
  kill: (force?: boolean) => void
  /** Whether the running turn accepts extra user input right now (see `steer`). */
  canSteer?: () => boolean
  /** Adds user input to the running turn; resolves false when it was not accepted. */
  steer?: (text: string) => Promise<boolean>
}

/** Line-oriented parser for one CLI's NDJSON stream (print runtimes). */
export interface StreamAdapter {
  args: string[]
  /** Prompt fed through stdin (claude, codex) or already in args (agy). */
  stdin: string | null
  /** Optional async pre-spawn preparation (e.g. reading baseline usage from prior session logs). */
  prepare?: () => Promise<void>
  onLine: (obj: any, emit: Emit) => void
  /** Called once after exit (e.g. codex image collection). */
  finish?: (emit: Emit) => void | Promise<void>
  sessionId: () => string | null
  model: () => string | null
  /** Cumulative session cost the CLI last reported (claude only). */
  totalCost?: () => number | null
  /** Final result as reported by the CLI's own "done" event; null if it never arrived. */
  result: () => { ok: boolean; error: string | null } | null
}

/** Mid-turn controls a runtime supports. None are implemented yet: every runtime reports false. */
export interface RuntimeCapabilities {
  /** Accept extra user input while the turn runs. */
  steer: boolean
  /** Stop the current turn but keep the session alive. */
  interrupt: boolean
  /** Change the auto-approve level while the turn runs. */
  setAutoApprove: boolean
}

export const NO_CAPABILITIES: RuntimeCapabilities = Object.freeze({ steer: false, interrupt: false, setAutoApprove: false })

/** One way of running a turn (a persistent ACP session, a one-shot print process, …). */
export interface ProviderRuntime {
  readonly id: 'acp' | 'app-server' | 'stream' | 'print'
  /** Shown in the debug log (e.g. codex's print runtime is `exec`); defaults to id. */
  readonly label?: string
  readonly capabilities: RuntimeCapabilities
  /** Whether this runtime should be tried for the turn (e.g. transport setting, pool health). */
  available(spec: RunSpec, cfg: ProfileConfig): boolean
  start(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log): RunHandle
  /** A startup failure that lets the registry fall back to the next runtime. */
  isStartupError?(error: unknown): error is Error
}

export interface Provider {
  readonly kind: ProfileConfig['kind']
  /** Best first; the last one is the fallback that is always available. */
  readonly runtimes: readonly ProviderRuntime[]
}
