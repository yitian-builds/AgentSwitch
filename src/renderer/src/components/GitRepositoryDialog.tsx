import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { GitBranch, GitMergeMode, GitMutation, GitPullStrategy, GitRemote, GitResult, GitStatus, GitTag } from '@shared/types'
import { buildBranchTree, filterBranches, getBranchCapabilities, isInvalidBranchName, type BranchFilterScope, type BranchTreeNode, type BranchViewMode } from '../lib/gitBranches'
import { btnPrimary, btnSecondary } from '../lib/ui'
import { useApp } from '../state/AppContext'
import { currentLocale, t } from '../state/i18n'
import { setSetting, useSettings } from '../state/settings'
import type { ProjectGitTools, RunGit } from '../state/useProjectGit'
import { Modal, Segmented } from './common'
import { gitBranchLabel, gitInput } from './GitBranchMenu'
import { gitOperationReason } from './GitConflicts'
import { IconBranch, IconChevronDown, IconFolder, IconPlus, IconSearch, IconX, Spinner } from './icons'

const BRANCH_VIEW_KEY = 'agentswitch.branchViewMode'
function readBranchViewMode(): BranchViewMode {
  try {
    return localStorage.getItem(BRANCH_VIEW_KEY) === 'flat' ? 'flat' : 'tree'
  } catch {
    return 'tree'
  }
}

const action = 'rounded-md px-2 py-1 text-[12px] text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-45'
const label = 'block space-y-1 text-[12px] font-medium text-ink-2'
export type GitRepositoryTab = 'branches' | 'tags' | 'remotes'
type TagSource = 'local' | 'fetch' | 'push'
type RepoStatus = Extract<GitStatus, { repo: true }>
type BranchFormAction = 'rename' | 'upstream' | 'merge'

export function GitTagForm({ target, run, disabled, onClose, onSaved }: {
  target?: string; run: RunGit; disabled: boolean; onClose: () => void; onSaved?: () => void
}) {
  const [name, setName] = useState('')
  const [annotated, setAnnotated] = useState(false)
  const [message, setMessage] = useState('')
  return (
    <Modal onClose={onClose} width={400}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !name.trim() || (annotated && !message.trim())) return
        const result = await run({ kind: 'createTag', name: name.trim(), target, message: annotated ? message : undefined })
        if (result.ok) { onSaved?.(); onClose() }
      }}>
        <h2 className="text-[16px] font-semibold">{t('git.createTag')}</h2>
        {target && <p className="break-all font-mono text-[12px] text-ink-2">{target}</p>}
        <label className={label}>{t('git.tagName')}
          <input className={gitInput} value={name} onChange={(event) => setName(event.target.value)} autoFocus required />
        </label>
        <label className="flex items-center gap-2 text-[12px]">
          <input type="checkbox" checked={annotated} onChange={(event) => setAnnotated(event.target.checked)} />
          {t('git.tagAnnotated')}
        </label>
        {annotated && <label className={label}>{t('git.tagMessage')}
          <textarea className={gitInput} rows={3} value={message} onChange={(event) => setMessage(event.target.value)} required />
        </label>}
        <div className="flex justify-end gap-2">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={disabled || !name.trim() || (annotated && !message.trim())}>{t('git.createTag')}</button>
        </div>
      </form>
    </Modal>
  )
}

