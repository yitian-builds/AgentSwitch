import type { PermissionAnswer, PermissionQuestion } from '@shared/types'
import { selectedLabels } from '../approval'
import { t } from '../../i18n'
import { unwrapShell } from '../stream'
import type { ApprovalPrompt, ApprovalRole } from '../approval'
import type { Fields } from './pool'

/**
 * Codex app-server approval requests ↔ approval cards.
 * - v2: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`
 *   → `{decision: 'accept' | 'acceptForSession' | 'decline'}`
 * Other requests (legacy exec/patch approvals, permission profiles, MCP elicitation, user input)
 * have no card yet and are declined.
 */

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export function codexApprovalPrompt(method: string, params: Fields): ApprovalPrompt | null {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = unwrapShell(str(params.command))
      const network = params.networkApprovalContext?.host ? `network: ${str(params.networkApprovalContext.host)}` : ''
      const detail = [command, str(params.cwd) && `cwd: ${str(params.cwd)}`, network, str(params.reason)].filter(Boolean).join('\n')
      return {
        title: command ? t('permission.codexRun', { command: command.split('\n')[0].slice(0, 200) }) : t('permission.codexRunUnknown'),
        ...(detail ? { detail } : {}),
        ...(str(params.itemId) ? { activityId: str(params.itemId) } : {}),
        always: true
      }
    }
    case 'item/fileChange/requestApproval': {
      const detail = [str(params.grantRoot) && `root: ${str(params.grantRoot)}`, str(params.reason)].filter(Boolean).join('\n')
      return {
        title: t('permission.codexEdit'),
        ...(detail ? { detail } : {}),
        always: true
      }
    }
    default:
      return null
  }
}

export function codexApprovalReply(choice: ApprovalRole | null): Fields {
  if (choice === 'allow_always') return { decision: 'acceptForSession' }
  if (choice === 'allow_once') return { decision: 'accept' }
  return { decision: 'decline' }
}

export const USER_INPUT_METHOD = 'item/tool/requestUserInput'

export function codexQuestions(params: Fields): Array<{ providerId: string; question: PermissionQuestion }> | null {
  if (!Array.isArray(params.questions) || !params.questions.length) return null
  const seen = new Set<string>()
  const questions: Array<{ providerId: string; question: PermissionQuestion }> = []
  for (const [index, item] of params.questions.entries()) {
    // Secret answers need a separate transport and must not be saved in chat history.
    if (item?.isSecret || typeof item?.id !== 'string' || !item.id || seen.has(item.id)
      || typeof item.question !== 'string' || !item.question.trim() || item.question.length > 4096) return null
    seen.add(item.id)
    const id = `q${index}`
    const options: PermissionQuestion['options'] = []
    for (const [i, option] of (Array.isArray(item.options) ? item.options : []).entries()) {
      if (typeof option?.label !== 'string' || !option.label.trim() || option.label.length > 512) return null
      const description = typeof option.description === 'string' ? option.description.slice(0, 2048) : undefined
      options.push({ id: `${id}o${i}`, label: option.label, description })
    }
    questions.push({
      providerId: item.id,
      question: {
        id, question: item.question, header: typeof item.header === 'string' ? item.header.slice(0, 256) : undefined,
        multiSelect: false, allowOther: true, options
      }
    })
  }
  return questions
}

export function codexQuestionReply(questions: NonNullable<ReturnType<typeof codexQuestions>>, answer: PermissionAnswer | null) {
  if (answer?.kind !== 'answers') return { answers: {} }
  return { answers: Object.fromEntries(questions.map(({ providerId, question }) => {
    const { optionIds, other } = answer.answers[question.id]
    return [providerId, { answers: selectedLabels(question, optionIds, other) }]
  })) }
}
