import { lazy, Suspense, useEffect, useState } from 'react'
import type { PullRequestAction, PullRequestPreview, PullRequestResult } from '@shared/types'
import { btnGhost, btnPrimary, inputCls, menuItemCls, menuSepCls } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { applyPullRequest, getThread, leaveThreadWorktree } from '../state/chat'
import { t } from '../state/i18n'
import { Modal, ModalBody, ModalFooter } from './common'
import { IconArrowRight, IconArrowUp, IconBranch, IconCopy, IconSparkle, Spinner } from './icons'

type PullRequestModalMode = 'create' | 'push' | 'cleanup'
export type PullRequestModalState = { threadId: string; mode: PullRequestModalMode; preview: PullRequestPreview }
type Failure = Extract<PullRequestResult<unknown>, { ok: false }>

const messages: Record<string, Parameters<typeof t>[0]> = {
  'missing-cli': 'pr.missingCli', 'not-authenticated': 'pr.signIn', permission: 'pr.permission',
  'already-exists': 'pr.alreadyExists', 'missing-base': 'pr.missingBase', 'not-found': 'pr.notFound',
  'unsafe-remote': 'pr.remoteError', 'default-branch': 'pr.defaultBranch', 'same-branch': 'pr.sameBranch',
  'changed': 'pr.changed', 'push-rejected': 'pr.pushRejected', busy: 'pr.busy', dirty: 'pr.dirty',
  'not-open': 'pr.closed', 'no-draft': 'pr.noDraft', 'invalid-context': 'pr.invalid', timeout: 'pr.timeout'
}

function failureText(error: Failure) {
  return t(messages[error.code] ?? 'pr.failed')
}

export function PullRequestMenu({ threadId, branch, busy, onDialog, onClose, onLogin }: {
  threadId: string
  branch: string
  busy: boolean
  onDialog: (state: PullRequestModalState) => void
  onClose: () => void
  onLogin: (id: string) => void
}) {
  const { toast } = useAppActions()
  const [result, setResult] = useState<PullRequestResult<PullRequestPreview> | null>(null)
  const [acting, setActing] = useState(false)
  useEffect(() => {
    let current = true
    setResult(null)
    window.agentswitch.chat.pullRequestPreview(threadId).then((value) => {
      if (!current) return
      setResult(value)
      if (value.ok && value.value.linked && value.value.pullRequest) applyPullRequest(threadId, value.value.pullRequest, false)
    },
      (error: unknown) => { if (current) setResult({ ok: false, code: 'github', message: String(error) }) })
    return () => { current = false }
  }, [threadId, branch])

  if (!result) return <span className="flex items-center gap-2 px-2 py-1 text-[12px] text-ink-2"><Spinner size={13} />{t('pr.loading')}</span>
  if (!result.ok) {
    const command = result.code === 'missing-cli' ? 'brew install gh'
      : result.code === 'not-authenticated' && result.host && /^[a-z\d.-]+$/i.test(result.host)
        ? `gh auth login --hostname ${result.host} --web` : null
    return (
      <>
        <p className="px-2 py-1 text-[12px] text-ink-2" title={result.message}>{failureText(result)}</p>
        {result.code === 'not-authenticated' && (
          <button type="button" className={menuItemCls()} disabled={acting} onClick={() => {
            setActing(true)
            void window.agentswitch.chat.pullRequestLogin(threadId).then((login) => {
              if (login.ok) {
                onLogin(login.value)
                onClose()
              } else toast({ kind: 'error', title: failureText(login), desc: login.message })
            }).catch((error: unknown) => toast({ kind: 'error', title: t('pr.failed'), desc: String(error) }))
              .finally(() => setActing(false))
          }}>
            <IconArrowRight size={14} className="shrink-0" /><span className="truncate">{t('pr.login')}</span>
          </button>
        )}
        {command && <button type="button" className={menuItemCls()} onClick={() => void navigator.clipboard.writeText(command)
          .then(() => toast({ kind: 'success', title: t('common.copied') }))}>
          <IconCopy size={14} className="shrink-0" /><span className="truncate" title={command}>{t('pr.copyCommand')}</span>
        </button>}
      </>
    )
  }
  const preview = result.value
  if (preview.branch !== branch) return null
  if (!preview.canCreate && !preview.pullRequest) return null
  const pr = preview.pullRequest
  const openDialog = (mode: PullRequestModalMode) => {
    onDialog({ threadId, mode, preview })
    onClose()
  }
  const run = async (kind: 'associate' | 'open') => {
    setActing(true)
    try {
      const response = await window.agentswitch.chat.pullRequestAction(threadId, preview.token, { kind })
      if (!response.ok) {
        toast({ kind: 'error', title: failureText(response), desc: response.message })
        return
      }
      if (response.value.pullRequest) applyPullRequest(threadId, response.value.pullRequest, false)
      onClose()
    } catch (error) {
      toast({ kind: 'error', title: t('pr.failed'), desc: String(error) })
    } finally {
      setActing(false)
    }
  }
  return (
    <>
      <div className={menuSepCls} />
      {pr && (
        <button type="button" className={menuItemCls()} disabled={acting || busy} onClick={() => void run('open')}>
          <IconArrowRight size={14} className="shrink-0" />
          <span className="truncate tabular-nums">{t('pr.open', { n: pr.number })}</span>
        </button>
      )}
      {pr && !preview.linked && (
        <button type="button" className={menuItemCls()} disabled={acting || busy} onClick={() => void run('associate')}>
          <IconBranch size={14} className="shrink-0" />
          <span className="truncate tabular-nums">{t('pr.associate', { n: pr.number })}</span>
        </button>
      )}
      {pr?.state === 'open' && preview.linked && (
        <button type="button" className={menuItemCls()} disabled={busy} onClick={() => openDialog('push')}>
          <IconArrowUp size={14} className="shrink-0" />
          <span className="truncate tabular-nums">{t('pr.push', { n: pr.number })}</span>
        </button>
      )}
      {pr?.state === 'merged' && preview.linked && preview.worktree && (
        <>
          <p className="px-2 py-1 text-[12px] text-ink-2">{t('pr.merged')}</p>
          <button type="button" className={menuItemCls(true)} disabled={busy} onClick={() => openDialog('cleanup')}>
            <span className="truncate">{t(preview.canDeleteBranch ? 'pr.cleanDelete' : 'pr.cleanKeep')}</span>
          </button>
        </>
      )}
      {!pr && preview.canCreate && (
        <button type="button" className={menuItemCls()} disabled={busy} onClick={() => openDialog('create')}>
          <IconBranch size={14} className="shrink-0 text-accent" />
          <span className="truncate">{t('pr.create')}</span>
        </button>
      )}
    </>
  )
}

