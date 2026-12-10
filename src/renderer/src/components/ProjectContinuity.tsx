import { useCallback, useEffect, useRef, useState } from 'react'
import type { ContinuityBlocker, ContinuityThread, ProjectContinuitySnapshot } from '@shared/continuity'
import { selectThread } from '../state/chat'
import { t } from '../state/i18n'
import { openRoutineSentinel } from './RoutineSentinel'
import { IconBranch, IconChevronDown, IconFolder, IconRefresh } from './icons'

const motion = 'transition-colors duration-[150ms] ease-[cubic-bezier(0.2,0,0,1)]'
const quietBtn = `h-7 shrink-0 whitespace-nowrap rounded-full px-3 font-medium text-ink-2 hover:bg-fill disabled:opacity-45 ${motion}`
const linkBtn = `shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-fill disabled:opacity-45 ${motion}`
const sectionLabel = 'text-[11px] font-semibold uppercase tracking-[0.04em] text-ink-3'

type Next = NonNullable<ProjectContinuitySnapshot['suggestedNext']>

/** Fetches the overview for one project: on mount, when the project changes, and on demand. */
export function useProjectContinuity(projectDir: string | null) {
  const [state, setState] = useState<{ dir: string; data: ProjectContinuitySnapshot | null } | null>(null)
  const sequence = useRef(0)
  const load = useCallback(async (force = false) => {
    if (!projectDir) return
    const request = ++sequence.current
    const data = await window.agentswitch.continuity.snapshot(projectDir, force).catch(() => null)
    if (sequence.current === request) setState({ dir: projectDir, data })
  }, [projectDir])
  useEffect(() => { void load() }, [load])
  useEffect(() => () => { sequence.current++ }, [projectDir])
  const current = state?.dir === projectDir ? state : null
  return { snapshot: current?.data ?? null, resolved: !!current, refresh: () => load(true) }
}

const statusTone: Record<ContinuityThread['status'], string> = {
  running: 'text-accent', paused: 'text-warn', error: 'text-danger', idle: 'text-ink-3'
}
const verifyTone = { verified: 'text-ok', unverified: 'text-warn', contradicted: 'text-danger' } as const
const fileName = (path: string) => path.split('/').pop() || path
const relativeTo = (root: string, path: string) => path.startsWith(root + '/') ? path.slice(root.length + 1) : path

/**
 * 项目续接概览 — shown on a project's new-chat screen. Aggregated by the main process from Git,
 * Sentinel, Vault, Relay and verification state; nothing here is entered by hand.
 */
export function ProjectContinuityCard(props: {
  projectDir: string
  developer: boolean
  onContinue: (next: Next) => void | Promise<void>
  notify: (title: string, kind?: 'success' | 'warn') => void
}) {
  const { snapshot, resolved, refresh } = useProjectContinuity(props.projectDir)
  return resolved ? <ProjectContinuityView {...props} snapshot={snapshot} refresh={refresh} /> : null
}

