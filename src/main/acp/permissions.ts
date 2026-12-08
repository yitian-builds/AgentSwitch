import type { AgentEvent, PendingPermissionEntry, PermissionAnswer, PermissionAnswerResult, PermissionEvent, PermissionOption, PermissionResolution, StepRef } from '@shared/types'

export const PERMISSION_TIMEOUT = 5 * 60_000

export type PermissionReply = {
  outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string }
  _meta?: Record<string, unknown>
}
export const cancelledPermission = (): PermissionReply => ({ outcome: { outcome: 'cancelled' } })

type Registration = {
  ref?: StepRef
  connection: object
  turn: symbol
  event: PermissionEvent
  emit: (event: Extract<AgentEvent, { t: 'permission_resolved' }>) => void
} & (
  | { resolve: (reply: PermissionReply) => void; resolveAnswer?: never }
  | { resolveAnswer: (answer: PermissionAnswer | null) => void; resolve?: never }
)

type ValidAnswer = { answer: PermissionAnswer; summary: Pick<PermissionResolution, 'label' | 'answers' | 'planDecision'> }
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function validateAnswer(event: PermissionEvent, raw: unknown): ValidAnswer | null {
  if (!record(raw)) return null
  if (event.plan) {
    if (raw.kind !== 'plan' || (raw.decision !== 'approve' && raw.decision !== 'revise')) return null
    if (raw.feedback !== undefined && (raw.decision !== 'revise' || typeof raw.feedback !== 'string' || raw.feedback.length > 8000)) return null
    const feedback = typeof raw.feedback === 'string' ? raw.feedback.trim() : ''
    return {
      answer: { kind: 'plan', decision: raw.decision, ...(feedback && { feedback }) },
      summary: { planDecision: raw.decision }
    }
  }
  const questions = event.questions
  if (!questions?.length || raw.kind !== 'answers' || !record(raw.answers) || Object.keys(raw.answers).length !== questions.length) return null
  const validated: Array<[string, { optionIds: string[]; other?: string }]> = []
  const summary: NonNullable<PermissionResolution['answers']> = []
  for (const question of questions) {
    if (!Object.hasOwn(raw.answers, question.id)) return null
    const input = raw.answers[question.id]
    if (!record(input) || !Array.isArray(input.optionIds)
      || input.optionIds.length > question.options.length || new Set(input.optionIds).size !== input.optionIds.length) return null
    const options = input.optionIds.map((id) => question.options.find((option) => option.id === id))
    if (options.some((option) => option === undefined)) return null
    if (input.other !== undefined && (!question.allowOther || typeof input.other !== 'string' || input.other.length > 2000 || !input.other.trim())) return null
    const other = typeof input.other === 'string' ? input.other.trim() : ''
    if (other ? options.length !== 0 : options.length === 0 || (!question.multiSelect && options.length !== 1)) return null
    validated.push([question.id, { optionIds: input.optionIds, ...(other && { other }) }])
    summary.push({ questionId: question.id, labels: other ? [other] : options.map((option) => option!.label) })
  }
  return {
    answer: { kind: 'answers', answers: Object.fromEntries(validated) },
    summary: { answers: summary, label: summary.map(({ labels }) => labels.join(', ')).join(' · ') }
  }
}

export class PermissionRegistry {
  private readonly entries = new Map<string, Registration & { timer: NodeJS.Timeout }>()

  register(entry: Registration): void {
    const { requestId, expiresAt } = entry.event
    if (this.entries.has(requestId)) throw new Error('Duplicate ACP permission request')
    const timer = setTimeout(() => this.expire(entry.event), Math.max(0, expiresAt - Date.now())).unref()
    this.entries.set(requestId, { ...entry, timer })
  }

  reply(requestId: string, optionId: string | null, by: PermissionResolution['by']): boolean {
    const entry = this.entries.get(requestId)
    if (!entry) return false
    if (Date.now() >= entry.event.expiresAt) {
      this.expire(entry.event)
      return false
    }
    if (entry.resolveAnswer) return false
    if (optionId === null) return this.finish(requestId, 'cancelled', by)
    const option = entry.event.options.find((o) => o.id === optionId)
    return option ? this.finish(requestId, 'selected', by, option) : false
  }

  answer(requestId: string, raw: unknown, by: PermissionResolution['by']): PermissionAnswerResult {
    const entry = this.entries.get(requestId)
    if (!entry) return { ok: false, code: 'already_resolved' }
    if (Date.now() >= entry.event.expiresAt) {
      this.expire(entry.event)
      return { ok: false, code: 'already_resolved' }
    }
    if (!entry.resolveAnswer) return { ok: false, code: 'decision_not_applicable' }
    const validated = validateAnswer(entry.event, raw)
    if (!validated) return { ok: false, code: 'invalid_answer' }
    this.finish(requestId, 'selected', by, undefined, validated)
    return { ok: true }
  }

  cancelAll(predicate: (entry: Registration) => boolean, outcome: 'cancelled' | 'timeout' = 'cancelled'): void {
    for (const [id, entry] of this.entries) {
      if (!predicate(entry)) continue
      if (outcome === 'timeout') this.expire(entry.event)
      else this.finish(id, outcome, 'auto')
    }
  }

  pending(): PendingPermissionEntry[] {
    return [...this.entries.values()].flatMap(({ ref, event }) => ref ? [{ ...ref, event }] : [])
  }

  private expire(event: PermissionEvent): void {
    const reject = event.kind === 'approval' ? event.options.find((o) => o.role === 'reject_once') : undefined
    this.finish(event.requestId, 'timeout', 'auto', reject)
  }

  private finish(id: string, outcome: PermissionResolution['outcome'], by: PermissionResolution['by'], option?: PermissionOption, structured?: ValidAnswer): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    this.entries.delete(id)
    clearTimeout(entry.timer)
    if (entry.resolveAnswer) entry.resolveAnswer(structured?.answer ?? null)
    else entry.resolve(option ? { outcome: { outcome: 'selected', optionId: option.id } } : cancelledPermission())
    entry.emit({ t: 'permission_resolved', requestId: id, outcome, by, ...structured?.summary, ...(option && { optionId: option.id, label: option.label }) })
    return true
  }
}

export const permissions = new PermissionRegistry()
