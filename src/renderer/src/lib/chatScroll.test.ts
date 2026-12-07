import { describe, expect, it } from 'vitest'
import {
  CHAT_SCROLL_BOTTOM_THRESHOLD_PX,
  clearProgrammaticScroll,
  clearUserUpwardIntent,
  createChatScrollState,
  disengageStickToBottom,
  engageStickToBottom,
  markProgrammaticScrollToBottom,
  markUserUpwardIntent,
  shouldSnapOnResize,
  syncScrollMetrics,
  transitionOnScroll,
  transitionOnThreadSwitch
} from './chatScroll'

describe('chatScroll state machine', () => {
  it('resets stickToBottom to true when switching from a scrolled-up thread to a running thread and ignores stale savedScrollTop', () => {
    // Thread A: user has scrolled up into history
    let state = createChatScrollState('thread-a')
    state = markProgrammaticScrollToBottom(state, { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 })
    state = clearProgrammaticScroll(state)
    state = markUserUpwardIntent(state)
    state = transitionOnScroll(state, { scrollTop: 800, scrollHeight: 2000, clientHeight: 600 }).state
    expect(state.stickToBottom).toBe(false)
    expect(state.atBottom).toBe(false)

    // Switch to running Thread B with an outdated savedScrollTop
    const switched = transitionOnThreadSwitch(state, 'thread-b', {
      isRunning: true,
      hasNewMessages: true,
      savedScrollTop: 320
    })

    expect(switched.shouldScrollToBottom).toBe(true)
    expect(switched.restoreScrollTop).toBeNull()
    expect(switched.state.threadId).toBe('thread-b')
    expect(switched.state.stickToBottom).toBe(true)
    expect(switched.state.atBottom).toBe(true)
    expect(switched.state.hasMetrics).toBe(false)
  })

  it('disengages stickToBottom on thread switch when jumping to a specific search hit message', () => {
    const prev = createChatScrollState('thread-a')
    const switched = transitionOnThreadSwitch(prev, 'thread-b', {
      hasPendingJump: true,
      isRunning: true
    })

    expect(switched.shouldScrollToBottom).toBe(false)
    expect(switched.state.stickToBottom).toBe(false)
    expect(switched.state.atBottom).toBe(false)
  })

  it('keeps stickToBottom engaged when scrollHeight grows continuously during streaming or async expansion', () => {
    let state = createChatScrollState('thread-streaming')
    state = markProgrammaticScrollToBottom(state, { scrollTop: 0, scrollHeight: 1000, clientHeight: 500 })
    state = clearProgrammaticScroll(state)
    expect(state.stickToBottom).toBe(true)
    expect(state.lastScrollTop).toBe(500)

    // Streaming thinking card / markdown / LiveProgress expands scrollHeight while scrollTop stays at 500
    const res1 = transitionOnScroll(state, { scrollTop: 500, scrollHeight: 1320, clientHeight: 500 })
    expect(res1.state.stickToBottom).toBe(true)
    expect(res1.state.atBottom).toBe(true)
    expect(res1.needsSnapToBottom).toBe(true)
    expect(shouldSnapOnResize(res1.state)).toBe(true)

    // Snap to new bottom
    state = markProgrammaticScrollToBottom(res1.state, { scrollTop: 500, scrollHeight: 1320, clientHeight: 500 })
    // Even if another streaming chunk arrives before the programmatic scroll event fires
    const res2 = transitionOnScroll(state, { scrollTop: 820, scrollHeight: 1650, clientHeight: 500 })
    expect(res2.state.stickToBottom).toBe(true)
    expect(res2.state.atBottom).toBe(true)
    expect(res2.needsSnapToBottom).toBe(true)

    // Viewport shrinks because a composer banner / notice appeared
    state = markProgrammaticScrollToBottom(res2.state, { scrollTop: 820, scrollHeight: 1650, clientHeight: 500 })
    state = clearProgrammaticScroll(state)
    const res3 = transitionOnScroll(state, { scrollTop: 1150, scrollHeight: 1650, clientHeight: 420 })
    expect(res3.state.stickToBottom).toBe(true)
    expect(res3.needsSnapToBottom).toBe(true)
  })

  it('immediately disengages stickToBottom when user scrolls upward and stops auto-following subsequent content growth', () => {
    let state = createChatScrollState('thread-streaming')
    state = markProgrammaticScrollToBottom(state, { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 })
    state = clearProgrammaticScroll(state)
    expect(state.lastScrollTop).toBe(1400)

    // Case 1: User drags scrollbar upward without wheel event (scrollTop decreases noticeably)
    const draggedUp = transitionOnScroll(state, { scrollTop: 1200, scrollHeight: 2000, clientHeight: 600 })
    expect(draggedUp.state.stickToBottom).toBe(false)
    expect(draggedUp.state.atBottom).toBe(false)
    expect(draggedUp.needsSnapToBottom).toBe(false)
    expect(shouldSnapOnResize(draggedUp.state)).toBe(false)

    // Subsequent streaming growth must NOT pull user back to bottom
    const afterGrowth = transitionOnScroll(draggedUp.state, { scrollTop: 1200, scrollHeight: 2500, clientHeight: 600 })
    expect(afterGrowth.state.stickToBottom).toBe(false)
    expect(afterGrowth.state.atBottom).toBe(false)
    expect(afterGrowth.needsSnapToBottom).toBe(false)
    expect(shouldSnapOnResize(afterGrowth.state)).toBe(false)
  })

  it('disengages an in-flight smooth scroll-to-bottom when user wheels upward or drags scrollbar up', () => {
    let state = createChatScrollState('thread-streaming')
    state = disengageStickToBottom(state)
    state = syncScrollMetrics(state, { scrollTop: 200, scrollHeight: 2000, clientHeight: 600 })

    // User clicks scroll-to-bottom button (smooth scroll from 200 -> 1400)
    state = markProgrammaticScrollToBottom(state, { scrollTop: 200, scrollHeight: 2000, clientHeight: 600 }, { instant: false })
    expect(state.programmaticScroll).toBe(true)
    expect(state.stickToBottom).toBe(true)

    // Intermediate smooth-scroll frame advancing downward must stay pinned
    const midFrame = transitionOnScroll(state, { scrollTop: 650, scrollHeight: 2000, clientHeight: 600 })
    expect(midFrame.state.programmaticScroll).toBe(true)
    expect(midFrame.state.stickToBottom).toBe(true)

    // User wheels upward mid-flight
    const interrupted = markUserUpwardIntent(midFrame.state)
    const afterWheelUp = transitionOnScroll(interrupted, { scrollTop: 600, scrollHeight: 2000, clientHeight: 600 })
    expect(afterWheelUp.state.programmaticScroll).toBe(false)
    expect(afterWheelUp.state.stickToBottom).toBe(false)
    expect(afterWheelUp.state.atBottom).toBe(false)
  })

  it('re-engages stickToBottom when user scrolls back within the bottom threshold or triggers scroll-to-bottom / send', () => {
    let state = createChatScrollState('thread-a')
    state = markProgrammaticScrollToBottom(state, { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 })
    state = clearProgrammaticScroll(state)

    // Scroll up
    state = transitionOnScroll(state, { scrollTop: 900, scrollHeight: 2000, clientHeight: 600 }).state
    expect(state.stickToBottom).toBe(false)

    // Scroll back down within <= 40px of bottom
    const nearBottomTop = 2000 - 600 - CHAT_SCROLL_BOTTOM_THRESHOLD_PX
    const backAtBottom = transitionOnScroll(state, { scrollTop: nearBottomTop, scrollHeight: 2000, clientHeight: 600 })
    expect(backAtBottom.state.stickToBottom).toBe(true)
    expect(backAtBottom.state.atBottom).toBe(true)

    // Disengage (e.g. jump to turn / parallel step), then send new message -> re-engages
    const jumped = disengageStickToBottom(backAtBottom.state)
    expect(jumped.stickToBottom).toBe(false)
    const sent = engageStickToBottom(jumped)
    expect(sent.stickToBottom).toBe(true)
    expect(sent.atBottom).toBe(true)
  })

  it('suppresses ResizeObserver auto-snap while prepending earlier history or smooth scrolling', () => {
    const state = createChatScrollState('thread-a')
    expect(shouldSnapOnResize(state)).toBe(true)
    expect(shouldSnapOnResize(state, { isPrependingHistory: true })).toBe(false)
    expect(shouldSnapOnResize(state, { isSmoothScrolling: true })).toBe(false)
  })

  it('clears transient userUpwardIntent cleanly when no scroll occurred', () => {
    const state = markUserUpwardIntent(createChatScrollState('thread-a'))
    expect(state.userUpwardIntent).toBe(true)
    const cleared = clearUserUpwardIntent(state)
    expect(cleared.userUpwardIntent).toBe(false)
  })
})
