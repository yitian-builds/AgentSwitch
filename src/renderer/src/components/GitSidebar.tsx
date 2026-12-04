import { usePopoverLayer } from './common'
import { menuItemCls, menuSepCls, menuSurface } from '../lib/ui'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { GitBranch, GitMutation, GitRemote, GitStashEntry, GitTag } from '@shared/types'
import { useEscape } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { buildBranchTree, filterBranches, type BranchTreeNode, type BranchViewMode } from '../lib/gitBranches'
import {
  buildLocalBranchMenuItems,
  buildRemoteBranchMenuItems,
  buildStashMenuItems,
  buildTagMenuItems,
  groupRemoteBranchTrees,
  isGitTagsSectionExpanded,
  shouldTriggerDoubleClickSwitch,
  sortGitTagsDesc,
  type GitSidebarActionId,
  type GitSidebarMenuItem
} from '../lib/gitSidebar'
import {
  clampGitSidebarWidth,
  GIT_SIDEBAR_DEFAULT_W,
  loadGitSidebarWidth,
  saveGitSidebarWidth
} from '../lib/gitWorkbenchLayout'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import type { ProjectGitTools } from '../state/useProjectGit'
import { EditorResizeHandle } from './EditorResizeHandle'
import { BranchActionForm, CreateBranchForm, GitTagForm, RemoteForm, StashPushForm, type BranchFormAction } from './GitBranchForms'
import { gitOperationReason } from './GitConflicts'
import { IconArchive, IconBranch, IconCheck, IconChevronDown, IconFile, IconFolder, IconFolderTree, IconPlus, IconSearch, IconTag, IconX } from './icons'

const SIDEBAR_VIEW_KEY = 'agentswitch.gitGraph.sidebarView'

function readSidebarView(): BranchViewMode {
  try {
    return localStorage.getItem(SIDEBAR_VIEW_KEY) === 'flat' ? 'flat' : 'tree'
  } catch {
    return 'tree'
  }
}

export type GitWorkbenchView = 'working-copy' | 'history'

type ContextTarget =
  | { kind: 'localBranch'; branch: GitBranch }
  | { kind: 'remoteBranch'; branch: GitBranch }
  | { kind: 'tag'; tag: GitTag }
  | { kind: 'remote'; remote: GitRemote }
  | { kind: 'stash'; stash: GitStashEntry }

type SidebarModal =
  | { kind: 'createBranch'; baseBranch?: string; startPoint?: string; startLabel?: string }
  | { kind: 'branchAction'; action: BranchFormAction; branch: GitBranch }
  | { kind: 'createTag' }
  | { kind: 'remote'; remote?: GitRemote }
  | { kind: 'stashPush' }

const rowBase =
  'group flex h-[27px] w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[12px] transition-colors select-none'
const moreBtn =
  'grid size-5 shrink-0 place-items-center rounded text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/[0.07] hover:text-ink dark:hover:bg-white/[0.1]'

function DotsIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  )
}

export interface GitSidebarProps {
  dir: string
  activeView: GitWorkbenchView
  onSelectView: (view: GitWorkbenchView) => void
  allBranchesRef: string
  selectedRef: string
  onSelectRef: (ref: string) => void
  uncommittedCount: number
  tools: ProjectGitTools | null
  gitRevision: number
  fallbackBranches: readonly GitBranch[]
  containerWidth?: number
}

