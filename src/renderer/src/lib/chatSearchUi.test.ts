import { describe, expect, it } from 'vitest'
import {
  SearchRequestTracker,
  computeExpandedWindowForMessage,
  splitHighlightSegments
} from './chatSearchUi'

describe('chatSearchUi', () => {
  it('splits text into highlighted and plain segments for single and multi-keyword queries', () => {
    const segments = splitHighlightSegments(
      '在 Electron hiddenInset 模式下修复红绿灯偏移',
      'electron 红绿灯'
    )
    const highlighted = segments.filter((s) => s.highlighted).map((s) => s.text)
    expect(highlighted).toEqual(['Electron', '红绿灯'])
    expect(segments.map((s) => s.text).join('')).toBe('在 Electron hiddenInset 模式下修复红绿灯偏移')
  })

  it('merges explicit bestMatch range with multi-keyword highlights without duplicating characters', () => {
    const snippet = '…排查 SQLite WAL 并发锁冲突原因…'
    const matchStart = snippet.indexOf('SQLite')
    const matchEnd = matchStart + 'SQLite'.length
    const segments = splitHighlightSegments(snippet, 'sqlite 锁冲突', { matchStart, matchEnd })
    expect(segments.map((s) => s.text).join('')).toBe(snippet)
    expect(segments.filter((s) => s.highlighted).map((s) => s.text)).toEqual(['SQLite', '锁冲突'])
  })

  it('expands messageWindow automatically when jumping to an early message in a 150-turn thread', () => {
    const messages = Array.from({ length: 150 }, (_, i) => ({ id: `msg-${i + 1}` }))

    // Message inside the last 30 turns does not need window expansion
    const recent = computeExpandedWindowForMessage(messages, 'msg-140', 30)
    expect(recent.targetIndex).toBe(139)
    expect(recent.needsExpansion).toBe(false)
    expect(recent.nextCount).toBe(30)

    // Message at turn #5 (index 4) out of 150 requires expanding window so index 4 is mounted
    const early = computeExpandedWindowForMessage(messages, 'msg-5', 30)
    expect(early.targetIndex).toBe(4)
    expect(early.needsExpansion).toBe(true)
    expect(early.nextCount).toBe(150) // 150 - 4 + 4 capped at 150
    const newFirstVisible = Math.max(0, messages.length - early.nextCount)
    expect(newFirstVisible).toBeLessThanOrEqual(early.targetIndex)
  })

  it('discards stale out-of-order search responses via SearchRequestTracker', () => {
    const tracker = new SearchRequestTracker()
    const req1 = tracker.next()
    const req2 = tracker.next()

    expect(tracker.isCurrent(req1)).toBe(false)
    expect(tracker.isCurrent(req2)).toBe(true)

    tracker.invalidate()
    expect(tracker.isCurrent(req2)).toBe(false)
  })
})
