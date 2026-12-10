import type { Message, StoredThread, Thread } from './chat'

/** Session Vault: apply recovered turns or a snapshot to a thread (idempotent, refuses busy threads). */
export type VaultChatAction =
  | { kind: 'vault-insert-messages'; messages: Message[]; at: number }
  | { kind: 'vault-restore-snapshot'; snapshot: StoredThread; at: number }

export function reduceVaultChatAction(thread: Thread, action: VaultChatAction): Thread {
  if (thread.activeTurn || thread.pause || thread.preview || thread.messageCount !== undefined) return thread
  if (action.kind === 'vault-restore-snapshot') {
    if (action.snapshot.id !== thread.id) return thread
    return {
      ...action.snapshot,
      messages: action.snapshot.messages.map((message) => message.role === 'assistant' &&
        (message.status === 'streaming' || message.status === 'queued')
        ? { ...message, status: 'interrupted', phase: null,
            activity: message.activity.map((entry) => entry.status === 'running' ? { ...entry, status: 'error' } : entry) }
        : message),
      activeTurn: null,
      pause: null,
      projectDir: thread.projectDir,
      workdir: thread.workdir,
      worktree: thread.worktree,
      worktreeRequest: thread.worktreeRequest,
      sessionScope: thread.sessionScope,
      autoApprove: thread.autoApprove,
      queuedMessages: thread.queuedMessages,
      queueHold: thread.queueHold,
      imported: thread.imported,
      history: thread.history,
      historyState: thread.historyState,
      updatedAt: action.at
    }
  }
  const timestamp = (m: Message) => (m.role === 'assistant' ? m.startedAt ?? m.endedAt : m.createdAt) ?? 0
  const known = new Set(thread.messages.map((m) => m.id))
  const added = action.messages.filter((message) => {
    if (known.has(message.id)) return false
    known.add(message.id)
    return true
  }).sort((a, b) => timestamp(a) - timestamp(b))
  if (!added.length) return thread
  const messages: Message[] = []
  let index = 0
  for (const existing of thread.messages) {
    while (index < added.length && timestamp(added[index]) < timestamp(existing)) messages.push(added[index++])
    messages.push(existing)
  }
  return { ...thread, messages: messages.concat(added.slice(index)), updatedAt: action.at }
}
