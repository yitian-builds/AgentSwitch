import { useMemo } from 'react'
import { buildSingleHunkPatch, parseUnifiedDiffHunks, type ParsedDiffHunk } from '../lib/gitPatch'
import { t } from '../state/i18n'

export interface GitDiffViewerProps {
  path: string | null
  oldPath?: string
  diff: string
  binary?: boolean
  truncated?: boolean
  /** Optional hunk action mode for Working Copy view ('stage' for unstaged tracked files, 'unstage' for staged files). */
  hunkMode?: 'stage' | 'unstage' | null
  disabled?: boolean
  onApplyHunk?: (patch: string, mode: 'stage' | 'unstage' | 'discard') => void
}

const hunkBtn =
  'rounded border border-hairline bg-(--git-tier-1) px-2 py-0.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-(--git-tier-0) hover:text-ink disabled:opacity-40'

export function GitDiffViewer({
  path,
  oldPath,
  diff,
  binary,
  truncated,
  hunkMode = null,
  disabled = false,
  onApplyHunk
}: GitDiffViewerProps) {
  const parsed = useMemo(() => parseUnifiedDiffHunks(diff), [diff])
  const canApplyHunk =
    !!hunkMode &&
    !!onApplyHunk &&
    parsed.headerLines.some((l) => l.startsWith('--- ')) &&
    parsed.headerLines.some((l) => l.startsWith('+++ '))

  if (!path) {
    return (
      <div className="flex h-full items-center justify-center bg-(--git-tier-1) px-6 text-[12px] text-ink-3 select-none">
        {t('git.selectFileToDiff')}
      </div>
    )
  }

  const triggerHunk = (hunk: ParsedDiffHunk, mode: 'stage' | 'unstage' | 'discard') => {
    if (!onApplyHunk) return
    const patch = buildSingleHunkPatch(parsed.headerLines, hunk)
    if (patch) onApplyHunk(patch, mode)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--git-tier-1)">
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-(--git-tier-2) px-3 text-[12px]">
        <span className="min-w-0 truncate font-mono font-medium text-ink" title={oldPath ? `${oldPath} → ${path}` : path}>
          {oldPath ? `${oldPath} → ${path}` : path}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-2 font-mono text-[12px] leading-[1.55] select-text">
        {binary ? (
          <p className="px-4 py-6 text-center font-sans text-[12px] text-ink-3">{t('chg.binary')}</p>
        ) : parsed.hunks.length === 0 ? (
          <p className="px-4 py-6 text-center font-sans text-[12px] text-ink-3">
            {truncated ? t('main.diffTruncated') : t('chg.clean')}
          </p>
        ) : (
          <div className="divide-y divide-hairline">
            {parsed.hunks.map((hunk) => (
              <section key={hunk.index} className="min-w-fit">
                <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-hairline bg-(--git-tier-2) px-3 py-1 font-mono text-[11px] tabular-nums text-ink-3">
                  <span className="min-w-0 truncate">{hunk.header}</span>
                  {canApplyHunk && (
                    <div className="flex shrink-0 items-center gap-1 font-sans">
                      {hunkMode === 'stage' ? (
                        <>
                          <button
                            type="button"
                            disabled={disabled}
                            className={hunkBtn}
                            onClick={() => triggerHunk(hunk, 'stage')}
                          >
                            {t('git.stageHunk')}
                          </button>
                          <button
                            type="button"
                            disabled={disabled}
                            className={hunkBtn + ' hover:text-danger!'}
                            onClick={() => triggerHunk(hunk, 'discard')}
                          >
                            {t('git.discardHunk')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={disabled}
                          className={hunkBtn}
                          onClick={() => triggerHunk(hunk, 'unstage')}
                        >
                          {t('git.unstageHunk')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div>
                  {hunk.lines.map((line, i) => (
                    <div
                      key={i}
                      className={`flex min-w-full ${
                        line.kind === 'add'
                          ? 'bg-emerald-500/[0.11] dark:bg-emerald-500/[0.16]'
                          : line.kind === 'del'
                            ? 'bg-red-500/[0.10] dark:bg-red-500/[0.16]'
                            : ''
                      }`}
                    >
                      <span className="w-10 shrink-0 border-r border-(--git-row-divider) px-1.5 text-right text-[11px] text-ink-3 tabular-nums select-none">
                        {line.oldLine ?? ''}
                      </span>
                      <span className="w-10 shrink-0 border-r border-(--git-row-divider) px-1.5 text-right text-[11px] text-ink-3 tabular-nums select-none">
                        {line.newLine ?? ''}
                      </span>
                      <span
                        className={`w-5 shrink-0 text-center select-none ${
                          line.kind === 'add'
                            ? 'text-ok'
                            : line.kind === 'del'
                              ? 'text-danger'
                              : 'text-ink-3'
                        }`}
                      >
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                      </span>
                      <span className="min-w-0 flex-1 pr-4 whitespace-pre text-ink">{line.text || ' '}</span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
