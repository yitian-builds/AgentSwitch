/**
 * Pure scroll-stickiness state machine for the desktop chat message list.
 *
 * Distinguishes explicit user upward scrolling from programmatic scroll-to-bottom
 * and content/viewport resizes (streaming text, thinking cards, collapsible blocks,
 * async thread hydration, composer/banner height changes) so auto-follow never
 * falsely disengages and never fights the user when reading history.
 */

export const CHAT_SCROLL_BOTTOM_THRESHOLD_PX = 40
export const CHAT_SCROLL_UP_DELTA_PX = 2

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface ChatScrollState {
  threadId: string | null
  stickToBottom: boolean
  atBottom: boolean
  /** True while a programmatic scroll-to-bottom (instant or smooth) is in flight. */
  programmaticScroll: boolean
  /** Target scrollTop of the in-flight programmatic scroll, if any. */
  programmaticTargetTop: number | null
  /** True when the user explicitly signaled upward scroll intent (wheel up / key up). */
  userUpwardIntent: boolean
  lastScrollTop: number
  lastScrollHeight: number
  lastClientHeight: number
  hasMetrics: boolean
}

export interface ThreadSwitchOptions {
  hasPendingJump?: boolean
  isRunning?: boolean
  hasNewMessages?: boolean
  savedScrollTop?: number | null
}

export interface ThreadSwitchResult {
  state: ChatScrollState
  shouldScrollToBottom: boolean
  restoreScrollTop: number | null
}

export interface ScrollEventResult {
  state: ChatScrollState
  /** True when stickToBottom stayed engaged but content/viewport growth left scrollTop short of bottom. */
  needsSnapToBottom: boolean
}

export function maxScrollTop(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight)
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)
}

export function createChatScrollState(threadId: string | null = null): ChatScrollState {
  return {
    threadId,
    stickToBottom: true,
    atBottom: true,
    programmaticScroll: false,
    programmaticTargetTop: null,
    userUpwardIntent: false,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    lastClientHeight: 0,
    hasMetrics: false
  }
}

/**
 * Reset scroll stickiness when switching threads.
 * - Pending search/message jump disables stickToBottom so the jump can land on target.
 * - Running threads or threads with new messages always ignore any cached scrollTop and snap to bottom.
 * - By default (when no cached scrollTop is provided), switching threads resets stickToBottom = true.
 */
export function transitionOnThreadSwitch(
  _prev: ChatScrollState,
  nextThreadId: string | null,
  options: ThreadSwitchOptions = {}
): ThreadSwitchResult {
  const { hasPendingJump = false, isRunning = false, hasNewMessages = false, savedScrollTop = null } = options
  if (hasPendingJump) {
    return {
      state: {
        threadId: nextThreadId,
        stickToBottom: false,
        atBottom: false,
        programmaticScroll: false,
        programmaticTargetTop: null,
        userUpwardIntent: false,
        lastScrollTop: 0,
        lastScrollHeight: 0,
        lastClientHeight: 0,
        hasMetrics: false
      },
      shouldScrollToBottom: false,
      restoreScrollTop: null
    }
  }

  const shouldRestoreSaved = savedScrollTop !== null && !isRunning && !hasNewMessages
  if (shouldRestoreSaved) {
    return {
      state: {
        threadId: nextThreadId,
        stickToBottom: false,
        atBottom: false,
        programmaticScroll: false,
        programmaticTargetTop: null,
        userUpwardIntent: false,
        lastScrollTop: savedScrollTop,
        lastScrollHeight: 0,
        lastClientHeight: 0,
        hasMetrics: false
      },
      shouldScrollToBottom: false,
      restoreScrollTop: savedScrollTop
    }
  }

  return {
    state: {
      threadId: nextThreadId,
      stickToBottom: true,
      atBottom: true,
      programmaticScroll: false,
      programmaticTargetTop: null,
      userUpwardIntent: false,
      lastScrollTop: 0,
      lastScrollHeight: 0,
      lastClientHeight: 0,
      hasMetrics: false
    },
    shouldScrollToBottom: true,
    restoreScrollTop: null
  }
}