/** Presentational half of the card (kept separate so both modes can be rendered in tests). */
export function ProjectContinuityView({ projectDir, developer, onContinue, notify, snapshot, refresh }: {
  projectDir: string
  developer: boolean
  onContinue: (next: Next) => void | Promise<void>
  notify: (title: string, kind?: 'success' | 'warn') => void
  snapshot: ProjectContinuitySnapshot | null
  refresh: () => Promise<void>
}) {
  const [open, setOpen] = useState(true)
  const [busy, setBusy] = useState(false)

  const threads = snapshot?.agentTruth.activeThreads ?? []
  // Nothing to pick up: stay out of the way of the starter screen (developers still see a repo).
  if (!snapshot || (!threads.length && !snapshot.blockers.length && !(developer && snapshot.workspaceTruth.isGitRepo))) return null

  const run = async (job: () => Promise<void> | void) => {
    if (busy) return
    setBusy(true)
    try { await job() } finally { setBusy(false) }
  }
  const handleBlocker = (blocker: ContinuityBlocker) => run(async () => {
    if (blocker.kind === 'orphan-process' && blocker.pids?.length) {
      const cleaned = await window.agentswitch.sentinel.cleanOrphans(blocker.pids).catch(() => 0)
      notify(t('continuity.cleaned', { count: cleaned }), cleaned ? 'success' : 'warn')
      await refresh()
    } else if (blocker.kind === 'missed-routine') {
      openRoutineSentinel()
    } else if (blocker.threadId) {
      selectThread(blocker.threadId)
    }
  })
  const blockerAction = (blocker: ContinuityBlocker) => blocker.kind === 'dirty-uncommitted' ? null
    : blocker.kind === 'orphan-process' ? t('continuity.action.clean')
      : blocker.kind === 'missed-routine' ? t('continuity.action.view') : t('continuity.action.open')
  const next = snapshot.suggestedNext
  const latest = threads[0]

  return (
    <section aria-label={t('continuity.title')}
      className="mx-auto mb-5 w-full max-w-[var(--chat-content-max-width)] rounded-xl bg-surface text-[12.5px] text-ink shadow-[0_0_0_1px_var(--ring)]">
      <header className="flex min-w-0 items-center gap-2 px-4 py-2.5">
        <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}
          className={`-ml-1 flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-fill ${motion}`}>
          <IconChevronDown size={13} className={`shrink-0 text-ink-3 transition-transform duration-[180ms] ease-[cubic-bezier(0.2,0,0,1)] ${open ? '' : '-rotate-90'}`} />
          <span className="shrink-0 font-semibold">{t('continuity.title')}</span>
          {developer && (
            <span className="flex min-w-0 items-center gap-1 text-ink-3">
              <IconFolder size={13} className="shrink-0" />
              <span className="truncate">{fileName(projectDir)}</span>
            </span>
          )}
          <span className="sr-only">{t(open ? 'continuity.collapse' : 'continuity.expand')}</span>
        </button>
        {developer && (
          <button type="button" onClick={() => void run(refresh)} disabled={busy} title={t('continuity.refresh')} aria-label={t('continuity.refresh')}
            className={`flex size-7 shrink-0 items-center justify-center rounded-full text-ink-3 hover:bg-fill hover:text-ink disabled:opacity-45 ${motion}`}>
            <IconRefresh size={14} />
          </button>
        )}
      </header>

      {open && !developer && (
        <div className="border-t border-editor-hairline px-4 pb-3 pt-2.5">
          {latest && (
            <div className="mb-2.5">
              <div className={sectionLabel}>{t('continuity.simple.where')}</div>
              <p className="mt-1 min-w-0 truncate font-medium">{latest.title}</p>
              {latest.taskSummary && <p className="mt-0.5 line-clamp-2 break-words [overflow-wrap:anywhere] text-ink-2">{latest.taskSummary}</p>}
            </div>
          )}
          <div className="mb-3">
            <div className={sectionLabel}>{t('continuity.simple.pending')}</div>
            {snapshot.blockers.length ? (
              <ul className="mt-1 space-y-1">
                {snapshot.blockers.map((blocker, index) => {
                  const action = blockerAction(blocker)
                  return (
                    <li key={blocker.kind + index} className="flex min-w-0 items-center gap-2">
                      <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-ink-2">{t(blocker.simpleLabel.key, blocker.simpleLabel.vars)}</span>
                      {action && <button type="button" className={linkBtn} disabled={busy} onClick={() => void handleBlocker(blocker)}>{action}</button>}
                    </li>
                  )
                })}
              </ul>
            ) : <p className="mt-1 text-ink-3">{t('continuity.simple.nothing')}</p>}
          </div>
          {next && (
            <div>
              <div className={sectionLabel}>{t('continuity.simple.next')}</div>
              <div className="mt-1.5 flex min-w-0 items-center gap-3">
                <button type="button" disabled={busy} onClick={() => void run(() => onContinue(next))}
                  className={`h-8 shrink-0 whitespace-nowrap rounded-full bg-accent-solid px-3.5 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-45 ${motion}`}>
                  {t('continuity.continue')}
                </button>
                <span className="min-w-0 truncate text-ink-3">{t(next.label.key, next.label.vars)}</span>
              </div>
            </div>
          )}
        </div>
      )}

      {open && developer && (
        <div className="border-t border-editor-hairline">
          {!!snapshot.blockers.length && (
            <div className="border-b border-editor-hairline px-4 py-2">
              <div className={sectionLabel}>{t('continuity.blockers')}</div>
              <ul className="mt-1 space-y-0.5">
                {snapshot.blockers.map((blocker, index) => {
                  const action = blockerAction(blocker)
                  return (
                    <li key={blocker.kind + index} className="flex min-w-0 items-center gap-2">
                      <span className={`size-1.5 shrink-0 rounded-full ${blocker.kind === 'dirty-uncommitted' ? 'bg-ink-3' : 'bg-warn'}`} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate tabular-nums">{t(blocker.label.key, blocker.label.vars)}</span>
                      {action && <button type="button" className={linkBtn} disabled={busy} onClick={() => void handleBlocker(blocker)}>{action}</button>}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          <div className="grid min-w-0 grid-cols-1 md:grid-cols-2">
            <WorkspaceColumn snapshot={snapshot} />
            <AgentColumn snapshot={snapshot} projectDir={projectDir} busy={busy}
              onReveal={(path) => void window.agentswitch.continuity.reveal(projectDir, path).catch(() => {})} />
          </div>
          {next && (
            <div className="flex min-w-0 items-center gap-3 border-t border-editor-hairline px-4 py-2">
              <span className="min-w-0 flex-1 truncate text-ink-2">{t(next.label.key, next.label.vars)}</span>
              <button type="button" className={quietBtn} disabled={busy} onClick={() => void run(() => onContinue(next))}>
                {t('continuity.continue')}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function WorkspaceColumn({ snapshot }: { snapshot: ProjectContinuitySnapshot }) {
  const truth = snapshot.workspaceTruth
  return (
    <div className="min-w-0 px-4 py-2.5 md:border-r md:border-editor-hairline">
      <div className={sectionLabel}>{t('continuity.workspace')}</div>
      {truth.isGitRepo ? (
        <>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums text-ink-2">
            <span className="flex min-w-0 items-center gap-1 text-ink">
              <IconBranch size={13} className="shrink-0 text-ink-3" />
              <span className="truncate">{truth.branch ?? t('continuity.detached')}</span>
            </span>
            {truth.dirtyFilesCount > 0 && <span className="shrink-0 whitespace-nowrap">{t('continuity.dirty', { count: truth.dirtyFilesCount })}</span>}
            {truth.staleWorktreeCount > 0 && <span className="shrink-0 whitespace-nowrap text-warn">{t('continuity.staleWorktrees', { count: truth.staleWorktreeCount })}</span>}
            {truth.activeOrOrphanProcesses.length > 0 && <span className="shrink-0 whitespace-nowrap">{t('continuity.processes', { count: truth.activeOrOrphanProcesses.length })}</span>}
          </div>
          {!!truth.dirtySample.length && (
            <ul className="mt-1.5 space-y-0.5 font-mono text-[11.5px]">
              {truth.dirtySample.map((file) => (
                <li key={file.path} className="flex min-w-0 gap-2">
                  <span className="w-5 shrink-0 text-ink-3">{file.status}</span>
                  <span className="min-w-0 truncate text-ink-2" title={file.path}>{file.path}</span>
                </li>
              ))}
            </ul>
          )}
          {!!truth.recentCommits.length && (
            <>
              <div className={`${sectionLabel} mt-2.5`}>{t('continuity.commits')}</div>
              <ul className="mt-1 space-y-0.5">
                {truth.recentCommits.map((commit) => (
                  <li key={commit.sha} className="flex min-w-0 gap-2">
                    <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-3">{commit.sha}</span>
                    <span className="min-w-0 truncate" title={commit.subject}>{commit.subject}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : <p className="mt-1 text-ink-3">{t('continuity.notGit')}</p>}
    </div>
  )
}

function AgentColumn({ snapshot, projectDir, busy, onReveal }: {
  snapshot: ProjectContinuitySnapshot
  projectDir: string
  busy: boolean
  onReveal: (path: string) => void
}) {
  const { activeThreads, recentArtifacts } = snapshot.agentTruth
  return (
    <div className="min-w-0 border-t border-editor-hairline px-4 py-2.5 md:border-t-0">
      <div className={sectionLabel}>{t('continuity.threads')}</div>
      <ul className="mt-1 space-y-0.5">
        {activeThreads.map((thread) => (
          <li key={thread.threadId}>
            <button type="button" disabled={busy} onClick={() => selectThread(thread.threadId)}
              className={`-mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left hover:bg-fill ${motion}`}>
              <span className="min-w-0 flex-1 truncate">{thread.title}</span>
              {thread.latestVerification && (
                <span className={`shrink-0 whitespace-nowrap text-[11.5px] ${verifyTone[thread.latestVerification.status]}`}>
                  {t(`continuity.verify.${thread.latestVerification.status}`)}
                </span>
              )}
              {thread.outputFilesCount > 0 && (
                <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-ink-3">{t('continuity.outputs', { count: thread.outputFilesCount })}</span>
              )}
              <span className={`shrink-0 whitespace-nowrap text-[11.5px] ${statusTone[thread.status]}`}>{t(`continuity.status.${thread.status}`)}</span>
            </button>
          </li>
        ))}
      </ul>
      {!!recentArtifacts.length && (
        <>
          <div className={`${sectionLabel} mt-2.5`}>{t('continuity.artifacts')}</div>
          <ul className="mt-1 space-y-0.5">
            {recentArtifacts.map((artifact) => (
              <li key={artifact.path}>
                <button type="button" onClick={() => onReveal(artifact.path)} title={t('continuity.reveal')}
                  className={`-mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left hover:bg-fill ${motion}`}>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-2">{relativeTo(projectDir, artifact.path)}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
