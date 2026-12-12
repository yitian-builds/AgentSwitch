import type { Attachment, Message } from '@shared/chat'
import { outputRefsForMessage, resolveOutputFileCandidates } from '@shared/fileResolve'
import { baseName, fileUrl, isImagePath, isVideoPath, localPath, upgradeFileUrl } from './fileUrl'
import { attachmentImages, attachmentPaths } from '../components/FilePreview'

export type MediaKind = 'image' | 'video'

export type MediaGalleryItem = {
  id: string
  kind: MediaKind
  name: string
  /** Primary display URL (`agentswitch-file://`, `data:`, `https://`, etc.) */
  src: string
  /** Fallback display URLs if primary fails (e.g. moved file -> thumbnail) */
  fallbackSrcs?: string[]
  /** Absolute local filesystem path when available (used for Finder reveal / open / copy) */
  path?: string | null
  /** MIME type when known */
  mimeType?: string | null
  /** File size in bytes when known */
  bytes?: number | null
}

export type MediaTarget = {
  id?: string | null
  src?: string | null
  path?: string | null
  name?: string | null
  kind?: MediaKind
  mimeType?: string | null
}

export function isAttachmentVideo(a: Attachment): boolean {
  if (a.mimeType && a.mimeType.toLowerCase().startsWith('video/')) return true
  return isVideoPath(a.path || a.fallbackPath || a.relativePath || a.name)
}

export function isAttachmentImage(a: Attachment): boolean {
  if (a.isImage) return true
  if (a.mimeType && a.mimeType.toLowerCase().startsWith('image/')) return true
  return isImagePath(a.path || a.fallbackPath || a.relativePath || a.name)
}

export function isAttachmentMedia(a: Attachment): boolean {
  return isAttachmentImage(a) || isAttachmentVideo(a)
}

function normalizeDedupKey(path: string | null | undefined, src: string): string {
  if (path) return `path:${path}`
  return `src:${src}`
}

const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
const MD_LINK_RE = /(?<!!)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

/**
 * Collects all images and videos in the current thread in chronological order, deduplicated by
 * canonical local path or URL. Covers user attachments, Markdown inline images/video links, and
 * assistant output files.
 */
export function collectThreadMedia(
  messages: readonly Message[],
  opts: {
    baseDir: string | null
    home: string | null
    projectDir?: string | null
    sourceProjectDir?: string | null
  }
): MediaGalleryItem[] {
  const items: MediaGalleryItem[] = []
  const seen = new Set<string>()

  const push = (item: Omit<MediaGalleryItem, 'id'>) => {
    const key = normalizeDedupKey(item.path, item.src)
    if (seen.has(key)) return
    seen.add(key)
    items.push({ ...item, id: key })
  }

  for (const msg of messages) {
    // 1. User attachments
    if (msg.role === 'user' && msg.attachments?.length) {
      for (const a of msg.attachments) {
        if (isAttachmentVideo(a)) {
          const paths = attachmentPaths(a, opts.projectDir)
          const primaryPath = paths[0] ?? a.path ?? a.fallbackPath ?? null
          if (!primaryPath) continue
          push({
            kind: 'video',
            name: a.name || baseName(primaryPath),
            src: fileUrl(primaryPath),
            fallbackSrcs: paths.slice(1).map(fileUrl),
            path: primaryPath,
            mimeType: a.mimeType ?? null
          })
        } else if (isAttachmentImage(a)) {
          const candidates = attachmentImages(a, opts.projectDir)
          if (!candidates.length) continue
          const primary = candidates[0]
          push({
            kind: 'image',
            name: a.name || (primary.path ? baseName(primary.path) : 'image'),
            src: primary.src,
            fallbackSrcs: candidates.slice(1).map((c) => c.src),
            path: primary.path ?? null,
            mimeType: a.mimeType ?? null
          })
        }
      }
    }

    // 2. Inline Markdown images and video links in message text/content
    const text = msg.role === 'user' ? msg.text : msg.role === 'assistant' ? msg.content : ''
    if (text) {
      MD_IMAGE_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = MD_IMAGE_RE.exec(text)) !== null) {
        const alt = m[1]?.trim() || ''
        const rawSrc = m[2]?.trim() || ''
        if (!rawSrc) continue
        const upgraded = upgradeFileUrl(rawSrc)
        const abs = upgraded ? null : localPath(rawSrc, opts.baseDir, opts.home)
        const kind: MediaKind = isVideoPath(abs ?? rawSrc) ? 'video' : 'image'
        const resolvedSrc = upgraded ?? (abs ? fileUrl(abs) : rawSrc)
        push({
          kind,
          name: alt || baseName(abs ?? rawSrc),
          src: resolvedSrc,
          path: abs
        })
      }

      MD_LINK_RE.lastIndex = 0
      while ((m = MD_LINK_RE.exec(text)) !== null) {
        const label = m[1]?.trim() || ''
        const rawHref = m[2]?.trim() || ''
        if (!rawHref) continue
        const abs = localPath(rawHref, opts.baseDir, opts.home)
        if (!abs) continue
        if (isVideoPath(abs)) {
          push({
            kind: 'video',
            name: label || baseName(abs),
            src: fileUrl(abs),
            path: abs
          })
        } else if (isImagePath(abs)) {
          push({
            kind: 'image',
            name: label || baseName(abs),
            src: fileUrl(abs),
            path: abs
          })
        }
      }
    }

    // 3. Assistant output files (images & videos)
    if (msg.role === 'assistant') {
      const outputs = outputRefsForMessage(msg, opts.projectDir ?? null, opts.sourceProjectDir)
      for (const f of outputs) {
        if (f.inlineOnly) continue
        const candidates = resolveOutputFileCandidates(f, opts.projectDir ?? null)
        const primaryPath = candidates[0] ?? f.path ?? f.sourcePath ?? null
        if (!primaryPath) continue
        if (isVideoPath(primaryPath) || isVideoPath(f.name)) {
          push({
            kind: 'video',
            name: f.name || baseName(primaryPath),
            src: fileUrl(primaryPath),
            fallbackSrcs: candidates.slice(1).map(fileUrl),
            path: primaryPath
          })
        } else if (isImagePath(primaryPath) || isImagePath(f.name)) {
          push({
            kind: 'image',
            name: f.name || baseName(primaryPath),
            src: fileUrl(primaryPath),
            fallbackSrcs: candidates.slice(1).map(fileUrl),
            path: primaryPath
          })
        }
      }
    }
  }

  return items
}

