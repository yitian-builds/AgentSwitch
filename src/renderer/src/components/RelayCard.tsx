import { useEffect, useId, useState, type CSSProperties } from 'react'
import { relayRiskKey, type RelayDocument, type RelayRef } from '@shared/relay'
import type { ProfileKind, ProfileState } from '@shared/types'
import { btnGhost, btnRow, btnRowPrimary, KIND_META } from '../lib/ui'
import { updateMessageRelay } from '../state/chat'
import { t, useI18n } from '../state/i18n'

const tone = { A: 'text-ok', M: 'text-warn-muted', D: 'text-danger' } as const
const field = 'w-full min-w-0 rounded-md bg-fill px-2 py-1 text-[13px] text-ink focus-visible:outline-accent'
const riskText = (risk: string) => relayRiskKey(risk) ? t(risk) : risk
const engine = (kind: ProfileKind) => KIND_META[kind].name

export function RelayCard({ threadId, messageId, reference, cwd, simple, profile }: {
  threadId: string
  messageId: string
  reference: RelayRef
  cwd: string | null
  simple: boolean
  profile: (id: string) => Pick<ProfileState, 'name'> | undefined
}) {
  const panelId = useId()
  const { locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [packet, setPacket] = useState<RelayDocument | null>(null)
  const [draft, setDraft] = useState<{ goal: string; next: string; risks: string; paths: string[] } | null>(null)
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const { packetPath } = reference

  useEffect(() => {
    if ((!expanded && !simple) || !window.agentswitch?.relay) return
    let active = true
    setError(false)
    const relay = window.agentswitch.relay
    void relay.read(cwd, packetPath).catch((err: unknown) => {
      if (cwd) return relay.read(null, packetPath)
      throw err
    }).then((value) => { if (active) setPacket(value) }).catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [cwd, expanded, packetPath, refresh, simple])

  const from = packet ? profile(packet.from.profileId)?.name ?? engine(packet.from.kind) : ''
  const to = packet ? profile(packet.to.profileId)?.name ?? engine(packet.to.kind) : ''
  if (simple) {
    if (!packet || packet.from.profileId === packet.to.profileId) return null
    const label = t('relay.handoff', { from, to, count: packet.changes.files.length })
    return <div className="flex min-w-0 items-center gap-2 py-2 text-[12px] text-ink-2 tabular-nums">
      <span aria-hidden className="h-px min-w-2 flex-1 bg-editor-hairline" />
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--relay-from)" style={{ '--relay-from': `var(--engine-${packet.from.kind})` } as CSSProperties} />
      <span className="min-w-0 truncate whitespace-nowrap" title={label}>{label}</span>
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--relay-to)" style={{ '--relay-to': `var(--engine-${packet.to.kind})` } as CSSProperties} />
      <span aria-hidden className="h-px min-w-2 flex-1 bg-editor-hairline" />
    </div>
  }

  const edit = () => {
    if (!packet) return
    setError(false)
    setDraft({ goal: packet.goal, next: packet.nextInstruction, risks: packet.openRisks.map(riskText).join('\n'),
      paths: packet.changes.files.map(({ path }) => path) })
  }
  const save = async () => {
    if (!draft || !packet) return
    setSaving(true)
    setError(false)
    const edit = {
      goal: draft.goal,
      nextInstruction: draft.next,
      openRisks: draft.risks.split(/\r?\n/).filter(Boolean).map((risk, index) =>
        packet.openRisks[index] && risk === riskText(packet.openRisks[index]) ? packet.openRisks[index] : risk),
      changes: { files: draft.paths.map((path) => ({ path })) }
    }
    try {
      const relay = window.agentswitch.relay
      // Use the same fallback as the read path for a portable backup with an unavailable project.
      const root = cwd && await relay.read(cwd, packetPath).then(() => cwd, () => null)
      const result = await relay.update(root, packetPath, edit)
      updateMessageRelay(threadId, messageId, result)
      setDraft(null)
      setRefresh((value) => value + 1)
    } catch { setError(true) }
    finally { setSaving(false) }
  }
  const dateTitle = packet ? new Date(packet.createdAt).toLocaleString(locale) : undefined

  return <section className="my-2 min-w-0 rounded-lg border border-editor-hairline bg-chat-canvas text-[13px] tabular-nums">
    <button type="button" aria-expanded={expanded} aria-controls={panelId}
      className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left focus-visible:outline-accent"
      onClick={() => setExpanded((value) => !value)}>
      <span aria-hidden className="shrink-0 text-ink-3">{expanded ? '▾' : '▸'}</span>
      <span className="min-w-0 flex-1 truncate whitespace-nowrap" title={dateTitle}>{reference.summary}</span>
      {reference.edited && <span className="shrink-0 text-ink-2">{t('relay.edited')}</span>}
    </button>
    {expanded && <div id={panelId} className="space-y-2 border-t border-editor-hairline px-3 py-2">
      {packet && <>
        <div className="flex min-w-0 flex-wrap justify-between gap-2">
          <span className="min-w-0 truncate text-ink-2" title={packet.from.actualModel ?? undefined}>{from} → {to}</span>
          {!draft && <button type="button" className={btnGhost + ' shrink-0 whitespace-nowrap'} onClick={edit}>{t('relay.edit')}</button>}
        </div>
        <div>
          <h4 className="font-medium">{t('relay.goal')}</h4>
          {draft ? <textarea aria-label={t('relay.goal')} rows={2} maxLength={300} className={field}
            value={draft.goal} onChange={(event) => setDraft({ ...draft, goal: event.target.value })} />
            : <p className="break-words text-ink-2 [overflow-wrap:anywhere]">{packet.goal || t('relay.none')}</p>}
        </div>
        <div className="border-t border-editor-hairline pt-2">
          <h4 className="font-medium">{t('relay.changes')}</h4>
          <ul className="mt-1 space-y-1">
            {packet.changes.files.map(({ path, status, diffStat }, index) => (
              <li key={index} className="flex min-w-0 items-center gap-2">
                <span className={'w-4 shrink-0 text-center ' + tone[status]}>{status}</span>
                {draft ? <input aria-label={t('relay.changes') + ' ' + (index + 1)} className={field + ' flex-1'} maxLength={500} value={draft.paths[index]}
                  onChange={(event) => setDraft({ ...draft, paths: draft.paths.map((entry, i) => i === index ? event.target.value : entry) })} />
                  : <span className="min-w-0 flex-1 truncate" title={path}>{path}</span>}
                {diffStat && <span className="shrink-0 whitespace-nowrap text-ink-2">{diffStat}</span>}
              </li>
            ))}
          </ul>
          {!packet.changes.files.length && <p className="text-ink-2">{t('relay.none')}</p>}
          {packet.changes.conflictDir && <p className="break-words text-warn [overflow-wrap:anywhere]">{t('relay.conflictDir', { path: packet.changes.conflictDir })}</p>}
        </div>
        <div className="border-t border-editor-hairline pt-2">
          <h4 className="font-medium">{t('relay.verification')}</h4>
          <p className="text-ink-2">{t(`relay.status.${packet.verification.status}`)}</p>
          <ul className="space-y-1">
            {packet.verification.commands.map(({ cmd, exitCode }, index) => <li key={index} className="flex min-w-0 gap-2">
              <code className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{cmd}</code>
              <span className="shrink-0 text-ink-2">{exitCode ?? '—'}</span>
            </li>)}
          </ul>
        </div>
        <div className="border-t border-editor-hairline pt-2">
          <h4 className="font-medium">{t('relay.risks')}</h4>
          {draft ? <textarea aria-label={t('relay.risks')} rows={3} maxLength={1206} className={field}
            value={draft.risks} onChange={(event) => setDraft({ ...draft, risks: event.target.value })} />
            : <ul className="space-y-1 text-ink-2">
              {(packet.openRisks.length ? packet.openRisks.map(riskText) : [t('relay.none')]).map((risk, index) =>
                <li key={index} className="break-words [overflow-wrap:anywhere]">{risk}</li>)}
            </ul>}
        </div>
        <div className="border-t border-editor-hairline pt-2">
          <h4 className="font-medium">{t('relay.next')}</h4>
          {draft ? <textarea aria-label={t('relay.next')} rows={2} maxLength={380} className={field}
            value={draft.next} onChange={(event) => setDraft({ ...draft, next: event.target.value })} />
            : <p className="whitespace-pre-wrap break-words text-ink-2 [overflow-wrap:anywhere]">{packet.nextInstruction}</p>}
        </div>
        {draft && <div className="flex justify-end gap-2">
          <button type="button" className={btnRow} disabled={saving} onClick={() => { setDraft(null); setError(false) }}>{t('common.cancel')}</button>
          <button type="button" className={btnRowPrimary} disabled={saving} onClick={() => void save()}>{t('common.save')}</button>
        </div>}
      </>}
      {error && <p role="alert" className="text-warn">{t('relay.unavailable')}</p>}
    </div>}
  </section>
}
