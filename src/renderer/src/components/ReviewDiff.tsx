import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { REVIEW_NOTE_LIMITS, diffNewLines, noteRangeLabel, parseUnifiedDiff, relocateNote, type DiffRow, type PrReviewThread, type ReviewNote } from '@shared/reviewNotes'
import { useEscape } from '../lib/escStack'
import { t } from '../state/i18n'
import { useAppActions } from '../state/AppContext'
import { addReviewNote, editReviewNote, removeReviewNote, useReviewNotes } from '../state/reviewNotes'
import { usePrReviews } from '../state/prReviews'
import { GitHubReviewThread } from './GitHubReviewThread'
import { IconEdit, IconPlus, IconX } from './icons'

/** Set by the Changes panel when diff line comments are available (git repo + a chat). */
export const ReviewNotesContext = createContext<{ threadId: string; prUrl: string | null } | null>(null)

const rowTone: Record<DiffRow['kind'], string> = {
  meta: 'text-ink-3',
  hunk: 'bg-info-soft text-info',
  add: 'bg-ok-soft text-ok dark:text-ink',
  del: 'bg-danger-soft text-danger dark:text-ink',
  ctx: 'text-ink-2',
  other: 'text-ink-3 italic'
}

const smallBtn = 'inline-flex h-7 shrink-0 items-center justify-center rounded-[7px] px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-45'
const iconBtn = 'grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-(--as-hover-bg) hover:text-ink focus-visible:outline-2 focus-visible:outline-accent'

type Range = { start: number; end: number; hunk: number; lines: ReadonlyMap<number, string> }

/**
 * A file's diff in the Changes panel with line comments: hover a line number and press `+`
 * (drag over more lines, or shift-click, for a range in the same hunk), write the comment,
 * ⌘↩ to save. Comments follow their lines when the file changes; ones whose code is gone are
 * listed under the diff as outdated.
 */
