import { storedThread, type ChatChanges, type ChatIndex, type ChatState, type ChatThreadPatch, type OpenChats, type StoredThread, type Thread } from '@shared/chat'
import { isPendingPermission, reconcilePermissions } from './permissionState'

const LS_KEY = 'agentswitch.threads.v2'

export async function openChats(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  open: (legacy: string | null, aliasOnly?: boolean) => Promise<OpenChats>,
  verifyBackup?: (raw: string) => Promise<boolean>
): Promise<OpenChats> {
  const readLegacy = (key: string) => {
    try {
      return storage.getItem(key)
    } catch {
      return null
    }
  }
  const legacy = readLegacy(LS_KEY)
  let loaded = await open(legacy)
  const alias = 'agentmux.threads.v2'
  const aliasRaw = readLegacy(alias)
  const clear = (key: string) => {
    try { storage.removeItem(key) } catch { /* Retry on a later launch. */ }
  }
  if (legacy === null && !loaded.hasBackup && aliasRaw !== null) {
    loaded = await open(aliasRaw, true)
    if (loaded.migrationComplete) clear(alias)
  } else if (loaded.hasBackup && aliasRaw !== null) {
    // An existing backup can be for a different key. Preserve anything it has not verified.
    const verified = (loaded.migrationComplete && aliasRaw === legacy) ||
      await verifyBackup?.(aliasRaw).catch(() => false)
    if (verified) clear(alias)
  }
  if (legacy !== null && loaded.migrationComplete) clear(LS_KEY)
  return loaded
}

export function restoreChats(loaded: ChatState): { state: ChatState; viewedOnly: Thread[] } {
  const threads: Thread[] = []
  const viewedOnly: Thread[] = []
  for (const thread of loaded.threads) {
    if (thread.messageCount !== undefined) {
      threads.push(thread)
      continue
    }
    if (thread.imported && !thread.messages.length && !thread.queuedMessages?.length) {
      viewedOnly.push(thread)
      continue
    }
    let changed = thread.pause !== null
    const messages = thread.messages.map((m) => {
      if (m.role !== 'assistant' || m.status === 'streaming' || !m.permissions?.some(isPendingPermission)) return m
      changed = true
      return { ...m, permissions: reconcilePermissions(m.permissions, [], false) }
    })
    const queueHold = thread.queueHold ?? (thread.queuedMessages?.length && (!thread.activeTurn || thread.pause) ? 'manual' : undefined)
    threads.push(changed || queueHold !== thread.queueHold ? { ...thread, ...(queueHold ? { queueHold } : {}), pause: null, messages } : thread)
  }
  const activeId = threads.some((t) => t.id === loaded.activeId) ? loaded.activeId : (threads[0]?.id ?? null)
  return { state: { threads, activeId }, viewedOnly }
}

function equalThread(a: StoredThread, b: StoredThread): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof StoredThread>
  for (const key of keys) if (a[key] !== b[key]) return false
  return true
}

function chatIndex(threads: Map<string, Thread>, activeId: string | null): ChatIndex {
  const order = [...threads.keys()]
  return { order, activeId: activeId !== null && threads.has(activeId) ? activeId : (order[0] ?? null) }
}

function persistedThreads(state: ChatState): Map<string, Thread> {
  return new Map(state.threads.filter((t) => !t.preview).map((t) => [t.id, t]))
}

type PendingChat = { before: StoredThread | null; after: StoredThread | null }

