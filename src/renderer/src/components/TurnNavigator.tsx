import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Message } from '@shared/chat'
import {
  computeTickWidth,
  extractConversationTurns,
  loadTurnBookmarks,
  toggleTurnBookmark,
  type ConversationTurn
} from '../lib/turnNavigator'
import { IconBookmark } from './icons'
import { t, useI18n } from '../state/i18n'

const HOVER_CLOSE_DELAY_MS = 120
const CARD_ESTIMATED_HEIGHT = 126
const CARD_EDGE_MARGIN = 12
const SCROLL_SPY_OFFSET = 120

export function TurnNavigator({
  threadId,
  messages,
  scrollerRef,
  bottomInset,
  onJumpToTurn
}: {
  threadId: string | null | undefined
  messages: readonly Message[]
  scrollerRef: RefObject<HTMLDivElement | null>
  bottomInset: number
  onJumpToTurn: (anchorId: string) => void
}) {
  const { locale } = useI18n()
  const [bookmarks, setBookmarks] = useState<Set<string>>(() => loadTurnBookmarks(threadId))
  const [activeIndex, setActiveIndex] = useState(0)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [cardTop, setCardTop] = useState<number>(0)

  const containerRef = useRef<HTMLDivElement>(null)
  const railScrollRef = useRef<HTMLDivElement>(null)
  const tickRefs = useRef<(HTMLButtonElement | null)[]>([])
  const closeTimerRef = useRef<number | null>(null)
  const isHoveringRef = useRef(false)

  // Reload bookmarks whenever active thread changes
  useEffect(() => {
    setBookmarks(loadTurnBookmarks(threadId))
    setHoveredIndex(null)
    setActiveIndex(0)
  }, [threadId])

  const labels = useMemo(
    () => ({
      imageFallback: t('turnNav.imageFallback'),
      attachmentFallback: t('turnNav.attachmentFallback'),
      streamingFallback: t('turnNav.streamingFallback'),
      emptyReplyFallback: t('turnNav.emptyReplyFallback')
    }),
    [locale]
  )

  const turns = useMemo(
    () => extractConversationTurns(messages, bookmarks, labels),
    [messages, bookmarks, labels]
  )

  const cancelCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelCloseTimer()
    isHoveringRef.current = false
    closeTimerRef.current = window.setTimeout(() => {
      setHoveredIndex(null)
      closeTimerRef.current = null
    }, HOVER_CLOSE_DELAY_MS)
  }, [cancelCloseTimer])

  useEffect(() => cancelCloseTimer, [cancelCloseTimer])

  // Keep hoveredIndex valid if turns shrink (e.g. rewind)
  useEffect(() => {
    if (hoveredIndex !== null && hoveredIndex >= turns.length) {
      setHoveredIndex(null)
    }
  }, [turns.length, hoveredIndex])

  // Scroll Spy: track which turn is currently in view in the chat scroller
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || turns.length <= 1) return

    let rafId: number | null = null

    const computeActive = () => {
      rafId = null
      const { scrollTop, scrollHeight, clientHeight } = scroller
      if (scrollHeight - scrollTop - clientHeight < 24) {
        setActiveIndex(turns.length - 1)
        return
      }
      if (scrollTop <= 16) {
        setActiveIndex(0)
        return
      }
      const scrollerTop = scroller.getBoundingClientRect().top
      const threshold = scrollerTop + SCROLL_SPY_OFFSET
      let matched = 0
      for (let i = 0; i < turns.length; i++) {
        const el = scroller.querySelector<HTMLElement>(`[data-turn-anchor="${CSS.escape(turns[i].anchorId)}"]`)
        if (!el) continue
        if (el.getBoundingClientRect().top <= threshold) {
          matched = i
        } else {
          break
        }
      }
      setActiveIndex(matched)
    }

    const onScroll = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(computeActive)
    }

    const onWheel = () => {
      cancelCloseTimer()
      isHoveringRef.current = false
      setHoveredIndex(null)
    }

    computeActive()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('wheel', onWheel)
    }
  }, [scrollerRef, turns, cancelCloseTimer])

  // Auto-scroll active tick into view inside the rail for long conversations
  useEffect(() => {
    if (isHoveringRef.current) return
    const btn = tickRefs.current[activeIndex]
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, turns.length])

  const updateCardPosition = useCallback((index: number) => {
    const container = containerRef.current
    const tickEl = tickRefs.current[index]
    if (!container || !tickEl) return
    const containerRect = container.getBoundingClientRect()
    const tickRect = tickEl.getBoundingClientRect()
    const tickCenterY = tickRect.top - containerRect.top + tickRect.height / 2
    const maxTop = Math.max(CARD_EDGE_MARGIN, containerRect.height - CARD_ESTIMATED_HEIGHT - CARD_EDGE_MARGIN)
    const idealTop = tickCenterY - CARD_ESTIMATED_HEIGHT / 2
    setCardTop(Math.max(CARD_EDGE_MARGIN, Math.min(maxTop, idealTop)))
  }, [])

  const handleTickEnter = useCallback(
    (index: number) => {
      cancelCloseTimer()
      isHoveringRef.current = true
      setHoveredIndex(index)
      updateCardPosition(index)
    },
    [cancelCloseTimer, updateCardPosition]
  )

  const handleToggleBookmark = useCallback(
    (turn: ConversationTurn, e: React.MouseEvent) => {
      e.stopPropagation()
      if (!threadId) return
      const next = toggleTurnBookmark(threadId, turn.turnId)
      setBookmarks(next)
    },
    [threadId]
  )

  const handleJump = useCallback(
    (turn: ConversationTurn, idx: number) => {
      setActiveIndex(idx)
      cancelCloseTimer()
      isHoveringRef.current = false
      setHoveredIndex(null)
      onJumpToTurn(turn.anchorId)
    },
    [cancelCloseTimer, onJumpToTurn]
  )

  if (!threadId || turns.length <= 1) return null

  const hoveredTurn = hoveredIndex !== null ? turns[hoveredIndex] ?? null : null

  return (
    <div
      ref={containerRef}
      aria-label={t('turnNav.ariaLabel')}
      className="pointer-events-none absolute top-0 left-0 z-20 hidden items-center @min-[720px]/chat-pane:flex"
      style={{ bottom: Math.max(0, bottomInset) }}
    >
      {/* Left tick rail */}
      <div
        ref={railScrollRef}
        onMouseEnter={() => {
          cancelCloseTimer()
          isHoveringRef.current = true
        }}
        onMouseLeave={scheduleClose}
        className="no-scrollbar pointer-events-auto ml-1.5 flex max-h-[min(66%,calc(100%-24px))] flex-col overflow-y-auto py-2"
      >
        {turns.map((turn, i) => {
          const isActive = i === activeIndex
          const isHovered = i === hoveredIndex
          const widthPx = computeTickWidth(i, hoveredIndex)
          const barTone = turn.isBookmarked
            ? 'bg-orange'
            : isActive
              ? 'bg-ink'
              : isHovered
                ? 'bg-ink/80'
                : 'bg-ink-3/45'

          return (
            <button
              key={turn.anchorId}
              ref={(el) => {
                tickRefs.current[i] = el
              }}
              type="button"
              aria-label={t('turnNav.jumpToTurn', { n: turn.index, title: turn.userTitle })}
              aria-current={isActive ? 'location' : undefined}
              onMouseEnter={() => handleTickEnter(i)}
              onFocus={() => handleTickEnter(i)}
              onClick={() => handleJump(turn, i)}
              className="group flex h-[14px] w-[32px] shrink-0 items-center justify-start pl-1 focus-visible:outline-none"
            >
              <span
                className={`block h-[2.5px] rounded-full transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none ${barTone} ${
                  isHovered ? 'h-[3px]' : ''
                }`}
                style={{ width: `${widthPx}px` }}
              />
            </button>
          )
        })}
      </div>

      {/* Solid elevated hover preview card (zero backdrop-blur) */}
      {hoveredTurn && hoveredIndex !== null && (
        <div
          role="dialog"
          aria-label={t('turnNav.previewLabel', { n: hoveredTurn.index })}
          onMouseEnter={() => {
            cancelCloseTimer()
            isHoveringRef.current = true
          }}
          onMouseLeave={scheduleClose}
          onClick={() => handleJump(hoveredTurn, hoveredIndex)}
          style={{ top: `${cardTop}px` }}
          className="pointer-events-auto absolute left-[40px] w-[320px] cursor-pointer rounded-[14px] border border-editor-hairline bg-elevated p-3.5 text-left shadow-[0_8px_28px_rgba(0,0,0,0.12)] transition-[top] duration-120 ease-out before:absolute before:inset-y-0 before:-left-3 before:w-3 before:content-[''] motion-reduce:transition-none dark:shadow-[0_10px_32px_rgba(0,0,0,0.45)]"
        >
          <div className="flex items-center gap-2">
            <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-[11px] leading-none font-medium text-ink-3 tabular-nums">
              #{hoveredTurn.index}
            </span>
            <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={hoveredTurn.userTitle}>
              {hoveredTurn.userTitle}
            </div>
            <button
              type="button"
              onClick={(e) => handleToggleBookmark(hoveredTurn, e)}
              title={hoveredTurn.isBookmarked ? t('turnNav.bookmarkRemove') : t('turnNav.bookmarkAdd')}
              aria-label={hoveredTurn.isBookmarked ? t('turnNav.bookmarkRemove') : t('turnNav.bookmarkAdd')}
              aria-pressed={hoveredTurn.isBookmarked}
              className={`-mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors ${
                hoveredTurn.isBookmarked
                  ? 'text-orange hover:bg-warn-soft'
                  : 'text-ink-3 hover:bg-fill hover:text-ink'
              }`}
            >
              <IconBookmark size={14} filled={hoveredTurn.isBookmarked} />
            </button>
          </div>
          <p className="mt-1.5 line-clamp-3 text-[12.5px] leading-[1.55] break-words text-ink-2">
            {hoveredTurn.assistantExcerpt}
          </p>
        </div>
      )}
    </div>
  )
}
