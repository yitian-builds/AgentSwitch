import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitBranch, GitMutation, GitPullStrategy, GitStatus } from '@shared/types'
import { useEscape } from '../lib/escStack'
import { clampAnchoredPopoverPosition } from '../lib/floatingPosition'
import { desktopToolbarButton } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import { setSetting, useSettings } from '../state/settings'
import type { RunGit } from '../state/useProjectGit'
import { gitOperationReason } from './GitConflicts'
import { IconArrowRight, IconArrowUp, IconBranch, IconCheck, IconChevronDown, IconDownload, IconFile, IconGear, IconRefresh, IconSearch, IconX, Spinner } from './icons'

const itemBase = 'flex min-h-8 min-w-0 items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07] disabled:opacity-45'
const item = itemBase + ' w-full'
export const gitInput = 'w-full min-w-0 rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent'

export function gitBranchLabel(status: Extract<GitStatus, { repo: true }>) {
  return status.branch ?? (status.detached ? `HEAD@${status.detached}` : 'HEAD')
}

const syncActions = [
  { kind: 'fetch', Icon: IconRefresh, progress: 'git.fetching' },
  { kind: 'pull', Icon: IconDownload, progress: 'git.pulling' },
  { kind: 'push', Icon: IconArrowUp, progress: 'git.pushing' }
] as const

type RepoStatus = Extract<GitStatus, { repo: true }>

interface GitSyncProps {
  status: RepoStatus
  disabled: boolean
  pending: GitMutation['kind'] | null
  run: RunGit
}

