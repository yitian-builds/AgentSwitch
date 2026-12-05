import type { ActivityDetail, ChatEvent, PtyDataEvent } from '@shared/types'

const MAX_CHARS = 32 * 1024

/** Preserve event order within each session/step while retaining at most 64 pending chunks. */
export function createIpcBatch<T>(send: (event: T) => void, merge: (previous: T, next: T) => T | null, keyOf: (event: T) => string) {
  const pending = new Map<string, { event: T; timer: ReturnType<typeof setTimeout> }>()
  const flush = (key: string) => {
    const item = pending.get(key)
    if (!item) return
    pending.delete(key)
    clearTimeout(item.timer)
    send(item.event)
  }
  const flushPrefix = (prefix: string) => {
    const clean = prefix.endsWith(':') ? prefix.slice(0, -1) : prefix
    for (const key of [...pending.keys()]) {
      if (key === clean || key.startsWith(`${clean}:`)) flush(key)
    }
  }
  const push = (event: T, batch = true) => {
    const key = keyOf(event)
    if (!batch) {
      flush(key)
      send(event)
      return
    }
    const item = pending.get(key)
    if (item) {
      const combined = merge(item.event, event)
      if (combined !== null) {
        item.event = combined
        return
      }
      flush(key)
    }
    if (pending.size >= 64) flush(pending.keys().next().value!)
    const timer = setTimeout(() => flush(key), 50)
    timer.unref()
    pending.set(key, { event, timer })
  }
  return { push, flush, flushPrefix }
}

export function chatEventBatchKey(event: ChatEvent): string {
  return 'stepId' in event && event.stepId ? `${event.threadId}:${event.stepId}` : event.threadId
}

export function mergePtyData(previous: PtyDataEvent, next: PtyDataEvent): PtyDataEvent | null {
  return previous.sessionId === next.sessionId && previous.seq === next.seq - next.data.length &&
    previous.data.length + next.data.length <= MAX_CHARS
    ? { ...next, data: previous.data + next.data } : null
}

export function isChatDelta(event: ChatEvent): boolean {
  return event.kind === 'agent' && (event.event.t === 'text' || (event.event.t === 'thinking' && !!event.event.delta))
}

export function mergeChatDelta(previous: ChatEvent, next: ChatEvent): ChatEvent | null {
  if (previous.kind !== 'agent' || next.kind !== 'agent' || previous.threadId !== next.threadId ||
      previous.turnId !== next.turnId || previous.stepId !== next.stepId) return null
  const a = previous.event
  const b = next.event
  if (a.t === 'text' && b.t === 'text' && a.delta.length + b.delta.length <= MAX_CHARS) {
    return { ...next, event: { ...b, delta: a.delta + b.delta } }
  }
  if (a.t === 'thinking' && b.t === 'thinking' && a.delta.length + b.delta.length <= MAX_CHARS) {
    return { ...next, event: { ...b, delta: a.delta + b.delta, tokens: b.tokens ?? a.tokens } }
  }
  return null
}

function cappedText(text: string, max: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= max) return text
  const marker = '\n… [truncated]'
  let end = max - Buffer.byteLength(marker)
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end) + marker
}

export function capChatProcessEvent(event: ChatEvent): ChatEvent | null {
  if (event.kind !== 'agent') return event
  const inner = event.event
  if (inner.t === 'activity' && inner.detail) {
    const detail = { ...inner.detail }
    for (const key of Object.keys(detail) as (keyof ActivityDetail)[]) {
      const value = detail[key]
      if (typeof value === 'string') Object.assign(detail, { [key]: cappedText(value, 4096) })
    }
    return { ...event, event: { ...inner, detail } }
  }
  if (inner.t === 'other_event') {
    if (inner.kind === 'stdout' || inner.kind === 'unparsed') return null
    return { ...event, event: { ...inner, payload: cappedText(inner.payload, 2048) } }
  }
  return event
}