export function findMediaIndex(items: readonly MediaGalleryItem[], target: MediaTarget): number {
  if (!items.length) return -1
  if (target.id) {
    const idx = items.findIndex((item) => item.id === target.id)
    if (idx >= 0) return idx
  }
  if (target.path) {
    const idx = items.findIndex((item) => item.path === target.path)
    if (idx >= 0) return idx
  }
  if (target.src) {
    const idx = items.findIndex(
      (item) => item.src === target.src || (item.fallbackSrcs?.includes(target.src!) ?? false)
    )
    if (idx >= 0) return idx
  }
  return -1
}

export const MEDIA_MIN_ZOOM = 1
export const MEDIA_MAX_ZOOM = 5
export const MEDIA_DOUBLE_CLICK_ZOOM = 2.5
export const MEDIA_PAGE_GAP_PX = 24

export function clampMediaZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MEDIA_MIN_ZOOM
  const clamped = Math.min(MEDIA_MAX_ZOOM, Math.max(MEDIA_MIN_ZOOM, zoom))
  return Math.round(clamped * 1000) / 1000
}

export function clampPanOffset(
  pan: { x: number; y: number },
  scale: number,
  viewport: { width: number; height: number },
  content: { width: number; height: number }
): { x: number; y: number } {
  if (scale <= 1.005 || viewport.width <= 0 || viewport.height <= 0 || content.width <= 0 || content.height <= 0) {
    return { x: 0, y: 0 }
  }
  const maxX = Math.max(0, (content.width * scale - viewport.width) / 2)
  const maxY = Math.max(0, (content.height * scale - viewport.height) / 2)
  return {
    x: Math.min(maxX, Math.max(-maxX, pan.x)),
    y: Math.min(maxY, Math.max(-maxY, pan.y))
  }
}

/**
 * Computes the next zoom and pan so the point at `anchorOffsetFromCenter` (relative to the stage center)
 * remains visually fixed under the pointer. Assumes CSS `transform: translate3d(pan.x, pan.y, 0) scale(zoom)`
 * with `transform-origin: center center`.
 */
export function computeAnchorZoom(params: {
  currentZoom: number
  nextZoom: number
  currentPan: { x: number; y: number }
  anchorOffsetFromCenter: { x: number; y: number }
  viewport: { width: number; height: number }
  content: { width: number; height: number }
}): { zoom: number; pan: { x: number; y: number } } {
  const safeCurrent = Math.max(MEDIA_MIN_ZOOM, params.currentZoom || MEDIA_MIN_ZOOM)
  const zoom = clampMediaZoom(params.nextZoom)
  if (zoom <= 1.005) {
    return { zoom: MEDIA_MIN_ZOOM, pan: { x: 0, y: 0 } }
  }
  const ratio = zoom / safeCurrent
  const rawPan = {
    x: params.anchorOffsetFromCenter.x - (params.anchorOffsetFromCenter.x - params.currentPan.x) * ratio,
    y: params.anchorOffsetFromCenter.y - (params.anchorOffsetFromCenter.y - params.currentPan.y) * ratio
  }
  return {
    zoom,
    pan: clampPanOffset(rawPan, zoom, params.viewport, params.content)
  }
}

export function computeFilmstripCenterScrollLeft(
  thumbOffsetLeft: number,
  thumbWidth: number,
  containerClientWidth: number,
  containerScrollWidth: number
): number {
  if (containerClientWidth <= 0 || containerScrollWidth <= 0) return 0
  const maxScroll = Math.max(0, containerScrollWidth - containerClientWidth)
  const raw = thumbOffsetLeft - (containerClientWidth - thumbWidth) / 2
  return Math.min(maxScroll, Math.max(0, raw))
}

export function resolveFilmstripScrubIndex(
  pointerX: number,
  thumbBounds: ReadonlyArray<{ left: number; right: number }>
): number {
  if (!thumbBounds.length) return -1
  let bestIndex = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let i = 0; i < thumbBounds.length; i += 1) {
    const { left, right } = thumbBounds[i]
    if (pointerX >= left && pointerX <= right) return i
    const center = (left + right) / 2
    const dist = Math.abs(pointerX - center)
    if (dist < bestDistance) {
      bestDistance = dist
      bestIndex = i
    }
  }
  return bestIndex
}

export function applyRubberBandOffset(offset: number, maxRange: number): number {
  if (maxRange <= 0) return 0
  const sign = offset < 0 ? -1 : 1
  const abs = Math.abs(offset)
  const damped = (abs * maxRange * 0.55) / (abs + maxRange * 0.55)
  return sign * damped
}
