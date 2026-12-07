import type { AgentEvent } from '@shared/types'

/** How long an engine may stay silent after launch before the chat shows a hint. */
export const SLOW_STARTUP_MS = 45_000

/** Events that only carry bookkeeping and say nothing about the model having started. */
const BOOKKEEPING = new Set<AgentEvent['t']>(['other_event', 'request_usage', 'quota'])

const MCP_NAME = String.raw`[A-Za-z0-9@][\w.@/-]{0,63}`
const MCP_PATTERNS = [
  // MCP server "name" / MCP server 'name' / mcp server: name
  new RegExp(String.raw`\bmcp[\s_-]*servers?\b\s*[:=]?\s*["'\`\[(]?(${MCP_NAME})`, 'gi'),
  // mcp_servers.name (codex) / mcpServers.name
  new RegExp(String.raw`\bmcp_?servers\.(${MCP_NAME})`, 'gi'),
  // [MCP name] / [mcp:name]
  new RegExp(String.raw`\[mcp[\s:/-]+(${MCP_NAME})\]`, 'gi')
]
const NOT_A_NAME = new Set(['server', 'servers', 'error', 'failed', 'starting', 'started', 'connecting', 'connected', 'timeout', 'is', 'the', 'for', 'from', 'with'])

/** Pulls likely MCP server names out of CLI diagnostics, most recent last. */
export function extractMcpServerNames(text: string): string[] {
  const names: string[] = []
  for (const pattern of MCP_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      const name = match[1].replace(/[.,:;)\]"'`]+$/, '')
      if (name.length >= 2 && !NOT_A_NAME.has(name.toLowerCase()) && !names.includes(name)) names.push(name)
    }
  }
  return names
}

export interface StartupWatchdog {
  /** Call for every event the engine emits. */
  event(event: AgentEvent): void
  /** Call with CLI diagnostics (stderr / debug log) to help name a stuck MCP server. */
  log(text: string): void
  dispose(): void
}

/**
 * Shows one notice when an engine produces no real output for `delayMs` after launch, which in
 * practice means it is waiting on an MCP server (e.g. `npx` fetching a package). Names the
 * suspected servers when the CLI's own diagnostics mention them.
 */
export function createStartupWatchdog(options: {
  onSlow: (info: { seconds: number; servers: string[] }) => void
  delayMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}): StartupWatchdog {
  const delayMs = options.delayMs ?? SLOW_STARTUP_MS
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  })
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const servers: string[] = []
  let handle: unknown = setTimer(() => {
    handle = null
    options.onSlow({ seconds: Math.round(delayMs / 1000), servers: servers.slice(-3) })
  }, delayMs)
  const stop = () => {
    if (handle !== null) clearTimer(handle)
    handle = null
  }
  return {
    event(event) {
      if (handle !== null && !BOOKKEEPING.has(event.t)) stop()
    },
    log(text) {
      if (handle === null) return
      for (const name of extractMcpServerNames(text)) {
        const index = servers.indexOf(name)
        if (index >= 0) servers.splice(index, 1)
        servers.push(name)
      }
      if (servers.length > 8) servers.splice(0, servers.length - 8)
    },
    dispose: stop
  }
}
