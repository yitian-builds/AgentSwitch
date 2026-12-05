import type { Message } from '@shared/chat'

export interface HighlightSegment {
  text: string
  highlighted: boolean
}

export function tokenizeHighlightQuery(query: string): string[] {
  if (typeof query !== 'string') return []
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of query.toLowerCase().trim().split(/\s+/)) {
    if (!part || seen.has(part)) continue
    seen.add(part)
    tokens.push(part)
  }
  return tokens
}

/**
 * Splits `text` into highlighted and plain segments using either:
 * - all query terms (case-insensitive, merging overlapping ranges), and/or
 * - an explicit `[matchStart, matchEnd]` character slice from `bestMatch`.
 */
export function splitHighlightSegments(
  text: string,
  query: string,
  explicitRange?: { matchStart: number; matchEnd: number } | null
): HighlightSegment[] {
  if (!text) return []
  const ranges: [number, number][] = []
  if (
    explicitRange &&
    typeof explicitRange.matchStart === 'number' &&
    typeof explicitRange.matchEnd === 'number' &&
    explicitRange.matchStart >= 0 &&
    explicitRange.matchEnd > explicitRange.matchStart &&
    explicitRange.matchEnd <= text.length
  ) {
    ranges.push([explicitRange.matchStart, explicitRange.matchEnd])
  }

  const terms = tokenizeHighlightQuery(query)
  if (terms.length > 0) {
    const lower = text.toLowerCase()
    for (const term of terms) {
      let from = 0
      while (from < lower.length) {
        const idx = lower.indexOf(term, from)
        if (idx < 0) break
        ranges.push([idx, idx + term.length])
        from = idx + Math.max(1, term.length)
      }
    }
  }

  if (!ranges.length) return [{ text, highlighted: false }]

  ranges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]))
  const merged: [number, number][] = []
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1]
    if (!last || start > last[1]) {
      merged.push([start, end])
    } else if (end > last[1]) {
      last[1] = end
    }
  }

  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false })
    }
    if (end > start) {
      segments.push({ text: text.slice(start, end), highlighted: true })
    }
    cursor = end
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false })
  }
  return segments
}

/**
 * Given the full `messages` array of a thread, the target `messageId` to jump to,
 * and the current visible window size (`currentCount`, default 30), returns the new
 * visible window count so that `messages[targetIndex]` is included in the rendered slice
 * (with a few context turns above it).
 */
export function computeExpandedWindowForMessage(
  messages: readonly Pick<Message, 'id'>[],
  targetMessageId: string,
  currentCount: number,
  defaultPageSize = 30,
  contextPadding = 4
): { targetIndex: number; nextCount: number; needsExpansion: boolean } {
  const safeCurrent = Math.max(defaultPageSize, currentCount)
  const targetIndex = messages.findIndex((m) => m.id === targetMessageId)
  if (targetIndex < 0) {
    return { targetIndex: -1, nextCount: safeCurrent, needsExpansion: false }
  }
  const firstVisible = Math.max(0, messages.length - safeCurrent)
  if (targetIndex >= firstVisible) {
    return { targetIndex, nextCount: safeCurrent, needsExpansion: false }
  }
  const requiredCount = Math.min(messages.length, messages.length - targetIndex + contextPadding)
  const nextCount = Math.max(safeCurrent, requiredCount)
  return {
    targetIndex,
    nextCount,
    needsExpansion: nextCount > safeCurrent
  }
}

/**
 * Monotonically increasing request tracker that ensures out-of-order / stale IPC search responses
 * are discarded cleanly.
 */
export class SearchRequestTracker {
  private seq = 0

  next(): number {
    this.seq += 1
    return this.seq
  }

  invalidate(): number {
    this.seq += 1
    return this.seq
  }

  isCurrent(requestId: number): boolean {
    return requestId === this.seq
  }
}
