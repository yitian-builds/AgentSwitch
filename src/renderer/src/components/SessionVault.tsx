import { useEffect, useRef, useState } from 'react'
import type { VaultReconcileDiff, VaultThreadStats } from '@shared/vault'
import { t, useI18n } from '../state/i18n'
import { applyVaultAction, flushChatsForExport, useChat } from '../state/chat'
import { btnGhost, btnRow, btnRowPrimary } from '../lib/ui'
import { Modal, ModalBody, ModalFooter } from './common'

const OPEN_VAULT = 'agentswitch:open-vault'
const simpleScans = new Map<string, Promise<VaultReconcileDiff | null>>()
const dismissed = new Set<string>()

export function openSessionVault(threadId?: string) {
  window.dispatchEvent(new CustomEvent(OPEN_VAULT, { detail: threadId ?? null }))
}

export function SessionVaultHost() {
  const [request, setRequest] = useState<{ id: string | null } | null>(null)
  useEffect(() => {
    const open = (event: Event) => setRequest({ id: (event as CustomEvent<string | null>).detail })
    window.addEventListener(OPEN_VAULT, open)
    return () => window.removeEventListener(OPEN_VAULT, open)
  }, [])
  return request && <SessionVaultDialog initialId={request.id} onClose={() => setRequest(null)} />
}

export function VaultBanner({ id, busy }: { id: string; busy: boolean }) {
  useI18n()
  const [count, setCount] = useState(0)
  const [restored, setRestored] = useState(false)
  const [hidden, setHidden] = useState(dismissed.has(id))
  const [working, setWorking] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (hidden || !window.agentswitch.vault) return
    let disposed = false
    void window.agentswitch.vault.notices().then((items) => {
      if (!disposed) setRestored(items.some((item) => item.threadId === id))
    }).catch(() => {})
    if (busy) return () => { disposed = true }
    const idle = window.setTimeout(() => {
      let scan = simpleScans.get(id)
      if (!scan) {
        scan = window.agentswitch.vault.reconcile(id).catch(() => null)
        simpleScans.set(id, scan)
      }
      void scan.then((result) => {
        if (!disposed) setCount(result?.totalMissingTurns ?? 0)
      })
    }, 700)
    return () => { disposed = true; window.clearTimeout(idle) }
  }, [busy, hidden, id])

  if (hidden || (!restored && !count && !failed)) return null
  const message = failed ? t('vault.failed') : count ? t('vault.missing', { count }) : t('vault.restored')
  const recover = async () => {
    setWorking(true)
    setFailed(false)
    try {
      await applyVaultAction(id)
      simpleScans.set(id, Promise.resolve(null))
      setCount(0)
    } catch { setFailed(true) }
    finally { setWorking(false) }
  }
  return (
    <div className="mx-auto mt-2 mb-1 flex w-[calc(100%_-_2rem)] max-w-[var(--chat-content-max-width)] min-w-0 shrink-0 items-center gap-2 rounded-lg border border-editor-hairline bg-surface-2 px-3 py-1 text-[13px]">
      <p role="status" title={message} className="min-w-0 flex-1 truncate tabular-nums text-ink">{message}</p>
      {count > 0 && <button type="button" className={btnGhost + ' shrink-0 whitespace-nowrap'} disabled={busy || working} onClick={() => void recover()}>{t('vault.recover')}</button>}
      <button type="button" className={btnGhost + ' shrink-0'} aria-label={t('common.close')} onClick={() => {
        dismissed.add(id)
        setHidden(true)
      }}>×</button>
    </div>
  )
}

