import { useState, type CSSProperties } from 'react'
import { githubNoteId, githubThreadToNote, noteRangeLabel, type PrReviewThread } from '@shared/reviewNotes'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import { attachGithubNotes, useReviewNotes } from '../state/reviewNotes'
import { IconArrowRight, IconCheck } from './icons'

const linkBtn = 'inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] whitespace-nowrap focus-visible:outline-2 focus-visible:outline-accent'

/** Attach review threads to the composer; toasts when the note limit cuts some off. */
export function useSendGithubThreads(threadId: string) {
  const { toast } = useAppActions()
  return async (threads: PrReviewThread[]) => {
    const added = await attachGithubNotes(threadId, threads.map((thread) => githubThreadToNote(thread, Date.now())))
    if (added < 0) toast({ kind: 'warn', title: t('ghr.tooMany') })
    else toast({ kind: 'success', title: t('ghr.attached', { n: threads.length }) })
  }
}

/**
 * One unresolved GitHub review thread: read-only (replies and resolving happen on GitHub).
 * Shown under its line in the diff and in the Changes panel list.
 */
export function GitHubReviewThread({ threadId, thread, label, style, showPath = false }: {
  threadId: string
  thread: PrReviewThread
  label?: string
  style?: CSSProperties
  showPath?: boolean
}) {
  const { notes } = useReviewNotes(threadId)
  const send = useSendGithubThreads(threadId)
  const [expanded, setExpanded] = useState(false)
  const pending = notes.some((note) => note.id === githubNoteId(thread.id))
  const [first, ...replies] = thread.comments
  const shown = expanded ? thread.comments : [first]
  return (
    <div style={style} className="sticky left-0 border-y border-hairline bg-surface-2 px-3 py-2 font-sans text-[12.5px] leading-[1.55] whitespace-normal">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0 rounded bg-black/[0.06] px-1 text-[10.5px] font-medium text-ink-2 dark:bg-white/[0.08]">GitHub</span>
        {showPath
          ? <span className="min-w-0 truncate font-mono text-[11px] text-ink-2 tabular-nums" title={thread.path}>{thread.path} {noteRangeLabel(thread.startLine, thread.endLine)}</span>
          : label && <span className="shrink-0 font-mono text-[11px] text-ink-3 tabular-nums">{label}</span>}
        {thread.outdated && <span className="shrink-0 rounded bg-warn-soft px-1 text-[10.5px] font-medium text-warn">{t('review.outdated')}</span>}
        <span className="flex-1" />
        {first?.url && (
          <button type="button" className={`${linkBtn} text-ink-3 hover:text-ink`} title={t('ci.github')} aria-label={t('ci.github')}
            onClick={() => void window.agentswitch.sys.openExternal(first.url)}><IconArrowRight size={12} /></button>
        )}
        {pending ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] whitespace-nowrap text-ok"><IconCheck size={12} aria-hidden="true" />{t('review.attached')}</span>
        ) : (
          <button type="button" className={`${linkBtn} text-accent hover:bg-(--as-hover-bg)`} onClick={() => void send([thread])}>{t('ghr.send')}</button>
        )}
      </div>
      {shown.map((comment, index) => (
        <div key={index} className="mt-1 flex min-w-0 gap-2">
          <span aria-hidden="true" className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-fill text-[10px] font-semibold text-ink-2 uppercase">
            {comment.author.slice(0, 2)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11.5px] font-medium text-ink-2" title={comment.author}>{comment.author}</div>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-ink select-text">{comment.body}</p>
          </div>
        </div>
      ))}
      {replies.length > 0 && (
        <button type="button" className={`${linkBtn} mt-1 text-ink-3 tabular-nums hover:text-ink`} aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? t('ghr.collapse') : t('ghr.replies', { n: replies.length })}</button>
      )}
    </div>
  )
}