/**
 * Record an explicit programmatic scroll-to-bottom (instant snap or smooth button scroll).
 */
export function markProgrammaticScrollToBottom(
  state: ChatScrollState,
  metrics: ScrollMetrics,
  opts: { expectScrollEvent?: boolean; instant?: boolean } = {}
): ChatScrollState {
  const targetTop = maxScrollTop(metrics)
  const instant = opts.instant ?? true
  const expectScrollEvent = opts.expectScrollEvent ?? Math.abs(targetTop - metrics.scrollTop) > 1
  return {
    ...state,
    stickToBottom: true,
    atBottom: true,
    programmaticScroll: expectScrollEvent,
    programmaticTargetTop: expectScrollEvent ? targetTop : null,
    userUpwardIntent: false,
    lastScrollTop: instant ? targetTop : metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
    hasMetrics: true
  }
}

/**
 * Re-engage stick-to-bottom (e.g. user sends a message, clicks scroll-to-bottom, or external sync arrives).
 */
export function engageStickToBottom(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    stickToBottom: true,
    atBottom: true,
    userUpwardIntent: false
  }
}

/**
 * Explicitly disengage stick-to-bottom (e.g. jump to turn / parallel step / search hit, or load earlier history).
 */
export function disengageStickToBottom(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    stickToBottom: false,
    programmaticScroll: false,
    programmaticTargetTop: null,
    userUpwardIntent: false
  }
}

/**
 * Mark that the user explicitly initiated upward scroll (e.g. upward wheel or PageUp/ArrowUp/Home).
 */
export function markUserUpwardIntent(state: ChatScrollState): ChatScrollState {
  return {
    ...state,
    programmaticScroll: false,
    programmaticTargetTop: null,
    userUpwardIntent: true
  }
}

/**
 * Clear transient upward intent flag (e.g. if a wheel event was consumed without scrolling the container).
 */
export function clearUserUpwardIntent(state: ChatScrollState): ChatScrollState {
  if (!state.userUpwardIntent) return state
  return { ...state, userUpwardIntent: false }
}

/**
 * Clear the in-flight programmatic scroll flag (e.g. after rAF or smooth scroll completion).
 */
export function clearProgrammaticScroll(state: ChatScrollState): ChatScrollState {
  if (!state.programmaticScroll && state.programmaticTargetTop === null) return state
  return {
    ...state,
    programmaticScroll: false,
    programmaticTargetTop: null
  }
}

/**
 * Sync observed metrics without changing stickToBottom (e.g. after restoring scrollTop on history prepend).
 */
export function syncScrollMetrics(
  state: ChatScrollState,
  metrics: ScrollMetrics,
  threshold = CHAT_SCROLL_BOTTOM_THRESHOLD_PX
): ChatScrollState {
  const near = distanceFromBottom(metrics) <= threshold
  return {
    ...state,
    atBottom: state.stickToBottom ? true : near,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
    hasMetrics: true
  }
}

/**
 * Handle a DOM `scroll` event on the chat scroller.
 */