function SessionVaultDialog({ initialId, onClose }: { initialId: string | null; onClose: () => void }) {
  const { locale } = useI18n()
  const { threads } = useChat()
  const choices = threads.filter((thread) => !thread.preview)
  const [id, setId] = useState(initialId ?? '')
  const chosen = choices.find((thread) => thread.id === id)
  const running = !!(chosen?.activeTurn || chosen?.pause)
  const [stats, setStats] = useState<VaultThreadStats | null>(null)
  const [diff, setDiff] = useState<VaultReconcileDiff | null>(null)
  const [restore, setRestore] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [feedback, setFeedback] = useState('')
  const scope = useRef(id)
  scope.current = id
  const api = window.agentswitch.vault

  useEffect(() => {
    if (!id) return
    let disposed = false
    void api.stats(id).then((value) => { if (!disposed) setStats(value) }).catch(() => { if (!disposed) setFailed(true) })
    return () => { disposed = true }
  }, [api, id])

  const perform = async (work: () => Promise<void>, refresh = false) => {
    setBusy(true)
    setFailed(false)
    setFeedback('')
    try {
      await work()
      if (refresh && id && id === scope.current) setStats(await api.stats(id))
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const blocked = !chosen || running || busy
  const ids = id ? (chosen ? [id] : []) : choices.map((thread) => thread.id)
  const size = (bytes: number) => {
    const unit = bytes >= 1024 * 1024 ? 'megabyte' : 'kilobyte'
    return new Intl.NumberFormat(locale, { style: 'unit', unit, maximumFractionDigits: 1 })
      .format(bytes / (unit === 'megabyte' ? 1024 * 1024 : 1024))
  }

  const coldRatio = stats?.blobBytes ? stats.blobBytes / (stats.mainBytes + stats.blobBytes) : 0
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(coldRatio)

  return (
    <Modal label={t('vault.title')} onClose={onClose} size="md" escClose={!busy} backdropClose={!busy} closeOnCmdW={!busy} showClose={!busy}>
      <ModalBody className="space-y-3 text-[13px]">
        {!initialId && <label className="flex min-w-0 items-center gap-3">
          <span className="shrink-0">{t('vault.thread')}</span>
          <select value={id} disabled={busy} className="min-w-0 flex-1 truncate rounded-md bg-surface-2 px-2 py-1 outline-offset-2"
            onChange={(event) => {
              setStats(null)
              setDiff(null)
              setRestore(null)
              setFailed(false)
              setFeedback('')
              setId(event.target.value)
            }}>
            <option value="">{t('vault.workspace')}</option>
            {choices.map((thread) => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
          </select>
        </label>}
        {id && <>
          <p className="tabular-nums text-ink-2">{stats
            ? t('vault.stats', { main: size(stats.mainBytes), cold: size(stats.blobBytes), count: stats.blobCount, percent })
            : failed ? null : t('vault.loading')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btnRow} disabled={blocked} onClick={() => void perform(async () => {
              await flushChatsForExport()
              await api.snapshot(id)
            }, true)}>{t('vault.snapshot')}</button>
            <button type="button" className={btnRow} disabled={blocked} onClick={() => void perform(async () => {
              await flushChatsForExport()
              setDiff(await api.reconcile(id))
            })}>{t('vault.scan')}</button>
          </div>
          {stats && (stats.snapshots.length ? (
            <ul className="divide-y divide-editor-hairline">
              {stats.snapshots.map((meta) => (
                <li key={meta.id} className="flex min-w-0 items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 truncate tabular-nums" title={new Date(meta.createdAt).toLocaleString(locale)}>
                    {new Date(meta.createdAt).toLocaleString(locale)} · {t(`vault.reason.${meta.reason}`)} · {t('vault.entries', { count: meta.messageCount })}
                  </span>
                  <button type="button" className={btnGhost + ' shrink-0 whitespace-nowrap'} disabled={blocked} onClick={() => setRestore(meta.id)}>{t('vault.restore')}</button>
                </li>
              ))}
            </ul>
          ) : <p className="text-ink-2">{t('vault.noSnapshots')}</p>)}
          {restore && <div className="flex flex-wrap items-center gap-2 border-t border-editor-hairline pt-2">
            <span className="flex-1">{t('vault.confirmRestore')}</span>
            <button type="button" className={btnRow} disabled={busy} onClick={() => setRestore(null)}>{t('common.cancel')}</button>
            <button type="button" className={btnRowPrimary} disabled={blocked} onClick={() => void perform(async () => {
              await applyVaultAction(id, restore)
              setRestore(null)
              setDiff(null)
              setFeedback(t('vault.restored'))
            }, true)}>{t('vault.restore')}</button>
          </div>}
          {diff && <section className="space-y-2 border-t border-editor-hairline pt-3">
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 tabular-nums">{diff.totalMissingTurns ? t('vault.missing', { count: diff.totalMissingTurns }) : t('vault.noMissing')}</p>
              {!!diff.totalMissingTurns && <button type="button" className={btnRowPrimary + ' shrink-0 whitespace-nowrap'} disabled={blocked} onClick={() => void perform(async () => {
                await applyVaultAction(id)
                setDiff(null)
              }, true)}>{t('vault.recover')}</button>}
            </div>
            {diff.sources.map((source) => <details key={source.profileId + ':' + source.sessionId}>
              <summary className="cursor-pointer truncate tabular-nums text-ink-2" title={source.sourcePath ?? undefined}>
                {source.profileId} · {t(`vault.source.${source.status}`)} · {t('vault.entries', { count: source.missingTurns.length })}
              </summary>
              <ul className="max-h-48 divide-y divide-editor-hairline overflow-auto">
                {source.missingTurns.map((item, index) => <li key={index} className="whitespace-pre-wrap break-words py-1.5">
                  <span className="font-medium">{t(`vault.role.${item.role}`)} </span>{item.text}
                </li>)}
              </ul>
            </details>)}
          </section>}
        </>}
        {(failed || feedback) && <p role="status" className={failed ? 'text-warn' : 'tabular-nums text-ink-2'}>{failed ? t('vault.failed') : feedback}</p>}
      </ModalBody>
      <ModalFooter>
        <button type="button" className={btnRow} disabled={busy} onClick={() => void perform(async () => {
          const count = await api.import()
          if (count !== null) setFeedback(t('vault.imported', { count }))
        }, true)}>{t('vault.import')}</button>
        <button type="button" className={btnRow} disabled={busy || !ids.length} onClick={() => void perform(async () => {
          await flushChatsForExport()
          if (await api.export(ids)) setFeedback(t('vault.exported'))
        }, true)}>{t('vault.export')}</button>
      </ModalFooter>
    </Modal>
  )
}
