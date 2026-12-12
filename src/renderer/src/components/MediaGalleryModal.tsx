import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TRAFFIC_LIGHT_SAFE_LEFT_PX } from '../lib/editorLayout'
import {
  MEDIA_DOUBLE_CLICK_ZOOM,
  MEDIA_MAX_ZOOM,
  MEDIA_MIN_ZOOM,
  MEDIA_PAGE_GAP_PX,
  applyRubberBandOffset,
  clampPanOffset,
  computeAnchorZoom,
  computeFilmstripCenterScrollLeft,
  resolveFilmstripScrubIndex,
  type MediaGalleryItem
} from '../lib/mediaGallery'
import { useEscape } from '../lib/escStack'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'
import { overlayLayer } from '../lib/ui'
import { t } from '../state/i18n'
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconDownload,
  IconFolder,
  IconMinus,
  IconPlay,
  IconPlus,
  IconX
} from './icons'

const ZOOM_STEP = 0.35
const IDLE_ARROW_MS = 2200
const SWIPE_COMMIT_PX = 68
const SWIPE_COOLDOWN_MS = 420
const SLIDE_DURATION_MS = 260
const SLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

const fmtBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

const toolbarBtn =
  'inline-flex h-7 items-center gap-1.5 rounded-md border border-white/10 bg-[#1B1D21] px-2.5 text-[12px] font-medium text-white/85 transition-colors hover:border-white/20 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white disabled:pointer-events-none disabled:opacity-40'

const iconOnlyBtn =
  'inline-flex size-7 items-center justify-center rounded-md border border-white/10 bg-[#1B1D21] text-white/85 transition-colors hover:border-white/20 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white disabled:pointer-events-none disabled:opacity-40'

type Props = {
  items: readonly MediaGalleryItem[]
  initialIndex: number
  onClose: () => void
}

function useNeedsTrafficLightSafeArea(): boolean {
  const isDarwin =
    typeof window !== 'undefined' &&
    typeof window.agentswitch?.sys?.platform === 'string' &&
    window.agentswitch.sys.platform === 'darwin'
  const [isFullScreen, setIsFullScreen] = useState(() =>
    isDarwin ? Boolean(window.agentswitch?.sys?.isFullScreen?.()) : false
  )

  useEffect(() => {
    if (!isDarwin) return
    setIsFullScreen(Boolean(window.agentswitch?.sys?.isFullScreen?.()))
    const off = window.agentswitch?.sys?.onFullScreenChanged?.((fs: boolean) => {
      setIsFullScreen(Boolean(fs))
    })
    return () => {
      off?.()
    }
  }, [isDarwin])

  return isDarwin && !isFullScreen
}

