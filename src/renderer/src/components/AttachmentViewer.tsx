import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AttachmentText } from '@shared/types'
import type { Attachment } from '../state/chat'
import { useEscape } from '../lib/escStack'
import { fileUrl } from '../lib/fileUrl'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'
import { isAttachmentImage, isAttachmentMedia, isAttachmentVideo, type MediaGalleryItem } from '../lib/mediaGallery'
import { MODAL_SIZE_CLASSES, modalSurface, overlayLayer } from '../lib/ui'
import { attachmentImages, attachmentPaths, MissingFile } from './FilePreview'
import { MediaGalleryModal } from './MediaGalleryModal'
import { t } from '../state/i18n'
import { IconExternal, IconFile, IconFolder, IconX } from './icons'

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
const lightBtn = 'flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] text-ink-2 hover:bg-black/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent'

/**
 * A user attachment opened from its bubble: images as a lightbox (the original file, or the
 * stored thumbnail when it was moved or cleaned up), other files as a read-only text preview
 * (64 KB) or, for binaries, open-with-app / show-in-Finder. Esc or a click on the scrim closes.
 */
type ViewProps = {
  a: Attachment
  onClose: () => void
  projectDir?: string | null
  onRebindProject?: () => void
  revision?: number
}

export function AttachmentViewer(props: ViewProps) {
  if (isAttachmentMedia(props.a)) {
    const isVideo = isAttachmentVideo(props.a)
    let item: MediaGalleryItem | null = null
    if (isVideo) {
      const paths = attachmentPaths(props.a, props.projectDir)
      const primaryPath = paths[0] ?? props.a.path ?? props.a.fallbackPath ?? null
      if (primaryPath) {
        item = {
          id: `path:${primaryPath}`,
          kind: 'video',
          name: props.a.name,
          src: fileUrl(primaryPath),
          fallbackSrcs: paths.slice(1).map(fileUrl),
          path: primaryPath,
          mimeType: props.a.mimeType ?? null
        }
      }
    } else if (isAttachmentImage(props.a)) {
      const candidates = attachmentImages(props.a, props.projectDir)
      const primary = candidates[0]
      if (primary) {
        item = {
          id: primary.path ? `path:${primary.path}` : `src:${primary.src}`,
          kind: 'image',
          name: props.a.name,
          src: primary.src,
          fallbackSrcs: candidates.slice(1).map((c) => c.src),
          path: primary.path ?? null,
          mimeType: props.a.mimeType ?? null
        }
      }
    }
    if (item) {
      return <MediaGalleryModal items={[item]} initialIndex={0} onClose={props.onClose} />
    }
  }
  return <TextViewerPortal {...props} />
}

function TextViewerPortal(props: ViewProps) {
  useEscape(props.onClose)
  return createPortal(<TextView {...props} />, document.body)
}

const open = (path: string) => void window.agentswitch.sys.openPath(path).catch(() => {})
const reveal = (path: string) => void window.agentswitch.sys.showInFolder(path)

function TextView({ a, projectDir, onClose, onRebindProject, revision = 0 }: ViewProps) {
  const paths = attachmentPaths(a, projectDir)
  const key = JSON.stringify(paths)
  const [result, setResult] = useState<{ key: string; revision: number; file: { data: AttachmentText; path: string } | null }>()
  useEffect(() => {
    let live = true
    const read = async () => {
      for (const path of JSON.parse(key) as string[]) {
        if (!live) return
        try {
          const data = await window.agentswitch.attach.read(path)
          if (live) setResult({ key, revision, file: { data, path } })
          return
        } catch { /* Try the next candidate if the primary file cannot be read. */ }
      }
      if (live) setResult({ key, revision, file: null })
    }
    void read()
    return () => { live = false }
  }, [key, revision])
  const settled = result?.key === key && result.revision === revision ? result.file : undefined
  const failed = !paths.length || settled === null
  const data = settled?.data
  const path = settled?.path
  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, true)
  return (
    <div className={`scrim-in fixed inset-0 ${overlayLayer.modalForeground} flex items-center justify-center bg-(--scrim-soft)`} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={a.name}
        tabIndex={-1}
        onKeyDown={cycleDialogFocus}
        className={`sheet-in flex flex-col overflow-hidden outline-none ${MODAL_SIZE_CLASSES.lg} ${modalSurface}`}
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-hairline px-4 py-3">
          <IconFile size={16} className="shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium text-ink">{a.name}</span>
            <span className="block truncate font-mono text-[11px] text-ink-3" title={path ?? a.path ?? a.fallbackPath ?? a.name}>
              {a.relativePath ?? path ?? a.path ?? a.fallbackPath ?? ''}
              {data ? ` · ${fmtBytes(data.bytes)}` : ''}
            </span>
          </span>
          {path && (
            <>
              <button className={lightBtn} onClick={() => reveal(path)}>
                <IconFolder size={13} /> {t('common.showInFinder')}
              </button>
              <button className={lightBtn} onClick={() => open(path)}>
                <IconExternal size={13} /> {t('att.open')}
              </button>
            </>
          )}
          <button type="button" onClick={onClose} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-3 hover:bg-black/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent" title={t('common.close')} aria-label={t('common.close')}>
            <IconX size={14} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
          {failed ? (
            <div className="px-5 py-5">
              <MissingFile name={a.name} relativePath={a.relativePath} path={a.path ?? a.fallbackPath}
                skippedReason={a.skippedReason} onRebindProject={onRebindProject} />
            </div>
          ) : !data ? (
            <div className="px-5 py-10 text-center text-[13px] text-ink-3">{t('ext.loading')}</div>
          ) : data.binary ? (
            <div className="px-5 py-10 text-center text-[13px] text-ink-3">{t('att.binary')}</div>
          ) : (
            <>
              <pre className="px-4 py-3 font-mono text-[12px] leading-[18px] whitespace-pre-wrap text-ink-2 select-text">{data.text || t('ext.previewEmpty')}</pre>
              {data.truncated && <div className="px-4 pb-3 text-[11.5px] text-ink-3">{t('ext.previewTruncated', { size: fmtBytes(data.bytes) })}</div>}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
