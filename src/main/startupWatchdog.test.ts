import { describe, expect, it } from 'vitest'
import { createStartupWatchdog, extractMcpServerNames, SLOW_STARTUP_MS } from './startupWatchdog'

function fakeTimers() {
  const pending = new Map<number, () => void>()
  let next = 0
  return {
    setTimer: (fn: () => void) => { pending.set(++next, fn); return next },
    clearTimer: (handle: unknown) => { pending.delete(handle as number) },
    fire: () => { for (const [id, fn] of [...pending]) { pending.delete(id); fn() } },
    get size() { return pending.size }
  }
}

describe('extractMcpServerNames', () => {
  it('finds MCP server names in common CLI diagnostics', () => {
    expect(extractMcpServerNames('Starting MCP server "playwright" (npx @playwright/mcp)')).toEqual(['playwright'])
    expect(extractMcpServerNames("mcp server: figma-dev connecting")).toEqual(['figma-dev'])
    expect(extractMcpServerNames('error in mcp_servers.chrome_devtools: timed out')).toEqual(['chrome_devtools'])
    expect(extractMcpServerNames('[MCP github] waiting for npx')).toEqual(['github'])
    expect(extractMcpServerNames('MCP server failed')).toEqual([])
    expect(extractMcpServerNames('no mention here')).toEqual([])
  })
})

describe('createStartupWatchdog', () => {
  it('fires once with the most recent suspected servers when the engine stays silent', () => {
    const timers = fakeTimers()
    const slow: Array<{ seconds: number; servers: string[] }> = []
    const dog = createStartupWatchdog({ onSlow: (info) => slow.push(info), setTimer: timers.setTimer, clearTimer: timers.clearTimer })
    dog.log('MCP server "alpha" starting\nMCP server "beta" starting\nMCP server "gamma" starting\nMCP server "delta" starting')
    dog.event({ t: 'other_event', kind: 'debug', payload: '' })
    timers.fire()
    expect(slow).toEqual([{ seconds: SLOW_STARTUP_MS / 1000, servers: ["beta", "gamma", "delta"] }])
    timers.fire()
    expect(slow).toHaveLength(1)
  })

  it('stays quiet once the engine produces real output', () => {
    const timers = fakeTimers()
    const slow: unknown[] = []
    const dog = createStartupWatchdog({ onSlow: (info) => slow.push(info), setTimer: timers.setTimer, clearTimer: timers.clearTimer })
    dog.event({ t: 'session', id: 's', model: null })
    expect(timers.size).toBe(0)
    timers.fire()
    expect(slow).toEqual([])
  })

  it('can be disposed before it fires', () => {
    const timers = fakeTimers()
    const slow: unknown[] = []
    const dog = createStartupWatchdog({ onSlow: (info) => slow.push(info), setTimer: timers.setTimer, clearTimer: timers.clearTimer, delayMs: 1000 })
    dog.dispose()
    timers.fire()
    expect(slow).toEqual([])
  })
})
