import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { MediaGalleryItem } from '../lib/mediaGallery'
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

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const ZOOM_STEP = 0.25

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100))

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

export function MediaGalleryModal({ items, initialIndex, onClose }: Props) {
  const safeInitial = items.length > 0 ? Math.min(Math.max(0, initialIndex), items.length - 1) : 0
  const [index, setIndex] = useState(safeInitial)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null)
  const [copied, setCopied] = useState(false)
  const [candidateIdx, setCandidateIdx] = useState(0)

  const dialogRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const filmstripRef = useRef<HTMLDivElement>(null)
  const thumbRefs = useRef<Array<HTMLButtonElement | null>>([])
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)

  useEscape(onClose)
  useDialogFocus(dialogRef, true)

  const current = items[index] ?? items[0]
  const candidates = useMemo(
    () => (current ? [current.src, ...(current.fallbackSrcs ?? [])].filter(Boolean) : []),
    [current]
  )
  const activeSrc = candidates[candidateIdx] ?? ''

  // Pause previous video and reset zoom/pan/metadata whenever index changes.
  useEffect(() => {
    const vid = videoRef.current
    return () => {
      if (vid && !vid.paused) vid.pause()
    }
  }, [index])

  useEffect(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setDragging(false)
    setDimensions(null)
    setCopied(false)
    setCandidateIdx(0)
  }, [index, current?.id])

  // Smoothly center active filmstrip thumbnail.
  useEffect(() => {
    const el = thumbRefs.current[index]
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
    }
  }, [index])

  const goPrev = useCallback(() => {
    if (items.length <= 1) return
    if (videoRef.current && !videoRef.current.paused) videoRef.current.pause()
    setIndex((i) => (i > 0 ? i - 1 : items.length - 1))
  }, [items.length])

  const goNext = useCallback(() => {
    if (items.length <= 1) return
    if (videoRef.current && !videoRef.current.paused) videoRef.current.pause()
    setIndex((i) => (i < items.length - 1 ? i + 1 : 0))
  }, [items.length])

  const selectIndex = useCallback((next: number) => {
    if (next === index || next < 0 || next >= items.length) return
    if (videoRef.current && !videoRef.current.paused) videoRef.current.pause()
    setIndex(next)
  }, [index, items.length])

  const resetZoom = useCallback(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [])

  const adjustZoom = useCallback((delta: number) => {
    setZoom((prev) => {
      const next = clampZoom(prev + delta)
      if (next <= 1) setPan({ x: 0, y: 0 })
      return next
    })
  }, [])

  const toggleDoubleClickZoom = useCallback(() => {
    setZoom((prev) => {
      if (prev > 1.05) {
        setPan({ x: 0, y: 0 })
        return 1
      }
      return 2
    })
  }, [])

  // Keyboard shortcuts: Left/Right, Space (video play/pause), +/-/0 (zoom).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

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
  }, [adjustZoom, current?.kind, goNext, goPrev, resetZoom])

  const handleStageWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (current?.kind !== 'image') return
      e.preventDefault()
      const factor = e.deltaY < 0 ? 0.18 : -0.18
      adjustZoom(factor)
    },
    [adjustZoom, current?.kind]
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (current?.kind !== 'image' || zoom <= 1 || e.button !== 0) return
      e.currentTarget.setPointerCapture(e.pointerId)
      setDragging(true)
      dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
    },
    [current?.kind, pan.x, pan.y, zoom]
  )

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current
    if (!origin) return
    setPan({
      x: origin.panX + (e.clientX - origin.x),
      y: origin.panY + (e.clientY - origin.y)
    })
  }, [])

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
      dragOriginRef.current = null
      setDragging(false)
    }
  }, [])

  const handleFilmstripWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = filmstripRef.current
    if (!el) return
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY
    }
  }, [])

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

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      tabIndex={-1}
      onKeyDown={cycleDialogFocus}
      className={`fixed inset-0 ${overlayLayer.modalForeground} flex flex-col bg-[#111214] text-white outline-none select-none`}
    >
      {/* Top Toolbar: solid dark surface, 1px hairline border, NO backdrop-blur */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-[#15171A] px-4">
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
                disabled={zoom <= MIN_ZOOM}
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
                disabled={zoom >= MAX_ZOOM}
                title="放大 (+)"
                aria-label="放大"
              >
                <IconPlus size={13} />
              </button>
            </div>
          )}

          <button type="button" className={toolbarBtn} onClick={() => void handleCopy()} title="复制">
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

      {/* Main Stage */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#111214]"
        onWheel={handleStageWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        {items.length > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              goPrev()
            }}
            aria-label="上一张"
            title="上一张 (←)"
            className="absolute left-4 z-10 flex size-10 items-center justify-center rounded-full border border-white/12 bg-[#1A1C20] text-white/85 transition-colors hover:border-white/25 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-white"
          >
            <IconChevronLeft size={18} />
          </button>
        )}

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
            className="max-h-[calc(100vh-176px)] max-w-[calc(100vw-128px)] rounded-lg border border-white/10 bg-black outline-none"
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
            onDoubleClick={(e) => {
              e.stopPropagation()
              toggleDoubleClickZoom()
            }}
            onClick={(e) => e.stopPropagation()}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transition: dragging ? 'none' : 'transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1)'
            }}
            className={`max-h-[calc(100vh-176px)] max-w-[calc(100vw-128px)] rounded-lg object-contain ${
              zoom > 1 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
            }`}
          />
        ) : (
          <div className="rounded-lg border border-white/10 bg-[#1A1C20] px-4 py-3 text-[13px] text-white/65">
            无法加载该媒体文件
          </div>
        )}

        {items.length > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              goNext()
            }}
            aria-label="下一张"
            title="下一张 (→)"
            className="absolute right-4 z-10 flex size-10 items-center justify-center rounded-full border border-white/12 bg-[#1A1C20] text-white/85 transition-colors hover:border-white/25 hover:bg-[#25282E] hover:text-white focus-visible:outline-2 focus-visible:outline-white"
          >
            <IconChevronRight size={18} />
          </button>
        )}
      </div>

      {/* Bottom Filmstrip Scrubber: solid dark strip, horizontal scroll, centered active item */}
      {items.length > 1 && (
        <div className="shrink-0 border-t border-white/10 bg-[#15171A] px-4 py-2.5">
          <div
            ref={filmstripRef}
            onWheel={handleFilmstripWheel}
            className="mx-auto flex max-w-full items-center gap-2 overflow-x-auto px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                  onClick={() => selectIndex(i)}
                  title={item.name}
                  aria-label={`${i + 1} / ${items.length}: ${item.name}`}
                  aria-current={active ? 'true' : undefined}
                  className={`relative h-[52px] shrink-0 overflow-hidden rounded-md border bg-[#0E0F11] transition-[transform,border-color,width,opacity] duration-150 focus-visible:outline-2 focus-visible:outline-white ${
                    active
                      ? 'w-[76px] scale-[1.04] border-white opacity-100 ring-1 ring-white/80'
                      : 'w-[58px] border-white/12 opacity-65 hover:border-white/30 hover:opacity-95'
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
                      <span className="pointer-events-none absolute right-1 bottom-1 flex size-4 items-center justify-center rounded-full border border-white/20 bg-[#111214]/90 text-white">
                        <IconPlay size={8} />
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
