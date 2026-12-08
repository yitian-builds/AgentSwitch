import { randomUUID } from 'node:crypto'
import type { PermissionEvent, PermissionOption } from '@shared/types'
import { t } from '../i18n'
import { PERMISSION_TIMEOUT, permissions } from '../acp/permissions'
import type { Emit, RunSpec } from './types'

/**
 * In-chat approval for runtimes that are not ACP (Claude stream-json, Codex app-server): shows the
 * same approval card, goes through the same registry (so the phone sees it too), and resolves with
 * the option the user picked, or null when cancelled.
 */

export type ApprovalRole = 'allow_once' | 'allow_always' | 'reject_once'

export interface ApprovalPrompt {
  title: string
  detail?: string
  /** Activity (tool call) the card attaches to. */
  activityId?: string
  /** Offer "allow for this session" as well. */
  always: boolean
}

export interface PendingApproval {
  requestId: string
  answer: Promise<ApprovalRole | null>
}

export function approvalOptions(always: boolean): PermissionOption[] {
  const roles: ApprovalRole[] = always ? ['allow_once', 'allow_always', 'reject_once'] : ['allow_once', 'reject_once']
  return roles.map((role) => ({ id: role, role, label: t(`permission.${role}`) }))
}

/** Shows an approval card for this turn. `owner` and `turn` let the runtime cancel it later. */
export function askApproval(spec: RunSpec, emit: Emit, owner: object, turn: symbol, prompt: ApprovalPrompt): PendingApproval {
  const event: PermissionEvent = {
    t: 'permission',
    requestId: randomUUID(),
    kind: 'approval',
    ...(prompt.activityId ? { activityId: prompt.activityId } : {}),
    title: prompt.title.slice(0, 4096) || t('permission.tool'),
    ...(prompt.detail ? { detail: prompt.detail.slice(0, 4096) } : {}),
    options: approvalOptions(prompt.always),
    expiresAt: Date.now() + PERMISSION_TIMEOUT
  }
  const answer = new Promise<ApprovalRole | null>((resolve) => {
    permissions.register({
      ref: spec.ref,
      connection: owner,
      turn,
      event,
      resolve: (reply) => {
        const id = reply.outcome.outcome === 'selected' ? reply.outcome.optionId : null
        resolve(id === 'allow_once' || id === 'allow_always' || id === 'reject_once' ? id : null)
      },
      emit
    })
  })
  emit(event)
  return { requestId: event.requestId, answer }
}

/** Withdraws one card (the CLI cancelled its request). */
export function cancelApproval(requestId: string): void {
  permissions.cancelAll((entry) => entry.event.requestId === requestId)
}

/** Withdraws every card still open for a turn (it ended or was stopped). */
export function cancelTurnApprovals(turn: symbol): void {
  permissions.cancelAll((entry) => entry.turn === turn)
}
