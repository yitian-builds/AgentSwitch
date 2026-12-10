import { useEffect, useState } from 'react'
import type { ExecutionVerification, RoutineExecutionReceipt, RoutineTaskSpec } from '@shared/sentinel'
import type { MsgKey } from '@shared/i18n'
import { useAppData } from '../state/AppContext'
import { selectThread } from '../state/chat'
import { t, useI18n } from '../state/i18n'
import { btnGhost, btnRow, btnRowPrimary } from '../lib/ui'
import { Modal, ModalBody, ModalFooter } from './common'
import { IconAlert, IconCheck } from './icons'

const OPEN_SENTINEL = 'agentswitch:open-sentinel'
const actionClass = btnGhost + ' shrink-0 whitespace-nowrap'
const fieldClass = 'min-w-0 rounded-md bg-surface-2 px-2.5 py-1.5 text-[13px] text-ink outline-offset-2'
const isReason = (reason: string): reason is MsgKey & `sentinel.reason.${string}` =>
  /^sentinel\.reason\.(?:expected(?:Failed)?|missing\.(?:files-updated|tests-passed|build-passed|lint-passed|committed)|failed\.(?:tests-passed|build-passed|lint-passed|committed))$/.test(reason)

export function openRoutineSentinel(): void {
  window.dispatchEvent(new Event(OPEN_SENTINEL))
}

export function RoutineSentinelHost() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener(OPEN_SENTINEL, show)
    return () => window.removeEventListener(OPEN_SENTINEL, show)
  }, [])
  return open && <SentinelPanel close={() => setOpen(false)} />
}

function VerificationEvidence({ value }: { value: ExecutionVerification }) {
  return <>
    <p className="text-ink-2 tabular-nums">{t('sentinel.modified', { count: value.evidence.modifiedFilesCount })}</p>
    {!!value.mismatchReasons.length && <ul className="space-y-1 text-warn">
      {value.mismatchReasons.filter(isReason).map((reason) => <li key={reason}>{t(reason)}</li>)}
    </ul>}
    <ul className="divide-y divide-editor-hairline">
      {value.evidence.commands.map((command, index) => (
        <li key={index} className="flex min-w-0 justify-between gap-3 py-1.5 text-[12px] tabular-nums">
          <code className="min-w-0 select-text break-words [overflow-wrap:anywhere]">{command.cmd}</code>
          <span className={'shrink-0 ' + (command.exitCode === 0 ? 'text-ok' : command.exitCode === null ? 'text-ink-3' : 'text-danger')}>
            {command.exitCode ?? t('sentinel.noExit')}
          </span>
        </li>
      ))}
    </ul>
  </>
}

export function SentinelVerification({ value, simple }: { value: ExecutionVerification; simple: boolean }) {
  const [open, setOpen] = useState(false)
  useI18n()
  if (simple) return value.status === 'verified' ? null : (
    <p className="text-[12px] text-warn">{t(`sentinel.${value.status}.simple`)}</p>
  )
  const label = t(`sentinel.${value.status}`, { count: value.evidence.commands.length })
  const StatusIcon = value.status === 'verified' ? IconCheck : IconAlert
  const tone = value.status === 'verified' ? 'text-ok' : value.status === 'unverified' ? 'text-warn' : 'text-danger'
  return <>
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
      className={actionClass + ' inline-flex items-center gap-1 tabular-nums ' + tone}>
      <StatusIcon size={13} aria-hidden />{label}
    </button>
    {open && <Modal label={label} onClose={() => setOpen(false)} size="sm">
      <ModalBody className="space-y-2 text-[13px]"><VerificationEvidence value={value} /></ModalBody>
    </Modal>}
  </>
}

type Monitor = Awaited<ReturnType<typeof window.agentswitch.sentinel.processes>>
function useSentinelMonitor() {
  const [monitor, setMonitor] = useState<Monitor>({ entries: [], stalls: [], alerts: true })
  useEffect(() => {
    const api = window.agentswitch?.sentinel
    if (!api) return
    let disposed = false
    let sequence = 0
    const refresh = () => {
      const request = ++sequence
      void api.processes().then((value) => {
        if (!disposed && request === sequence) setMonitor(value)
      }).catch(() => {})
    }
    const dispose = api.onChanged(refresh)
    refresh()
    return () => { disposed = true; dispose() }
  }, [])
  return monitor
}

