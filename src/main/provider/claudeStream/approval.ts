import { capText } from '../stream'
import { selectedLabels, type ApprovalPrompt, type ApprovalRole } from '../approval'
import type { PermissionAnswer, PermissionEvent, PermissionQuestion } from '@shared/types'
import type { Fields } from './process'

/**
 * Claude `can_use_tool` control requests (sent with `--permission-prompt-tool stdio`) ↔ approval
 * cards. Request fields: tool_name, input, tool_use_id, title, display_name, description,
 * decision_reason, blocked_path, permission_suggestions, suppress_always_allow_rule.
 * Reply: `{behavior:'allow', updatedInput, updatedPermissions?}` or `{behavior:'deny', message}`.
 */

/** Told to the model when the user says no (or the card expires). */
export const DENIED_MESSAGE = 'The user denied this tool call in AgentSwitch. Do not retry it; continue without it or ask the user in your reply.'
/** Fallback when an interactive question cannot be answered. */
export const ASK_IN_REPLY_MESSAGE = 'Interactive questions are not available in AgentSwitch. Ask the user in plain text in your reply instead.'
export const READ_ONLY_MESSAGE = 'This conversation is read-only in AgentSwitch: only reading tools are allowed.'

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')


export const isClaudeQuestion = (request: Fields): boolean => request.tool_name === 'AskUserQuestion'

export function claudeApprovalPrompt(request: Fields): ApprovalPrompt {
  const input: Fields = request.input && typeof request.input === 'object' ? request.input : {}
  const tool = str(request.display_name) || str(request.tool_name) || 'tool'
  const title = str(request.title) || str(request.description) || tool
  const lines = [
    str(input.command),
    str(input.file_path) || str(input.notebook_path) || str(input.path),
    str(input.url),
    str(request.blocked_path),
    str(request.decision_reason)
  ].filter(Boolean)
  if (!lines.length && Object.keys(input).length) lines.push(capText(JSON.stringify(input), 2000))
  const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : []
  return {
    title,
    ...(lines.length ? { detail: [...new Set(lines)].join('\n') } : {}),
    ...(str(request.tool_use_id) ? { activityId: str(request.tool_use_id) } : {}),
    always: suggestions.length > 0 && request.suppress_always_allow_rule !== true
  }
}

/** The CLI's answer for the option the user picked (null: cancelled / expired). */
export function claudeApprovalReply(request: Fields, choice: ApprovalRole | null): Fields {
  const toolUseID = str(request.tool_use_id) || undefined
  if (choice !== 'allow_once' && choice !== 'allow_always') return { behavior: 'deny', message: DENIED_MESSAGE, ...(toolUseID && { toolUseID }) }
  const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : []
  return {
    behavior: 'allow',
    updatedInput: request.input && typeof request.input === 'object' ? request.input : {},
    // "Allow for this session" only: never write the rule into the user's settings files.
    ...(choice === 'allow_always' && suggestions.length
      ? { updatedPermissions: suggestions.filter((s: unknown) => s && typeof s === 'object').map((s: Fields) => ({ ...s, destination: 'session' })) }
      : {}),
    ...(toolUseID && { toolUseID })
  }
}

export const claudeDeny = (request: Fields, message: string): Fields => ({
  behavior: 'deny',
  message,
  ...(str(request.tool_use_id) ? { toolUseID: str(request.tool_use_id) } : {})
})

export function claudeQuestions(request: Fields): PermissionQuestion[] | null {
  const source: unknown = request.input?.questions
  if (!Array.isArray(source) || source.length < 1 || source.length > 4) return null
  const questions: PermissionQuestion[] = []
  for (const [index, item] of source.entries()) {
    if (typeof item?.question !== 'string' || !item.question.trim() || item.question.length > 4096
      || questions.some((question) => question.question === item.question)
      || !Array.isArray(item.options) || item.options.length < 2 || item.options.length > 4) return null
    const id = `q${index}`
    const options: PermissionQuestion['options'] = []
    for (const [i, option] of item.options.entries()) {
      const label = option?.label
      if (typeof label !== 'string' || !label.trim() || label.length > 512) return null
      const description = str(option.description).slice(0, 2048)
      options.push({ id: `${id}o${i}`, label, ...(description && { description }) })
    }
    const header = str(item.header).slice(0, 256)
    questions.push({ id, question: item.question, ...(header && { header }), multiSelect: item.multiSelect === true, allowOther: true, options })
  }
  return questions
}

export function claudeQuestionReply(request: Fields, questions: PermissionQuestion[], answer: PermissionAnswer | null): Fields {
  if (answer?.kind !== 'answers') return claudeDeny(request, ASK_IN_REPLY_MESSAGE)
  // Claude Agent SDK user-input docs allow a comma-and-space joined string for multi-select.
  const answers = Object.fromEntries(questions.map((question) => {
    const { optionIds, other } = answer.answers[question.id]
    return [question.question, selectedLabels(question, optionIds, other).join(', ')]
  }))
  return { ...claudeApprovalReply(request, 'allow_once'), updatedInput: { questions: request.input.questions, answers } }
}

const MAX_PLAN_BYTES = 64 * 1024

export function claudePlan(request: Fields, requiresFullAccess: boolean): PermissionEvent['plan'] {
  const markdown = request.input?.plan
  if (typeof markdown !== 'string' || !markdown.trim()) return undefined
  const bytes = Buffer.from(markdown)
  let end = Math.min(bytes.length, MAX_PLAN_BYTES)
  while ((bytes[end] & 0xc0) === 0x80) end--
  return {
    markdown: bytes.subarray(0, end).toString(),
    ...(bytes.length > end && { truncated: true }),
    ...(requiresFullAccess && { requiresFullAccess: true })
  }
}