export function transitionOnScroll(
  state: ChatScrollState,
  metrics: ScrollMetrics,
  threshold = CHAT_SCROLL_BOTTOM_THRESHOLD_PX
): ScrollEventResult {
  const dist = distanceFromBottom(metrics)
  const near = dist <= threshold
  const prevTop = state.hasMetrics ? state.lastScrollTop : metrics.scrollTop
  const prevHeight = state.hasMetrics ? state.lastScrollHeight : metrics.scrollHeight
  const prevClientHeight = state.hasMetrics ? state.lastClientHeight : metrics.clientHeight

  // Distinguish active upward scroll from browser clamping caused by shrinking content.
  const clampedPrevTop = Math.min(prevTop, maxScrollTop(metrics))
  const scrollTopDecreased = state.hasMetrics && metrics.scrollTop < clampedPrevTop - CHAT_SCROLL_UP_DELTA_PX
  const contentOrViewportChanged = metrics.scrollHeight > prevHeight || metrics.clientHeight < prevClientHeight

  const nextBase: ChatScrollState = {
    ...state,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
    hasMetrics: true
  }

  // 1. In-flight programmatic scroll-to-bottom
  if (state.programmaticScroll) {
    // If scrollTop actively moved upward (e.g. user grabbed scrollbar thumb mid-scroll), disengage immediately.
    if ((state.userUpwardIntent || scrollTopDecreased) && !near) {
      return {
        state: {
          ...nextBase,
          stickToBottom: false,
          atBottom: false,
          programmaticScroll: false,
          programmaticTargetTop: null,
          userUpwardIntent: false
        },
        needsSnapToBottom: false
      }
    }

    const reachedTarget =
      near ||
      (state.programmaticTargetTop !== null && metrics.scrollTop >= state.programmaticTargetTop - CHAT_SCROLL_UP_DELTA_PX)

    return {
      state: {
        ...nextBase,
        stickToBottom: true,
        atBottom: true,
        programmaticScroll: !reachedTarget,
        programmaticTargetTop: reachedTarget ? null : state.programmaticTargetTop,
        userUpwardIntent: false
      },
      needsSnapToBottom: reachedTarget && !near
    }
  }

  // 2. Currently sticking to bottom
  if (state.stickToBottom) {
    if (near) {
      return {
        state: {
          ...nextBase,
          stickToBottom: true,
          atBottom: true,
          userUpwardIntent: false
        },
        needsSnapToBottom: false
      }
    }

    // Only disengage when the user actually scrolled upward (wheel/key intent or scrollTop decreased).
    if (state.userUpwardIntent || scrollTopDecreased) {
      return {
        state: {
          ...nextBase,
          stickToBottom: false,
          atBottom: false,
          userUpwardIntent: false
        },
        needsSnapToBottom: false
      }
    }

    // Distance grew without scrollTop decreasing (content grew, viewport shrank, or layout expanded):
    // keep stickToBottom engaged and request a snap-to-bottom alignment.
    return {
      state: {
        ...nextBase,
        stickToBottom: true,
        atBottom: true,
        userUpwardIntent: false
      },
      needsSnapToBottom: contentOrViewportChanged || !near
    }
  }

  // 3. Currently unpinned (user scrolled up or jumped to a turn)
  if (near && !scrollTopDecreased && !state.userUpwardIntent) {
    return {
      state: {
        ...nextBase,
        stickToBottom: true,
        atBottom: true,
        userUpwardIntent: false
      },
      needsSnapToBottom: false
    }
  }

  return {
    state: {
      ...nextBase,
      stickToBottom: false,
      atBottom: near,
      userUpwardIntent: false
    },
    needsSnapToBottom: false
  }
}

/**
 * Decide whether a ResizeObserver notification on the content or viewport should snap to bottom.
 */
export function shouldSnapOnResize(
  state: ChatScrollState,
  opts: { isPrependingHistory?: boolean; isSmoothScrolling?: boolean } = {}
): boolean {
  if (opts.isPrependingHistory || opts.isSmoothScrolling) return false
  return state.stickToBottom
}

/**
 * Returns true if `target` is inside a nested scrollable container (inside `scroller`)
 * that can currently scroll further upward, so upward wheel events on it should not
 * disengage the outer chat scroller's stickToBottom state.
 */
export function hasScrollableUpwardAncestor(target: EventTarget | null, scroller: HTMLElement | null): boolean {
  if (!scroller || !(target instanceof HTMLElement)) return false
  let node: HTMLElement | null = target
  while (node && node !== scroller) {
    if (node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0) {
      const overflowY = window.getComputedStyle(node).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        return true
      }
    }
    node = node.parentElement
  }
  return false
}
