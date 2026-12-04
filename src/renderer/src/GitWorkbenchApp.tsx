import { parseGitWindowParams } from './lib/gitSidebar'
export { parseGitWindowParams }
import { useCallback, useEffect, useState } from 'react'
import { Modal, ModalBody, ModalFooter } from './components/common'
import { ConfirmDialog } from './components/dialogs'
import { GitGraphView } from './components/GitGraphView'
import type { GitWorkbenchView } from './components/GitSidebar'
import { Toasts } from './components/Toasts'
import { btnPrimary } from './lib/ui'
import { GitWindowAppProvider, useAppOverlays } from './state/AppContext'
import { t, useI18n } from './state/i18n'
import { useProjectGit } from './state/useProjectGit'
import { useWindowActive } from './state/workspaceIoGate'

function GitWorkbenchShell() {
  const [params, setParams] = useState(() => parseGitWindowParams(window.location.search))
  const [requestedView, setRequestedView] = useState<{ view: GitWorkbenchView; seq: number } | null>(null)
  const windowActive = useWindowActive()
  const { confirmState } = useAppOverlays()
  const noop = useCallback(() => {}, [])
  const git = useProjectGit(params.repoPath || null, null, false, noop, windowActive, true)

  useEffect(() => {
    const repoName = params.repoPath.replace(/\\/g, '/').split('/').filter(Boolean).pop()
    document.title = repoName ? `${repoName} — AgentSwitch Git` : 'AgentSwitch Git'
  }, [params.repoPath])

  useEffect(() => {
    return window.agentswitch.git.onWindowNavigate((event) => {
      const nextView: GitWorkbenchView = event.tab === 'status' ? 'working-copy' : 'history'
      if (event.repoPath && event.repoPath !== params.repoPath) {
        setParams({
          repoPath: event.repoPath,
          initialView: nextView
        })
      }
      setRequestedView((prev) => ({ view: nextView, seq: (prev?.seq ?? 0) + 1 }))
    })
  }, [params.repoPath])

  const closeWindow = useCallback(() => {
    window.close()
  }, [])

  return (
    <>
      <GitGraphView
        key={params.repoPath}
        standalone
        dir={params.repoPath}
        open={true}
        initialView={params.initialView}
        requestedView={requestedView}
        onClose={closeWindow}
        onExited={noop}
        onViewChanges={() => setRequestedView((prev) => ({ view: 'working-copy', seq: (prev?.seq ?? 0) + 1 }))}
        gitRevision={git.revision}
        remote={{
          status: git.status,
          disabled: git.disabled,
          pending: git.pending,
          run: git.run,
          refresh: git.refresh
        }}
      />
      {git.pullConflict && (
        <Modal role="alertdialog" label={t('git.errPullConflict')} onClose={git.dismissPullConflict} size="sm">
          <ModalBody className="space-y-3">
            <p className="text-[13px] text-ink-2">{t('git.pullConflictDetail')}</p>
            <ul className="space-y-1 rounded-lg bg-surface-2 p-3 font-mono text-[12px] text-ink">
              {git.pullConflict.files.map((path) => <li key={path} className="break-all whitespace-pre-wrap">{path}</li>)}
            </ul>
          </ModalBody>
          <ModalFooter>
            <button type="button" autoFocus className={btnPrimary} onClick={git.dismissPullConflict}>
              {t('common.close')}
            </button>
          </ModalFooter>
        </Modal>
      )}
      {confirmState && <ConfirmDialog />}
      <Toasts />
    </>
  )
}

export default function GitWorkbenchApp() {
  const { locale } = useI18n()
  return (
    <GitWindowAppProvider>
      <GitWorkbenchShell key={locale} />
    </GitWindowAppProvider>
  )
}