export function ReviewDiff({ diff, path, threadId }: { diff: string; path: string; threadId: string }) {
  const { toast } = useAppActions()
  const { notes: all } = useReviewNotes(threadId)
  const rows = useMemo(() => parseUnifiedDiff(diff), [diff])
  const lines = useMemo(() => diffNewLines(rows), [rows])
  const hunkOf = useMemo(() => {
    const map = new Map<number, number>()
    for (const row of rows) if (row.newLine !== undefined) map.set(row.newLine, row.hunk)
    return map
  }, [rows])
  const notes = useMemo(() => all.filter((n) => n.path === path && n.source === 'local'), [all, path])
  const review = useContext(ReviewNotesContext)
  const { data: prReviews } = usePrReviews(threadId, review?.prUrl ?? null)
  // GitHub threads under their line: line numbers are at the PR head, so match by content first.
  const remote = useMemo(() => {
    const placed = new Map<number, Array<{ thread: PrReviewThread; at: { startLine: number; endLine: number } }>>()
    for (const thread of prReviews?.threads ?? []) {
      if (thread.path !== path || thread.outdated || !thread.lineText.length) continue
      const at = relocateNote(thread, (n) => lines.get(n))
      if (at) placed.set(at.endLine, [...(placed.get(at.endLine) ?? []), { thread, at }])
    }
    return placed
  }, [prReviews, path, lines])
  const { placed, outdated, marked } = useMemo(() => {
    const placed = new Map<number, Array<ReviewNote & { at: { startLine: number; endLine: number } }>>()
    const outdated: ReviewNote[] = []
    const marked = new Set<number>()
    for (const note of notes) {
      const at = relocateNote(note, (n) => lines.get(n))
      if (!at) { outdated.push(note); continue }
      placed.set(at.endLine, [...(placed.get(at.endLine) ?? []), { ...note, at }])
      for (let l = at.startLine; l <= at.endLine; l++) marked.add(l)
    }
    return { placed, outdated, marked }
  }, [notes, lines])

  const [drag, setDrag] = useState<{ anchor: number; head: number; hunk: number } | null>(null)
  const [draft, setDraft] = useState<Range | null>(null)
  const [draftText, setDraftText] = useState('')
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const saving = useRef(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const [viewWidth, setViewWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => setViewWidth(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!drag) return
    const up = () => {
      setDraft({ start: Math.min(drag.anchor, drag.head), end: Math.max(drag.anchor, drag.head), hunk: drag.hunk, lines })
      setDrag(null)
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [drag, lines])

  const cancelAll = () => { setDraft(null); setDraftText(''); setEditing(null) }
  useEscape(cancelAll, !!draft || !!editing)

  const clampToSpan = (anchor: number, head: number) => {
    const max = REVIEW_NOTE_LIMITS.maxLines - 1
    return head > anchor ? Math.min(head, anchor + max) : Math.max(head, anchor - max)
  }

  const startAt = (line: number, shift: boolean) => {
    const hunk = hunkOf.get(line) ?? -1
    setEditing(null)
    if (shift && draft && draft.hunk === hunk) {
      const anchor = draft.start
      const head = clampToSpan(anchor, line)
      setDraft({ start: Math.min(anchor, head), end: Math.max(anchor, head), hunk, lines })
      return
    }
    setDraftText('')
    setDrag({ anchor: line, head: line, hunk })
  }

  const extendTo = (line: number) => {
    setDrag((d) => (d && hunkOf.get(line) === d.hunk ? { ...d, head: clampToSpan(d.anchor, line) } : d))
  }

  const saveDraft = async () => {
    if (!draft || !draftText.trim() || saving.current) return
    const lineText: string[] = []
    for (let l = draft.start; l <= draft.end; l++) {
      const text = draft.lines.get(l)
      if (text === undefined) return
      lineText.push(text)
    }
    saving.current = true
    const ok = await addReviewNote(threadId, { path, startLine: draft.start, endLine: draft.end, lineText, body: draftText })
      .finally(() => { saving.current = false })
    if (!ok) {
      toast({ kind: 'warn', title: t('review.tooMany', { n: REVIEW_NOTE_LIMITS.maxNotes }) })
      return
    }
    cancelAll()
  }

  const saveEdit = () => {
    if (!editing || !editing.text.trim()) return
    editReviewNote(threadId, editing.id, editing.text.trim().slice(0, REVIEW_NOTE_LIMITS.maxBody))
    setEditing(null)
  }

  const selecting = drag
    ? { start: Math.min(drag.anchor, drag.head), end: Math.max(drag.anchor, drag.head) }
    : draft
  const cardStyle = viewWidth ? { width: viewWidth } : undefined

  const noteCard = (note: ReviewNote, label: string, outdatedNote = false): ReactNode => {
    const isEditing = editing?.id === note.id
    return (
      <div key={note.id} style={cardStyle} className="sticky left-0 border-y border-hairline bg-fill px-3 py-2 font-sans text-[12.5px] leading-[1.55] whitespace-normal">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">{label}</span>
          {outdatedNote && <span className="shrink-0 rounded bg-warn-soft px-1 text-[10.5px] font-medium text-warn">{t('review.outdated')}</span>}
          <span className="flex-1" />
          {!isEditing && (
            <>
              <button type="button" className={iconBtn} title={t('review.edit')} aria-label={t('review.edit')}
                onClick={() => { setDraft(null); setEditing({ id: note.id, text: note.body }) }}><IconEdit size={12} /></button>
              <button type="button" className={`${iconBtn} hover:text-danger!`} title={t('review.delete')} aria-label={t('review.delete')}
                onClick={() => removeReviewNote(threadId, note.id)}><IconX size={12} /></button>
            </>
          )}
        </div>
        {isEditing ? (
          <NoteEditor value={editing.text} onChange={(text) => setEditing({ id: note.id, text })} onSave={saveEdit} onCancel={() => setEditing(null)} />
        ) : (
          <p className="mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-ink select-text">{note.body}</p>
        )}
      </div>
    )
  }

  return (
    <div className="overflow-hidden border-y border-hairline bg-editor-canvas">
      <div ref={scrollRef} hidden={!rows.length} className="max-h-96 overflow-auto py-1 font-mono text-[11.5px] leading-[18px]">
        {rows.map((row, i) => {
          const line = row.newLine
          const inSelection = line !== undefined && !!selecting && line >= selecting.start && line <= selecting.end
          const noted = line !== undefined && marked.has(line)
          return (
            <div key={i}>
              <div className={`group/row flex min-w-max ${rowTone[row.kind]}`}
                onMouseEnter={line !== undefined && drag ? () => extendTo(line) : undefined}>
                <span className={`sticky left-0 z-[1] flex w-[46px] shrink-0 items-center justify-end pr-1.5 text-[10.5px] tabular-nums select-none ${
                  inSelection ? 'bg-info-soft text-info' : noted ? 'bg-editor-canvas font-semibold text-accent' : 'bg-editor-canvas text-ink-3'}`}>
                  {line !== undefined && (
                    <button type="button" tabIndex={0}
                      className="absolute left-0.5 grid size-[15px] place-items-center rounded-[4px] bg-accent text-white opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent"
                      title={t('review.add')} aria-label={t('review.addAt', { line })}
                      onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); startAt(line, e.shiftKey) } }}
                      onClick={(e) => {
                        // keyboard activation (mouse goes through mousedown/mouseup)
                        if (e.detail === 0) { setEditing(null); setDraftText(''); setDraft({ start: line, end: line, hunk: hunkOf.get(line) ?? -1, lines }) }
                      }}>
                      <IconPlus size={11} />
                    </button>
                  )}
                  {line ?? ''}
                </span>
                <span className="px-2 whitespace-pre">{row.text || ' '}</span>
              </div>
              {line !== undefined && placed.get(line)?.map((note) => noteCard(note, noteRangeLabel(note.at.startLine, note.at.endLine)))}
              {line !== undefined && remote.get(line)?.map(({ thread, at }) => (
                <GitHubReviewThread key={thread.id} threadId={threadId} thread={thread} style={cardStyle}
                  label={noteRangeLabel(at.startLine, at.endLine)} />
              ))}
              {line !== undefined && draft && !drag && draft.end === line && (
                <div style={cardStyle} className="sticky left-0 border-y border-hairline bg-fill px-3 py-2 font-sans text-[12.5px] whitespace-normal">
                  <div className="font-mono text-[11px] text-ink-3 tabular-nums">{noteRangeLabel(draft.start, draft.end)}</div>
                  <NoteEditor value={draftText} onChange={setDraftText} onSave={saveDraft} onCancel={cancelAll} autoFocus />
                </div>
              )}
            </div>
          )
        })}
      </div>
      {outdated.length > 0 && (
        <div className="border-t border-hairline">
          <p className="px-3 pt-2 pb-1 font-sans text-[11.5px] text-ink-3">{t('review.outdatedHint')}</p>
          {outdated.map((note) => noteCard(note, noteRangeLabel(note.startLine, note.endLine), true))}
        </div>
      )}
    </div>
  )
}

