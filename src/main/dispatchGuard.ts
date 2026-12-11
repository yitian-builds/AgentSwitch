import type { AgentEvent, DispatchAccess } from '../shared/types'

/**
 * Hard ceiling for dispatched sub-steps (never the driver's own step or the summary): a runaway
 * worker that keeps calling tools or rolls its context past the long-context tier is stopped and
 * handed back to the summary as "capped", with what it already changed.
 */
export const DISPATCH_LIMITS: Record<DispatchAccess, { tools: number; context: number }> = {
  read: { tools: 35, context: 120_000 },
  write: { tools: 60, context: 150_000 }
}

export interface DispatchCap {
  reason: 'tools' | 'context'
  tools: number
  context: number
  limit: number
}

export class DispatchGuard {
  private readonly seen = new Set<string>()
  private anon = 0
  tools = 0
  context = 0
  trip: DispatchCap | null = null

  constructor(private readonly limits: { tools: number; context: number }) {}

  /** Feed every agent event; returns the cap the first time a limit is crossed, else null. */
  observe(event: AgentEvent): DispatchCap | null {
    if (this.trip) return null
    if (event.t === 'activity') {
      if (event.id) {
        if (this.seen.has(event.id)) return null
        this.seen.add(event.id)
      } else this.anon++
      this.tools = this.seen.size + this.anon
      if (this.tools >= this.limits.tools) return this.cap('tools', this.limits.tools)
      return null
    }
    let ctx = 0
    if (event.t === 'usage') ctx = event.usage.context ?? 0
    else if (event.t === 'request_usage') {
      const u = event.usage
      ctx = u.context ?? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
    }
    if (ctx > this.context) this.context = ctx
    if (ctx >= this.limits.context) return this.cap('context', this.limits.context)
    return null
  }

  private cap(reason: DispatchCap['reason'], limit: number): DispatchCap {
    this.trip = { reason, tools: this.tools, context: this.context, limit }
    return this.trip
  }
}

/** Prompt tag for the summary step (Chinese like the rest of the fixed orchestration prompt). */
export function dispatchCapText(cap: DispatchCap): string {
  return cap.reason === 'tools'
    ? `工具调用达到 ${cap.tools} 次（上限 ${cap.limit}）`
    : `上下文达到 ${Math.round(cap.context / 1000)}k（上限 ${Math.round(cap.limit / 1000)}k）`
}
