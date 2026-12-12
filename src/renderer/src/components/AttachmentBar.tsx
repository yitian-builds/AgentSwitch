import type { Attachment } from '@shared/chat'
import { resolveFileTypeMeta } from '../lib/fileTypeMeta'
import { fileUrl } from '../lib/fileUrl'
import { isAttachmentVideo } from '../lib/mediaGallery'
import { t } from '../state/i18n'
import { attachmentImages, attachmentPaths, MissingFile, useImageCandidate, type PathExistence } from './FilePreview'
import { FileTypeIcon } from './FileTypeIcon'
import { IconX, IconFolder, IconPlay } from './icons'

export function attachmentTitle(a: Attachment): string {
  return (a.source === 'workspace-file' ? a.relativePath : a.path) || a.fallbackPath || a.path || a.name
}

export function AttachmentIcon({
  a,
  projectDir,
  revision,
  compact = false
}: {
  a: Attachment
  projectDir?: string | null
  revision?: number
  compact?: boolean
}) {
  const isVideo = isAttachmentVideo(a)
  const videoPath = isVideo ? (attachmentPaths(a, projectDir)[0] ?? a.path ?? a.fallbackPath ?? null) : null
  const { candidate, imageKey, fail } = useImageCandidate(a.isImage ? attachmentImages(a, projectDir) : [], revision)
  if (candidate) {
    return (
      <img
        key={imageKey}
        src={candidate.src}
        alt=""
        decoding="async"
        onError={fail}
        className={compact ? 'size-[18px] shrink-0 rounded-[4px] object-cover' : 'size-7 shrink-0 rounded-md object-cover'}
      />
    )
  }
  if (videoPath) {
    return (
      <span className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden bg-[#111214] ${compact ? 'size-[18px] rounded-[4px]' : 'size-7 rounded-md'}`}>
        <video src={fileUrl(videoPath)} preload="metadata" muted playsInline className="pointer-events-none h-full w-full object-cover" />
        <span className="pointer-events-none absolute flex size-3 items-center justify-center rounded-full bg-[#111214]/85 text-white">
          <IconPlay size={7} />
        </span>
      </span>
    )
  }
  if (a.isDirectory) {
    return <div className={`flex shrink-0 items-center justify-center bg-transparent ${compact ? "size-[18px]" : "size-7"}`}><IconFolder size={compact ? 14 : 16} className="text-ink-2" /></div>
  }
  const meta = resolveFileTypeMeta(a.name, a.mimeType)
  return <FileTypeIcon meta={meta} size={compact ? 14 : 16} />
}

function AttachmentPreviewCard({
  a,
  projectDir,
  revision,
  onOpen,
  onRemove
}: {
  a: Attachment
  projectDir?: string | null
  revision?: number
  onOpen: (a: Attachment) => void
  onRemove?: (a: Attachment) => void
}) {
  const title = attachmentTitle(a)
  const meta = resolveFileTypeMeta(a.name, a.mimeType)
  const isVideo = isAttachmentVideo(a)
  const videoPath = isVideo ? (attachmentPaths(a, projectDir)[0] ?? a.path ?? a.fallbackPath ?? null) : null
  const { candidate, imageKey, fail } = useImageCandidate(a.isImage ? attachmentImages(a, projectDir) : [], revision)
  if (a.isDirectory) {
    return (
      <div title={title} className="group relative flex h-[34px] max-w-[200px] shrink-0 items-center gap-1.5 overflow-hidden rounded-md border border-hairline bg-surface pl-2 pr-2.5 shadow-sm transition-colors hover:border-black/20 dark:bg-surface-2 dark:hover:border-white/20">
        <IconFolder size={15} className="shrink-0 text-ink-2" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{a.name}</span>
        {onRemove && (
          <button
            type="button"
            title={t("common.remove")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => { e.stopPropagation(); onRemove(a) }}
            className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-3 opacity-0 transition-[opacity,background-color,color] hover:bg-black/5 hover:text-ink group-hover:opacity-100 dark:hover:bg-white/10"
          >
            <IconX size={12} />
          </button>
        )}
      </div>
    )
  }
  const tooltip = [title, meta.label ? `${meta.label} · ${t('att.clickPreview')}` : t('att.clickPreview')].filter(Boolean).join('\n')

  return (
    <div
      title={tooltip}
      className="group relative flex h-[90px] w-[118px] shrink-0 flex-col overflow-hidden rounded-xl border border-editor-hairline bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition-colors hover:border-black/[0.16] dark:bg-surface-2 dark:shadow-[0_1px_2px_rgba(0,0,0,0.22)] dark:hover:border-white/[0.2]"
    >
      <button type="button" onClick={() => onOpen(a)} className="flex h-full w-full flex-col text-left">
        <div
          className={`relative flex min-h-0 flex-1 w-full items-center justify-center overflow-hidden ${
            candidate || videoPath ? 'bg-[#111214]' : 'bg-gradient-to-b from-black/[0.025] to-black/[0.06] dark:from-white/[0.03] dark:to-white/[0.07]'
          }`}
        >
          {candidate ? (
            <img key={imageKey} src={candidate.src} alt="" decoding="async" onError={fail} className="h-full w-full object-cover" />
          ) : videoPath ? (
            <>
              <video src={fileUrl(videoPath)} preload="metadata" muted playsInline className="pointer-events-none h-full w-full object-cover" />
              <span className="pointer-events-none absolute flex size-6 items-center justify-center rounded-full border border-white/20 bg-[#111214]/90 text-white">
                <IconPlay size={11} />
              </span>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center gap-1 select-none">
              <FileTypeIcon meta={meta} size={20} className="opacity-85" />
              {meta.label && <span className="font-mono text-[10px] leading-none font-semibold tracking-wider text-ink-3 uppercase">{meta.label}</span>}
            </div>
          )}
        </div>
        <div className="flex h-[26px] w-full shrink-0 items-center gap-1.5 border-t border-hairline bg-surface px-2">
          <FileTypeIcon meta={meta} size={13} />
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-none font-medium text-ink">{a.name}</span>
        </div>
      </button>
      {onRemove && (
        <button
          type="button"
          title={t('common.remove')}
          aria-label={t('common.remove')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            onRemove(a)
          }}
          className="absolute top-1.5 right-1.5 z-10 grid size-[18px] place-items-center rounded-full bg-[rgba(15,15,18,0.62)] text-white opacity-75 ring-1 ring-white/20 transition-[opacity,background-color] group-hover:opacity-100 hover:bg-[rgba(15,15,18,0.85)]"
        >
          <IconX size={10} strokeWidth={2.4} />
        </button>
      )}
    </div>
  )
}