export function GitSyncBar({
  status,
  pending,
  disabled,
  run,
  compact = false,
  showOptions = true
}: GitSyncProps & { compact?: boolean; showOptions?: boolean }) {
  const { confirm } = useAppActions()
  const { gitPullStrategy, gitFetchPrune } = useSettings()
  const [options, setOptions] = useState(false)
  useEscape(() => setOptions(false), options)
  const syncItem = compact
    ? desktopToolbarButton.replace('gap-1.5', 'gap-1') + ' disabled:opacity-45 @min-[520px]:min-w-[22px] @min-[520px]:shrink'
    : itemBase

  const sync = (kind: 'fetch' | 'pull' | 'push') => {
    if (kind === 'fetch') return run({ kind, prune: gitFetchPrune })
    if (kind === 'pull') return run({ kind, strategy: gitPullStrategy })
    return run({ kind })
  }
  const forcePush = async () => {
    setOptions(false)
    const label = t('git.forcePush')
    if (await confirm({
      title: label,
      message: t('git.forcePushConfirm', {
        name: status.upstream ?? `origin/${status.branch}`
      }),
      confirmLabel: label,
      destructive: true
    })) {
      await run({ kind: 'push', forceWithLease: true })
    }
  }

  return (
    <div className={compact ? 'flex shrink-0 items-center gap-0.5 @min-[520px]:min-w-0 @min-[520px]:shrink' : 'flex items-center gap-1'}>
      {syncActions.map(({ kind, Icon, progress }) => {
        const active = kind === pending
        const label = t(kind === 'push' && !status.upstream ? 'git.publish' : `git.${kind}`)
        const count = kind === 'pull' && status.behind ? `↓${status.behind}` : kind === 'push' && status.ahead ? `↑${status.ahead}` : ''
        const unavailable = kind === 'pull' ? !status.upstream
          : kind === 'push' ? !status.branch || (!status.upstream && !status.remotes.includes('origin')) : !status.remotes.length
        const blocked = kind === 'fetch' ? undefined : gitOperationReason(status.inProgress)
        return (
          <button type="button" key={kind}
            className={syncItem + (compact ? ' px-1 @min-[520px]:px-1.5' : ' flex-1 justify-center gap-1 px-1.5') + (active ? ' disabled:opacity-100!' : '')}
            disabled={disabled || unavailable || !!blocked} aria-label={active ? t(progress) : label}
            title={active ? t(progress) : blocked ?? [label, count].filter(Boolean).join(' ')} onClick={() => void sync(kind)}>
            {active ? <Spinner size={13} className="shrink-0 text-accent" /> : <Icon size={13} className={`shrink-0 ${kind === 'push' ? 'text-ok' : kind === 'pull' ? 'text-info' : 'text-ink-2'}`} />}
            <span className={compact ? 'hidden min-w-0 truncate @min-[520px]:inline' : 'truncate'}>{active ? t(progress) : label}</span>
            {!compact && !active && count && <span className="shrink-0 text-[10px] tabular-nums text-ink-3">{count}</span>}
          </button>
        )
      })}
      {showOptions && (
        <div className={compact ? 'shrink-0 @min-[520px]:relative' : 'shrink-0'} onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setOptions(false)
        }}>
          <button type="button" className={syncItem + (compact ? ' px-1 @min-[520px]:px-1.5' : ' px-1.5')} aria-expanded={options}
            aria-label={t('git.syncOptions')} title={t('git.syncOptions')} onClick={() => setOptions(!options)}>
            <IconGear size={14} />
          </button>
          {options && (
            <div className={`absolute right-0 z-40 w-fit min-w-[240px] max-w-[min(360px,calc(100vw-32px))] space-y-2 rounded-xl border border-editor-hairline bg-elevated p-2.5 text-[12px] shadow-[0_12px_32px_rgba(0,0,0,0.14)] ${compact ? 'top-full right-1 mt-1 @min-[520px]:right-0' : 'bottom-12 mr-2'}`}>
              <label className="flex items-center gap-2 px-1 text-ink">
                <input type="checkbox" checked={gitFetchPrune} onChange={(e) => setSetting('gitFetchPrune', e.target.checked)} />
                {t('git.fetchPrune')}
              </label>
              <label className="block space-y-1">
                <span className="px-1 text-ink-2">{t('git.pullStrategy')}</span>
                <select className={gitInput} value={gitPullStrategy} onChange={(e) => setSetting('gitPullStrategy', e.target.value as GitPullStrategy)}>
                  <option value="ff-only">{t('git.ffOnly')}</option>
                  <option value="merge">{t('git.mergeDefault')}</option>
                  <option value="rebase">{t('git.rebase')}</option>
                </select>
              </label>
              <button type="button" className={item + ' text-danger!'} onClick={() => void forcePush()}
                disabled={disabled || !!status.inProgress || !status.branch || (!status.upstream && !status.remotes.includes('origin'))}>
                {t('git.forcePush')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function GitBranchMenu({
  status,
  disabled,
  pending,
  run,
  onViewChanges,
  onViewHistory
}: GitSyncProps & {
  dir?: string
  onViewChanges: () => void
  onViewHistory: () => void
}) {
  const { confirm } = useAppActions()
  const operationReason = gitOperationReason(status.inProgress)
  const branchDisabled = disabled || !!operationReason
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [panelPos, setPanelPos] = useState<{ left: number; top: number } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  const close = () => {
    setOpen(false)
    setQuery('')
    setPanelPos(null)
  }

  useEscape(() => {
    close()
    trigger.current?.focus()
  }, open)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!ref.current?.contains(target) && !panelRef.current?.contains(target)) close()
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  const branchLabel = gitBranchLabel(status)
  const filter = query.trim().toLowerCase()
  const localNames = new Set(status.branches.filter((b) => b.remote === null).map((b) => b.name))
  const branches = status.branches.filter((b) => !filter || b.name.toLowerCase().includes(filter))
  const locals = branches.filter((b) => b.remote === null)
  const remotes = new Map<string, GitBranch[]>()
  for (const b of branches) {
    if (b.remote === null) continue
    const list = remotes.get(b.remote) ?? []
    list.push(b)
    remotes.set(b.remote, list)
  }

  const switchTo = async (op: Extract<GitMutation, { kind: 'switch' }>) => {
    const result = await run(op)
    if (result.ok) return close()
    if (result.code !== 'switchChanges') return
    close()
    if (await confirm({
      title: t('git.errSwitchChanges'),
      message: t('git.autoStashConfirm', { name: op.name }),
      confirmLabel: t('git.autoStashSwitch')
    })) {
      await run({ ...op, autoStash: true })
    }
  }

  const renderBranch = (branch: GitBranch) => {
    const localName = branch.remote === null ? branch.name : branch.name.slice(branch.remote.length + 1)
    const alreadyLocal = branch.remote !== null && localNames.has(localName)
    const active = branch.remote === null && branch.name === status.branch
    const label = alreadyLocal ? `${branch.name} · ${t('git.alreadyLocal')}` : branch.name
    return (
      <button
        key={branch.name}
        type="button"
        className={item}
        disabled={branchDisabled || active}
        title={operationReason ?? label}
        onClick={() => {
          void switchTo({ kind: 'switch', name: alreadyLocal ? localName : branch.name, remote: alreadyLocal ? null : branch.remote })
        }}
      >
        <IconBranch size={13} className={`shrink-0 ${active ? 'text-accent' : 'text-ink-3'}`} aria-hidden="true" />
        <span className={`min-w-0 flex-1 truncate whitespace-nowrap ${active ? 'font-medium text-ink' : ''}`}>{branch.name}</span>
        {alreadyLocal && <span className="shrink-0 text-[10.5px] text-ink-3">{t('git.alreadyLocal')}</span>}
        {active && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-accent">
            <span>{t('git.currentBadge')}</span>
            <IconCheck size={13} aria-hidden="true" />
          </span>
        )}
      </button>
    )
  }

  const uncommittedCount = status.staged + status.unstaged + status.untracked
  const networkAction = syncActions.find((action) => action.kind === pending)
  const progressLabel = networkAction && t(networkAction.progress)

  useLayoutEffect(() => {
    if (!open) return
    const fit = () => {
      const anchor = trigger.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!anchor || !panel) return
      const pos = clampAnchoredPopoverPosition({
        anchor,
        popoverWidth: panel.offsetWidth,
        popoverHeight: panel.offsetHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        placement: 'top-end',
        gap: 6,
        margin: 12
      })
      setPanelPos({ left: pos.left, top: pos.top })
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [open, branches.length, expanded])

  return (
    <div ref={ref} className="ml-1 flex min-w-0 max-w-[45%] shrink-0">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-label={`${t('git.branch')} ${branchLabel}`}
        title={[branchLabel, status.upstream, progressLabel].filter(Boolean).join(' · ')}
        className={`flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] whitespace-nowrap text-ink transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07] ${open ? 'bg-black/[0.05] dark:bg-white/[0.07]' : ''}`}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {progressLabel ? <Spinner size={13} className="shrink-0 text-accent" /> : <IconBranch size={14} className="shrink-0 text-accent" />}
        <span className="truncate font-medium">{branchLabel}</span>
        {status.dirty && <span className="size-1.5 shrink-0 rounded-full bg-warn" title={t('git.dirty')} aria-label={t('git.dirty')} />}
        {status.upstream && !!(status.ahead || status.behind) && (
          <span className="shrink-0 text-[11px] tabular-nums text-ink-3" title={status.upstream}>
            {status.ahead > 0 && `↑${status.ahead}`}{status.ahead > 0 && status.behind > 0 && ' '}{status.behind > 0 && `↓${status.behind}`}
          </span>
        )}
        <IconChevronDown size={12} className="shrink-0 text-ink-3" />
      </button>
      <span className="sr-only" role="status">{progressLabel}</span>
      {open && createPortal(
        <div
          ref={panelRef}
          style={{
            left: panelPos?.left ?? 0,
            top: panelPos?.top ?? 0,
            visibility: panelPos ? 'visible' : 'hidden'
          }}
          className="no-drag fixed z-[60] w-fit min-w-[280px] max-w-[min(560px,calc(100vw-32px))] rounded-xl border border-editor-hairline bg-elevated p-2 shadow-[0_12px_32px_rgba(0,0,0,0.14)]"
        >
          <label className="flex h-8 min-w-0 items-center gap-1.5 rounded-[10px] border border-hairline bg-surface-2/70 px-2.5 transition-colors focus-within:border-accent focus-within:bg-surface">
            <IconSearch size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              ref={search}
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('git.search')}
              aria-label={t('git.search')}
            />
            {query && (
              <button
                type="button"
                className="grid size-4 shrink-0 place-items-center rounded text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                aria-label={t('common.clear')}
                title={t('common.clear')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setQuery('')
                  search.current?.focus()
                }}
              >
                <IconX size={11} aria-hidden="true" />
              </button>
            )}
          </label>

          <div className="mt-1.5 max-h-[min(240px,32vh)] overflow-y-auto px-0.5 py-0.5">
            {locals.length > 0 && <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-ink-3">{t('git.local')}</div>}
            {locals.map(renderBranch)}
            {[...remotes].map(([remote, group]) => {
              const show = !!filter || expanded.has(remote)
              return (
                <div key={remote}>
                  <button
                    type="button"
                    className={item + ' text-ink-3!'}
                    aria-expanded={show}
                    title={t('git.remote', { name: remote })}
                    onClick={() => setExpanded((previous) => {
                      const next = new Set(previous)
                      if (next.has(remote)) next.delete(remote)
                      else next.add(remote)
                      return next
                    })}
                  >
                    <IconChevronDown size={12} className={`shrink-0 transition-transform ${show ? '' : '-rotate-90'}`} />
                    <span className="truncate">{t('git.remote', { name: remote })}</span>
                  </button>
                  {show && <div className="pl-3">{group.map(renderBranch)}</div>}
                </div>
              )
            })}
            {branches.length === 0 && <div className="px-2.5 py-4 text-center text-[12px] text-ink-3">{t('git.noBranches')}</div>}
          </div>

          <div className="mx-1.5 my-1 h-px bg-hairline" />
          {operationReason && <p className="px-2.5 py-1 text-[11px] text-warn">{operationReason}</p>}
          <GitSyncBar status={status} pending={pending} disabled={disabled} run={run} showOptions={false} />

          <div className="mx-1.5 my-1 h-px bg-hairline" />
          <button type="button" className={item} onClick={() => { close(); onViewChanges() }}>
            <IconFile size={14} className="shrink-0 text-ink-2" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t('git.viewChanges')}</span>
            {status.dirty && (
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-ink-3">
                {uncommittedCount > 0 && <span>{uncommittedCount}</span>}
                <span className="size-1.5 rounded-full bg-warn" aria-hidden="true" />
              </span>
            )}
          </button>
          <button type="button" className={item} onClick={() => { close(); onViewHistory() }}>
            <IconBranch size={14} className="shrink-0 text-ink-2" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t('git.branchesAndHistory')}</span>
            <IconArrowRight size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
          </button>
        </div>,
        document.body
      )}
    </div>
  )
}