export function SentinelNotice({ id, simple }: { id: string; simple: boolean }) {
  const monitor = useSentinelMonitor()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useI18n()
  const stall = monitor.stalls.find((entry) => entry.threadId === id)
  const orphans = monitor.entries.filter((entry) => entry.threadId === id && entry.status === 'orphan')
  if (!stall && !orphans.length && !failed) return null
  const message = failed ? t('sentinel.failed') : stall ? simple ? t('sentinel.stall.simple') :
    t('sentinel.stall.detail', { tool: stall.activeTool ?? t('sentinel.stall.unknownTool'), seconds: Math.floor(stall.silentMs / 1000) }) :
    t('sentinel.orphan.simple', { count: orphans.length })
  const act = async (restart: boolean) => {
    setBusy(true)
    setFailed(false)
    try {
      if (stall && !(restart
        ? await window.agentswitch.sentinel.restartStep(id, stall.stepId)
        : await window.agentswitch.chat.stopStep(id, stall.stepId))) throw new Error('Step already settled')
      if (!restart && orphans.length && await window.agentswitch.sentinel.cleanOrphans(orphans.map((entry) => entry.pid)) === 0) {
        throw new Error('No verified process to clean')
      }
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return (
    <div className="mx-auto mt-2 mb-1 flex w-[calc(100%_-_2rem)] max-w-[var(--chat-content-max-width)] min-w-0 shrink-0 items-center gap-2 rounded-lg border border-editor-hairline bg-surface-2 px-3 py-1 text-[13px]">
      <p role="status" title={message} className="min-w-0 flex-1 truncate tabular-nums text-warn">{message}</p>
      {!simple && stall && <button type="button" className={actionClass} disabled={busy} onClick={() => void act(true)}>{t('sentinel.restart')}</button>}
      {(stall || orphans.length > 0) && <button type="button" className={actionClass} disabled={busy} onClick={() => void act(false)}>
        {t(stall ? 'sentinel.stop' : 'sentinel.clean')}
      </button>}
    </div>
  )
}

function newRoutine(profileId: string): RoutineTaskSpec {
  return { id: crypto.randomUUID(), name: '', projectDir: '', profileId, model: null,
    prompt: '', schedule: { kind: 'manual' }, enabled: false, expectedChecks: [] }
}

function SentinelPanel({ close }: { close: () => void }) {
  const { locale } = useI18n()
  const { profiles } = useAppData()
  const monitor = useSentinelMonitor()
  const [tab, setTab] = useState<'routines' | 'processes'>('routines')
  const [items, setItems] = useState<RoutineTaskSpec[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [receipts, setReceipts] = useState<RoutineExecutionReceipt[]>([])
  const [draft, setDraft] = useState<RoutineTaskSpec | null>(null)
  const [checks, setChecks] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(new Set<string>())
  const [failed, setFailed] = useState(false)
  const api = window.agentswitch.sentinel

  useEffect(() => {
    let disposed = false
    let sequence = 0
    const refresh = async () => {
      const request = ++sequence
      try {
        const [routines, results] = await Promise.all([api.routines(), selected ? api.receipts(selected) : []])
        if (!disposed && request === sequence) { setItems(routines); setReceipts(results) }
      } catch { if (!disposed) setFailed(true) }
    }
    const dispose = api.onChanged(() => void refresh())
    void refresh()
    return () => { disposed = true; dispose() }
  }, [api, selected])

  const select = (id: string | null) => {
    setSelected(id)
    setReceipts([])
    setConfirmDelete(false)
  }
  const edit = (value: RoutineTaskSpec) => {
    setChecks(value.expectedChecks?.join('\n') ?? '')
    setDraft(value)
    setFailed(false)
    setConfirmDelete(false)
  }
  const perform = async (task: () => Promise<void>) => {
    setBusy(true)
    setFailed(false)
    try { await task() }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const run = async (id: string) => {
    setRunning((current) => new Set(current).add(id))
    setFailed(false)
    select(id)
    try { await api.runRoutine(id) }
    catch { setFailed(true) }
    finally { setRunning((current) => new Set([...current].filter((item) => item !== id))) }
  }
  const orphans = monitor.entries.filter((entry) => entry.status === 'orphan')
  const setTabAndCloseForm = (value: typeof tab) => { setTab(value); setDraft(null); setConfirmDelete(false); setFailed(false) }

  return <Modal label={t('sentinel.title')} onClose={close} size="md">
    <ModalBody className="space-y-3 text-[13px]">
      <div role="group" aria-label={t('sentinel.title')} className="flex gap-1 border-b border-editor-hairline">
        {(['routines', 'processes'] as const).map((key) => <button key={key} type="button" aria-pressed={tab === key}
          onClick={() => setTabAndCloseForm(key)} className={actionClass + (tab === key ? ' text-ink font-semibold' : '')}>
          {t(`sentinel.${key}`)}
        </button>)}
      </div>
      {tab === 'processes' ? <>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={monitor.alerts} onChange={(event) => {
            const enabled = event.target.checked
            void perform(() => api.setAlerts(enabled))
          }} />{t('sentinel.alerts')}
        </label>
        {!monitor.entries.length && !monitor.stalls.length && <p className="text-ink-2">{t('sentinel.noProcesses')}</p>}
        <ul className="divide-y divide-editor-hairline">
          {monitor.stalls.map((stall) => <li key={stall.stepId} className="flex min-w-0 items-center gap-2 py-2 tabular-nums">
            <span className="min-w-0 flex-1 truncate text-warn">{t('sentinel.stall.detail', { tool: stall.activeTool ?? t('sentinel.stall.unknownTool'), seconds: Math.floor(stall.silentMs / 1000) })}</span>
            <button type="button" disabled={busy} className={actionClass} onClick={() => void perform(async () => {
              if (!await api.restartStep(stall.threadId, stall.stepId)) throw new Error('Step already settled')
            })}>{t('sentinel.restart')}</button>
            <button type="button" disabled={busy} className={actionClass} onClick={() => void perform(async () => {
              if (!await window.agentswitch.chat.stopStep(stall.threadId, stall.stepId)) throw new Error('Step already settled')
            })}>{t('sentinel.stop')}</button>
          </li>)}
          {monitor.entries.map((entry) => <li key={entry.pid} className="flex min-w-0 items-center gap-2 py-2 tabular-nums">
            <span className="min-w-0 flex-1 truncate" title={entry.cwd}>{entry.command} · {entry.pid} · {entry.cwd}</span>
            <span className="shrink-0 whitespace-nowrap text-ink-2">{entry.isExternalVolume ? t('sentinel.external') + ' · ' : ''}{t(`sentinel.status.${entry.status}`)}</span>
            {entry.status === 'orphan' && <button type="button" disabled={busy} className={actionClass} onClick={() => void perform(async () => {
              if (!await api.cleanOrphans([entry.pid])) throw new Error('Process unavailable')
            })}>{t('sentinel.clean')}</button>}
          </li>)}
        </ul>
        {orphans.length > 1 && <button type="button" className={btnRow} disabled={busy} onClick={() => void perform(async () => {
          if (!await api.cleanOrphans(orphans.map((entry) => entry.pid))) throw new Error('Processes unavailable')
        })}>{t('sentinel.clean')} <span className="tabular-nums">({orphans.length})</span></button>}
      </> : draft ? (
        <form className="space-y-2" id="sentinel-routine-form" onSubmit={(event) => {
          event.preventDefault()
          void perform(async () => {
            const result = await api.saveRoutine({ ...draft, expectedChecks: checks.split(/\r?\n/).map((check) => check.trim()).filter(Boolean) })
            select(result.id)
            setDraft(null)
          })
        }}>
          <label className="grid gap-1">{t('sentinel.name')}
            <input required maxLength={120} className={fieldClass} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <div className="grid gap-1">
            <label htmlFor="sentinel-project">{t('sentinel.project')}</label>
            <div className="flex min-w-0 gap-2">
              <input id="sentinel-project" required className={fieldClass + ' flex-1'} value={draft.projectDir} onChange={(event) => setDraft({ ...draft, projectDir: event.target.value })} />
              <button type="button" className={actionClass} disabled={busy} onClick={() => void perform(async () => {
                const dir = await window.agentswitch.sys.pickDirectory(draft.projectDir || undefined, t('sentinel.chooseProject'))
                if (dir) setDraft((current) => current ? { ...current, projectDir: dir } : current)
              })}>{t('sentinel.chooseProject')}</button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="grid min-w-0 gap-1">{t('sentinel.account')}
              <select required className={fieldClass} value={draft.profileId} onChange={(event) => setDraft({ ...draft, profileId: event.target.value })}>
                {!profiles.some((profile) => profile.id === draft.profileId) && <option value={draft.profileId}>{draft.profileId || '—'}</option>}
                {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
              </select>
            </label>
            <label className="grid min-w-0 gap-1">{t('sentinel.model')}
              <input maxLength={200} className={fieldClass} value={draft.model ?? ''} onChange={(event) => setDraft({ ...draft, model: event.target.value || null })} />
            </label>
          </div>
          <label className="grid gap-1">{t('sentinel.prompt')}
            <textarea required rows={3} maxLength={100000} className={fieldClass} value={draft.prompt} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1">{t('sentinel.schedule')}
              <select className={fieldClass} value={draft.schedule.kind} onChange={(event) => {
                const kind = event.target.value
                setDraft({ ...draft, schedule: kind === 'daily' ? { kind, timeHHMM: '09:00' } :
                  kind === 'interval' ? { kind, intervalMinutes: 60 } : { kind: 'manual' } })
              }}>
                <option value="manual">{t('sentinel.manual')}</option>
                <option value="interval">{t('sentinel.interval')}</option>
                <option value="daily">{t('sentinel.daily')}</option>
              </select>
            </label>
            {draft.schedule.kind === 'interval' && <label className="grid gap-1">{t('sentinel.minutes')}
              <input type="number" min={1} max={525600} required className={fieldClass + ' tabular-nums'} value={draft.schedule.intervalMinutes ?? ''}
                onChange={(event) => setDraft({ ...draft, schedule: { kind: 'interval', intervalMinutes: event.target.valueAsNumber || undefined } })} />
            </label>}
            {draft.schedule.kind === 'daily' && <label className="grid gap-1">{t('sentinel.time')}
              <input type="time" required className={fieldClass + ' tabular-nums'} value={draft.schedule.timeHHMM}
                onChange={(event) => setDraft({ ...draft, schedule: { kind: 'daily', timeHHMM: event.target.value } })} />
            </label>}
          </div>
          <label className="grid gap-1">{t('sentinel.checks')}
            <textarea rows={2} className={fieldClass} value={checks} onChange={(event) => setChecks(event.target.value)} />
          </label>
          {draft.schedule.kind !== 'manual' && <label className="flex items-center gap-2">
            <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />{t('sentinel.enabled')}
          </label>}
        </form>
      ) : <>
        {!items.length && <p className="text-ink-2">{t('sentinel.noRoutines')}</p>}
        <ul className="space-y-0.5">
          {items.map((spec) => <li key={spec.id} className={'-mx-2 flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 transition-colors duration-150 ease-[cubic-bezier(0.2,0,0,1)]' +
            (selected === spec.id ? ' bg-fill' : '')}>
            <button type="button" aria-pressed={selected === spec.id} title={spec.projectDir}
              className={'min-w-0 flex-1 truncate py-1 text-left focus-visible:outline-accent ' + (selected === spec.id ? 'font-medium text-ink' : 'text-ink-2 hover:text-ink')}
              onClick={() => select(spec.id)}>{spec.name}</button>
            <button type="button" className={actionClass} onClick={() => edit(spec)}>{t('sentinel.edit')}</button>
            <button type="button" className={actionClass} disabled={running.has(spec.id)} onClick={() => void run(spec.id)}>
              {t(running.has(spec.id) ? 'sentinel.running' : 'sentinel.run')}
            </button>
          </li>)}
        </ul>
        {selected && items.some((item) => item.id === selected) && <section className="space-y-1.5 border-t border-editor-hairline pt-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium">{t('sentinel.receipts')}</h3>
            <button type="button" className={actionClass} disabled={running.has(selected)} onClick={() => setConfirmDelete(true)}>{t('sentinel.delete')}</button>
          </div>
          {confirmDelete && <div className="flex flex-wrap items-center gap-2">
            <p className="flex-1 text-ink-2">{t('sentinel.confirmDelete')}</p>
            <button type="button" className={btnRow} onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</button>
            <button type="button" className={btnRow} disabled={busy} onClick={() => void perform(async () => {
              if (!await api.deleteRoutine(selected)) throw new Error('Routine unavailable')
              select(null)
            })}>{t('sentinel.delete')}</button>
          </div>}
          {!receipts.length && <p className="text-ink-2">{t('sentinel.noReceipts')}</p>}
          {receipts.map((receipt) => <details key={receipt.runId} className="border-b border-editor-hairline py-1.5">
            <summary className="cursor-pointer tabular-nums">
              {new Date(receipt.finishedAt).toLocaleString(locale)} · {t(`sentinel.outcome.${receipt.outcome}`)}
            </summary>
            <div className="space-y-1.5 pt-1">
              <VerificationEvidence value={receipt.verification} />
              {receipt.threadId && receipt.outcome !== 'missed' && <button type="button" className={actionClass} onClick={() => {
                selectThread(receipt.threadId)
                close()
              }}>{t('sentinel.openChat')}</button>}
            </div>
          </details>)}
        </section>}
      </>}
      {failed && <p role="alert" className="text-warn">{t('sentinel.failed')}</p>}
    </ModalBody>
    {tab === 'routines' && <ModalFooter>
      {draft ? <>
        <button type="button" className={btnRow} disabled={busy} onClick={() => { setDraft(null); setFailed(false) }}>{t('common.cancel')}</button>
        <button type="submit" form="sentinel-routine-form" disabled={busy} className={btnRowPrimary}>{t('common.save')}</button>
      </> : <button type="button" className={btnRowPrimary} onClick={() => edit(newRoutine(profiles.find((profile) => profile.loggedIn)?.id ?? profiles[0]?.id ?? ''))}>
        {t('sentinel.add')}
      </button>}
    </ModalFooter>}
  </Modal>
}