export function GitSidebar({
  dir,
  activeView,
  onSelectView,
  allBranchesRef,
  selectedRef,
  onSelectRef,
  uncommittedCount,
  tools,
  gitRevision,
  fallbackBranches,
  containerWidth
}: GitSidebarProps) {
  const { confirm, toast } = useAppActions()
  const [width, setWidth] = useState(() => loadGitSidebarWidth())
  const [query, setQuery] = useState('')
  const [viewMode, setViewMode] = useState<BranchViewMode>(readSidebarView)
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set())
  const [tagsOverrideExpanded, setTagsOverrideExpanded] = useState<boolean | null>(null)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set())
  const [tags, setTags] = useState<GitTag[]>([])
  const [remotes, setRemotes] = useState<GitRemote[]>([])
  const [stashes, setStashes] = useState<GitStashEntry[]>([])
  const [menu, setMenu] = useState<{ target: ContextTarget; x: number; y: number } | null>(null)
  const [modal, setModal] = useState<SidebarModal | null>(null)
  const [metaTick, setMetaTick] = useState(0)

  const status = tools?.status ?? null
  const branches = status?.branches ?? fallbackBranches
  const currentBranch = status?.branch ?? null
  const disabled = tools?.disabled ?? true
  const operationReason = status ? gitOperationReason(status.inProgress) : undefined
  const branchDisabled = disabled || !!operationReason
  const effectiveWidth = clampGitSidebarWidth(width, containerWidth)

  const resize = (next: number) => {
    const clamped = clampGitSidebarWidth(next, containerWidth)
    setWidth(clamped)
    saveGitSidebarWidth(clamped)
  }

  const toggleViewMode = () => {
    const next: BranchViewMode = viewMode === 'tree' ? 'flat' : 'tree'
    setViewMode(next)
    try { localStorage.setItem(SIDEBAR_VIEW_KEY, next) } catch { /* ignore */ }
  }

  useEffect(() => {
    let active = true
    void window.agentswitch.git.tags(dir).then((res) => {
      if (active && res.ok) setTags(sortGitTagsDesc(res.tags))
    }).catch(() => {})
    void window.agentswitch.git.remotes(dir).then((res) => {
      if (active && res.ok) setRemotes(res.remotes)
    }).catch(() => {})
    void window.agentswitch.git.stashes(dir).then((res) => {
      if (active && res.ok) setStashes(res.stashes)
    }).catch(() => {})
    return () => { active = false }
  }, [dir, gitRevision, metaTick])

  const localNames = useMemo(
    () => new Set(branches.filter((b) => b.remote === null).map((b) => b.name)),
    [branches]
  )
  const localBranches = useMemo(
    () => filterBranches(branches, query, 'local', currentBranch),
    [branches, query, currentBranch]
  )
  const localTree = useMemo(
    () => buildBranchTree(localBranches, currentBranch, 'local'),
    [localBranches, currentBranch]
  )
  const remoteNames = useMemo(() => {
    const names = new Set<string>(remotes.map((r) => r.name))
    for (const r of status?.remotes ?? []) names.add(r)
    for (const b of branches) if (b.remote) names.add(b.remote)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [remotes, status?.remotes, branches])

  const remoteGroups = useMemo(
    () => groupRemoteBranchTrees(branches, remoteNames, query),
    [branches, remoteNames, query]
  )
  const sortedTags = useMemo(() => sortGitTagsDesc(tags), [tags])
  const filteredTags = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? sortedTags.filter((tag) => tag.name.toLowerCase().includes(q)) : sortedTags
  }, [sortedTags, query])

  const searching = query.trim().length > 0
  const isSectionOpen = (key: string): boolean => {
    if (key === 'tags') {
      return isGitTagsSectionExpanded({
        totalTagCount: sortedTags.length,
        searching,
        matchedTagCount: filteredTags.length,
        userOverrideExpanded: tagsOverrideExpanded
      })
    }
    return searching || !collapsedSections.has(key)
  }

  const toggleSection = (key: string) => {
    if (key === 'tags') {
      const currentlyOpen = isSectionOpen('tags')
      setTagsOverrideExpanded(!currentlyOpen)
      return
    }
    setCollapsedSections((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const toggleFolder = (id: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const switchBranch = async (branch: GitBranch) => {
    if (!tools || !shouldTriggerDoubleClickSwitch(branch, currentBranch, branchDisabled)) return
    const localName = branch.remote === null ? branch.name : branch.name.slice(branch.remote.length + 1)
    const alreadyLocal = branch.remote !== null && localNames.has(localName)
    const op: Extract<GitMutation, { kind: 'switch' }> = {
      kind: 'switch',
      name: alreadyLocal ? localName : branch.name,
      remote: alreadyLocal ? null : branch.remote
    }
    const res = await tools.run(op)
    if (res.ok || res.code !== 'switchChanges') return
    if (await confirm({
      title: t('git.errSwitchChanges'),
      message: t('git.autoStashConfirm', { name: op.name }),
      confirmLabel: t('git.autoStashSwitch')
    })) {
      await tools.run({ ...op, autoStash: true })
    }
  }

  const deleteBranch = async (branch: GitBranch) => {
    if (!tools) return
    const title = t(branch.remote ? 'git.deleteRemoteBranch' : 'git.deleteBranch')
    if (!(await confirm({
      title,
      message: t(branch.remote ? 'git.deleteRemoteBranchConfirm' : 'git.deleteBranchConfirm', { name: branch.name }),
      confirmLabel: title,
      destructive: true
    }))) return
    if (branch.remote !== null) {
      await tools.run({ kind: 'deleteRemoteBranch', remote: branch.remote, branch: branch.name.slice(branch.remote.length + 1) })
      return
    }
    const res = await tools.run({ kind: 'deleteBranch', name: branch.name })
    const forceLabel = t('git.forceDeleteBranch')
    if (!res.ok && res.code === 'branchNotMerged' && await confirm({
      title: forceLabel,
      message: t('git.forceDeleteBranchConfirm', { name: branch.name }),
      confirmLabel: forceLabel,
      destructive: true
    })) {
      await tools.run({ kind: 'deleteBranch', name: branch.name, force: true })
    }
  }

  const copyText = (text: string) => {
    void window.agentswitch.sys.copy(text).then(() => {
      toast({ kind: 'info', title: t('common.copied') })
    }).catch(() => {})
  }

  const openMenuAt = (event: MouseEvent, target: ContextTarget) => {
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    const x = event.type === 'contextmenu' ? event.clientX : rect.right
    const y = event.type === 'contextmenu' ? event.clientY : rect.bottom + 2
    setMenu({ target, x, y })
  }

  const runContextAction = async (id: GitSidebarActionId) => {
    const current = menu
    setMenu(null)
    if (!current) return
    const { target } = current

    if (target.kind === 'localBranch' || target.kind === 'remoteBranch') {
      const { branch } = target
      const baseRef = branch.remote === null ? `refs/heads/${branch.name}` : `refs/remotes/${branch.name}`
      switch (id) {
        case 'switch':
        case 'checkoutRemote':
          await switchBranch(branch)
          return
        case 'createBranch':
          setModal({ kind: 'createBranch', baseBranch: baseRef })
          return
        case 'merge':
          setModal({ kind: 'branchAction', action: 'merge', branch })
          return
        case 'rename':
          setModal({ kind: 'branchAction', action: 'rename', branch })
          return
        case 'setUpstream':
          setModal({ kind: 'branchAction', action: 'upstream', branch })
          return
        case 'copyName':
          copyText(branch.name)
          return
        case 'deleteLocal':
        case 'deleteRemote':
          await deleteBranch(branch)
          return
      }
    }

    if (target.kind === 'tag') {
      const { tag } = target
      switch (id) {
        case 'checkoutTag':
          if (tools && tag.hash) await tools.run({ kind: 'checkoutCommit', hash: tag.hash })
          return
        case 'createBranchFromTag':
          if (tag.hash) setModal({ kind: 'createBranch', startPoint: tag.hash, startLabel: tag.name })
          return
        case 'copyName':
          copyText(tag.name)
          return
        case 'pushTag':
          if (tools && remoteNames[0]) {
            await tools.run({ kind: 'pushTag', name: tag.name, remote: remoteNames[0] })
          }
          return
        case 'deleteTag': {
          if (!tools) return
          const title = t('git.deleteTag')
          if (await confirm({ title, confirmLabel: title, message: t('git.deleteTagConfirm', { name: tag.name }), destructive: true })) {
            const res = await tools.run({ kind: 'deleteTag', name: tag.name })
            if (res.ok) setMetaTick((n) => n + 1)
          }
          return
        }
      }
    }

    if (target.kind === 'remote') {
      if (id === 'editRemote') {
        setModal({ kind: 'remote', remote: target.remote })
        return
      }
      if (id === 'removeRemote' && tools) {
        const title = t('git.removeRemote')
        if (await confirm({ title, confirmLabel: title, message: t('git.removeRemoteConfirm', { name: target.remote.name }), destructive: true })) {
          const res = await tools.run({ kind: 'removeRemote', name: target.remote.name })
          if (res.ok) setMetaTick((n) => n + 1)
        }
      }
    }

    if (target.kind === 'stash' && tools) {
      const { stash } = target
      if (id === 'stashApply') {
        const res = await tools.run({ kind: 'stashApply', ref: stash.ref, expectedHash: stash.hash })
        if (res.ok) setMetaTick((n) => n + 1)
        return
      }
      if (id === 'stashPop') {
        const res = await tools.run({ kind: 'stashPop', ref: stash.ref, expectedHash: stash.hash })
        if (res.ok) setMetaTick((n) => n + 1)
        return
      }
      if (id === 'stashDrop') {
        const title = t('git.stashDropAction')
        if (await confirm({ title, confirmLabel: title, message: `${stash.ref}: ${stash.message}`, destructive: true })) {
          const res = await tools.run({ kind: 'stashDrop', ref: stash.ref, expectedHash: stash.hash })
          if (res.ok) setMetaTick((n) => n + 1)
        }
      }
    }
  }

  const renderBranchRow = (branch: GitBranch, displayLabel: string, depth: number): ReactNode => {
    const isLocal = branch.remote === null
    const isCurrent = isLocal && branch.name === currentBranch
    const refValue = isLocal ? `refs/heads/${branch.name}` : `refs/remotes/${branch.name}`
    const selected = activeView === 'history' && selectedRef === refValue
    const target: ContextTarget = isLocal ? { kind: 'localBranch', branch } : { kind: 'remoteBranch', branch }

    return (
      <div
        key={branch.name}
        style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
        onClick={() => {
          onSelectView('history')
          onSelectRef(refValue)
        }}
        onDoubleClick={() => void switchBranch(branch)}
        onContextMenu={(e) => openMenuAt(e, target)}
        title={branch.name}
        className={`${rowBase} cursor-default ${
          selected
            ? 'bg-(--git-tier-2) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
            : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
        }`}
      >
        {isCurrent ? (
          <IconCheck size={12} className="shrink-0 text-accent" aria-hidden="true" />
        ) : (
          <IconBranch size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
        )}
        <span className={`min-w-0 flex-1 truncate ${isCurrent ? 'font-semibold text-ink' : ''}`}>
          {displayLabel}
        </span>
        {isCurrent && status?.upstream && !!(status.ahead || status.behind) && (
          <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-3 group-hover:hidden">
            {status.ahead > 0 && `↑${status.ahead}`}
            {status.ahead > 0 && status.behind > 0 && ' '}
            {status.behind > 0 && `↓${status.behind}`}
          </span>
        )}
        {tools && (
          <button
            type="button"
            className={moreBtn}
            aria-label={t('git.branchActions', { name: branch.name })}
            onClick={(e) => openMenuAt(e, target)}
          >
            <DotsIcon />
          </button>
        )}
      </div>
    )
  }

  const renderTreeNodes = (nodes: readonly BranchTreeNode[], depth = 0): ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'branch') return renderBranchRow(node.branch, node.displayName, depth)
      const expanded = searching || !collapsedFolders.has(node.id)
      return (
        <div key={node.id}>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => toggleFolder(node.id)}
            style={depth > 0 ? { paddingLeft: 8 + depth * 14 } : undefined}
            className={`${rowBase} text-ink-2 hover:bg-black/[0.04] hover:text-ink dark:hover:bg-white/[0.05]`}
          >
            <IconChevronDown size={11} className={`shrink-0 text-ink-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
            <IconFolder size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
            <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-3">{node.branchCount}</span>
          </button>
          {expanded && renderTreeNodes(node.children, depth + 1)}
        </div>
      )
    })

  const sectionHeader = (
    key: string,
    title: string,
    count?: number,
    onAdd?: { title: string; run: () => void }
  ) => {
    const open = isSectionOpen(key)
    return (
      <div className="group flex h-6 items-center gap-1 px-2 text-[11px] font-semibold tracking-wide text-ink-3 uppercase select-none">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => toggleSection(key)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-ink-2"
        >
          <IconChevronDown size={10} className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
          <span className="truncate">{title}</span>
        </button>
        {onAdd && tools && (
          <button
            type="button"
            disabled={disabled}
            title={onAdd.title}
            aria-label={onAdd.title}
            onClick={onAdd.run}
            className="grid size-4 shrink-0 place-items-center rounded text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/[0.07] hover:text-ink disabled:opacity-40 dark:hover:bg-white/[0.1]"
          >
            <IconPlus size={11} />
          </button>
        )}
        {count !== undefined && <span className="ml-auto shrink-0 font-normal tabular-nums">{count}</span>}
      </div>
    )
  }

  return (
    <>
      <aside
        style={{ width: effectiveWidth }}
        className="relative flex h-full shrink-0 flex-col border-r border-hairline bg-(--git-tier-0) select-none"
        aria-label={t('git.branchManager')}
      >
        <EditorResizeHandle edge="right" size={effectiveWidth} onResize={resize} onReset={() => resize(GIT_SIDEBAR_DEFAULT_W)} />

        {/* Compact top filter + Tree/Flat toggle with clear tooltip and active state */}
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline px-2">
          <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-hairline bg-(--git-tier-2) px-2 transition-colors focus-within:border-(--as-border-strong)">
            <IconSearch size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('git.sidebarFilterPlaceholder')}
              aria-label={t('git.sidebarFilterPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[11.5px] text-ink outline-none placeholder:text-ink-3"
            />
            {query && (
              <button
                type="button"
                aria-label={t('common.clear')}
                title={t('common.clear')}
                onClick={() => setQuery('')}
                className="grid size-4 shrink-0 place-items-center rounded text-ink-3 hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
              >
                <IconX size={10} />
              </button>
            )}
          </label>
          <button
            type="button"
            onClick={toggleViewMode}
            aria-pressed={viewMode === 'tree'}
            title={viewMode === 'tree' ? t('git.viewTreeTooltip') : t('git.viewFlatTooltip')}
            aria-label={viewMode === 'tree' ? t('git.viewTreeTooltip') : t('git.viewFlatTooltip')}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              viewMode === 'tree'
                ? 'border-(--as-border-strong) bg-(--git-tier-2) text-ink'
                : 'border-transparent text-ink-3 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
            }`}
          >
            <IconFolderTree size={12} aria-hidden="true" />
            <span>{viewMode === 'tree' ? t('git.viewTree') : t('git.viewFlat')}</span>
          </button>
        </div>

        {/* 5 collapsible SourceTree sections */}
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-1.5 py-2">
          {/* 1. Workspace */}
          <div>
            {sectionHeader('workspace', t('git.sidebarWorkspace'))}
            {isSectionOpen('workspace') && (
              <div className="mt-0.5 space-y-px">
                <button
                  type="button"
                  onClick={() => onSelectView('working-copy')}
                  className={`${rowBase} ${
                    activeView === 'working-copy'
                      ? 'bg-(--git-tier-2) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
                      : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
                  }`}
                >
                  <IconFile size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('git.fileStatus')}</span>
                  {uncommittedCount > 0 && (
                    <span className="ml-auto shrink-0 rounded-full bg-warn-soft px-1.5 py-px text-[10.5px] font-medium tabular-nums text-warn">
                      {uncommittedCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onSelectView('history')
                    if (selectedRef !== allBranchesRef) onSelectRef(allBranchesRef)
                  }}
                  className={`${rowBase} ${
                    activeView === 'history' && selectedRef === allBranchesRef
                      ? 'bg-(--git-tier-2) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
                      : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
                  }`}
                >
                  <IconBranch size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('git.historyView')}</span>
                </button>
              </div>
            )}
          </div>

          {/* 2. Local Branches */}
          <div>
            {sectionHeader(
              'branches',
              t('git.local'),
              localBranches.length,
              !branchDisabled ? { title: t('git.createBranch'), run: () => setModal({ kind: 'createBranch' }) } : undefined
            )}
            {isSectionOpen('branches') && (
              <div className="mt-0.5 space-y-px">
                {localBranches.length > 0
                  ? viewMode === 'tree'
                    ? renderTreeNodes(localTree)
                    : localBranches.map((b) => renderBranchRow(b, b.name, 0))
                  : <p className="px-2 py-1 text-[11.5px] text-ink-3">{t('git.noBranches')}</p>}
              </div>
            )}
          </div>

          {/* 3. Tags */}
          <div>
            {sectionHeader(
              'tags',
              t('git.tags'),
              searching ? filteredTags.length : sortedTags.length,
              status?.headCommit ? { title: t('git.createTag'), run: () => setModal({ kind: 'createTag' }) } : undefined
            )}
            {isSectionOpen('tags') && (
              <div className="mt-0.5 space-y-px">
                {filteredTags.length > 0 ? filteredTags.map((tag) => {
                  const refValue = `refs/tags/${tag.name}`
                  const selected = activeView === 'history' && selectedRef === refValue
                  const target: ContextTarget = { kind: 'tag', tag }
                  return (
                    <div
                      key={tag.name}
                      onClick={() => {
                        onSelectView('history')
                        onSelectRef(refValue)
                      }}
                      onContextMenu={(e) => openMenuAt(e, target)}
                      title={[tag.name, tag.shortHash, tag.message].filter(Boolean).join(' · ')}
                      className={`${rowBase} cursor-default ${
                        selected
                          ? 'bg-(--git-tier-2) font-medium text-ink shadow-[inset_0_0_0_1px_var(--as-border-hairline)]'
                          : 'text-ink-2 hover:bg-black/[0.045] hover:text-ink dark:hover:bg-white/[0.06]'
                      }`}
                    >
                      <IconTag size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate tabular-nums">{tag.name}</span>
                      {tools && (
                        <button
                          type="button"
                          className={moreBtn}
                          aria-label={tag.name}
                          onClick={(e) => openMenuAt(e, target)}
                        >
                          <DotsIcon />
                        </button>
                      )}
                    </div>
                  )
                }) : <p className="px-2 py-1 text-[11.5px] text-ink-3">{t('git.noTags')}</p>}
              </div>
            )}
          </div>

          {/* 4. Remotes */}
          <div>
            {sectionHeader(
              'remotes',
              t('git.remotes'),
              remoteGroups.reduce((sum, g) => sum + g.branches.length, 0),
              { title: t('git.addRemote'), run: () => setModal({ kind: 'remote' }) }
            )}
            {isSectionOpen('remotes') && (
              <div className="mt-0.5 space-y-px">
                {remoteGroups.length > 0 ? remoteGroups.map((group) => {
                  const remoteId = `remote-root:${group.remote}`
                  const expanded = searching || !collapsedFolders.has(remoteId)
                  const remoteObj = remotes.find((r) => r.name === group.remote)
                  const remoteTarget: ContextTarget | null = remoteObj ? { kind: 'remote', remote: remoteObj } : null
                  return (
                    <div key={group.remote}>
                      <div
                        onContextMenu={(e) => remoteTarget && openMenuAt(e, remoteTarget)}
                        className={`${rowBase} text-ink-2 hover:bg-black/[0.04] hover:text-ink dark:hover:bg-white/[0.05]`}
                      >
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={() => toggleFolder(remoteId)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <IconChevronDown size={11} className={`shrink-0 text-ink-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
                          <span className="min-w-0 flex-1 truncate font-medium">{group.remote}</span>
                        </button>
                        {tools && remoteTarget && (
                          <button
                            type="button"
                            className={moreBtn}
                            aria-label={group.remote}
                            onClick={(e) => openMenuAt(e, remoteTarget)}
                          >
                            <DotsIcon />
                          </button>
                        )}
                        <span className={`ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-3 ${tools && remoteTarget ? 'group-hover:hidden' : ''}`}>
                          {group.branches.length}
                        </span>
                      </div>
                      {expanded && (
                        viewMode === 'tree'
                          ? renderTreeNodes(group.tree, 1)
                          : group.branches.map((b) => renderBranchRow(b, b.name.slice(group.remote.length + 1), 1))
                      )}
                    </div>
                  )
                }) : <p className="px-2 py-1 text-[11.5px] text-ink-3">{t('git.noRemotes')}</p>}
              </div>
            )}
          </div>

          {/* 5. Stashes */}
          <div>
            {sectionHeader(
              'stashes',
              t('git.stashesSection'),
              stashes.length,
              uncommittedCount > 0 ? { title: t('git.stashNow'), run: () => setModal({ kind: 'stashPush' }) } : undefined
            )}
            {isSectionOpen('stashes') && (
              <div className="mt-0.5 space-y-px">
                {stashes.length > 0 ? stashes.map((stash) => {
                  const target: ContextTarget = { kind: 'stash', stash }
                  return (
                    <div
                      key={stash.ref + ':' + stash.hash}
                      onContextMenu={(e) => openMenuAt(e, target)}
                      title={`${stash.ref}: ${stash.message}`}
                      className={`${rowBase} cursor-default text-ink-2 hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.06]`}
                    >
                      <IconArchive size={12} className="shrink-0 text-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{stash.message || stash.ref}</span>
                      {tools && (
                        <button
                          type="button"
                          className={moreBtn}
                          aria-label={stash.ref}
                          onClick={(e) => openMenuAt(e, target)}
                        >
                          <DotsIcon />
                        </button>
                      )}
                    </div>
                  )
                }) : <p className="px-2 py-1 text-[11.5px] text-ink-3">{t('git.noStashes')}</p>}
              </div>
            )}
          </div>
        </div>
      </aside>

      {menu && (
        <SidebarContextMenu
          menu={menu}
          currentBranch={currentBranch}
          hasRemotes={remoteNames.length > 0}
          disabled={disabled}
          branchDisabled={branchDisabled}
          onClose={() => setMenu(null)}
          onSelect={(id) => void runContextAction(id)}
        />
      )}

      {tools && modal?.kind === 'createBranch' && (
        <CreateBranchForm
          status={tools.status}
          initialBaseBranch={modal.baseBranch}
          startPoint={modal.startPoint}
          startLabel={modal.startLabel}
          run={tools.run}
          disabled={branchDisabled}
          onClose={() => setModal(null)}
        />
      )}
      {tools && modal?.kind === 'branchAction' && (
        <BranchActionForm
          action={modal.action}
          branch={modal.branch}
          status={tools.status}
          disabled={disabled}
          run={tools.run}
          onClose={() => setModal(null)}
        />
      )}
      {tools && modal?.kind === 'createTag' && (
        <GitTagForm
          run={tools.run}
          disabled={disabled}
          onSaved={() => setMetaTick((n) => n + 1)}
          onClose={() => setModal(null)}
        />
      )}
      {tools && modal?.kind === 'remote' && (
        <RemoteForm
          remote={modal.remote}
          run={tools.run}
          disabled={disabled}
          onSaved={() => setMetaTick((n) => n + 1)}
          onClose={() => setModal(null)}
        />
      )}
      {tools && modal?.kind === 'stashPush' && (
        <StashPushForm
          run={tools.run}
          disabled={branchDisabled}
          onSaved={() => setMetaTick((n) => n + 1)}
          onClose={() => setModal(null)}
        />
      )}
    </>
  )
}

function SidebarContextMenu({
  menu,
  currentBranch,
  hasRemotes,
  disabled,
  branchDisabled,
  onClose,
  onSelect
}: {
  menu: { target: ContextTarget; x: number; y: number }
  currentBranch: string | null
  hasRemotes: boolean
  disabled: boolean
  branchDisabled: boolean
  onClose: () => void
  onSelect: (id: GitSidebarActionId) => void
}) {
  const menuLayer = usePopoverLayer('contextMenu')
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useEscape(onClose, true)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => {
      setPos(
        clampMenuPosition({
          anchorX: menu.x,
          anchorY: menu.y,
          menuWidth: el.offsetWidth,
          menuHeight: el.offsetHeight,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: 8
        })
      )
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    window.addEventListener('resize', fit)
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [menu.x, menu.y])

  useEffect(() => {
    const onDown = (event: globalThis.MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [onClose])

  const items: GitSidebarMenuItem[] =
    menu.target.kind === 'localBranch'
      ? buildLocalBranchMenuItems(menu.target.branch, currentBranch)
      : menu.target.kind === 'remoteBranch'
        ? buildRemoteBranchMenuItems(currentBranch)
        : menu.target.kind === 'tag'
          ? buildTagMenuItems(hasRemotes)
          : menu.target.kind === 'stash'
            ? buildStashMenuItems()
            : [
                { kind: 'item', id: 'editRemote' },
                { kind: 'item', id: 'removeRemote', destructive: true }
              ]

  const labelFor = (id: GitSidebarActionId): string => {
    const targetName =
      menu.target.kind === 'localBranch' || menu.target.kind === 'remoteBranch'
        ? menu.target.branch.name
        : menu.target.kind === 'tag'
          ? menu.target.tag.name
          : menu.target.kind === 'stash'
            ? menu.target.stash.ref
            : menu.target.remote.name
    switch (id) {
      case 'switch': return t('git.switchToBranch', { name: targetName })
      case 'checkoutRemote': return t('git.checkoutAsLocal')
      case 'createBranch': return t('git.branchFromHere')
      case 'merge': return t('git.mergeInto', { name: currentBranch ?? '' })
      case 'rename': return t('git.renameBranch')
      case 'setUpstream': return t('git.setUpstream')
      case 'copyName': return menu.target.kind === 'tag' ? t('git.copyTagName') : t('git.copyBranchName')
      case 'deleteLocal': return t('git.deleteBranch')
      case 'deleteRemote': return t('git.deleteRemoteBranch')
      case 'checkoutTag': return t('git.checkoutTag')
      case 'createBranchFromTag': return t('git.branchFromTag')
      case 'pushTag': return t('git.pushTag')
      case 'deleteTag': return t('git.deleteTag')
      case 'editRemote': return t('git.editRemote')
      case 'removeRemote': return t('git.removeRemote')
      case 'stashApply': return t('git.stashApplyAction')
      case 'stashPop': return t('git.stashPopAction')
      case 'stashDrop': return t('git.stashDropAction')
    }
  }

  const isActionDisabled = (id: GitSidebarActionId): boolean => {
    if (id === 'copyName') return false
    if (['switch', 'checkoutRemote', 'createBranch', 'merge', 'checkoutTag', 'createBranchFromTag', 'stashApply', 'stashPop'].includes(id)) {
      return branchDisabled
    }
    return disabled
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      style={{
        left: pos?.left ?? menu.x,
        top: pos?.top ?? menu.y,
        visibility: pos ? 'visible' : 'hidden'
      }}
      className={`${menuSurface} ${menuLayer}`}
    >
      {items.map((entry, idx) =>
        entry.kind === 'divider' ? (
          <div key={`div:${idx}`} role="separator" className={menuSepCls} />
        ) : (() => {
          const text = labelFor(entry.id)
          const previous = items[idx - 1]
          return (
            <div key={entry.id}>
              {entry.destructive && previous?.kind === 'item' && !previous.destructive && <div role="separator" className={menuSepCls} />}
            <button
              type="button"
              role="menuitem"
              title={text}
              disabled={isActionDisabled(entry.id)}
              onClick={() => onSelect(entry.id)}
              className={menuItemCls(entry.destructive)}
            >
              <span className="min-w-0 flex-1 truncate whitespace-nowrap">{text}</span>
            </button>
            </div>
          )
        })()
      )}
    </div>,
    document.body
  )
}