function NoteEditor({ value, onChange, onSave, onCancel, autoFocus = true }: {
  value: string
  onChange: (text: string) => void
  onSave: () => void
  onCancel: () => void
  autoFocus?: boolean
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!autoFocus) return
    const box = ref.current
    if (!box) return
    box.focus({ preventScroll: true })
    box.setSelectionRange(box.value.length, box.value.length)
    box.scrollIntoView({ block: 'nearest' })
  }, [autoFocus])
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault()
      onSave()
    }
  }
  return (
    <div className="mt-1">
      <textarea ref={ref} value={value} rows={3} maxLength={REVIEW_NOTE_LIMITS.maxBody}
        onChange={(e) => onChange(e.target.value)} onKeyDown={onKey}
        placeholder={t('review.placeholder')} aria-label={t('review.placeholder')}
        className="block w-full min-w-0 resize-y rounded-[8px] border border-(--as-border-hairline) bg-surface-2 px-2.5 py-1.5 text-[12.5px] leading-[1.5] text-ink outline-none select-text placeholder:text-ink-3 focus:border-(--as-border-strong) focus:bg-elevated" />
      <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-3">{t('review.saveHint')}</span>
        <button type="button" onClick={onCancel} className={`${smallBtn} text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink`}>{t('common.cancel')}</button>
        <button type="button" onClick={onSave} disabled={!value.trim()}
          className={`${smallBtn} bg-(--as-primary-btn-bg) text-(--as-primary-btn-fg) hover:opacity-90`}>{t('review.save')}</button>
      </div>
    </div>
  )
}
