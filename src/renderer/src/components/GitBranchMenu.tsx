import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { GitBranch, GitMutation, GitPullStrategy, GitStatus } from '@shared/types'
import { ComposerPopoverAnchorContext, composerPopoverPosition } from '../lib/composerPopover'
import { filterBranches, getBranchCapabilities, isInvalidBranchName, splitBranchName } from '../lib/gitBranches'
import { POPOVER_WIDTH_CLASSES, desktopToolbarButton, inputCls, menuItemCls, menuSepCls } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import { setSetting, useSettings } from '../state/settings'
import type { RunGit } from '../state/useProjectGit'
import { AnchoredPopover } from './AnchoredPopover'
import { gitOperationReason } from './GitConflicts'
import { IconArrowRight, IconArrowUp, IconBranch, IconCheck, IconChevronDown, IconDownload, IconFile, IconGear, IconPlus, IconRefresh, IconSearch, IconX, Spinner } from './icons'

const item = menuItemCls()
const itemBase = item.replace('w-full', '')
const groupHeading = 'px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-ink-3'
const branchRow = 'flex h-[36px] w-full min-w-0 items-center justify-between gap-3 rounded-lg px-2.5 text-left transition-colors disabled:cursor-default'
const activeRow = ' bg-black/[0.05] dark:bg-white/[0.07]'
export const branchGrid = 'grid grid-cols-1 gap-x-1 @min-[620px]/git-popover:grid-cols-2'
export const gitInput = inputCls.replace('h-9', 'h-8').replace('text-[14px]', 'text-[12px]')

export type GitBranchMenuTab = 'local' | 'remote'

/**
 * Selects branches for the quick Git popover:
 * - When searching: filters across both local and remote branches (current first, then local, then remote).
 * - When idle: filters by the active `local` or `remote` tab.
 */
export function selectGitMenuBranches(
  branches: readonly GitBranch[],
  query: string,
  tab: GitBranchMenuTab,
  currentBranch: string | null
): GitBranch[] {
  const scope = query.trim() ? 'all' : tab
  return filterBranches(branches, query, scope, currentBranch)
}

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
  showOptions = true,
  pullRequestMenu
}: GitSyncProps & { compact?: boolean; showOptions?: boolean; pullRequestMenu?: (close: () => void) => ReactNode }) {
  const { confirm } = useAppActions()
  const { gitPullStrategy, gitFetchPrune } = useSettings()
  const [options, setOptions] = useState(false)
  const optionsTrigger = useRef<HTMLButtonElement>(null)
  const syncItem = compact
    ? desktopToolbarButton.replace('gap-1.5', 'gap-1') + ' disabled:opacity-45 sm:min-w-[22px] sm:shrink'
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
        name: status.upstream || (status.branch ? `origin/${status.branch}` : 'HEAD')
      }),
      confirmLabel: label,
      destructive: true
    })) {
      await run({ kind: 'push', forceWithLease: true })
    }
  }

  return (
    <div className={compact ? 'flex shrink-0 items-center gap-0.5 sm:min-w-0 sm:shrink' : 'flex items-center gap-1'}>
      {syncActions.map(({ kind, Icon, progress }) => {
        const active = kind === pending
        const label = t(kind === 'push' && !status.upstream ? 'git.publish' : `git.${kind}`)
        const count = kind === 'pull' && status.behind ? `↓${status.behind}` : kind === 'push' && status.ahead ? `↑${status.ahead}` : ''
        const unavailable = kind === 'pull' ? !status.upstream
          : kind === 'push' ? !status.branch || (!status.upstream && !status.remotes.includes('origin')) : !status.remotes.length
        const blocked = kind === 'fetch' ? undefined : gitOperationReason(status.inProgress)
        return (
          <button type="button" key={kind}
            className={syncItem + (compact ? ' px-1 sm:px-1.5' : ' flex-1 justify-center gap-1 px-1.5') + (active ? ' disabled:opacity-100!' : '')}
            disabled={disabled || unavailable || !!blocked} aria-label={active ? t(progress) : label}
            title={active ? t(progress) : blocked ?? [label, count].filter(Boolean).join(' ')} onClick={() => void sync(kind)}>
            {active ? <Spinner size={13} className="shrink-0 text-accent" /> : <Icon size={13} className={`shrink-0 ${kind === 'push' ? 'text-ok' : kind === 'pull' ? 'text-info' : 'text-ink-2'}`} />}
            <span className={compact ? 'hidden min-w-0 truncate sm:inline' : 'truncate'}>{active ? t(progress) : label}</span>
            {!compact && !active && count && <span className="shrink-0 text-[10px] tabular-nums text-ink-3">{count}</span>}
          </button>
        )
      })}
      {showOptions && (
        <div className="shrink-0">
          <button ref={optionsTrigger} type="button" className={syncItem + (compact ? ' px-1 sm:px-1.5' : ' px-1.5')} aria-expanded={options}
            aria-label={t('git.syncOptions')} title={t('git.syncOptions')} onClick={() => setOptions(!options)}>
            <IconGear size={14} />
          </button>
          {options && (
            <AnchoredPopover anchor={optionsTrigger} placement={compact ? 'bottom-end' : 'top-end'} onClose={() => setOptions(false)}
              className={POPOVER_WIDTH_CLASSES.compact + ' space-y-2 text-[12px]'}>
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
              <div role="separator" className={menuSepCls} />
              <button type="button" className={menuItemCls(true)} onClick={() => void forcePush()}
                disabled={disabled || !!status.inProgress || !status.branch || (!status.upstream && !status.remotes.includes('origin'))}>
                {t('git.forcePush')}
              </button>
              {pullRequestMenu?.(() => setOptions(false))}
            </AnchoredPopover>
          )}
        </div>
      )}
    </div>
  )
}