function threadPatch(before: StoredThread, after: StoredThread, pending?: StoredThread | null): ChatThreadPatch {
  const { messages: previous, id: _oldId, ...oldFields } = before
  const { messages: current, id, ...fields } = after
  const pendingKeys = Object.keys(pending ?? {}).filter((key) => key !== 'messages' && key !== 'id')
  const keys = new Set([...Object.keys(fields), ...Object.keys(oldFields), ...pendingKeys] as (keyof typeof fields)[])
  const patch: ChatThreadPatch = { fields: { id } }
  for (const key of keys) {
    if (fields[key] === oldFields[key] && (!pending || fields[key] === pending[key])) continue
    if (fields[key] === undefined) (patch.unset ??= []).push(key)
    else Object.assign(patch.fields, { [key]: fields[key] })
  }
  const inFlight = pending?.messages
  if (current === previous && (!inFlight || current === inFlight)) return patch
  if (current.length !== previous.length || (inFlight && current.length !== inFlight.length) ||
      current.some((message, i) => message.id !== previous[i]?.id || (inFlight && message.id !== inFlight[i]?.id))) {
    patch.order = current.map((message) => message.id)
  }
  const old = new Map(previous.map((message) => [message.id, message]))
  const writing = inFlight && new Map(inFlight.map((message) => [message.id, message]))
  patch.messages = current.filter((message) => old.get(message.id) !== message || (writing && writing.get(message.id) !== message))
  return patch
}

export class ChatWrites {
  private readonly pending = new Map<string, PendingChat>()
  private index?: ChatIndex
  private readonly inFlight = new Map<string, PendingChat>()

  track(previous: ChatState, next: ChatState): void {
    const before = persistedThreads(previous)
    const after = persistedThreads(next)
    for (const [id, old] of before) {
      if (!after.has(id)) this.record(id, storedThread(old), null)
    }
    for (const [id, thread] of after) {
      const old = before.get(id)
      if (old === thread) continue
      const stored = storedThread(thread)
      const prior = old ? storedThread(old) : null
      if (!prior || !equalThread(prior, stored)) this.record(id, prior, stored)
    }

    const from = chatIndex(before, previous.activeId)
    const to = chatIndex(after, next.activeId)
    if (from.activeId !== to.activeId || from.order.length !== to.order.length ||
        from.order.some((id, i) => id !== to.order[i])) this.index = to
  }

  private record(id: string, before: StoredThread | null, after: StoredThread | null): void {
    const pending = this.pending.get(id)
    this.pending.set(id, { before: pending ? pending.before : before, after })
  }

  /** A hydrated/evicted view changes representation without modifying the disk. */
  reconcileView(thread: Thread): void {
    const pending = this.pending.get(thread.id)
    if (!pending?.before || !pending.after) return
    pending.before = { ...pending.before, messages: thread.messages }
    pending.after = { ...pending.after, messages: thread.messages }
    const writing = this.inFlight.get(thread.id)
    if (writing?.after) writing.after = { ...writing.after, messages: thread.messages }
  }

  hasPending(id: string): boolean { return this.pending.has(id) }

  get hasChanges(): boolean {
    return this.pending.size > 0 || this.index !== undefined
  }

  snapshot(): { changes: ChatChanges; acknowledge: () => void } | null {
    if (!this.hasChanges) return null
    return this.makeBatch([...this.pending], this.index)
  }

  *snapshotBatches(size: number) {
    const pending = [...this.pending]
    const index = this.index
    for (let start = 0; start < pending.length; start += size) {
      yield this.makeBatch(pending.slice(start, start + size), undefined)
    }
    if (index) yield this.makeBatch([], index)
  }

  private makeBatch(pending: [string, PendingChat][], index: ChatIndex | undefined) {
    const changes: ChatChanges = { upserts: [], deletes: [], index }
    for (const [id, { before, after }] of pending) {
      if (!after) changes.deletes.push(id)
      else if (!before) changes.upserts.push(after)
      else (changes.patches ??= []).push(threadPatch(before, after, this.inFlight.get(id)?.after))
    }
    for (const [id, item] of pending) this.inFlight.set(id, item)
    return {
      changes,
      acknowledge: () => {
        for (const [id, item] of pending) {
          if (this.inFlight.get(id) === item) this.inFlight.delete(id)
          const latest = this.pending.get(id)
          if (latest === item) this.pending.delete(id)
          else if (latest) latest.before = item.after
        }
        if (this.index === index) this.index = undefined
      }
    }
  }
}
