import { useEffect, useId, useRef, useState } from 'react'
import type { PendingPermission } from '@shared/chat'
import type { PermissionAnswer, PermissionAnswerResult, PermissionQuestion } from '@shared/types'
import { t, useI18n } from '../state/i18n'
import { Markdown } from './Markdown'

type Answer = Extract<PermissionAnswer, { kind: 'answers' }>['answers'][string]
type Submit = (requestId: string, answer: PermissionAnswer) => Promise<PermissionAnswerResult>

const primary = 'min-h-8 rounded-md bg-(--as-primary-btn-bg) px-3 py-1.5 text-[13px] font-medium text-(--as-primary-btn-fg) enabled:hover:opacity-90 disabled:opacity-50'
const secondary = 'min-h-8 rounded-md border border-editor-hairline px-3 py-1.5 text-[13px] font-medium text-ink enabled:hover:bg-fill disabled:opacity-50'
const textarea = 'w-full resize-y rounded-md border border-editor-hairline bg-surface px-2.5 py-1.5 text-[13px] text-ink'

function QuestionFields({ question, answer, other, onChange, onOther }: {
  question: PermissionQuestion
  answer?: Answer
  other: boolean
  onChange: (answer: Answer) => void
  onOther: (value: boolean) => void
}) {
  const group = useId()
  return (
    <fieldset className="min-w-0 border-t border-editor-hairline pt-2.5">
      <legend className="max-w-full break-words pr-2 text-[13px] font-medium text-ink [overflow-wrap:anywhere]">
        {question.header && <span className="mr-2 text-[12px] text-ink-2">{question.header}</span>}
        {question.question}
      </legend>
      {question.options.map((option) => (
        <label key={option.id} className="flex cursor-pointer items-start gap-2 rounded px-1 py-1.5 enabled:hover:bg-fill">
          <input
            type={question.multiSelect ? 'checkbox' : 'radio'}
            className="mt-0.5 shrink-0 accent-accent"
            name={group}
            checked={!other && (answer?.optionIds.includes(option.id) ?? false)}
            onChange={(e) => {
              onOther(false)
              const selected = answer?.optionIds ?? []
              const optionIds = question.multiSelect
                ? (e.target.checked ? [...selected, option.id] : selected.filter((id) => id !== option.id))
                : [option.id]
              onChange({ optionIds })
            }}
          />
          <span className="min-w-0 text-[13px] text-ink [overflow-wrap:anywhere]">
            {option.label}
            {option.description && <span className="block text-[12px] text-ink-2">{option.description}</span>}
          </span>
        </label>
      ))}
      {question.allowOther && (
        <>
          {question.options.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2 px-1 py-1.5 text-[13px] text-ink">
              <input type={question.multiSelect ? 'checkbox' : 'radio'} className="accent-accent" name={group} checked={other}
                onChange={(e) => { onOther(e.target.checked); onChange({ optionIds: [] }) }} />
              {t('permission.other')}
            </label>
          )}
          {(other || question.options.length === 0) && (
            <textarea className={textarea} rows={2} maxLength={2000}
              aria-label={`${question.question} · ${t('permission.other')}`} value={answer?.other ?? ''}
              onChange={(e) => onChange({ optionIds: [], other: e.target.value })} />
          )}
        </>
      )}
    </fieldset>
  )
}