export function AttachmentBar({
  items,
  projectDir,
  revision,
  fileExists,
  alignEnd,
  variant = 'chips',
  onOpen,
  onRemove,
  onRebindProject
}: {
  items: readonly Attachment[]
  projectDir?: string | null
  revision?: number
  fileExists?: PathExistence
  alignEnd?: boolean
  variant?: 'cards' | 'chips'
  onOpen: (a: Attachment) => void
  onRemove?: (a: Attachment) => void
  onRebindProject?: () => void
}) {
  if (!items.length) return null

  if (variant === 'cards') {
    return (
      <div className="flex flex-nowrap gap-2 overflow-x-auto overflow-y-hidden pb-0.5">
        {items.map((a) => (
          <AttachmentPreviewCard key={a.id} a={a} projectDir={projectDir} revision={revision} onOpen={onOpen} onRemove={onRemove} />
        ))}
      </div>
    )
  }

  return (
    <div className={`flex flex-wrap gap-1.5 ${alignEnd ? 'justify-end' : ''}`}>
      {items.map((a) => {
        const title = attachmentTitle(a)
        const paths = attachmentPaths(a, projectDir)
        const missing = (!paths.length || (fileExists && paths.every((path) => fileExists[path] === false))) && !a.thumb
        if (missing && !onRemove) {
          return (
            <MissingFile
              key={a.id}
              name={a.name}
              relativePath={a.relativePath}
              path={a.path ?? a.fallbackPath}
              skippedReason={a.skippedReason}
              onRebindProject={a.source === 'workspace-file' || a.relativePath ? onRebindProject : undefined}
            />
          )
        }
        return (
          <div
            key={a.id}
            title={title}
            className={`group inline-flex h-[26px] min-w-0 items-center gap-1 rounded-md border border-editor-hairline bg-black/[0.04] pl-1.5 text-xs text-ink transition-colors hover:border-black/[0.14] dark:bg-white/[0.06] dark:hover:border-white/[0.16] ${
              onRemove ? 'pr-1' : 'pr-2'
            }`}
          >
            <button
              type="button"
              title={title + '\n' + t('att.clickPreview')}
              onClick={() => onOpen(a)}
              className="flex h-full min-w-0 items-center gap-1.5 text-left"
            >
              <AttachmentIcon a={a} projectDir={projectDir} revision={revision} compact />
              <span className="max-w-[180px] truncate leading-none">{a.name}</span>
            </button>
            {onRemove && (
              <button
                type="button"
                title={t('common.remove')}
                aria-label={t('common.remove')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onRemove(a)}
                className="grid size-[18px] shrink-0 place-items-center rounded text-ink-2 opacity-45 transition-[opacity,background-color,color] group-hover:opacity-75 hover:!opacity-100 hover:bg-black/[0.07] hover:text-ink dark:hover:bg-white/[0.1]"
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