function CreateBranchForm({ status, initialBaseBranch, run, disabled, onClose }: {
  status: RepoStatus; initialBaseBranch?: string; run: RunGit; disabled: boolean; onClose: () => void
}) {
  const defaultBase = initialBaseBranch ?? (status.branch ? `refs/heads/${status.branch}` : '')
  const [name, setName] = useState('')
  const [baseBranch, setBaseBranch] = useState(defaultBase)
  const [checkout, setCheckout] = useState(true)
  const [serverInvalid, setServerInvalid] = useState(false)
  const trimmed = name.trim()
  const invalid = !!trimmed && (serverInvalid || isInvalidBranchName(trimmed))
  const locals = status.branches.filter((b) => b.remote === null)
  const remotes = status.branches.filter((b) => b.remote !== null)

  return (
    <Modal onClose={onClose} width={430}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !trimmed || invalid) return
        const result = await run({
          kind: 'createBranch',
          name: trimmed,
          baseBranch: baseBranch || undefined,
          checkout
        })
        if (result.ok) onClose()
        else if (result.code === 'invalidBranch') setServerInvalid(true)
      }}>
        <h2 className="text-[16px] font-semibold text-ink">{t('git.createBranch')}</h2>
        <label className={label}>
          {t('git.branchName')}
          <input
            className={gitInput}
            autoFocus
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setServerInvalid(false)
            }}
            placeholder={t('git.branchName')}
            aria-invalid={invalid}
            required
          />
        </label>
        {invalid && <p role="alert" className="text-[11.5px] text-danger">{t('git.invalidBranch')}</p>}
        <label className={label}>
          {t('git.baseBranchLabel')}
          <select className={gitInput} value={baseBranch} onChange={(event) => setBaseBranch(event.target.value)}>
            {!status.branch && <option value="">{gitBranchLabel(status)}</option>}
            {locals.map((b) => (
              <option key={b.name} value={`refs/heads/${b.name}`}>{b.name}</option>
            ))}
            {remotes.map((b) => (
              <option key={b.name} value={`refs/remotes/${b.name}`}>{b.name}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-[12px] text-ink">
          <input type="checkbox" checked={checkout} onChange={(event) => setCheckout(event.target.checked)} />
          {t('git.checkoutAfterCreate')}
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={disabled || !trimmed || invalid}>{t('git.createBranch')}</button>
        </div>
      </form>
    </Modal>
  )
}

function BranchActionForm({ action: formAction, branch, status, disabled, run, onClose }: {
  action: BranchFormAction
  branch: GitBranch
  status: RepoStatus
  disabled: boolean
  run: RunGit
  onClose: () => void
}) {
  const [name, setName] = useState(branch.name)
  const [upstream, setUpstream] = useState(branch.name === status.branch ? status.upstream ?? '' : '')
  const [mode, setMode] = useState<GitMergeMode>('default')
  const title = t(
    formAction === 'rename' ? 'git.renameBranch' : formAction === 'upstream' ? 'git.setUpstream' : 'git.mergeInto',
    { name: status.branch ?? '' }
  )
  const remotes = status.branches.filter((item) => item.remote !== null && status.remotes.includes(item.remote))
  const renameInvalid = formAction === 'rename' && (!name.trim() || isInvalidBranchName(name.trim()))

  const submit = async (op: GitMutation) => {
    if ((await run(op)).ok) onClose()
  }

  return (
    <Modal onClose={onClose} width={430}>
      <form className="space-y-3 p-5" onSubmit={(e) => {
        e.preventDefault()
        if (disabled) return
        if (formAction === 'rename' && !renameInvalid) void submit({ kind: 'renameBranch', oldName: branch.name, newName: name.trim() })
        else if (formAction === 'upstream') void submit({ kind: 'setUpstream', branch: branch.name, upstream: upstream || null })
        else if (formAction === 'merge') void submit({ kind: 'merge', branch: branch.name, remote: branch.remote, mode })
      }}>
        <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
        {formAction === 'merge' ? (
          <div className="rounded-lg border border-hairline bg-surface-2 px-3 py-2 text-[12px] text-ink">
            <span className="break-all font-mono font-medium">{branch.name}</span>
            <span className="mx-2 text-ink-3">→</span>
            <span className="break-all font-mono font-medium text-accent">{status.branch}</span>
          </div>
        ) : (
          <p className="break-all font-mono text-[12px] text-ink-2">{branch.name}</p>
        )}
        {formAction === 'rename' && (
          <>
            <input autoFocus className={gitInput} aria-label={t('git.branchName')} value={name} onChange={(e) => setName(e.target.value)} />
            {renameInvalid && <p role="alert" className="text-[11.5px] text-danger">{t('git.invalidBranch')}</p>}
          </>
        )}
        {formAction === 'upstream' && (
          <select className={gitInput} value={upstream} onChange={(e) => setUpstream(e.target.value)}>
            <option value="">{t('git.unsetUpstream')}</option>
            {remotes.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        )}
        {formAction === 'merge' && (
          <select className={gitInput} value={mode} onChange={(e) => setMode(e.target.value as GitMergeMode)}>
            <option value="default">{t('git.mergeDefault')}</option>
            <option value="no-ff">{t('git.mergeNoFf')}</option>
            <option value="squash">{t('git.mergeSquash')}</option>
          </select>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button
            type="submit"
            className={btnPrimary}
            disabled={disabled || renameInvalid || (formAction === 'rename' && name.trim() === branch.name)}
          >
            {formAction === 'merge' ? t('git.mergeAction') : t('common.save')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function RemoteForm({ remote, run, disabled, onClose, onSaved }: {
  remote?: GitRemote; run: RunGit; disabled: boolean; onClose: () => void; onSaved: () => void
}) {
  const [name, setName] = useState(remote?.name ?? '')
  const [url, setUrl] = useState(remote?.fetchUrl ?? '')
  const [pushUrl, setPushUrl] = useState(remote?.pushUrl ?? '')
  const title = t(remote ? 'git.editRemote' : 'git.addRemote')
  return (
    <Modal onClose={onClose} width={445}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !name || !url || (remote && !pushUrl)) return
        const result = await run(remote
          ? { kind: 'setRemoteUrl', name, url, pushUrl: pushUrl === remote.pushUrl ? undefined : pushUrl }
          : { kind: 'addRemote', name, url })
        if (result.ok) { onSaved(); onClose() }
      }}>
        <h2 className="text-[16px] font-semibold">{title}</h2>
        <label className={label}>{t('git.remoteName')}
          <input className={gitInput} autoFocus={!remote} readOnly={!!remote} required value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className={label}>{t('git.fetchUrl')}
          <input className={gitInput} autoFocus={!!remote} required value={url} onChange={(event) => setUrl(event.target.value)} />
        </label>
        {remote && <label className={label}>{t('git.pushUrl')}
          <input className={gitInput} required value={pushUrl} onChange={(event) => setPushUrl(event.target.value)} />
        </label>}
        <div className="flex justify-end gap-2">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={disabled || !name || !url || (!!remote && !pushUrl)}>{t('common.save')}</button>
        </div>
      </form>
    </Modal>
  )
}

type RepositoryEntries = { kind: 'tags'; tags: GitTag[] } | { kind: 'remotes'; remotes: GitRemote[] }
type DialogForm =
  | { kind: 'createBranch'; baseBranch?: string }
  | { kind: 'branchAction'; action: BranchFormAction; branch: GitBranch }
  | { kind: 'tag' }
  | { kind: 'remote'; remote?: GitRemote }

const visibleUrl = (url: string) => url.replace(/(\w+:\/\/)[^\s/?#]*@/gi, '$1***@')
  .replace(/\?.*$/, '?…')

export function GitRepositoryDialog({ dir, initialTab, tools, onClose }: {
  dir: string; initialTab: GitRepositoryTab; tools: ProjectGitTools; onClose: () => void
}) {
  const { confirm } = useApp()
  const { gitPullStrategy, gitFetchPrune } = useSettings()
  const { run, disabled, status } = tools
  const operationReason = gitOperationReason(status.inProgress)
  const branchDisabled = disabled || !!operationReason
  const [tab, setTab] = useState<GitRepositoryTab>(initialTab)
  const [branchQuery, setBranchQuery] = useState('')
  const [branchScope, setBranchScope] = useState<BranchFilterScope>('all')
  const [branchView, setBranchView] = useState<BranchViewMode>(readBranchViewMode)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set())
  const setBranchViewPersisted = (mode: BranchViewMode) => {
    setBranchView(mode)
    try { localStorage.setItem(BRANCH_VIEW_KEY, mode) } catch { /* ignore */ }
  }
  const [remoteName, setRemoteName] = useState('')
  const [tagSource, setTagSource] = useState<TagSource>('local')
  const [form, setForm] = useState<DialogForm | null>(null)
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<GitResult<RepositoryEntries> | null>(null)

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const remote = status.remotes.includes(remoteName) ? remoteName : status.remotes[0] ?? ''
  const lookupRemote = tab === 'tags' && tagSource !== 'local' ? remote || undefined : undefined
  const pushDestination = !!lookupRemote && tagSource === 'push'
  const reload = () => {
    if (tab === 'branches') return
    setResult(null)
    setRequest((value) => value + 1)
  }

  useEffect(() => {
    if (tab === 'branches') return
    let active = true
    const read = async (): Promise<GitResult<RepositoryEntries>> => {
      if (tab === 'remotes') {
        const res = await window.agentswitch.git.remotes(dir)
        return res.ok ? { ...res, kind: 'remotes' } : res
      }
      const res = await window.agentswitch.git.tags(dir, lookupRemote, pushDestination)
      return res.ok ? { ...res, kind: 'tags' } : res
    }
    void read().then((next) => { if (active) setResult(next) },
      (error) => { if (active) setResult({ ok: false, error: String(error) }) })
    return () => { active = false }
  }, [dir, tab, lookupRemote, pushDestination, request])

  const localNames = useMemo(
    () => new Set(status.branches.filter((b) => b.remote === null).map((b) => b.name)),
    [status.branches]
  )
  const visibleBranches = useMemo(
    () => filterBranches(status.branches, branchQuery, branchScope, status.branch),
    [status.branches, branchQuery, branchScope, status.branch]
  )
  const localVisible = useMemo(() => visibleBranches.filter((b) => b.remote === null), [visibleBranches])
  const remoteVisible = useMemo(() => visibleBranches.filter((b) => b.remote !== null), [visibleBranches])
  const localTree = useMemo(() => buildBranchTree(localVisible, status.branch, 'local'), [localVisible, status.branch])
  const remoteTree = useMemo(() => buildBranchTree(remoteVisible, status.branch, 'remote'), [remoteVisible, status.branch])
  const searchingBranches = branchQuery.trim().length > 0
  const toggleBranchFolder = (id: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const switchBranch = async (branch: GitBranch, alreadyLocal: boolean, localName: string) => {
    const op: Extract<GitMutation, { kind: 'switch' }> = {
      kind: 'switch',
      name: alreadyLocal ? localName : branch.name,
      remote: alreadyLocal ? null : branch.remote
    }
    const res = await run(op)
    if (res.ok || res.code !== 'switchChanges') return
    if (await confirm({
      title: t('git.errSwitchChanges'),
      message: t('git.autoStashConfirm', { name: op.name }),
      confirmLabel: t('git.autoStashSwitch')
    })) {
      await run({ ...op, autoStash: true })
    }
  }

  const deleteBranch = async (branch: GitBranch) => {
    const title = t(branch.remote ? 'git.deleteRemoteBranch' : 'git.deleteBranch')
    if (!(await confirm({
      title,
      message: t(branch.remote ? 'git.deleteRemoteBranchConfirm' : 'git.deleteBranchConfirm', { name: branch.name }),
      confirmLabel: title,
      destructive: true
    }))) return
    if (branch.remote !== null) {
      await run({ kind: 'deleteRemoteBranch', remote: branch.remote, branch: branch.name.slice(branch.remote.length + 1) })
      return
    }
    const res = await run({ kind: 'deleteBranch', name: branch.name })
    const forceLabel = t('git.forceDeleteBranch')
    if (!res.ok && res.code === 'branchNotMerged' && await confirm({
      title: forceLabel,
      message: t('git.forceDeleteBranchConfirm', { name: branch.name }),
      confirmLabel: forceLabel,
      destructive: true
    })) {
      await run({ kind: 'deleteBranch', name: branch.name, force: true })
    }
  }

  const deleteTag = async (name: string) => {
    const title = t(lookupRemote ? 'git.deleteRemoteTag' : 'git.deleteTag')
    const message = lookupRemote ? t('git.deleteRemoteTagConfirm', { name, remote: lookupRemote }) : t('git.deleteTagConfirm', { name })
    if (!(await confirm({ title, confirmLabel: title, message, destructive: true }))) return
    const res = await run(lookupRemote ? { kind: 'deleteRemoteTag', name, remote: lookupRemote } : { kind: 'deleteTag', name })
    if (res.ok) reload()
  }

  const deleteRemote = async (name: string) => {
    const title = t('git.removeRemote')
    if (!(await confirm({ title, confirmLabel: title, message: t('git.removeRemoteConfirm', { name }), destructive: true }))) return
    if ((await run({ kind: 'removeRemote', name })).ok) reload()
  }

  const forcePush = async () => {
    const title = t('git.forcePush')
    if (await confirm({
      title,
      message: t('git.forcePushConfirm', { name: status.upstream ?? `origin/${status.branch}` }),
      confirmLabel: title,
      destructive: true
    })) {
      await run({ kind: 'push', forceWithLease: true })
    }
  }

  const ariaTitle = tab === 'branches' ? t('git.branchManager') : t(`git.${tab}`)

  return (
    <>
      <Modal onClose={onClose} width={760}>
        <div role="dialog" aria-label={ariaTitle} className="max-w-[94vw] space-y-3 p-5">
          <header className="flex flex-wrap items-center gap-2">
            <Segmented size="sm" value={tab} onChange={(next) => {
              if (next !== tab) {
                if (next !== 'branches') setResult(null)
                setTab(next)
              }
            }} options={[
              { value: 'branches', label: t('git.branchesTab') },
              { value: 'tags', label: t('git.tags') },
              { value: 'remotes', label: t('git.remotes') }
            ]} />
            <div className="flex-1" />
            {tab !== 'branches' && (
              <button type="button" className={action} onClick={reload} disabled={!result || disabled}>{t('common.refresh')}</button>
            )}
            <button type="button" className={action} onClick={onClose}>{t('common.close')}</button>
          </header>

          {tab === 'branches' ? (
            <>
              <div className="flex flex-wrap items-center gap-2 border-y border-hairline py-2">
                <label className="flex h-8 min-w-[180px] flex-1 items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 focus-within:border-accent">
                  <IconSearch size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
                  <input
                    autoFocus
                    type="search"
                    className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3"
                    value={branchQuery}
                    onChange={(event) => setBranchQuery(event.target.value)}
                    placeholder={t('git.search')}
                    aria-label={t('git.search')}
                  />
                  {branchQuery && (
                    <button
                      type="button"
                      className="grid size-4 shrink-0 place-items-center rounded text-ink-3 hover:text-ink"
                      aria-label={t('common.clear')}
                      onClick={() => setBranchQuery('')}
                    >
                      <IconX size={11} aria-hidden="true" />
                    </button>
                  )}
                </label>
                <Segmented size="sm" value={branchScope} onChange={setBranchScope} options={[
                  { value: 'all', label: t('git.filterAll') },
                  { value: 'local', label: t('git.filterLocal') },
                  { value: 'remote', label: t('git.filterRemote') }
                ]} />
                <Segmented size="sm" value={branchView} onChange={setBranchViewPersisted} options={[
                  { value: 'tree', label: t('git.viewTree') },
                  { value: 'flat', label: t('git.viewFlat') }
                ]} />
                <button
                  type="button"
                  className={btnPrimary + ' inline-flex h-8! items-center gap-1 px-3! text-[12px]!'}
                  disabled={branchDisabled}
                  title={operationReason}
                  onClick={() => setForm({ kind: 'createBranch' })}
                >
                  <IconPlus size={13} aria-hidden="true" />
                  <span>{t('git.createBranch')}</span>
                </button>
              </div>
              {operationReason && <p className="text-[11.5px] text-warn">{operationReason}</p>}
              <div className="max-h-[420px] overflow-y-auto">
                {(() => {
                  const renderRow = (branch: GitBranch, displayLabel: string, depth = 0): ReactNode => {
                    const caps = getBranchCapabilities(branch, status.branch, localNames)
                    const baseRef = branch.remote === null ? `refs/heads/${branch.name}` : `refs/remotes/${branch.name}`
                    return (
                      <div
                        key={branch.name}
                        style={depth > 0 ? { paddingLeft: depth * 16 } : undefined}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-hairline py-2 text-[12px] last:border-b-0"
                      >
                        <div className="flex min-w-[180px] flex-1 items-start gap-2" title={branch.name}>
                          <IconBranch size={14} className={`mt-0.5 shrink-0 ${caps.isCurrent ? 'text-accent' : 'text-ink-3'}`} aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`break-all font-mono text-[12.5px] ${caps.isCurrent ? 'font-semibold text-ink' : 'font-medium text-ink'}`}>
                                {displayLabel}
                              </span>
                              {caps.isCurrent && (
                                <span className="shrink-0 rounded bg-accent/12 px-1.5 py-px text-[10.5px] font-medium text-accent">
                                  {t('git.currentBadge')}
                                </span>
                              )}
                              {branchView === 'flat' && !caps.isLocal && (
                                <span className="shrink-0 rounded bg-surface-2 px-1.5 py-px text-[10.5px] text-ink-3">
                                  {t('git.filterRemote')}
                                </span>
                              )}
                              {caps.alreadyLocal && (
                                <span className="shrink-0 text-[10.5px] text-ink-3">{t('git.alreadyLocal')}</span>
                              )}
                            </div>
                            {caps.isCurrent && status.upstream && (
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
                                <span className="font-mono">{status.upstream}</span>
                                {(status.ahead > 0 || status.behind > 0) && (
                                  <span className="tabular-nums">
                                    {status.ahead > 0 && `↑${status.ahead}`}
                                    {status.ahead > 0 && status.behind > 0 && ' '}
                                    {status.behind > 0 && `↓${status.behind}`}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-0.5">
                          {caps.canSwitch && (
                            <button type="button" className={action + ' font-medium text-ink!'} disabled={branchDisabled}
                              title={operationReason} onClick={() => void switchBranch(branch, caps.alreadyLocal, caps.localName)}>
                              {t('git.switchAction')}
                            </button>
                          )}
                          <button type="button" className={action} disabled={branchDisabled}
                            title={operationReason ?? t('git.branchFromHere')}
                            onClick={() => setForm({ kind: 'createBranch', baseBranch: baseRef })}>
                            {t('git.branchFromHere')}
                          </button>
                          {caps.canMerge && (
                            <button type="button" className={action} disabled={branchDisabled}
                              title={operationReason ?? t('git.mergeInto', { name: status.branch ?? '' })}
                              onClick={() => setForm({ kind: 'branchAction', action: 'merge', branch })}>
                              {t('git.mergeToCurrent')}
                            </button>
                          )}
                          {caps.canRename && (
                            <button type="button" className={action} disabled={disabled}
                              onClick={() => setForm({ kind: 'branchAction', action: 'rename', branch })}>
                              {t('git.renameBranch')}
                            </button>
                          )}
                          {caps.canSetUpstream && (
                            <button type="button" className={action} disabled={disabled}
                              onClick={() => setForm({ kind: 'branchAction', action: 'upstream', branch })}>
                              {t('git.setUpstream')}
                            </button>
                          )}
                          {caps.canDelete && (
                            <button type="button" className={action + ' text-danger!'} disabled={disabled}
                              onClick={() => void deleteBranch(branch)}>
                              {t(branch.remote ? 'git.deleteRemoteBranch' : 'git.deleteBranch')}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  }

                  const renderTree = (nodes: readonly BranchTreeNode[], depth = 0): ReactNode =>
                    nodes.map((node) => {
                      if (node.kind === 'branch') {
                        return renderRow(node.branch, node.displayName, depth)
                      }
                      const expanded = searchingBranches || !collapsedFolders.has(node.id)
                      return (
                        <div key={node.id}>
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleBranchFolder(node.id)}
                            style={depth > 0 ? { paddingLeft: depth * 16 } : undefined}
                            className="flex w-full items-center gap-1.5 border-b border-hairline py-1.5 text-left text-[12px] text-ink-2 transition-colors hover:bg-surface-2/70 hover:text-ink"
                          >
                            <IconChevronDown size={12} className={`shrink-0 text-ink-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
                            <IconFolder size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
                            <span className="min-w-0 truncate font-mono font-medium">{node.name}</span>
                            <span className="ml-1 shrink-0 rounded bg-surface-2 px-1.5 py-px text-[10.5px] tabular-nums text-ink-3">{node.branchCount}</span>
                          </button>
                          {expanded && renderTree(node.children, depth + 1)}
                        </div>
                      )
                    })

                  if (!visibleBranches.length) {
                    return <p className="py-6 text-center text-[12px] text-ink-3">{t('git.noBranches')}</p>
                  }
                  if (branchView === 'flat') {
                    return visibleBranches.map((branch) => renderRow(branch, branch.name))
                  }
                  return (
                    <div className="space-y-3">
                      {localVisible.length > 0 && (
                        <div>
                          <div className="flex items-center justify-between py-1 text-[11px] font-semibold text-ink-3">
                            <span>{t('git.local')}</span>
                            <span className="tabular-nums">{localVisible.length}</span>
                          </div>
                          {renderTree(localTree)}
                        </div>
                      )}
                      {remoteVisible.length > 0 && (
                        <div>
                          <div className="flex items-center justify-between py-1 text-[11px] font-semibold text-ink-3">
                            <span>{t('git.filterRemote')}</span>
                            <span className="tabular-nums">{remoteVisible.length}</span>
                          </div>
                          {renderTree(remoteTree)}
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            </>
          ) : tab === 'tags' ? (
            <>
              <div className="flex flex-wrap items-center gap-2 border-y border-hairline py-2">
                <select className={gitInput + ' w-auto!'} aria-label={t('git.tagSource')} value={lookupRemote ? tagSource : 'local'}
                  onChange={(event) => { setResult(null); setTagSource(event.target.value as TagSource) }}>
                  <option value="local">{t('git.localTags')}</option>
                  <option value="fetch" disabled={!remote}>{t('git.fetchTags')}</option>
                  <option value="push" disabled={!remote}>{t('git.pushDestinationTags')}</option>
                </select>
                <select className={gitInput + ' w-auto!'} aria-label={t('git.remoteTarget')} value={remote} disabled={!remote}
                  onChange={(event) => {
                    if (lookupRemote) setResult(null)
                    setRemoteName(event.target.value)
                  }}>
                  {status.remotes.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
                <div className="flex-1" />
                {!lookupRemote && <>
                  <button type="button" className={action} disabled={disabled || !remote || !result?.ok || result.kind !== 'tags' || !result.tags.length}
                    onClick={() => void run({ kind: 'pushTag', remote, all: true })}>{t('git.pushAllTags')}</button>
                  <button type="button" className={btnPrimary + ' h-8! px-3! text-[12px]!'}
                    disabled={disabled || !status.headCommit} onClick={() => setForm({ kind: 'tag' })}>{t('git.createTag')}</button>
                </>}
              </div>
              {!result && <div className="py-3"><Spinner size={15} /></div>}
              {result && !result.ok && <p role="alert" className="text-[12px] text-danger">{result.error}</p>}
              {result?.ok && result.kind === 'tags' && (
                <div className="max-h-[420px] divide-y divide-hairline overflow-y-auto">
                  {result.tags.length ? result.tags.map((tag) => (
                    <div key={tag.name} className="flex items-center gap-3 py-2 text-[12px]">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono font-medium text-ink">{tag.name}</span>
                          {tag.hash && <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3">{tag.hash.slice(0, 7)}</span>}
                          {tag.timestamp > 0 && <span className="shrink-0 text-[11px] tabular-nums text-ink-3">
                            {new Date(tag.timestamp).toLocaleDateString(currentLocale())}
                          </span>}
                        </div>
                        {tag.message && <p className="mt-0.5 truncate text-[11px] text-ink-3">{tag.message}</p>}
                      </div>
                      {!lookupRemote && remote && (
                        <button type="button" className={action} disabled={disabled}
                          onClick={() => void run({ kind: 'pushTag', name: tag.name, remote })}>{t('git.pushTag')}</button>
                      )}
                      {(!lookupRemote || pushDestination) && (
                        <button type="button" className={action + ' text-danger!'} disabled={disabled}
                          onClick={() => void deleteTag(tag.name)}>{t(lookupRemote ? 'git.deleteRemoteTag' : 'git.deleteTag')}</button>
                      )}
                    </div>
                  )) : <p className="py-3 text-[12px] text-ink-3">{t('git.noTags')}</p>}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex items-center justify-end border-y border-hairline py-2">
                <button type="button" className={btnPrimary + ' h-8! px-3! text-[12px]!'}
                  disabled={disabled} onClick={() => setForm({ kind: 'remote' })}>{t('git.addRemote')}</button>
              </div>
              {!result && <div className="py-3"><Spinner size={15} /></div>}
              {result && !result.ok && <p role="alert" className="text-[12px] text-danger">{result.error}</p>}
              {result?.ok && result.kind === 'remotes' && (
                <div className="max-h-[300px] divide-y divide-hairline overflow-y-auto">
                  {result.remotes.length ? result.remotes.map((item) => (
                    <div key={item.name} className="flex items-start gap-3 py-2.5 text-[12px]">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="font-mono font-medium text-ink">{item.name}</div>
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
                          <dt>{t('git.fetchUrl')}</dt>
                          <dd className="break-all font-mono">{visibleUrl(item.fetchUrl)}</dd>
                          {item.pushUrl !== item.fetchUrl && <>
                            <dt>{t('git.pushUrl')}</dt>
                            <dd className="break-all font-mono">{visibleUrl(item.pushUrl)}</dd>
                          </>}
                        </dl>
                      </div>
                      <button type="button" className={action} disabled={disabled}
                        onClick={() => setForm({ kind: 'remote', remote: item })}>{t('git.editRemote')}</button>
                      <button type="button" className={action + ' text-danger!'} disabled={disabled}
                        onClick={() => void deleteRemote(item.name)}>{t('git.removeRemote')}</button>
                    </div>
                  )) : <p className="py-3 text-[12px] text-ink-3">{t('git.noRemotes')}</p>}
                </div>
              )}
              <div className="space-y-2 border-t border-hairline pt-3 text-[12px]">
                <div className="text-[11.5px] font-medium text-ink-2">{t('git.syncOptions')}</div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <label className="flex items-center gap-2 text-ink">
                    <input type="checkbox" checked={gitFetchPrune} onChange={(e) => setSetting('gitFetchPrune', e.target.checked)} />
                    {t('git.fetchPrune')}
                  </label>
                  <label className="flex items-center gap-2 text-ink-2">
                    <span className="shrink-0">{t('git.pullStrategy')}</span>
                    <select className={gitInput + ' w-auto!'} value={gitPullStrategy} onChange={(e) => setSetting('gitPullStrategy', e.target.value as GitPullStrategy)}>
                      <option value="ff-only">{t('git.ffOnly')}</option>
                      <option value="merge">{t('git.mergeDefault')}</option>
                      <option value="rebase">{t('git.rebase')}</option>
                    </select>
                  </label>
                  <div className="flex-1" />
                  <button
                    type="button"
                    className={action + ' text-danger!'}
                    onClick={() => void forcePush()}
                    disabled={disabled || !!status.inProgress || !status.branch || (!status.upstream && !status.remotes.includes('origin'))}
                  >
                    {t('git.forcePush')}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </Modal>
      {form?.kind === 'createBranch' && <CreateBranchForm status={status} initialBaseBranch={form.baseBranch} run={run} disabled={branchDisabled} onClose={() => setForm(null)} />}
      {form?.kind === 'branchAction' && (
        <BranchActionForm action={form.action} branch={form.branch} status={status} disabled={disabled} run={run} onClose={() => setForm(null)} />
      )}
      {form?.kind === 'tag' && <GitTagForm run={run} disabled={disabled} onSaved={reload} onClose={() => setForm(null)} />}
      {form?.kind === 'remote' && <RemoteForm remote={form.remote} run={run} disabled={disabled} onSaved={reload} onClose={() => setForm(null)} />}
    </>
  )
}