const LoginTerminal = lazy(() => import('./XtermView').then((module) => ({ default: module.XtermView })))

export function PullRequestLogin({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  return (
    <Modal label={t('pr.login')} onClose={() => { void window.agentswitch.pty.forget(sessionId); onClose() }}>
      <ModalBody>
        <div className="h-64 min-w-0 overflow-hidden rounded-lg bg-fill">
          <Suspense fallback={<Spinner size={14} />}><LoginTerminal sessionId={sessionId} visible /></Suspense>
        </div>
      </ModalBody>
    </Modal>
  )
}

export function PullRequestDialog({ state, activeTurn, canAsk, onAsk, onClose }: {
  state: PullRequestModalState
  activeTurn: string | null
  canAsk: boolean
  onAsk: (prompt: string) => Promise<boolean> | undefined
  onClose: () => void
}) {
  const { toast } = useAppActions()
  const { threadId, mode, preview } = state
  const [title, setTitle] = useState(preview.title)
  const [base, setBase] = useState(preview.base)
  const [body, setBody] = useState(preview.body)
  const [draft, setDraft] = useState(false)
  const [working, setWorking] = useState(false)
  const [draftTurn, setDraftTurn] = useState<string | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const label = mode === 'create' ? t('pr.create')
    : mode === 'push' ? t('pr.push', { n: preview.pullRequest?.number ?? '' })
      : t(preview.canDeleteBranch ? 'pr.cleanDelete' : 'pr.cleanKeep')

  useEffect(() => {
    if (!draftTurn || activeTurn === draftTurn) return
    let current = true
    window.agentswitch.chat.pullRequestAction(threadId, preview.token, { kind: 'draft-read' }).then((result) => {
      if (!current) return
      setDraftTurn(null)
      if (result.ok) setBody(result.value.draft ?? '')
      else setError(result)
    }, (error: unknown) => {
      if (!current) return
      setDraftTurn(null)
      setError({ ok: false, code: 'github', message: String(error) })
    })
    return () => { current = false }
  }, [activeTurn, draftTurn, preview.token, threadId])

  async function run(action: PullRequestAction) {
    setWorking(true)
    setError(null)
    try {
      const result = await window.agentswitch.chat.pullRequestAction(threadId, preview.token, action)
      if (!result.ok) {
        setError(result)
        return
      }
      if (action.kind === 'draft-start') {
        if (!await onAsk(t('pr.draftPrompt'))) throw new Error(t('pr.noDraft'))
        setDraftTurn(getThread(threadId)?.activeTurn ?? 'finished')
        return
      }
      if (result.value.cleaned) leaveThreadWorktree(threadId, 'discarded')
      if (result.value.pullRequest) applyPullRequest(threadId, result.value.pullRequest, !!result.value.created)
      toast({ kind: 'success', title: t(result.value.created ? 'pr.created' : result.value.associated ? 'pr.linked' : result.value.cleaned ? 'wt.discarded' : 'pr.pushed',
        { n: result.value.pullRequest?.number ?? '' }) })
      onClose()
    } catch (error) {
      setError({ ok: false, code: 'github', message: String(error) })
    } finally {
      setWorking(false)
    }
  }

  const blocked = working || !!activeTurn || !!draftTurn
  const submit: PullRequestAction = mode === 'create' ? { kind: 'create', title, base, body, draft }
    : mode === 'push' ? { kind: 'push' } : { kind: 'cleanup', deleteBranch: preview.canDeleteBranch }
  return (
    <Modal label={label} onClose={() => { if (!working) onClose() }} backdropClose={!working} escClose={!working}>
      <ModalBody className="space-y-3 tabular-nums">
        <p className="truncate text-[12px] text-ink-2" title={preview.account}>{t('pr.account', { account: preview.account })}</p>
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
          <dt className="whitespace-nowrap text-ink-3">{t('pr.remote')}</dt>
          <dd className="min-w-0 truncate font-mono text-ink-2 select-text" title={preview.remoteUrl}>{preview.remoteUrl}</dd>
          <dt className="whitespace-nowrap text-ink-3">{t('pr.branch')}</dt>
          <dd className="min-w-0 truncate font-mono text-ink-2 select-text" title={preview.branch}>{preview.branch}</dd>
        </dl>
        {mode === 'create' && (
          <>
            <label className="block min-w-0 space-y-1 text-[12px] text-ink-2">
              <span>{t('pr.title')}</span>
              <input className={inputCls + ' w-full'} value={title} maxLength={256} disabled={working} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="block min-w-0 space-y-1 text-[12px] text-ink-2">
              <span>{t('pr.base')}</span>
              <input className={inputCls + ' w-full font-mono'} value={base} maxLength={240} disabled={working} onChange={(e) => setBase(e.target.value)} />
            </label>
            <label className="block min-w-0 space-y-1 text-[12px] text-ink-2">
              <span>{t('pr.description')}</span>
              <textarea value={body} rows={7} maxLength={60_000} disabled={blocked}
                className="block w-full min-w-0 resize-y rounded-lg bg-fill px-3 py-2 text-[12.5px] text-ink outline-none focus:ring-2 focus:ring-accent/40"
                onChange={(e) => setBody(e.target.value)} />
            </label>
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
              <label className="flex items-center gap-1.5 whitespace-nowrap">
                <input type="checkbox" checked={draft} disabled={working} onChange={(e) => setDraft(e.target.checked)} />{t('pr.draft')}
              </label>
              <button type="button" className={btnGhost + ' ml-auto whitespace-nowrap'} disabled={blocked || !canAsk} onClick={() => void run({ kind: 'draft-start' })}>
                <IconSparkle size={14} className="shrink-0" />{t(draftTurn ? 'pr.drafting' : 'pr.ask')}
              </button>
            </div>
          </>
        )}
        {mode !== 'cleanup' && preview.dirty && (
          <p className="text-[12px] text-ink-2">{t(preview.worktree ? 'pr.commitFirst' : 'pr.dirty')}</p>
        )}
        {mode === 'cleanup' && <p className="text-[12px] text-ink-2">{t(preview.canDeleteBranch ? 'pr.cleanupDeleteHint' : 'pr.cleanupKeepHint')}</p>}
        {error && <p role="alert" title={error.message} className="min-w-0 text-[12px] text-danger">
          {failureText(error)}
          {error.message && error.message !== error.code && <span className="mt-1 block max-h-24 overflow-auto break-words [overflow-wrap:anywhere] select-text">{error.message}</span>}
        </p>}
      </ModalBody>
      <ModalFooter>
        <button type="button" disabled={working} className={btnGhost} onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className={btnPrimary + ' whitespace-nowrap'} disabled={blocked ||
          (mode === 'create' && (!title.trim() || !base.trim() || base.trim() === preview.branch))}
          onClick={() => void run(submit)}>{working && <Spinner size={13} />}{label}</button>
      </ModalFooter>
    </Modal>
  )
}
