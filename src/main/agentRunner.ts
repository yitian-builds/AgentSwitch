import type { AutoApprove } from '@shared/types'
import { t } from './i18n'
import { getConfig } from './profiles'
import { createStartupWatchdog } from './startupWatchdog'
import { startProvider } from './provider/registry'
import type { Emit, RunHandle, RunSpec } from './provider/types'

/**
 * Entry point for running one agent turn. Each CLI kind is a provider under ./provider/: the
 * registry picks its runtime (ACP session, one-shot print process, …) and falls back when one
 * fails to start. This module adds the cross-provider wrappers: the slow-startup watchdog and
 * the cap on unrecognised stream events.
 *
 * Measured print stream formats (2026-11-21):
 *   claude -p --output-format stream-json --verbose --include-partial-messages
 *   codex exec --json            (item-level events; no token deltas)
 *   agy -p --output-format stream-json
 */

export type { RunHandle, RunResult, RunSpec } from './provider/types'
export { capJson, capText, createdDiff, full, other, RATE_LIMIT_RE, resultText, unwrapShell } from './provider/stream'
export { claudeAdapter, claudeResult, claudeTool } from './provider/claude'
export { codexAdapter, codexRolloutEventModel, resolveCodexFallbackModel } from './provider/codex'
export { agyAdapter, agyTool } from './provider/agy'
export { reasonixAdapter } from './provider/reasonix'
export { kiroAdapter } from './provider/kiro'
export { codexDefaultModel, readCodexConfig } from './models'

/** Sends CLI diagnostics to the debug drawer. */
export function runAgent(spec: RunSpec, emit: Emit, rawOnLog: (text: string) => void, autoApprove?: AutoApprove): RunHandle {
  const profile = getConfig(spec.cfg.id)
  const cfg = autoApprove === undefined ? profile : { ...profile, autoApprove }
  let others = 0
  // A silent engine is usually blocked on one MCP server (e.g. npx fetching a package): say so.
  const watchdog = spec.ephemeralProbe ? null : createStartupWatchdog({
    onSlow: ({ seconds, servers }) => emit({
      t: 'notice',
      message: servers.length
        ? t('main.slowStartupMcp', { engine: cfg.name, seconds, servers: servers.join(', ') })
        : t('main.slowStartup', { engine: cfg.name, seconds })
    })
  })
  const onLog = (text: string) => {
    watchdog?.log(text)
    rawOnLog(text)
  }
  const wrapped: Emit = (e) => {
    watchdog?.event(e)
    if (e.t === 'other_event' && ++others > 200) {
      if (others === 201) emit({ t: 'other_event', kind: 'agentswitch', payload: t('main.othersCapped') })
      return
    }
    emit(e)
  }
  const resolvedSpec = autoApprove === undefined ? spec : { ...spec, cfg: { ...spec.cfg, autoApprove } }
  const handle = startProvider(resolvedSpec, cfg, wrapped, onLog)
  if (!watchdog) return handle
  void handle.done.then(watchdog.dispose, watchdog.dispose)
  return { ...handle, kill: (force) => { watchdog.dispose(); handle.kill(force) } }
}