export interface GitBranchMenuProps extends GitSyncProps {
  dir?: string
  anchorRef?: RefObject<HTMLElement | null>
  initialOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onViewChanges: () => void
  onViewHistory: () => void
}

export function GitBranchMenu({
  status,
  disabled,
  pending,
  run,
  anchorRef,
  initialOpen = false,
  open: controlledOpen,
  onOpenChange,
  onViewChanges,
  onViewHistory
}: GitBranchMenuProps) {
  const { confirm } = useAppActions()
  const { gitPullStrategy, gitFetchPrune } = useSettings()
  const composerAnchor = useContext(ComposerPopoverAnchorContext)
  const operationReason = gitOperationReason(status.inProgress)
  const branchDisabled = disabled || !!operationReason
  const [uncontrolledOpen, setUncontrolledOpen] = useState(initialOpen)
  const open = controlledOpen ?? uncontrolledOpen
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<GitBranchMenuTab>('local')
  const [activeIndex, setActiveIndex] = useState(0)
  const [switchingBranch, setSwitchingBranch] = useState<GitBranch | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const close = () => setOpen(false)

  const branchLabel = gitBranchLabel(status)
  const trimmed = query.trim()
  const searching = !!trimmed
  const localNames = useMemo(
    () => new Set(status.branches.filter((b) => b.remote === null).map((b) => b.name)),
    [status.branches]
  )
  const localCount = localNames.size
  const remoteCount = status.branches.length - localCount
  const visibleBranches = useMemo(
    () => selectGitMenuBranches(status.branches, query, tab, status.branch),
    [status.branches, query, tab, status.branch]
  )
  const createName = searching && !visibleBranches.length && !branchDisabled &&
    !localNames.has(trimmed) && !isInvalidBranchName(trimmed) ? trimmed : null

  const rowCount = visibleBranches.length + Number(!!createName)
  const clampedActiveIndex = Math.min(activeIndex, rowCount - 1)

  useEffect(() => {
    if (open) return
    setQuery('')
    setTab('local')
    setActiveIndex(0)
  }, [open])

  const changeQuery = (next: string) => {
    setQuery(next)
    setActiveIndex(0)
    if (listRef.current) listRef.current.scrollTop = 0
  }

  useEffect(() => {
    const el = listRef.current
    if (!open || !el || clampedActiveIndex < 0) return
    if (clampedActiveIndex === 0) {
      el.scrollTop = 0
      return
    }
    el.querySelector<HTMLElement>(`[data-branch-index="${clampedActiveIndex}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [clampedActiveIndex, open])

  const runSync = (kind: 'fetch' | 'pull' | 'push') => {
    if (kind === 'fetch') return run({ kind, prune: gitFetchPrune })
    if (kind === 'pull') return run({ kind, strategy: gitPullStrategy })
    return run({ kind })
  }

  const switchTo = async (branch: GitBranch) => {
    const { alreadyLocal, localName, canSwitch } = getBranchCapabilities(branch, status.branch, localNames)
    if (branchDisabled || !canSwitch) return

    const op: Extract<GitMutation, { kind: 'switch' }> = {
      kind: 'switch',
      name: alreadyLocal ? localName : branch.name,
      remote: alreadyLocal ? null : branch.remote
    }
    setSwitchingBranch(branch)
    try {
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
    } finally {
      setSwitchingBranch(null)
    }
  }

  const createBranch = async () => {
    if (!createName) return
    const result = await run({ kind: 'createBranch', name: createName, checkout: true })
    if (result.ok) close()
  }

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      trigger.current?.focus({ preventScroll: true })
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (rowCount && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((clampedActiveIndex + delta + rowCount) % rowCount)
      search.current?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Enter' && clampedActiveIndex >= 0 && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      const target = visibleBranches[clampedActiveIndex]
      if (target) void switchTo(target)
      else void createBranch()
    }
  }

  const uncommittedCount = status.staged + status.unstaged + status.untracked
  const networkAction = syncActions.find((action) => action.kind === pending)
  const progressLabel = networkAction && t(networkAction.progress)
  const popoverAnchor = anchorRef ?? composerAnchor ?? trigger

  const firstBranch = visibleBranches[0]
  const currentBranch = !searching && tab === 'local' && firstBranch?.name === status.branch ? firstBranch : null
  const otherBranches = currentBranch ? visibleBranches.slice(1) : visibleBranches

  const renderBranch = (branch: GitBranch, index: number) => {
    const { alreadyLocal, isCurrent, isLocal } = getBranchCapabilities(branch, status.branch, localNames)
    const switching = switchingBranch?.name === branch.name && switchingBranch.remote === branch.remote
    const highlighted = index === clampedActiveIndex
    const { prefix, leaf } = splitBranchName(branch.name)
    const title = [branch.name, alreadyLocal && t('git.alreadyLocal'), operationReason].filter(Boolean).join(' · ')
    return (
      <button
        key={`${branch.remote ?? ''}:${branch.name}`}
        type="button"
        data-branch-index={index}
        data-branch-name={branch.name}
        data-active={highlighted ? 'true' : 'false'}
        disabled={branchDisabled && !isCurrent}
        aria-disabled={isCurrent || undefined}
        tabIndex={isCurrent ? -1 : undefined}
        title={title}
        onMouseDown={(e) => e.preventDefault()}
        onMouseMove={() => setActiveIndex(index)}
        onFocus={() => setActiveIndex(index)}
        onClick={() => void switchTo(branch)}
        className={branchRow + (highlighted ? activeRow : '') + (branchDisabled && !isCurrent ? ' opacity-45' : '')}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          {switching ? (
            <Spinner size={13} className="shrink-0 text-accent" />
          ) : (
            <IconBranch size={13} className={`shrink-0 ${isCurrent ? 'text-accent' : 'text-ink-3'}`} aria-hidden="true" />
          )}
          <span className="min-w-0 truncate font-mono text-[13px]">
            {prefix && <span className="text-ink-3">{prefix}</span>}<span className="font-medium text-ink">{leaf}</span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[11px]">
          {isCurrent ? (
            <>
              {status.upstream && !!(status.ahead || status.behind) && (
                <span className="tabular-nums text-ink-3">
                  {status.ahead > 0 && `↑${status.ahead}`}{status.ahead > 0 && status.behind > 0 && ' '}{status.behind > 0 && `↓${status.behind}`}
                </span>
              )}
              <span className="inline-flex items-center gap-0.5 font-medium text-accent">
                {t('git.currentBadge')}
                <IconCheck size={12} aria-hidden="true" />
              </span>
            </>
          ) : highlighted && !branchDisabled ? (
            <span className="text-ink-2" aria-hidden="true">↵ {t(isLocal || alreadyLocal ? 'git.switchAction' : 'git.quickCheckout')}</span>
          ) : alreadyLocal ? (
            <span className="text-ink-3">{t('git.alreadyLocal')}</span>
          ) : null}
        </span>
      </button>
    )
  }

  return (
    <div className="ml-1 flex min-w-0 max-w-[45%] shrink-0">
      <button
        ref={trigger}
        type="button"
        data-git-branch-toggle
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
      {open && (
        <AnchoredPopover
          anchor={popoverAnchor}
          triggerRef={trigger}
          {...composerPopoverPosition}
          bare
          onClose={close}
          className="as-git-branch-popover rounded-[12px] border border-black/[0.11] bg-elevated shadow-[0_10px_30px_-8px_rgba(0,0,0,0.12),0_2px_8px_-2px_rgba(0,0,0,0.06)] dark:border-white/[0.10] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.55),0_2px_10px_-2px_rgba(0,0,0,0.35)]"
          label={t('git.branch')}
        >
          <div
            data-git-branch-popover
            onKeyDown={handlePanelKeyDown}
            className="@container/git-popover flex min-h-0 w-full flex-1 flex-col overflow-hidden"
          >
            {/* Section 1: 1-row minimal top bar (44px) */}
            <div className="flex h-[44px] shrink-0 items-center justify-between gap-3 border-b border-hairline px-3.5">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <IconSearch size={14} className="shrink-0 text-ink-3" aria-hidden="true" />
                <input
                  ref={search}
                  data-popover-autofocus
                  data-git-branch-search
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
                  value={query}
                  onChange={(e) => changeQuery(e.target.value)}
                  placeholder={t('git.quickSearch')}
                  aria-label={t('git.search')}
                />
                {query && (
                  <button
                    type="button"
                    data-git-search-clear
                    className="grid size-5 shrink-0 place-items-center rounded text-ink-3 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
                    aria-label={t('common.clear')}
                    title={t('common.clear')}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      changeQuery('')
                      search.current?.focus()
                    }}
                  >
                    <IconX size={12} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div role="tablist" aria-label={t('git.branch')} className="flex shrink-0 items-center rounded-lg bg-black/[0.045] p-0.5 dark:bg-white/[0.06]">
                {(['local', 'remote'] as const).map((scope) => {
                  const selected = !searching && tab === scope
                  const count = scope === 'local' ? localCount : remoteCount
                  return (
                    <button
                      key={scope}
                      type="button"
                      role="tab"
                      data-git-tab={scope}
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setTab(scope)
                        changeQuery('')
                      }}
                      className={`flex h-7 items-center gap-1 rounded-md px-2 text-[12px] whitespace-nowrap tabular-nums transition-colors ${
                        selected
                          ? 'bg-white font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-[#2c2f36] dark:shadow-[0_1px_2px_rgba(0,0,0,0.35)]'
                          : 'text-ink-3 hover:bg-(--as-hover-bg) hover:text-ink'
                      }`}
                    >
                      <span>{t(scope === 'local' ? 'git.filterLocal' : 'git.filterRemote')}</span>
                      <span className="text-[11px] text-ink-3">{count}</span>
                    </button>
                  )
                })}
              </div>

              <div className="flex shrink-0 items-center gap-0.5 border-l border-hairline pl-2.5">
                {syncActions.map(({ kind, Icon, progress }) => {
                  const active = kind === pending
                  const label = t(kind === 'push' && !status.upstream ? 'git.publish' : `git.${kind}`)
                  const count = kind === 'pull' && status.behind ? `↓${status.behind}` : kind === 'push' && status.ahead ? `↑${status.ahead}` : ''
                  const unavailable = kind === 'pull' ? !status.upstream
                    : kind === 'push' ? !status.branch || (!status.upstream && !status.remotes.includes('origin')) : !status.remotes.length
                  const blocked = kind === 'fetch' ? undefined : operationReason
                  return (
                    <button
                      key={kind}
                      type="button"
                      data-git-sync={kind}
                      disabled={disabled || unavailable || !!blocked}
                      aria-label={active ? t(progress) : label}
                      title={active ? t(progress) : blocked ?? [label, count].filter(Boolean).join(' ')}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void runSync(kind)}
                      className={`flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors enabled:hover:bg-(--as-hover-bg) enabled:hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${active ? 'disabled:opacity-100!' : ''}`}
                    >
                      {active ? <Spinner size={13} className="shrink-0 text-ink-2" /> : <Icon size={13} className="shrink-0 text-ink-2" aria-hidden="true" />}
                      <span className="hidden @min-[620px]/git-popover:inline">{label}</span>
                      {!active && count && (
                        <span className="hidden text-[10.5px] tabular-nums text-ink-3 @min-[620px]/git-popover:inline">{count}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            <div ref={listRef} className="as-git-branch-list min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1.5">
              {operationReason && (
                <p className="mb-1.5 px-2.5 text-[11.5px] text-warn">{operationReason}</p>
              )}
              {visibleBranches.length > 0 ? (
                <>
                  {currentBranch && (
                    <div>
                      <h3 className={groupHeading}>{t('git.quickCurrent')}</h3>
                      {renderBranch(currentBranch, 0)}
                    </div>
                  )}
                  {otherBranches.length > 0 && (
                    <div>
                      {!searching && <h3 className={groupHeading}>{t(tab === 'local' ? 'git.quickLocal' : 'git.quickRemote')}</h3>}
                      {/* Wide composer: 2 columns; narrow: 1 column. Arrow keys still walk the flat order. */}
                      <div data-git-branch-grid className={branchGrid}>
                        {otherBranches.map((branch, index) => renderBranch(branch, index + Number(!!currentBranch)))}
                      </div>
                    </div>
                  )}
                </>
              ) : createName ? (
                <button
                  type="button"
                  data-git-create-branch
                  data-branch-index={0}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void createBranch()}
                  className={branchRow + activeRow}
                  title={t('git.quickCreate', { name: createName })}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <IconPlus size={14} className="shrink-0 text-accent" aria-hidden="true" />
                    <span className="truncate text-[13px] font-medium text-ink">{t('git.quickCreate', { name: createName })}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-ink-3" aria-hidden="true">↵</span>
                </button>
              ) : (
                <div className="py-5 text-center text-[12px] text-ink-3">
                  {!searching && tab === 'remote' ? t('git.noRemoteBranches') : t('git.noBranches')}
                </div>
              )}
            </div>

            {/* Section 3: 1-row slim footer (38px) */}
            <div
              data-git-branch-footer
              className="flex h-[38px] shrink-0 items-center justify-between gap-3 border-t border-hairline bg-[#F7F7F8] px-3.5 dark:bg-[#16171A]"
            >
              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  data-git-changes-btn
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    close()
                    onViewChanges()
                  }}
                  className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 -ml-1.5 text-[12px] text-ink-2 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
                >
                  <IconFile size={13.5} className="shrink-0 text-ink-2" aria-hidden="true" />
                  <span className="truncate">{t(status.dirty ? 'git.uncommittedChanges' : 'git.workingTreeClean')}</span>
                  {status.dirty && (
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] tabular-nums text-ink-2">
                      {uncommittedCount > 0 && <span>{uncommittedCount}</span>}
                      <span className="size-1.5 rounded-full bg-warn" aria-hidden="true" />
                    </span>
                  )}
                </button>
                <span className="hidden min-w-0 whitespace-nowrap text-[11px] text-ink-3 @min-[680px]/git-popover:inline-flex">
                  <span className="truncate">{t('git.quickKeys')}</span>
                </span>
              </div>
              <button
                type="button"
                data-git-history-btn
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  close()
                  onViewHistory()
                }}
                className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 -mr-1.5 text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
              >
                <span>{t('git.branchesAndHistory')}</span>
                <IconArrowRight size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
              </button>
            </div>
          </div>
        </AnchoredPopover>
      )}
    </div>
  )
}
