import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { Message } from '@shared/chat'
import { useEscape } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { overlayLayer, popover } from '../lib/ui'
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
  const containerRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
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

  const closePreview = useCallback(() => {
    cancelCloseTimer()
    isHoveringRef.current = false
    setHoveredIndex(null)
  }, [cancelCloseTimer])
  useEscape(closePreview, hoveredIndex !== null)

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

  useLayoutEffect(() => {
    if (hoveredIndex === null) return
    const container = containerRef.current
    const tick = tickRefs.current[hoveredIndex]
    const preview = previewRef.current
    const rail = railScrollRef.current
    if (!container || !tick || !preview || !rail) return
    const fit = () => {
      if (!container.getClientRects().length) {
        closePreview()
        return
      }
      const canvas = container.getBoundingClientRect()
      const anchor = tick.getBoundingClientRect()
      const height = preview.offsetHeight
      const minTop = canvas.top + CARD_EDGE_MARGIN
      const maxTop = canvas.bottom - CARD_EDGE_MARGIN - height
      const { left, top } = clampMenuPosition({
        anchorX: canvas.left + 40,
        anchorY: Math.max(minTop, Math.min(maxTop, anchor.top + (anchor.height - height) / 2)),
        menuWidth: preview.offsetWidth,
        menuHeight: height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: CARD_EDGE_MARGIN
      })
      Object.assign(preview.style, { left: `${left}px`, top: `${top}px`, visibility: 'visible' })
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rail.contains(event.target) && !preview.contains(event.target)) closePreview()
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(container)
    observer.observe(preview)
    window.addEventListener('resize', fit)
    window.addEventListener('pointerdown', outside)
    rail.addEventListener('scroll', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
      window.removeEventListener('pointerdown', outside)
      rail.removeEventListener('scroll', fit)
    }
  }, [hoveredIndex, closePreview])

  const handleTickEnter = useCallback(
    (index: number) => {
      cancelCloseTimer()
      isHoveringRef.current = true
      setHoveredIndex(index)
    },
    [cancelCloseTimer]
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

      {/* Solid elevated hover preview card */}
      {hoveredTurn && hoveredIndex !== null && createPortal(
        <div
          ref={previewRef}
          role="dialog"
          aria-label={t('turnNav.previewLabel', { n: hoveredTurn.index })}
          onMouseEnter={() => {
            cancelCloseTimer()
            isHoveringRef.current = true
          }}
          onMouseLeave={scheduleClose}
          onClick={() => handleJump(hoveredTurn, hoveredIndex)}
          style={{ visibility: 'hidden' }}
          className={`${popover} ${overlayLayer.popover} fixed max-h-[calc(100dvh-24px)] w-[min(320px,calc(100vw-24px))] cursor-pointer overflow-auto px-3 py-2.5 text-left tabular-nums`}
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
        </div>,
        document.body
      )}
    </div>
  )
}
