import { useState } from 'react'
import type { GitBranch, GitMergeMode, GitMutation, GitRemote, GitStatus } from '@shared/types'
import { isInvalidBranchName } from '../lib/gitBranches'
import { btnPrimary, btnSecondary } from '../lib/ui'
import { t } from '../state/i18n'
import type { RunGit } from '../state/useProjectGit'
import { Modal } from './common'
import { gitBranchLabel, gitInput } from './GitBranchMenu'

const label = 'block space-y-1 text-[12px] font-medium text-ink-2'
type RepoStatus = Extract<GitStatus, { repo: true }>
export type BranchFormAction = 'rename' | 'upstream' | 'merge'

export function GitTagForm({ target, run, disabled, onClose, onSaved }: {
  target?: string; run: RunGit; disabled: boolean; onClose: () => void; onSaved?: () => void
}) {
  const [name, setName] = useState('')
  const [annotated, setAnnotated] = useState(false)
  const [message, setMessage] = useState('')
  return (
    <Modal label={t('git.createTag')} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !name.trim() || (annotated && !message.trim())) return
        const result = await run({ kind: 'createTag', name: name.trim(), target, message: annotated ? message : undefined })
        if (result.ok) { onSaved?.(); onClose() }
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{t('git.createTag')}</h2>
        {target && <p className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-[12px] text-ink-2">{target}</p>}
        <label className={label}>{t('git.tagName')}
          <input className={gitInput} value={name} onChange={(event) => setName(event.target.value)} autoFocus required />
        </label>
        <label className="flex items-center gap-2 text-[12px] text-ink">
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

export function CreateBranchForm({
  status,
  initialBaseBranch,
  startPoint,
  startLabel,
  run,
  disabled,
  onClose
}: {
  status: RepoStatus
  initialBaseBranch?: string
  startPoint?: string
  startLabel?: string
  run: RunGit
  disabled: boolean
  onClose: () => void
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
    <Modal label={t('git.createBranch')} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !trimmed || invalid) return
        const result = await run({
          kind: 'createBranch',
          name: trimmed,
          startPoint,
          baseBranch: startPoint ? undefined : (baseBranch || undefined),
          checkout
        })
        if (result.ok) onClose()
        else if (result.code === 'invalidBranch') setServerInvalid(true)
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{t('git.createBranch')}</h2>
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
        {invalid && <p role="alert" className="min-w-0 text-[11.5px] break-words [overflow-wrap:anywhere] text-danger">{t('git.invalidBranch')}</p>}
        {startPoint ? (
          <p className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-[12px] text-ink-2">{startLabel ?? startPoint.slice(0, 7)}</p>
        ) : (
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
        )}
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

export function BranchActionForm({ action: formAction, branch, status, disabled, run, onClose }: {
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
    <Modal label={title} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={(e) => {
        e.preventDefault()
        if (disabled) return
        if (formAction === 'rename' && !renameInvalid) void submit({ kind: 'renameBranch', oldName: branch.name, newName: name.trim() })
        else if (formAction === 'upstream') void submit({ kind: 'setUpstream', branch: branch.name, upstream: upstream || null })
        else if (formAction === 'merge') void submit({ kind: 'merge', branch: branch.name, remote: branch.remote, mode })
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{title}</h2>
        {formAction === 'merge' ? (
          <div className="min-w-0 rounded-lg border border-hairline bg-surface-2 px-3 py-2 text-[12px] break-words [overflow-wrap:anywhere] text-ink">
            <span className="font-mono font-medium">{branch.name}</span>
            <span className="mx-2 text-ink-3">→</span>
            <span className="font-mono font-medium text-accent">{status.branch}</span>
          </div>
        ) : (
          <p className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-[12px] text-ink-2">{branch.name}</p>
        )}
        {formAction === 'rename' && (
          <>
            <input autoFocus className={gitInput} aria-label={t('git.branchName')} value={name} onChange={(e) => setName(e.target.value)} />
            {renameInvalid && <p role="alert" className="min-w-0 text-[11.5px] break-words [overflow-wrap:anywhere] text-danger">{t('git.invalidBranch')}</p>}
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

export function RemoteForm({ remote, run, disabled, onClose, onSaved }: {
  remote?: GitRemote; run: RunGit; disabled: boolean; onClose: () => void; onSaved: () => void
}) {
  const [name, setName] = useState(remote?.name ?? '')
  const [url, setUrl] = useState(remote?.fetchUrl ?? '')
  const [pushUrl, setPushUrl] = useState(remote?.pushUrl ?? '')
  const title = t(remote ? 'git.editRemote' : 'git.addRemote')
  return (
    <Modal label={title} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !name || !url || (remote && !pushUrl)) return
        const result = await run(remote
          ? { kind: 'setRemoteUrl', name, url, pushUrl: pushUrl === remote.pushUrl ? undefined : pushUrl }
          : { kind: 'addRemote', name, url })
        if (result.ok) { onSaved(); onClose() }
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{title}</h2>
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

export function MergeBranchSelectForm({ status, run, disabled, onClose }: {
  status: RepoStatus; run: RunGit; disabled: boolean; onClose: () => void
}) {
  const candidates = status.branches.filter((b) => !(b.remote === null && b.name === status.branch))
  const [selectedName, setSelectedName] = useState(candidates[0]?.name ?? '')
  const [mode, setMode] = useState<GitMergeMode>('default')
  const picked = candidates.find((b) => b.name === selectedName) ?? candidates[0] ?? null

  return (
    <Modal label={t('git.mergeInto', { name: status.branch ?? '' })} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !picked || !status.branch) return
        const res = await run({ kind: 'merge', branch: picked.name, remote: picked.remote, mode })
        if (res.ok) onClose()
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{t('git.mergeInto', { name: status.branch ?? '' })}</h2>
        {candidates.length > 0 ? (
          <>
            <label className={label}>
              {t('git.mergeBranchSelect')}
              <select className={gitInput} value={selectedName} onChange={(e) => setSelectedName(e.target.value)} autoFocus>
                {candidates.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
              </select>
            </label>
            {picked && status.branch && (
              <div className="min-w-0 rounded-lg border border-hairline bg-surface-2 px-3 py-2 text-[12px] break-words [overflow-wrap:anywhere] text-ink">
                <span className="font-mono font-medium">{picked.name}</span>
                <span className="mx-2 text-ink-3">→</span>
                <span className="font-mono font-medium text-accent">{status.branch}</span>
              </div>
            )}
            <select className={gitInput} value={mode} onChange={(e) => setMode(e.target.value as GitMergeMode)}>
              <option value="default">{t('git.mergeDefault')}</option>
              <option value="no-ff">{t('git.mergeNoFf')}</option>
              <option value="squash">{t('git.mergeSquash')}</option>
            </select>
          </>
        ) : (
          <p className="text-[12px] text-ink-3">{t('git.noBranches')}</p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={disabled || !picked || !status.branch}>{t('git.mergeAction')}</button>
        </div>
      </form>
    </Modal>
  )
}

export function StashPushForm({ run, disabled, onClose, onSaved }: {
  run: RunGit; disabled: boolean; onClose: () => void; onSaved?: () => void
}) {
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(true)

  return (
    <Modal label={t('git.stashNow')} onClose={onClose}>
      <form className="space-y-3 p-5" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled) return
        const res = await run({
          kind: 'stashPush',
          message: message.trim() || undefined,
          includeUntracked
        })
        if (res.ok) { onSaved?.(); onClose() }
      }}>
        <h2 className="min-w-0 text-[16px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{t('git.stashNow')}</h2>
        <label className={label}>
          {t('git.stashMessage')}
          <input
            className={gitInput}
            autoFocus
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t('git.stashMessage')}
          />
        </label>
        <label className="flex items-center gap-2 text-[12px] text-ink">
          <input type="checkbox" checked={includeUntracked} onChange={(e) => setIncludeUntracked(e.target.checked)} />
          {t('git.stashUntracked')}
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnSecondary} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className={btnPrimary} disabled={disabled}>{t('git.stashNow')}</button>
        </div>
      </form>
    </Modal>
  )
}