export function MediaGalleryModal({ items, initialIndex, onClose }: Props) {
  const safeInitial = items.length > 0 ? Math.min(Math.max(0, initialIndex), items.length - 1) : 0
  const needsTrafficLightSafeArea = useNeedsTrafficLightSafeArea()

  const [index, setIndex] = useState(safeInitial)
  const [zoom, setZoom] = useState(MEDIA_MIN_ZOOM)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null)
  const [copied, setCopied] = useState(false)
  const [candidateIdx, setCandidateIdx] = useState(0)
  const [chromeHidden, setChromeHidden] = useState(false)
  const [arrowsIdle, setArrowsIdle] = useState(false)
  const [swipeOffsetX, setSwipeOffsetX] = useState(0)
  const [swipeAnimating, setSwipeAnimating] = useState(false)
  const [slideOverride, setSlideOverride] = useState<{ direction: 'prev' | 'next'; item: MediaGalleryItem } | null>(null)
  const [scrubbingFilmstrip, setScrubbingFilmstrip] = useState(false)

  const dialogRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const filmstripRef = useRef<HTMLDivElement>(null)
  const thumbRefs = useRef<Array<HTMLButtonElement | null>>([])

  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const panRef = useRef(pan)
  panRef.current = pan
  const indexRef = useRef(index)
  indexRef.current = index
  const draggingRef = useRef(dragging)
  draggingRef.current = dragging

  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number; moved: boolean } | null>(null)
  const hoveringChromeRef = useRef(false)
  const idleTimerRef = useRef<number | null>(null)
  const singleClickTimerRef = useRef<number | null>(null)
  const swipeAccumRef = useRef(0)
  const swipeResetTimerRef = useRef<number | null>(null)
  const swipeCooldownUntilRef = useRef(0)
  const slideTransitionRef = useRef<{ targetIndex: number; timer: number | null } | null>(null)
  const slideRafRef = useRef<number | null>(null)
  const suppressThumbClickRef = useRef(false)
  const filmstripScrubRef = useRef<{ active: boolean; pointerId: number; startX: number; moved: boolean; captured: boolean } | null>(null)

  thumbRefs.current.length = items.length

  useEscape(onClose)
  useDialogFocus(dialogRef, true)

  useEffect(() => {
    if (slideTransitionRef.current?.timer != null) {
      window.clearTimeout(slideTransitionRef.current.timer)
    }
    if (slideRafRef.current !== null) {
      window.cancelAnimationFrame(slideRafRef.current)
      slideRafRef.current = null
    }
    slideTransitionRef.current = null
    setSlideOverride(null)
    setSwipeAnimating(false)
    setSwipeOffsetX(0)
    setIndex(safeInitial)
  }, [safeInitial, items])

  const current = items[index] ?? items[0]
  const prevItem = index > 0 ? items[index - 1] : null
  const nextItem = index < items.length - 1 ? items[index + 1] : null

  const candidates = useMemo(
    () => (current ? [current.src, ...(current.fallbackSrcs ?? [])].filter(Boolean) : []),
    [current]
  )
  const activeSrc = candidates[candidateIdx] ?? ''

  // Helper to measure stage and rendered base (unscaled) image content size
  const measureStageAndContent = useCallback(() => {
    const stageRect = stageRef.current?.getBoundingClientRect()
    const viewport = {
      width: stageRect?.width ?? window.innerWidth,
      height: stageRect?.height ?? window.innerHeight
    }
    const img = imgRef.current
    if (img && img.offsetWidth > 0 && img.offsetHeight > 0) {
      return { viewport, content: { width: img.offsetWidth, height: img.offsetHeight } }
    }
    return { viewport, content: viewport }
  }, [])

  // Pause previous video on index change or unmount
  useEffect(() => {
    const vid = videoRef.current
    return () => {
      if (vid && !vid.paused) vid.pause()
    }
  }, [index])

  // Reset per-item interaction state on page switch
  useEffect(() => {
    setZoom(MEDIA_MIN_ZOOM)
    setPan({ x: 0, y: 0 })
    setDragging(false)
    setDimensions(null)
    setCopied(false)
    setCandidateIdx(0)
    if (slideTransitionRef.current === null) {
      setSwipeOffsetX(0)
      setSwipeAnimating(false)
    }
    swipeAccumRef.current = 0
  }, [index, current?.id])

  // Prefetch adjacent ±1 images to eliminate white flash on rapid paging
  useEffect(() => {
    const urls: string[] = []
    if (prevItem?.kind === 'image' && prevItem.src) urls.push(prevItem.src)
    if (nextItem?.kind === 'image' && nextItem.src) urls.push(nextItem.src)
    const preloaded = urls.map((url) => {
      const img = new Image()
      img.decoding = 'async'
      img.src = url
      return img
    })
    return () => {
      preloaded.length = 0
    }
  }, [prevItem?.kind, prevItem?.src, nextItem?.kind, nextItem?.src])

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current)
      if (singleClickTimerRef.current !== null) window.clearTimeout(singleClickTimerRef.current)
      if (swipeResetTimerRef.current !== null) window.clearTimeout(swipeResetTimerRef.current)
      if (slideTransitionRef.current?.timer != null) window.clearTimeout(slideTransitionRef.current.timer)
      if (slideRafRef.current !== null) window.cancelAnimationFrame(slideRafRef.current)
    }
  }, [])

  // Idle arrow auto-fade (> 2.2s without pointer movement when not hovering chrome/arrows)
  const pokePointerActivity = useCallback(() => {
    setArrowsIdle(false)
    if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current)
    idleTimerRef.current = window.setTimeout(() => {
      if (!hoveringChromeRef.current) {
        setArrowsIdle(true)
      }
    }, IDLE_ARROW_MS)
  }, [])

  useEffect(() => {
    pokePointerActivity()
  }, [pokePointerActivity])

  // Synchronously center the active filmstrip thumbnail BEFORE paint (zero animation on initial open
  // or data source change, crisp centering on selection). Skip auto-centering while actively scrubbing
  // with the pointer so the thumbnails don't jump underneath the user's cursor.
  useLayoutEffect(() => {
    if (scrubbingFilmstrip) return
    const container = filmstripRef.current
    const activeThumb = thumbRefs.current[index]
    if (!container || !activeThumb) return
    container.scrollLeft = computeFilmstripCenterScrollLeft(
      activeThumb.offsetLeft,
      activeThumb.offsetWidth,
      container.clientWidth,
      container.scrollWidth
    )
  }, [index, items, scrubbingFilmstrip])

  const cancelSlideTimers = useCallback(() => {
    if (slideTransitionRef.current?.timer != null) {
      window.clearTimeout(slideTransitionRef.current.timer)
    }
    if (slideRafRef.current !== null) {
      window.cancelAnimationFrame(slideRafRef.current)
      slideRafRef.current = null
    }
  }, [])

  const commitSlideTransition = useCallback(() => {
    const active = slideTransitionRef.current
    if (!active) return
    if (active.timer !== null) window.clearTimeout(active.timer)
    slideTransitionRef.current = null
    setSwipeAnimating(false)
    setSwipeOffsetX(0)
    setSlideOverride(null)
    setIndex(active.targetIndex)
  }, [])

  const selectIndexImmediate = useCallback(
    (next: number) => {
      if (next < 0 || next >= items.length) return
      cancelSlideTimers()
      slideTransitionRef.current = null
      setSwipeAnimating(false)
      setSwipeOffsetX(0)
      setSlideOverride(null)
      if (next === indexRef.current) return
      if (videoRef.current && !videoRef.current.paused) videoRef.current.pause()
      setIndex(next)
    },
    [cancelSlideTimers, items.length]
  )

  const animateToIndex = useCallback(
    (targetIndex: number, direction: 'prev' | 'next', opts?: { fromCurrentSwipe?: boolean }) => {
      if (items.length <= 1 || targetIndex < 0 || targetIndex >= items.length) return
      const currentIdx = slideTransitionRef.current ? slideTransitionRef.current.targetIndex : indexRef.current
      if (targetIndex === currentIdx) return
      if (videoRef.current && !videoRef.current.paused) videoRef.current.pause()
      if (swipeResetTimerRef.current !== null) {
        window.clearTimeout(swipeResetTimerRef.current)
        swipeResetTimerRef.current = null
      }

      const launchSlide = () => {
        const targetItem = items[targetIndex]
        if (!targetItem) return
        const stride = (stageRef.current?.clientWidth || window.innerWidth) + MEDIA_PAGE_GAP_PX
        const targetOffset = direction === 'next' ? -stride : stride
        setSlideOverride({ direction, item: targetItem })
        setSwipeAnimating(true)
        setSwipeOffsetX(targetOffset)
        const timer = window.setTimeout(() => {
          commitSlideTransition()
        }, SLIDE_DURATION_MS + 40)
        slideTransitionRef.current = { targetIndex, timer }
      }

      // If another slide is already mid-flight, snap-commit it first and start the next slide on the next frame
      if (slideTransitionRef.current) {
        commitSlideTransition()
        if (slideRafRef.current !== null) window.cancelAnimationFrame(slideRafRef.current)
        slideRafRef.current = window.requestAnimationFrame(() => {
          slideRafRef.current = null
          launchSlide()
        })
        return
      }

      if (opts?.fromCurrentSwipe) {
        launchSlide()
        return
      }

      // Starting from rest (translate3d(0px, 0, 0)): ensure neighbor slot is ready and trigger GPU slide
      launchSlide()
    },
    [commitSlideTransition, items]
  )

  const goPrev = useCallback(() => {
    if (items.length <= 1) return
    const base = slideTransitionRef.current ? slideTransitionRef.current.targetIndex : indexRef.current
    const target = base > 0 ? base - 1 : items.length - 1
    animateToIndex(target, 'prev')
  }, [animateToIndex, items.length])

  const goNext = useCallback(() => {
    if (items.length <= 1) return
    const base = slideTransitionRef.current ? slideTransitionRef.current.targetIndex : indexRef.current
    const target = base < items.length - 1 ? base + 1 : 0
    animateToIndex(target, 'next')
  }, [animateToIndex, items.length])

  const selectIndex = useCallback(
    (next: number) => {
      const base = slideTransitionRef.current ? slideTransitionRef.current.targetIndex : indexRef.current
      if (next === base || next < 0 || next >= items.length) return
      animateToIndex(next, next > base ? 'next' : 'prev')
    },
    [animateToIndex, items.length]
  )

  const resetZoom = useCallback(() => {
    setZoom(MEDIA_MIN_ZOOM)
    setPan({ x: 0, y: 0 })
  }, [])

  const applyAnchorZoom = useCallback(
    (nextZoom: number, clientX?: number, clientY?: number) => {
      const stageRect = stageRef.current?.getBoundingClientRect()
      const { viewport, content } = measureStageAndContent()
      const anchorOffsetFromCenter =
        stageRect && typeof clientX === 'number' && typeof clientY === 'number'
          ? {
              x: clientX - (stageRect.left + stageRect.width / 2),
              y: clientY - (stageRect.top + stageRect.height / 2)
            }
          : { x: 0, y: 0 }

      const result = computeAnchorZoom({
        currentZoom: zoomRef.current,
        nextZoom,
        currentPan: panRef.current,
        anchorOffsetFromCenter,
        viewport,
        content
      })
      setZoom(result.zoom)
      setPan(result.pan)
    },
    [measureStageAndContent]
  )

  const adjustZoom = useCallback(
    (delta: number) => {
      applyAnchorZoom(zoomRef.current + delta)
    },
    [applyAnchorZoom]
  )

  const handleCopy = useCallback(async () => {
    if (!current) return
    try {
      if (current.kind === 'image' && imgRef.current && typeof ClipboardItem !== 'undefined') {
        const img = imgRef.current
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          const ctx = canvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(img, 0, 0)
            const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
            if (blob) {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1600)
              return
            }
          }
        }
      }
    } catch {
      /* fall back to copying path/URL */
    }
    try {
      await navigator.clipboard.writeText(current.path ?? activeSrc)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      /* ignore */
    }
  }, [activeSrc, current])

  // Keyboard shortcuts: Left/Right, Space (video), +/-/0 (zoom), Cmd/Ctrl+C (copy)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
        e.preventDefault()
        void handleCopy()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        goPrev()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        goNext()
      } else if (e.key === ' ' && current?.kind === 'video') {
        e.preventDefault()
        const vid = videoRef.current
        if (vid) {
          if (vid.paused) void vid.play().catch(() => {})
          else vid.pause()
        }
      } else if ((e.key === '+' || e.key === '=') && current?.kind === 'image') {
        e.preventDefault()
        adjustZoom(ZOOM_STEP)
      } else if (e.key === '-' && current?.kind === 'image') {
        e.preventDefault()
        adjustZoom(-ZOOM_STEP)
      } else if (e.key === '0' && current?.kind === 'image') {
        e.preventDefault()
        resetZoom()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [adjustZoom, current?.kind, goNext, goPrev, handleCopy, resetZoom])

  // Native non-passive wheel handler on stage for:
  // 1) Trackpad pinch zoom (e.ctrlKey === true) anchored at pointer (1.0x - 5.0x)
  // 2) Trackpad 2-finger horizontal swipe paging at 1.0x with 24px gap preview + cooldown lock
  // 3) Zoomed trackpad 2-finger pan
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const onWheel = (e: WheelEvent) => {
      // 1. Trackpad pinch zoom (Chromium/Electron sends ctrlKey + deltaY)
      if (e.ctrlKey) {
        if (current?.kind !== 'image') return
        e.preventDefault()
        const factor = Math.exp(-e.deltaY * 0.01)
        applyAnchorZoom(zoomRef.current * factor, e.clientX, e.clientY)
        return
      }

      // 2. When zoomed in on an image, wheel pans within image bounds
      if (current?.kind === 'image' && zoomRef.current > 1.01) {
        e.preventDefault()
        const { viewport, content } = measureStageAndContent()
        const nextPan = clampPanOffset(
          { x: panRef.current.x - e.deltaX, y: panRef.current.y - e.deltaY },
          zoomRef.current,
          viewport,
          content
        )
        setPan(nextPan)
        return
      }

      // 3. Horizontal 2-finger swipe paging at 1.0x
      if (items.length > 1 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.15 && Math.abs(e.deltaX) > 1) {
        e.preventDefault()
        const now = Date.now()
        if (slideTransitionRef.current !== null || now < swipeCooldownUntilRef.current) return

        const nextAccum = swipeAccumRef.current - e.deltaX
        swipeAccumRef.current = nextAccum

        const atLeadingEdge = indexRef.current === 0 && nextAccum > 0
        const atTrailingEdge = indexRef.current === items.length - 1 && nextAccum < 0
        const visualOffset =
          atLeadingEdge || atTrailingEdge
            ? applyRubberBandOffset(nextAccum, 140)
            : Math.max(-280, Math.min(280, nextAccum))

        setSwipeAnimating(false)
        setSwipeOffsetX(visualOffset)

        if (swipeResetTimerRef.current !== null) window.clearTimeout(swipeResetTimerRef.current)

        if (!atLeadingEdge && !atTrailingEdge && Math.abs(nextAccum) >= SWIPE_COMMIT_PX) {
          swipeCooldownUntilRef.current = now + SWIPE_COOLDOWN_MS
          swipeAccumRef.current = 0
          if (nextAccum < 0) {
            animateToIndex(indexRef.current + 1, 'next', { fromCurrentSwipe: true })
          } else {
            animateToIndex(indexRef.current - 1, 'prev', { fromCurrentSwipe: true })
          }
          return
        }

        swipeResetTimerRef.current = window.setTimeout(() => {
          swipeAccumRef.current = 0
          setSwipeAnimating(true)
          setSwipeOffsetX(0)
        }, 120)
      }
    }

    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [animateToIndex, applyAnchorZoom, current?.kind, items.length, measureStageAndContent])

  // Image zoomed pointer pan
  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (current?.kind !== 'image' || zoomRef.current <= 1.01 || e.button !== 0) return
      e.currentTarget.setPointerCapture(e.pointerId)
      setDragging(true)
      dragOriginRef.current = {
        x: e.clientX,
        y: e.clientY,
        panX: panRef.current.x,
        panY: panRef.current.y,
        moved: false
      }
    },
    [current?.kind]
  )

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      pokePointerActivity()
      const origin = dragOriginRef.current
      if (!origin) return
      const dx = e.clientX - origin.x
      const dy = e.clientY - origin.y
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        origin.moved = true
      }
      const { viewport, content } = measureStageAndContent()
      setPan(
        clampPanOffset(
          { x: origin.panX + dx, y: origin.panY + dy },
          zoomRef.current,
          viewport,
          content
        )
      )
    },
    [measureStageAndContent, pokePointerActivity]
  )

  const handleStagePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
      const wasMoved = dragOriginRef.current.moved
      dragOriginRef.current = null
      setDragging(false)
      if (wasMoved) {
        // Suppress trailing click event after drag pan
        if (singleClickTimerRef.current !== null) {
          window.clearTimeout(singleClickTimerRef.current)
          singleClickTimerRef.current = null
        }
      }
    }
  }, [])

  // Single-click chrome toggle vs double-click anchor zoom
  const handleImageClick = useCallback((e: React.MouseEvent<HTMLImageElement>) => {
    e.stopPropagation()
    if (draggingRef.current) return
    if (singleClickTimerRef.current !== null) {
      window.clearTimeout(singleClickTimerRef.current)
      singleClickTimerRef.current = null
    }
    singleClickTimerRef.current = window.setTimeout(() => {
      singleClickTimerRef.current = null
      setChromeHidden((prev) => !prev)
    }, 200)
  }, [])

  const handleImageDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLImageElement>) => {
      e.stopPropagation()
      if (singleClickTimerRef.current !== null) {
        window.clearTimeout(singleClickTimerRef.current)
        singleClickTimerRef.current = null
      }
      if (zoomRef.current > 1.05) {
        resetZoom()
      } else {
        applyAnchorZoom(MEDIA_DOUBLE_CLICK_ZOOM, e.clientX, e.clientY)
      }
    },
    [applyAnchorZoom, resetZoom]
  )

  const handleStageBackgroundClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    setChromeHidden((prev) => !prev)
  }, [])

  // Filmstrip wheel + click-and-drag live scrubbing
  const handleFilmstripWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = filmstripRef.current
    if (!el) return
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY
    }
  }, [])

  const scrubFilmstripAtClientX = useCallback(
    (clientX: number) => {
      const bounds = thumbRefs.current.map((el) => {
        if (!el) return { left: Number.POSITIVE_INFINITY, right: Number.POSITIVE_INFINITY }
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right }
      })
      const targetIdx = resolveFilmstripScrubIndex(clientX, bounds)
      if (targetIdx >= 0 && targetIdx !== indexRef.current) {
        selectIndexImmediate(targetIdx)
      }
    },
    [selectIndexImmediate]
  )

  const handleFilmstripPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    // Defer setPointerCapture until actual horizontal drag (>= 4px) so normal clicks
    // are NOT retargeted away from child thumbnail <button> elements.
    suppressThumbClickRef.current = false
    filmstripScrubRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      moved: false,
      captured: false
    }
  }, [])

  const handleFilmstripPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const scrub = filmstripScrubRef.current
      if (!scrub?.active) return
      if ((e.buttons & 1) === 0) {
        filmstripScrubRef.current = null
        setScrubbingFilmstrip(false)
        return
      }
      if (!scrub.moved && Math.abs(e.clientX - scrub.startX) >= 4) {
        scrub.moved = true
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
          scrub.captured = true
        } catch {
          /* ignore */
        }
        setScrubbingFilmstrip(true)
      }
      if (scrub.moved) {
        scrubFilmstripAtClientX(e.clientX)
      }
    },
    [scrubFilmstripAtClientX]
  )

  const handleFilmstripPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const scrub = filmstripScrubRef.current
    if (!scrub) return
    if (scrub.captured) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
    }
    suppressThumbClickRef.current = scrub.moved
    filmstripScrubRef.current = null
    setScrubbingFilmstrip(false)
  }, [])

  const handleDownload = useCallback(async () => {
    if (!current || !activeSrc) return
    try {
      const res = await fetch(activeSrc)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = current.name || 'media'
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      if (current.path) void window.agentswitch.sys.openPath(current.path).catch(() => {})
    }
  }, [activeSrc, current])

  const handleReveal = useCallback(() => {
    if (current?.path) void window.agentswitch.sys.showInFolder(current.path)
  }, [current?.path])

  if (!current) return null

  const metaParts: string[] = []
  if (dimensions) metaParts.push(`${dimensions.w} × ${dimensions.h}`)
  if (typeof current.bytes === 'number' && current.bytes > 0) metaParts.push(fmtBytes(current.bytes))
  const metaLine = metaParts.join(' · ')

  const showArrows = items.length > 1 && !chromeHidden && !arrowsIdle
  const stageMaxSizeClass = chromeHidden
    ? 'max-h-[100vh] max-w-[100vw]'
    : 'max-h-[calc(100vh-148px)] max-w-[calc(100vw-112px)]'
  const leftSlotItem = slideOverride?.direction === 'prev' ? slideOverride.item : prevItem
  const rightSlotItem = slideOverride?.direction === 'next' ? slideOverride.item : nextItem

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      tabIndex={-1}
      onKeyDown={cycleDialogFocus}
      className={`fixed inset-0 ${overlayLayer.modalForeground} overflow-hidden text-white outline-none select-none transition-colors duration-200 ${
        chromeHidden ? 'bg-black' : 'bg-[#0B0C0E]'
      }`}
    >
      {/* Main Full-Bleed Stage */}
      <div
        ref={stageRef}
        className="relative flex h-full w-full items-center justify-center overflow-hidden"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onClick={handleStageBackgroundClick}
      >
        {/* Paged Track with 24px pure-black inter-page gap across arrow/key/click/swipe paging */}
        <div
          className="relative flex h-full w-full items-center justify-center"
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && e.propertyName === 'transform' && slideTransitionRef.current) {
              commitSlideTransition()
            }
          }}
          style={{
            transform: `translate3d(${swipeOffsetX}px, 0, 0)`,
            willChange: 'transform',
            transition: swipeAnimating ? `transform ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}` : 'none'
          }}
        >
          {/* Previous neighbor slot (kept mounted offscreen for zero-flash slide transitions) */}
          {leftSlotItem && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
              style={{ transform: `translate3d(calc(-100% - ${MEDIA_PAGE_GAP_PX}px), 0, 0)` }}
            >
              {leftSlotItem.kind === 'image' ? (
                <img
                  key={leftSlotItem.id}
                  src={leftSlotItem.src}
                  alt=""
                  draggable={false}
                  className={`${stageMaxSizeClass} object-contain`}
                />
              ) : (
                <video
                  key={leftSlotItem.id}
                  src={leftSlotItem.src}
                  preload="metadata"
                  muted
                  playsInline
                  className={`${stageMaxSizeClass} rounded-md border border-white/10 bg-black object-contain`}
                />
              )}
            </div>
          )}

          {/* Active Media Slide */}
          {current.kind === 'video' ? (
            <video
              key={current.id}
              ref={videoRef}
              src={activeSrc}
              controls
              playsInline
              preload="metadata"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setDimensions({ w: v.videoWidth, h: v.videoHeight })
                }
              }}
              onClick={(e) => e.stopPropagation()}
              className={`${stageMaxSizeClass} rounded-md border border-white/10 bg-black outline-none`}
            />
          ) : activeSrc ? (
            <img
              key={`${current.id}:${candidateIdx}`}
              ref={imgRef}
              src={activeSrc}
              alt={current.name}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDimensions({ w: img.naturalWidth, h: img.naturalHeight })
                }
              }}
              onError={() => {
                if (candidateIdx + 1 < candidates.length) {
                  setCandidateIdx((c) => c + 1)
                }
              }}
              onClick={handleImageClick}
              onDoubleClick={handleImageDoubleClick}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transformOrigin: 'center center',
                transition: dragging ? 'none' : 'transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)'
              }}
              className={`${stageMaxSizeClass} object-contain ${
                zoom > 1.01 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
              }`}
            />
          ) : (
            <div className="rounded-lg border border-white/10 bg-[#1A1C20] px-4 py-3 text-[13px] text-white/65">
              无法加载该媒体文件
            </div>
          )}

          {/* Next neighbor slot (kept mounted offscreen for zero-flash slide transitions) */}
          {rightSlotItem && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
              style={{ transform: `translate3d(calc(100% + ${MEDIA_PAGE_GAP_PX}px), 0, 0)` }}
            >
              {rightSlotItem.kind === 'image' ? (
                <img
                  key={rightSlotItem.id}
                  src={rightSlotItem.src}
                  alt=""
                  draggable={false}
                  className={`${stageMaxSizeClass} object-contain`}
                />
              ) : (
                <video
                  key={rightSlotItem.id}
                  src={rightSlotItem.src}
                  preload="metadata"
                  muted
                  playsInline
                  className={`${stageMaxSizeClass} rounded-md border border-white/10 bg-black object-contain`}
                />
              )}
            </div>
          )}
        </div>

        {/* Side Navigation Arrows: auto-fade on idle > 2.2s, opaque solid surface */}
        {items.length > 1 && (
          <>
            <button
              type="button"
              onMouseEnter={() => {
                hoveringChromeRef.current = true
                setArrowsIdle(false)
              }}
              onMouseLeave={() => {
                hoveringChromeRef.current = false
                pokePointerActivity()
              }}
              onClick={(e) => {
                e.stopPropagation()
                goPrev()
              }}
              aria-label="上一张"
              title="上一张 (←)"
              className={`absolute left-4 z-10 flex size-10 items-center justify-center rounded-full border border-white/12 bg-[#1A1C20] text-white/85 transition-opacity duration-200 hover:border-white/25 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-white ${
                showArrows ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`}
            >
              <IconChevronLeft size={18} />
            </button>
            <button
              type="button"
              onMouseEnter={() => {
                hoveringChromeRef.current = true
                setArrowsIdle(false)
              }}
              onMouseLeave={() => {
                hoveringChromeRef.current = false
                pokePointerActivity()
              }}
              onClick={(e) => {
                e.stopPropagation()
                goNext()
              }}
              aria-label="下一张"
              title="下一张 (→)"
              className={`absolute right-4 z-10 flex size-10 items-center justify-center rounded-full border border-white/12 bg-[#1A1C20] text-white/85 transition-opacity duration-200 hover:border-white/25 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-white ${
                showArrows ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`}
            >
              <IconChevronRight size={18} />
            </button>
          </>
        )}
      </div>

      {/* Top Toolbar: opaque solid surface, 1px border, macOS traffic light safe area */}
      <div
        onMouseEnter={() => {
          hoveringChromeRef.current = true
        }}
        onMouseLeave={() => {
          hoveringChromeRef.current = false
          pokePointerActivity()
        }}
        onClick={(e) => e.stopPropagation()}
        style={needsTrafficLightSafeArea ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}
        className={`absolute inset-x-0 top-0 z-20 flex h-12 items-center justify-between gap-3 border-b border-white/10 bg-[#141518] pr-4 transition-opacity duration-200 ${
          needsTrafficLightSafeArea ? '' : 'pl-4'
        } ${chromeHidden ? 'pointer-events-none opacity-0' : 'opacity-100'}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="shrink-0 rounded-md border border-white/10 bg-[#1B1D21] px-2 py-0.5 font-mono text-[12px] font-medium text-white/90 tabular-nums">
            {index + 1} / {items.length}
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-white/95" title={current.path ?? current.name}>
              {current.name}
            </div>
            {metaLine && (
              <div className="truncate text-[11px] text-white/50 tabular-nums">{metaLine}</div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {current.kind === 'image' && (
            <div className="mr-1 flex items-center gap-1">
              <button
                type="button"
                className={iconOnlyBtn}
                onClick={() => adjustZoom(-ZOOM_STEP)}
                disabled={zoom <= MEDIA_MIN_ZOOM}
                title="缩小 (-)"
                aria-label="缩小"
              >
                <IconMinus size={13} />
              </button>
              <button
                type="button"
                className="inline-flex h-7 min-w-[52px] items-center justify-center rounded-md border border-white/10 bg-[#1B1D21] px-2 font-mono text-[11.5px] text-white/85 tabular-nums transition-colors hover:border-white/20 hover:bg-[#25282E] hover:text-white"
                onClick={resetZoom}
                title="重置缩放 (0)"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className={iconOnlyBtn}
                onClick={() => adjustZoom(ZOOM_STEP)}
                disabled={zoom >= MEDIA_MAX_ZOOM}
                title="放大 (+)"
                aria-label="放大"
              >
                <IconPlus size={13} />
              </button>
            </div>
          )}

          <button type="button" className={toolbarBtn} onClick={() => void handleCopy()} title="复制 (⌘C)">
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>

          {current.path && (
            <button type="button" className={toolbarBtn} onClick={handleReveal} title={t('common.showInFinder')}>
              <IconFolder size={13} />
              <span>{t('common.showInFinder')}</span>
            </button>
          )}

          <button type="button" className={toolbarBtn} onClick={() => void handleDownload()} title="下载">
            <IconDownload size={13} />
            <span>下载</span>
          </button>

          <button
            type="button"
            className={`${iconOnlyBtn} ml-1`}
            onClick={onClose}
            title={`${t('common.close')} (Esc)`}
            aria-label={t('common.close')}
          >
            <IconX size={14} />
          </button>
        </div>
      </div>

      {/* Bottom Photos-Style Filmstrip Scrubber: solid dark surface, compact unselected, popped-out active */}
      {items.length > 1 && (
        <div
          onMouseEnter={() => {
            hoveringChromeRef.current = true
          }}
          onMouseLeave={() => {
            hoveringChromeRef.current = false
            pokePointerActivity()
          }}
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-x-0 bottom-0 z-20 border-t border-white/10 bg-[#141518] px-4 py-2 transition-opacity duration-200 ${
            chromeHidden ? 'pointer-events-none opacity-0' : 'opacity-100'
          }`}
        >
          <div
            ref={filmstripRef}
            onWheel={handleFilmstripWheel}
            onPointerDown={handleFilmstripPointerDown}
            onPointerMove={handleFilmstripPointerMove}
            onPointerUp={handleFilmstripPointerUp}
            onPointerCancel={handleFilmstripPointerUp}
            className={`relative mx-auto flex max-w-full items-center gap-[3px] overflow-x-auto scroll-auto px-3 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
              scrubbingFilmstrip ? 'cursor-ew-resize' : 'cursor-pointer'
            }`}
          >
            {items.map((item, i) => {
              const active = i === index
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    thumbRefs.current[i] = el
                  }}
                  type="button"
                  onClick={() => {
                    if (suppressThumbClickRef.current) {
                      suppressThumbClickRef.current = false
                      return
                    }
                    selectIndex(i)
                  }}
                  title={item.name}
                  aria-label={`${i + 1} / ${items.length}: ${item.name}`}
                  aria-current={active ? 'true' : undefined}
                  className={`relative shrink-0 overflow-hidden rounded-[5px] bg-[#0B0C0E] transition-[width,height,margin,opacity,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-white ${
                    active
                      ? 'mx-[10px] h-[50px] w-[58px] border-2 border-white opacity-100'
                      : 'h-[46px] w-[34px] border border-white/12 opacity-70 hover:border-white/30 hover:opacity-95'
                  }`}
                >
                  {item.kind === 'video' ? (
                    <>
                      <video
                        src={item.src}
                        preload="metadata"
                        muted
                        playsInline
                        className="pointer-events-none h-full w-full object-cover"
                      />
                      <span className="pointer-events-none absolute right-0.5 bottom-0.5 flex size-3.5 items-center justify-center rounded-full border border-white/20 bg-[#0B0C0E]/90 text-white">
                        <IconPlay size={7} />
                      </span>
                    </>
                  ) : (
                    <img
                      src={item.src}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="pointer-events-none h-full w-full object-cover"
                    />
                  )}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>,
    document.body
  )
}
