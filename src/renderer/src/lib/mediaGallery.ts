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
