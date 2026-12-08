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