export function InteractionCard({ permission, submit = desktopSubmit }: { permission: PendingPermission; submit?: Submit }) {
  useI18n()
  const [answers, setAnswers] = useState<Record<string, Answer>>({})
  const [otherIds, setOtherIds] = useState<Set<string>>(() => new Set())
  const [revise, setRevise] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [status, setStatus] = useState<'sending' | 'sent' | 'handled' | 'failed' | 'relay'>()
  const inFlight = useRef(false)
  const [elapsed, setElapsed] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setElapsed(true), Math.max(0, permission.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [permission.expiresAt])
  const plan = permission.plan
  const resolution = permission.resolved
  const expired = permission.expired || resolution?.outcome === 'timeout' || (!resolution && (elapsed || Date.now() >= permission.expiresAt))
  const done = Boolean(resolution || expired || status === 'handled' || status === 'sent')
  const questions = permission.questions ?? []
  const answered = questions.length > 0 && questions.every(({ id }) => answers[id]?.optionIds.length || answers[id]?.other?.trim())
  const disabled = status === 'sending'
  const send = async (answer: PermissionAnswer) => {
    if (done || inFlight.current) return
    if (Date.now() >= permission.expiresAt) { setStatus('handled'); return }
    inFlight.current = true
    setStatus('sending')
    try {
      const result = await submit(permission.requestId, answer)
      setStatus(result.ok ? 'sent' : result.code === 'already_resolved' ? 'handled' : result.code === 'relay_full_access' ? 'relay' : 'failed')
    } catch {
      setStatus('failed')
    } finally {
      inFlight.current = false
    }
  }
  let resolvedLabel: string | undefined
  if (expired) resolvedLabel = t('permission.expired')
  else if (resolution?.outcome === 'cancelled') resolvedLabel = t('permission.cancelled')
  else if (resolution?.planDecision) resolvedLabel = t(resolution.planDecision === 'approve' ? 'permission.planApproved' : 'permission.planRevising')
  else if (resolution?.label) resolvedLabel = t('permission.answered', { label: resolution.label })
  else if (status === 'handled') resolvedLabel = t('permission.handled')
  else if (status === 'sent') resolvedLabel = t('permission.replySent')

  return (
    <section aria-label={permission.title} className="my-1.5 min-w-0 space-y-2 rounded-xl bg-surface-2 px-3.5 py-2.5">
      <h3 className="text-[13px] font-semibold text-ink">{permission.title}</h3>
      {plan && (
        <>
          <div className="max-h-72 overflow-auto overscroll-contain"><Markdown text={plan.markdown} readOnly /></div>
          {plan.truncated && <p className="text-[12px] text-ink-2">{t('permission.planTruncated')}</p>}
        </>
      )}
      {resolvedLabel && <p role="status" className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">{resolvedLabel}</p>}
      {!done && plan && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={disabled} onClick={() => void send({ kind: 'plan', decision: 'approve' })}>{t('permission.planApprove')}</button>
            <button type="button" className={secondary} disabled={disabled} aria-expanded={revise} onClick={() => setRevise(!revise)}>{t('permission.planRevise')}</button>
          </div>
          {revise && (
            <>
              <textarea className={textarea} rows={3} maxLength={8000} aria-label={t('permission.planFeedback')} placeholder={t('permission.planFeedback')}
                disabled={disabled} value={feedback} onChange={(e) => setFeedback(e.target.value)} />
              <button type="button" className={secondary} disabled={disabled}
                onClick={() => void send({ kind: 'plan', decision: 'revise', feedback })}>{t('permission.submit')}</button>
            </>
          )}
        </div>
      )}
      {!done && questions.length > 0 && (
        <fieldset disabled={disabled} className="min-w-0 space-y-2">
          {questions.map((question) => (
            <QuestionFields key={question.id} question={question} answer={answers[question.id]} other={otherIds.has(question.id)}
              onChange={(answer) => setAnswers((prev) => ({ ...prev, [question.id]: answer }))}
              onOther={(value) => setOtherIds((prev) => {
                const next = new Set(prev)
                if (value) next.add(question.id)
                else next.delete(question.id)
                return next
              })} />
          ))}
          <button type="button" className={primary} disabled={!answered || disabled}
            onClick={() => void send({ kind: 'answers', answers })}>{t('permission.submit')}</button>
        </fieldset>
      )}
      {status === 'sending' && <p role="status" className="text-[12px] text-ink-2">{t('permission.sending')}</p>}
      {(status === 'failed' || status === 'relay') && (
        <p role="alert" className="text-[12px] text-danger">{t(status === 'relay' ? 'permission.planRelay' : 'permission.replyFailed')}</p>
      )}
    </section>
  )
}

const desktopSubmit: Submit = (id, answer) => window.agentswitch.chat.permissionAnswer(id, answer)
