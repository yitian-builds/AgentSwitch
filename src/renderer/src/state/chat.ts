import type { RelayReason, RelayRef } from '@shared/relay'
import { useSyncExternalStore } from 'react'
import type { AutoApprove, ChatEvent, RoutineLaunchRequest, ChatFlushRequest, HistoryEntry, HistoryMessage, HistoryStat, HistoryThread, PermissionEvent, PermissionResolution, ProfileId, ProfileKind, RunAttachment } from '@shared/types'
import { isProfileRateLimited } from '@shared/rateLimit'
import { CHAT_CLOSE_EVENT, type ChatCloseDecision } from '@shared/chat'
import type { Activity, AgentRef, AssistantMessage, Attachment, ChatSaveResult, ChatState, Message, MessageInput, MessageQuote, QueuedMessage, SystemMessage, Thinking, Thread, UserMessage } from '@shared/chat'
import type { CheckpointChoice, RewindExecuteResult } from '@shared/checkpoints'
import { LEGACY_BUNDLE_FORMAT, type ExportedThread, type ThreadBundle } from '@shared/transfer'
import { deriveRelativePath, joinPosixRelative, outputRefsForMessage, toPosixPath } from '@shared/fileResolve'
import { ChatWrites, openChats, restoreChats } from './chatPersistence'
import { t as tr } from './i18n'
import { cleanTitle, fallbackTaskSummary, readMarks, stripMarks } from '@shared/markers'
import { toTranscript } from '@shared/transcript'
import { addPermission, isPendingPermission, reconcilePermissions, resolvePermission } from './permissionState'
import { reduceVaultChatAction, type VaultChatAction } from '@shared/vaultReducer'
import { dequeueMessage, enqueueMessage, shouldAutoSendQueued } from './messageQueue'
import { clearThreadTurnBookmarks } from '../lib/turnNavigator'
import { markProjectDirty } from './workspaceIoGate'
import { forgetReviewNotes, restoreReviewNotes } from './reviewNotes'

/**
 * Threads: one unified multi-model conversation each. Module-level store (survives page
 * switches), saved by the main process. Replies come from real CLI runs in the main process
 * (src/main/orchestrator.ts) as ChatEvents.
 */

export type { Activity, AgentRef, AssistantMessage, Attachment, Message, MessageQuote, SystemMessage, Thinking, Thread, UserMessage } from '@shared/chat'

const uid = () => Math.random().toString(36).slice(2, 10)
const now = () => Date.now()
const endThinking = (t: Thinking | null): Thinking | null => (t && !t.endedAt ? { ...t, endedAt: now() } : t)

type ChatStatus = 'loading' | 'loadFailed' | 'ready' | 'saveFailed'
let status: ChatStatus = 'loading'
let state: ChatState = { threads: [], activeId: null }
const listeners = new Set<() => void>()
const statusListeners = new Set<() => void>()
/** Turns that received a CLI-native title (e.g. agy session_info_update), taking precedence over marker titles. */
const nativeTitleTurns = new Set<string>()
const writes = new ChatWrites()
let session = 0
let revision = 0
let saving: Promise<void> | null = null
let pendingClose: ((decision: ChatCloseDecision) => void) | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
let immediatePersistPending = false
let microPersistScheduled = false
let permissionEventsDuringRestore: Map<string, PermissionResolution | null> | null = new Map()
let eventsDuringLoad: ChatEvent[] | null = []

/** Real cause of the last failed save, shown in the warning banner. Cleared by the next successful save. */
export type ChatSaveError = { code: string; threadId?: string }
let saveError: ChatSaveError | null = null

function setStatus(next: ChatStatus) {
  if (status === next) return
  status = next
  statusListeners.forEach((listener) => listener())
}

/** Accepts the current result object and the older boolean reply. */
export function normalizeSaveResult(result: ChatSaveResult | boolean | null | undefined): ChatSaveResult {
  if (result === true) return { ok: true }
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
    if (result.ok) return { ok: true }
    const code = typeof result.code === 'string' && result.code ? result.code : 'UNKNOWN'
    return { ok: false, code, message: typeof result.message === 'string' ? result.message : '', ...(result.threadId ? { threadId: result.threadId } : {}) }
  }
  return { ok: false, code: 'UNKNOWN', message: '' }
}

function recordSaveResult(result: ChatSaveResult) {
  const next: ChatSaveError | null = result.ok ? null : { code: result.code, ...(result.threadId ? { threadId: result.threadId } : {}) }
  if (saveError?.code === next?.code && saveError?.threadId === next?.threadId) return
  saveError = next
  statusListeners.forEach((listener) => listener())
}

export const getChatSaveError = (): ChatSaveError | null => saveError
export const getChatStatus = (): ChatStatus => status

export function useChatSaveError(): ChatSaveError | null {
  return useSyncExternalStore(subscribeStatus, getChatSaveError)
}

export function useChatStatus(): ChatStatus {
  return useSyncExternalStore(subscribeStatus, () => status)
}

function subscribeStatus(listener: () => void) {
  statusListeners.add(listener)
  return () => statusListeners.delete(listener)
}

const PERSIST_DELAY = 900

function schedulePersist(delay = PERSIST_DELAY) {
  if (saving || !session || !writes.hasChanges) return
  clearPersistTimer()
  persistTimer = setTimeout(persist, delay)
}

function clearPersistTimer() {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = null
}

/**
 * Coalesces critical lifecycle mutations within the same synchronous tick (e.g. step-end + turn-end)
 * into a single immediate save without waiting for the 900ms streaming debounce.
 */
function persistNow() {
  if (!session || !writes.hasChanges) return
  if (saving) {
    immediatePersistPending = true
    return
  }
  if (microPersistScheduled) return
  microPersistScheduled = true
  queueMicrotask(() => {
    microPersistScheduled = false
    if (!session || !writes.hasChanges) return
    if (saving) {
      immediatePersistPending = true
      return
    }
    persist()
  })
}

function resumeAfterSave() {
  if (immediatePersistPending && status !== 'saveFailed') {
    immediatePersistPending = false
    if (writes.hasChanges) {
      persist()
      return
    }
  } else {
    immediatePersistPending = false
  }
  schedulePersist(status === 'saveFailed' ? 1500 : PERSIST_DELAY)
}

function persist() {
  clearPersistTimer()
  if (!session || saving) return
  const batch = writes.snapshot()
  if (!batch) return
  immediatePersistPending = false
  const attempt = ++revision
  saving = window.agentswitch.chat.save(session, attempt, batch.changes).then(normalizeSaveResult, (error: unknown): ChatSaveResult => ({
    // IPC itself failed, e.g. the payload could not be cloned. The main process never saw it.
    ok: false, code: 'E_IPC', message: error instanceof Error ? error.message : String(error)
  })).then((result) => {
    const saved = result.ok
    if (attempt === revision) {
      recordSaveResult(result)
      if (saved) {
        batch.acknowledge()
        evictThreads()
      }
      setStatus(saved ? 'ready' : 'saveFailed')
    }
  }).finally(() => {
    saving = null
    resumeAfterSave()
  })
}

/** Save a fixed snapshot in bounded batches so the import can wait for disk without a sync flush. */
export async function persistThreadImport(): Promise<void> {
  if (!session) throw new Error(tr('xfer.saveFailed'))
  while (saving) await saving
  clearPersistTimer()
  immediatePersistPending = false
  const job = (async () => {
    for (const batch of writes.snapshotBatches(15)) {
      const attempt = ++revision
      const saved = await window.agentswitch.chat.saveImportBatch(session, attempt, batch.changes)
      if (revision !== attempt) {
        if (status === 'ready') return // A synchronous flush saved the full pending snapshot.
        throw new Error(tr('xfer.saveFailed'))
      }
      if (!saved) throw new Error(tr('xfer.saveFailed'))
      batch.acknowledge()
    }
  })()
  saving = job
  try {
    await job
    recordSaveResult({ ok: true })
    setStatus('ready')
  } catch (error) {
    setStatus('saveFailed')
    throw error
  } finally {
    saving = null
    resumeAfterSave()
  }
}

function flushPendingChats(): boolean {
  const batch = writes.snapshot()
  if (!session || !batch) return true
  clearPersistTimer()
  let result: ChatSaveResult
  try {
    result = normalizeSaveResult(window.agentswitch.chat.flush(session, ++revision, batch.changes))
  } catch (error) {
    // Keep the pending changes available if the synchronous IPC fails.
    result = { ok: false, code: 'E_IPC', message: error instanceof Error ? error.message : String(error) }
  }
  recordSaveResult(result)
  if (result.ok) {
    immediatePersistPending = false
    batch.acknowledge()
    setStatus('ready')
    return true
  }
  setStatus('saveFailed')
  schedulePersist(1500)
  return false
}

/** Ensures any unflushed renderer updates (e.g. active thread) are persisted before main-process export reads disk. */
export async function flushChatsForExport(): Promise<void> {
  clearPersistTimer()
  microPersistScheduled = false
  immediatePersistPending = false
  if (saving) await saving.catch(() => {})
  if (session && writes.hasChanges) {
    persist()
    if (saving) await saving.catch(() => {})
  }
  if (session && writes.hasChanges) {
    flushPendingChats()
  }
}

async function handleFlushRequest(req: ChatFlushRequest): Promise<void> {
  let ok = true
  try {
    clearPersistTimer()
    microPersistScheduled = false
    immediatePersistPending = false
    if (saving) await saving.catch(() => {})
    if (session && writes.hasChanges) {
      persist()
      if (saving) await saving.catch(() => {})
    }
    if (session && writes.hasChanges) {
      ok = flushPendingChats()
    }
  } catch {
    ok = false
  } finally {
    window.agentswitch.chat.ackFlush?.({ requestId: req.requestId, ok })
  }
}

export function useUnsavedChatClose(): boolean {
  return useSyncExternalStore(subscribeStatus, () => pendingClose !== null)
}

export function resolveUnsavedChatClose(discard: boolean) {
  const resolve = pendingClose
  pendingClose = null
  statusListeners.forEach((listener) => listener())
  resolve?.(discard ? 'discarded' : 'cancelled')
}

window.addEventListener(CHAT_CLOSE_EVENT, (event) => {
  const { detail: resolve } = event as CustomEvent<(decision: ChatCloseDecision) => void>
  if (typeof resolve !== 'function' || (!saving && !writes.hasChanges)) return
  event.preventDefault()
  void (async () => {
    await saving?.catch(() => {})
    persist()
    await saving?.catch(() => {})
    if (flushPendingChats()) {
      resolve('saved')
      return
    }
    pendingClose = resolve
    statusListeners.forEach((listener) => listener())
  })()
})

// Reloads do not pass through the window's close handler.
window.addEventListener('beforeunload', (event) => {
  if (flushPendingChats()) return
  event.preventDefault()
  event.returnValue = ''
})

function set(next: ChatState) {
  if (!session) return
  // A history preview only lives while it is on screen.
  if (next.threads.some((t) => t.preview && t.id !== next.activeId)) next = { ...next, threads: next.threads.filter((t) => !t.preview || t.id === next.activeId) }
  const selectedChanged = state.activeId !== next.activeId
  writes.track(state, next)
  state = next
  if (selectedChanged && next.activeId) void ensureThreadLoaded(next.activeId).catch(() => {})
  if (selectedChanged) evictThreads()
  schedulePersist()
  listeners.forEach((l) => l())
}

const bodyRequests = new Map<string, Promise<Thread | null>>()
const recentChats = new Map<string, true>()

function evictThreads(): void {
  const keep = new Set([...recentChats.keys()].slice(-3))
  if (state.activeId) keep.add(state.activeId)
  let changed = false
  const threads = state.threads.map((thread) => {
    if (keep.has(thread.id) || thread.messageCount !== undefined || thread.preview || thread.activeTurn ||
        thread.pause || thread.queuedMessages?.length || writes.hasPending(thread.id)) return thread
    changed = true
    const { messages, history: _history, historyState: _historyState, suggestedInput: _input, taskSummary: _task, ...fields } = thread
    return { ...fields, messages: [], messageCount: messages.length }
  })
  if (changed) {
    state = { ...state, threads }
    listeners.forEach((listener) => listener())
  }
}

function healActivities(activity: Activity[]): Activity[] {
  return activity.some((a) => a.status === 'running')
    ? activity.map((a) => (a.status === 'running' ? { ...a, status: 'error' as const } : a))
    : activity
}

function healInterruptedMessage(message: AssistantMessage): AssistantMessage {
  return {
    ...message,
    status: 'interrupted',
    phase: null,
    activity: healActivities(message.activity),
    endedAt: message.endedAt ?? (message.startedAt ? now() : null),
    thinking: endThinking(message.thinking)
  }
}

export async function ensureThreadLoaded(id: string): Promise<Thread | null> {
  recentChats.delete(id)
  recentChats.set(id, true)
  if (recentChats.size > 3) recentChats.delete(recentChats.keys().next().value!)
  const current = getThread(id)
  if (!current || current.messageCount === undefined) return current
  const pending = bodyRequests.get(id)
  if (pending) return pending
  const request = window.agentswitch.chat.loadThread(id).then((loaded) => {
    const summary = getThread(id)
    if (!summary || summary.messageCount === undefined) return summary
    if (!loaded) throw new Error(tr('chat.loadFailed'))
    const { messageCount: _count, queuedMessages: _queue, ...fields } = summary
    const hasInflight = loaded.messages.some((m) => m.role === 'assistant' && (m.status === 'streaming' || m.status === 'queued'))
    const orphaned = !fields.activeTurn && (!!loaded.activeTurn || hasInflight)
    const messages = orphaned ? loaded.messages.map((message): Message => {
      if (message.role !== 'assistant' || (message.status !== 'streaming' && message.status !== 'queued')) return message
      return healInterruptedMessage(message)
    }) : loaded.messages
    const merged = { ...loaded, ...fields, messages }
    const thread = restoreChats({ threads: [merged], activeId: id }).state.threads[0] ?? merged
    writes.reconcileView(thread)
    state = { ...state, threads: state.threads.map((item) => item === summary ? thread : item) }
    listeners.forEach((listener) => listener())
    evictThreads()
    return thread
  }).finally(() => bodyRequests.delete(id))
  bodyRequests.set(id, request)
  return request
}

const patchThread = (id: string, fn: (t: Thread) => Thread) => set({ ...state, threads: state.threads.map((t) => (t.id === id ? fn(t) : t)) })

function patchMsg(threadId: string, msgId: string, fn: (m: AssistantMessage) => AssistantMessage) {
  patchThread(threadId, (t) => ({ ...t, messages: t.messages.map((m) => (m.role === 'assistant' && m.id === msgId ? fn(m) : m)) }))
}

export function useChat(): ChatState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state
  )
}

export const activeThread = (s: ChatState): Thread | null => s.threads.find((t) => t.id === s.activeId) ?? null
export const getThread = (id: string): Thread | null => state.threads.find((t) => t.id === id) ?? null
export const isThreadBusy = (t: Thread | null) => !!t?.activeTurn
export const threadMessageCount = (th: Pick<Thread, 'messages' | 'history' | 'messageCount'>): number =>
  th.messageCount !== undefined ? th.messageCount : th.messages.length + (th.history?.length ?? 0)
const msgAt = (m: Message): number => (m.role === 'assistant' ? (m.startedAt ?? 0) : m.createdAt)

/**
 * History (imported) + AgentSwitch messages, oldest first. Turns someone continued in the CLI
 * itself interleave with AgentSwitch's own turns by time; each list keeps its own order.
 */
export const threadMessages = (t: Thread | null): Message[] => {
  if (!t) return []
  const h = t.history ?? []
  if (!h.length) return t.messages
  if (!t.messages.length) return h
  const out: Message[] = []
  let i = 0
  let j = 0
  while (i < h.length || j < t.messages.length) {
    if (j >= t.messages.length || (i < h.length && msgAt(h[i]) <= msgAt(t.messages[j]))) {
      out.push(h[i++])
      continue
    }
    // one AgentSwitch turn at a time (its steps stay together)
    const turn = t.messages[j].turnId
    while (j < t.messages.length && t.messages[j].turnId === turn) out.push(t.messages[j++])
  }
  return out
}

/** Accounts that already hold a CLI session in this thread (they need no handoff). */
export function sessionAccounts(t: Thread): Set<ProfileId> {
  const out = new Set<ProfileId>()
  if (t.imported) out.add(t.imported.profileId)
  for (const m of t.messages) if (m.role === 'assistant' && m.status !== 'queued' && m.startedAt) out.add(m.agent.profileId)
  return out
}

/** Last account that answered (the one that knows the context best). */
export function lastSpeaker(t: Thread): AgentRef | null {
  const all = threadMessages(t)
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.role === 'assistant' && (m.content || m.activity.length)) return m.agent
  }
  return null
}

// ---- thread management -----------------------------------------------------------------

export function newThread(init: Pick<Thread, 'projectDir' | 'participants' | 'driver'> & Partial<Pick<Thread, 'worktreeRequest'>> & Partial<Pick<Thread, 'handoff' | 'messages' | 'title' | 'carriedMessageCount'>>): string {
  const t: Thread = { id: uid(), title: tr('chat.newThread'), workdir: init.projectDir, messages: [], activeTurn: null, pause: null, createdAt: now(), updatedAt: now(), ...init }
  set({ threads: [t, ...state.threads], activeId: t.id })
  return t.id
}

/** Opens a background chat for a scheduled routine (never selected) and sends its prompt under the given turn. */
export function launchRoutineThread(req: RoutineLaunchRequest): boolean {
  if (state.threads.some((t) => t.id === req.threadId)) return false
  const driver: AgentRef = { ...req.driver }
  const t: Thread = {
    id: req.threadId, title: req.title, titleLocked: true, projectDir: req.projectDir, workdir: req.projectDir,
    participants: [driver.profileId], driver: { profileId: driver.profileId, model: driver.model }, messages: [], activeTurn: null, pause: null, createdAt: now(), updatedAt: now()
  }
  set({ threads: [t, ...state.threads], activeId: state.activeId })
  return sendNow(req.threadId, { text: req.prompt, attachments: [], driver, mentions: [], projectDir: req.projectDir, participants: [driver.profileId] }, undefined, req.turnId)
}

export async function continueInNewThread(threadId: string, driver: Thread['driver'], participants: ProfileId[]): Promise<void> {
  const source = await fullThreadForExport(threadId)
  if (!source || source.activeTurn) return
  const messages = threadMessages(source).slice()
  newThread({ projectDir: source.projectDir, title: source.title, driver, participants, messages, carriedMessageCount: messages.length })
}

export interface PendingMessageJump {
  threadId: string
  messageId: string
  requestedAt: number
}

let pendingMessageJump: PendingMessageJump | null = null
const jumpListeners = new Set<() => void>()

function notifyJumpListeners(): void {
  jumpListeners.forEach((listener) => listener())
}

export function requestMessageJump(threadId: string, messageId: string): void {
  if (!threadId || !messageId) return
  pendingMessageJump = { threadId, messageId, requestedAt: now() }
  notifyJumpListeners()
}

export function clearPendingMessageJump(threadId?: string, messageId?: string): void {
  if (!pendingMessageJump) return
  if (threadId && pendingMessageJump.threadId !== threadId) return
  if (messageId && pendingMessageJump.messageId !== messageId) return
  pendingMessageJump = null
  notifyJumpListeners()
}

export function usePendingMessageJump(): PendingMessageJump | null {
  return useSyncExternalStore(
    (cb) => {
      jumpListeners.add(cb)
      return () => jumpListeners.delete(cb)
    },
    () => pendingMessageJump
  )
}

export const selectThread = (id: string, targetMessageId?: string) => {
  if (targetMessageId) requestMessageJump(id, targetMessageId)
  else clearPendingMessageJump()
  const hasUnread = state.threads.some((t) => t.id === id && t.unread)
  set({
    ...state,
    activeId: id,
    ...(hasUnread ? { threads: state.threads.map((t) => (t.id === id ? { ...t, unread: null } : t)) } : {})
  })
  void ensureThreadLoaded(id).then(() => syncExternal(id)).catch(() => {})
}

export type TurnFinishedInfo = { threadId: string; title: string; outcome: 'done' | 'error' | 'paused'; background: boolean }
const turnFinishedListeners = new Set<(info: TurnFinishedInfo) => void>()
export function onTurnFinished(fn: (info: TurnFinishedInfo) => void): () => void {
  turnFinishedListeners.add(fn)
  return () => void turnFinishedListeners.delete(fn)
}
const notifyTurnDone = (info: TurnFinishedInfo) => {
  for (const fn of turnFinishedListeners) fn(info)
}

export const clearUnread = (id: string) => {
  if (state.threads.some((t) => t.id === id && t.unread)) patchThread(id, (t) => ({ ...t, unread: null }))
}
export const togglePin = (id: string) => patchThread(id, (t) => (t.archived ? t : { ...t, pinned: !t.pinned }))

export function archiveThread(id: string): void {
  const target = state.threads.find((t) => t.id === id)
  if (!target || target.archived) return
  const threads = state.threads.map((t) =>
    t.id === id ? { ...t, archived: true, archivedAt: now(), pinned: false, unread: null } : t
  )
  const nextActive =
    state.activeId === id
      ? (threads.find((t) => !t.archived && !t.preview)?.id ?? null)
      : state.activeId
  set({ threads, activeId: nextActive })
}

export function unarchiveThread(id: string): void {
  const target = state.threads.find((t) => t.id === id)
  if (!target?.archived) return
  patchThread(id, (t) => ({ ...t, archived: false, archivedAt: undefined }))
}

/** The visible conversation as Markdown (hidden markers stripped, handoff notes skipped). */
export function chatMarkdown(t: Thread): string {
  const out = [`# ${t.title}`]
  for (const m of threadMessages(t)) {
    if (m.role === 'system') continue
    if (m.role === 'user') {
      if (m.kind === 'handoff') continue
      const quoteLines = m.quote?.excerpt
        ? [`> ${m.quote.author}:`, ...m.quote.excerpt.split(/\r?\n/).map((l) => `> ${l}`), '']
        : []
      const files = m.attachments.map((a) => `- ${a.path ?? a.name}`)
      out.push('', `## ${tr('chat.mdYou')}`, '', ...quoteLines, m.text, ...(files.length ? ['', ...files] : []))
    } else {
      const body = stripMarks(m.content).trim()
      if (!body) continue
      out.push('', `## ${m.agent.name}${m.agent.model ? ` · ${m.agent.model}` : ''}`, '', body)
    }
  }
  return out.join('\n').trim() + '\n'
}
/** Saved with the chat; the next turn sends it to the main process. `null` follows the account setting. */
export function setThreadAutoApprove(id: string, mode: AutoApprove | null): void {
  patchThread(id, (t) => (t.autoApprove === (mode ?? undefined) ? t : { ...t, autoApprove: mode ?? undefined }))
}

export async function applyVaultAction(id: string, snapshotId?: string): Promise<void> {
  await ensureThreadLoaded(id)
  await flushChatsForExport()
  const initial = getThread(id)
  if (!initial || initial.preview || initial.activeTurn || initial.pause || writes.hasPending(id)) throw new Error(tr('vault.failed'))
  const vault = window.agentswitch.vault
  const action: VaultChatAction = snapshotId
    ? { kind: 'vault-restore-snapshot', snapshot: await vault.prepareRestore(id, snapshotId), at: now() }
    : { kind: 'vault-insert-messages', messages: (await vault.prepareRecovery(id)).messages, at: now() }
  // Do not replace changes made while the plan was being prepared, including remote turns.
  if (getThread(id) !== initial) throw new Error(tr('vault.failed'))
  patchThread(id, (thread) => reduceVaultChatAction(thread, action))
  await flushChatsForExport()
  if (writes.hasPending(id)) throw new Error(tr('vault.failed'))
}

export const patchThreadState = (id: string, patch: Partial<Thread>) => patchThread(id, (t) => ({ ...t, ...patch }))
export function dismissInterruptedTurn(threadId: string, turnId: string): void {
  if (!threadId || !turnId) return
  const target = state.threads.find((t) => t.id === threadId)
  if (!target || target.interruptedDismissedTurnId === turnId) return
  patchThread(threadId, (t) => ({ ...t, interruptedDismissedTurnId: turnId }))
  persistNow()
}
export const renameThread = (id: string, title: string) => title.trim() && patchThread(id, (t) => ({ ...t, title: title.trim(), titleLocked: true, titleTurn: null }))

/** Drops the composer's suggested next input for a thread. */
export const clearSuggestion = (id: string) => state.threads.find((t) => t.id === id)?.suggestedInput && patchThread(id, (t) => ({ ...t, suggestedInput: null }))
export const updateThread = (id: string, patch: Partial<Pick<Thread, 'projectDir' | 'participants' | 'driver'>>) =>
  patchThread(id, (t) => ({ ...t, ...patch, workdir: patch.projectDir !== undefined ? patch.projectDir : t.workdir }))

/**
 * Removes the chat and AgentSwitch's files for it (session map, run artefacts). With purgeCli the
 * CLI's own session files go to the Trash as well. Usage statistics are kept.
 */
// ---- composer drafts -------------------------------------------------------------------------

/** Draft key of the not-yet-created conversation (no thread selected). */
export const NEW_DRAFT = '__new__'
/** Unsent input per conversation (in memory only): switching chats never carries text over. */
const drafts = new Map<string, { text: string; atts: Attachment[]; quote: MessageQuote | null }>()
const deletedDrafts = new Set<string>()

export const composerDraft = (key: string) => drafts.get(key) ?? null
export function saveComposerDraft(key: string, text: string, atts: Attachment[], quote: MessageQuote | null = null) {
  if (deletedDrafts.has(key)) return
  if (text || atts.length || quote) drafts.set(key, { text, atts, quote })
  else drafts.delete(key)
}
export const clearComposerDraft = (key: string) => void drafts.delete(key)

/**
 * Rewinds a thread back to before `messageId` (an editable user message):
 * 1. Validates thread is idle, has no queued messages, and `messageId` is in `t.messages`.
 * 2. Calls main process `chat.rewind` (validates & optionally restores checkpoints + unbinds CLI sessions).
 * 3. Only after main process returns `kind === 'ok'`, truncates the thread and persists cleanly.
 */
export async function rewindThread(
  threadId: string,
  messageId: string,
  restoreFiles: boolean,
  choice: CheckpointChoice = 'overwrite'
): Promise<RewindExecuteResult & { message?: UserMessage }> {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread) return { kind: 'invalid', reason: 'Thread not found' }
  if (thread.activeTurn || thread.pause || thread.queuedMessages?.length || gating.has(threadId)) {
    return { kind: 'busy', reason: 'Thread is busy' }
  }
  const idx = thread.messages.findIndex((m) => m.id === messageId)
  const target = idx >= 0 ? thread.messages[idx] : null
  if (!target || target.role !== 'user' || target.kind === 'handoff') {
    return { kind: 'invalid', reason: 'Target message is not rewindable' }
  }
  const turnIds = [...new Set(thread.messages.slice(idx).map((m) => m.turnId).filter(Boolean))]
  const res = await window.agentswitch.chat.rewind(threadId, turnIds, restoreFiles, choice)
  if (res.kind !== 'ok') return res

  // Re-check thread state after async IPC so no concurrent turn raced in.
  const latest = state.threads.find((t) => t.id === threadId)
  if (!latest || latest.activeTurn) return { kind: 'busy', reason: 'Thread became busy' }
  const nextMessages = latest.messages.slice(0, idx)
  const resetTitle = nextMessages.length === 0 && !(latest.history?.length) && !latest.titleLocked && !latest.imported
  patchThread(threadId, (t) => ({
    ...t,
    messages: nextMessages,
    ...(resetTitle ? { title: tr('chat.newThread'), titleTurn: null } : {}),
    suggestedInput: null,
    taskSummary: null,
    handoff: null,
    handoffFailed: null,
    pause: null,
    unread: null,
    interruptedDismissedTurnId: undefined,
    contextWarnDismissedAt: undefined,
    contextCostDismissed: undefined,
    updatedAt: now()
  }))
  persist()
  return { ...res, message: target }
}

export async function deleteThread(id: string, purgeCli = false) {
  const current = getThread(id)
  const t = current?.messageCount === undefined ? current : await ensureThreadLoaded(id)
  if (!t) return null
  forgetReviewNotes(id)
  drafts.delete(id)
  deletedDrafts.add(id)
  clearThreadTurnBookmarks(id)
  const threads = state.threads.filter((x) => x.id !== id)
  set({ threads, activeId: state.activeId === id ? (threads[0]?.id ?? null) : state.activeId })
  if (t.activeTurn) await window.agentswitch.chat.stop(id)
  const turnIds = [...new Set(t.messages.slice(t.carriedMessageCount ?? 0).map((m) => m.turnId).filter(Boolean))]
  return window.agentswitch.chat.deleteThread({ threadId: id, projectDir: t.workdir ?? t.projectDir, turnIds, purgeCli })
}

// ---- sending ---------------------------------------------------------------------------------

const errorMessage = (turnId: string, agent: AgentRef, error: string): AssistantMessage => ({
  role: 'assistant',
  id: uid(),
  turnId,
  agent,
  actualModel: null,
  dispatchedBy: null,
  status: 'error',
  content: '',
  activity: [],
  thinking: null,
  usage: null,
  others: [],
  outputs: [],
  error,
  notices: [],
  review: false,
  retry: 0,
  verdict: null,
  startedAt: now(),
  endedAt: now()
})

type SendInput = MessageInput & {
  handoffTo?: AgentRef
  /** When true, once the handoff document is ready, open a fresh thread carrying it. */
  newThreadOnHandoff?: boolean
}
const gating = new Map<string, 'direct' | 'queue'>()
const handoffToNewThread = new Set<string>()

/**
 * Sends a message. A chat bound to a CLI session first catches up with turns written elsewhere,
 * so the screen matches what --resume will see; when the session file is being written right
 * now, `confirmBusy` decides whether to go ahead. Resolves false only when the user declined
 * there or when a queued send is being checked (the composer gives the draft back).
 */
export async function send(threadId: string, input: SendInput, confirmBusy?: () => Promise<boolean>): Promise<boolean> {
  const thread = await ensureThreadLoaded(threadId)
  if (!thread || gating.get(threadId) === 'direct') return !input.reviewNotes?.length
  if (gating.get(threadId) === 'queue') return false
  if (thread.activeTurn) {
    const queuedMessages = enqueueMessage(thread.queuedMessages, uid(), input)
    if (queuedMessages !== thread.queuedMessages) patchThread(threadId, (t) => ({ ...t, queuedMessages }))
    return true
  }
  if (thread.imported) {
    gating.set(threadId, 'direct')
    try {
      const r = await syncExternal(threadId)
      if (r.writing && confirmBusy && !(await confirmBusy())) return false
    } finally {
      gating.delete(threadId)
    }
  }
  const started = sendNow(threadId, input)
  return started || !input.reviewNotes?.length
}

export function editQueuedMessage(threadId: string, messageId: string, text: string) {
  const trimmed = text.trim()
  patchThread(threadId, (t) => ({
    ...t,
    queuedMessages: t.queuedMessages?.map((message) =>
      message.id === messageId && (trimmed || message.attachments.length) ? { ...message, text: trimmed } : message
    )
  }))
}

export function removeQueuedMessage(threadId: string, messageId: string) {
  patchThread(threadId, (t) => ({ ...t, queuedMessages: t.queuedMessages?.filter((message) => message.id !== messageId) }))
}

export function clearQueuedMessages(threadId: string) {
  patchThread(threadId, (t) => ({ ...t, queuedMessages: [] }))
}

export function continueQueuedMessages(threadId: string, confirmBusy: () => Promise<boolean>) {
  return sendNextQueued(threadId, confirmBusy)
}

async function sendNextQueued(threadId: string, confirmBusy?: () => Promise<boolean>) {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread?.queuedMessages?.length || thread.activeTurn || thread.pause || gating.has(threadId) || (!confirmBusy && thread.queueHold)) return
  if (thread.imported) {
    gating.set(threadId, 'queue')
    try {
      const { writing } = await syncExternal(threadId, true)
      if (writing && (!confirmBusy || !(await confirmBusy()))) {
        patchThread(threadId, (t) => t.queuedMessages?.length ? { ...t, queueHold: 'external' } : t)
        return
      }
    } finally {
      gating.delete(threadId)
    }
  }
  // The queue can be edited or cleared while the imported session is checked.
  const current = state.threads.find((t) => t.id === threadId)
  if (!current || current.activeTurn || current.pause || (!confirmBusy && current.queueHold)) return
  const next = dequeueMessage(current.queuedMessages)
  if (next) sendNow(threadId, next.message, next.remaining)
}

function sendNow(threadId: string, input: SendInput, remaining?: QueuedMessage[], fixedTurnId?: string): boolean {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread || thread.activeTurn) return false
  const turnId = fixedTurnId ?? uid() + uid()
  const mode = input.handoffTo ? 'handoff' : 'chat'
  if (input.handoffTo && input.newThreadOnHandoff) handoffToNewThread.add(threadId)
  else if (input.handoffTo) handoffToNewThread.delete(threadId)
  // a pending handoff document goes to the first message of its target account
  const doc = mode === 'chat' && thread.handoff && [input.driver, ...input.mentions].some((a) => a.profileId === thread.handoff!.to) ? thread.handoff : null
  const user: UserMessage = {
    role: 'user',
    id: uid(),
    turnId,
    text: input.text,
    attachments: input.attachments,
    driver: input.driver,
    mentions: input.mentions,
    createdAt: now(),
    ...(mode === 'handoff' ? { kind: 'handoff' as const } : {}),
    ...(input.quote ? { quote: input.quote } : {}),
    ...(mode === 'chat' && input.reviewNotes?.length ? { reviewNotes: input.reviewNotes } : {}),
    ...(doc?.relay ? { relay: doc.relay } : {}),
    ...(doc ? { note: tr('chat.handoffSynced', { name: [input.driver, ...input.mentions].find((a) => a.profileId === doc.to)?.name ?? '' }) } : {})
  }
  const firstTurn = !threadMessages(thread).some((m) => m.role === 'user')
  const activeWorktree = thread.worktree?.state === 'active' ? thread.worktree : null
  const wantsWorktree = !!thread.worktreeRequest && !activeWorktree && !!input.projectDir && mode === 'chat'
  // Moving a running chat into a worktree: its native sessions belong to the main folder, so start
  // fresh ones there (history still goes along in the transcript), as when it leaves a worktree.
  const sessionScope = wantsWorktree && !firstTurn ? uid() + uid() : thread.sessionScope
  const wantTitle = firstTurn && mode === 'chat' && !thread.titleLocked && !thread.imported
  const transcript = toTranscript(threadMessages(thread))
  // first message in a history preview: it becomes a real chat continuing that CLI session
  const promote = thread.preview && thread.imported
  const ready = promote ? window.agentswitch.history.import(threadId, thread.imported!.profileId, thread.imported!.nativeId) : Promise.resolve()
  patchThread(threadId, (t) => ({
    ...t,
    ...(t.archived ? { archived: false, archivedAt: undefined } : {}),
    ...(promote ? { preview: false, imported: { ...t.imported!, importedAt: now() } } : {}),
    title: firstTurn && !t.titleLocked ? titleFrom(input.text) : t.title,
    titleTurn: wantTitle ? turnId : null,
    sessionScope,
    suggestedInput: null,
    messages: [...t.messages, user],
    ...(remaining ? { queuedMessages: remaining, queueHold: undefined } : t.queuedMessages?.length ? {} : { queueHold: undefined }),
    activeTurn: turnId,
    pause: null,
    unread: null,
    handoff: doc ? null : t.handoff,
    handoffFailed: mode === 'handoff' ? null : t.handoffFailed,
    ...(mode === 'chat' ? { handoffSkip: [] } : {}),
    updatedAt: now()
  }))
  const attachments: RunAttachment[] = input.attachments.flatMap(({ name, path, isImage, source, relativePath, refLabel, fallbackPath }) => {
    const mapped = input.projectDir && relativePath ? joinPosixRelative(input.projectDir, relativePath, { literalPosix: true }) : null
    const primary = path ?? fallbackPath ?? mapped
    return primary ? [{ name, path: primary, isImage, source, relativePath, refLabel, fallbackPath }] : []
  })
  ready
    .then(() =>
      window.agentswitch.chat.send({
        threadId,
        turnId,
        projectDir: input.projectDir,
        text: input.text,
        attachments,
        driver: { profileId: input.driver.profileId, model: input.driver.model },
        mentions: input.mentions.map((m) => ({ profileId: m.profileId, model: m.model })),
        participants: input.participants,
        transcript,
        sessionScope,
        ...(wantsWorktree ? { worktree: thread.worktreeRequest } : {}),
        ...(activeWorktree && input.projectDir
          ? { expectWorktree: { branch: activeWorktree.branch, baseRef: activeWorktree.baseRef, baseCommit: activeWorktree.baseCommit } }
          : {}),
        autoApprove: thread.autoApprove,
        planFirst: input.planFirst === true,
        mode,
        handoffTo: input.handoffTo?.profileId,
        handoffDoc: doc?.path ?? null,
        allowMissingProject: !!thread.imported,
        wantTitle,
        quote: input.quote ? { role: input.quote.role, author: input.quote.author, excerpt: input.quote.excerpt } : null,
        ...(mode === 'chat' && input.reviewNotes?.length ? { reviewNotes: input.reviewNotes } : {})
      })
    )
    .catch((e: unknown) => {
      const msg = String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      patchThread(threadId, (t) => ({
        ...t,
        messages: [...restoreTurnReviewNotes(t, turnId).messages, errorMessage(turnId, input.driver, msg)],
        ...(t.activeTurn === turnId ? { activeTurn: null, queueHold: t.queuedMessages?.length ? 'manual' as const : undefined } : {})
      }))
    })
  return true
}

export function stop(threadId: string) {
  patchThread(threadId, (t) => t.activeTurn ? { ...t, queueHold: 'manual' } : t)
  void window.agentswitch.chat.stop(threadId)
}

export function stopStep(threadId: string, stepId: string) {
  void window.agentswitch.chat.stopStep(threadId, stepId)
}

export async function replyPermission(requestId: string, optionId: string | null): Promise<void> {
  if (await window.agentswitch.chat.permissionReply(requestId, optionId)) return
  for (const thread of state.threads) {
    const msg = thread.messages.find((m): m is AssistantMessage =>
      m.role === 'assistant' && !!m.permissions?.some((p) => p.requestId === requestId && isPendingPermission(p)))
    if (!msg) continue
    patchMsg(thread.id, msg.id, (m) => ({
      ...m,
      permissions: m.permissions?.map((p) => p.requestId === requestId ? { ...p, expired: true } : p)
    }))
    persist()
    break
  }
}

export function resolvePause(threadId: string, action: 'retry' | 'skip' | 'stop') {
  const t = state.threads.find((x) => x.id === threadId)
  if (!t?.pause) return
  const turnId = t.pause.turnId
  patchThread(threadId, (x) => ({ ...x, pause: null }))
  void window.agentswitch.chat.resume(threadId, turnId, action)
}

// ---- events from the main process ------------------------------------------------------------

function restoreTurnReviewNotes(thread: Thread, turnId: string): Thread {
  const user = thread.messages.find((message): message is UserMessage =>
    message.role === 'user' && message.turnId === turnId && !!message.reviewNotes?.length)
  if (!user?.reviewNotes) return thread
  const { reviewNotes, ...message } = user
  restoreReviewNotes(thread.id, reviewNotes)
  return { ...thread, messages: thread.messages.map((entry) => entry === user ? message : entry) }
}

function turnHasAgentOutput(thread: Thread, turnId: string): boolean {
  return thread.messages.some((message) => message.role === 'assistant' && message.turnId === turnId &&
    (!!message.content.trim() || message.outputs.length > 0 || message.activity.some(({ status, detail }) =>
      status !== 'running' || !!(detail?.output || detail?.stderr || detail?.diff) || detail?.exitCode != null)))
}

function onEvent(e: ChatEvent) {
  if (!state.threads.some((t) => t.id === e.threadId)) return
  switch (e.kind) {
    case 'turn-start': {
      const archived = new Map(e.archivedAttachments?.map(({ from, to }) => [from, to]))
      return patchThread(e.threadId, (t) => ({
        ...t, workdir: e.cwd,
        // The main process reports the worktree on every turn it runs in one.
        ...(e.worktree ? { worktree: e.worktree, worktreeRequest: undefined } : {}),
        ...(archived.size && { messages: t.messages.map((message) => message.role === 'user' && message.turnId === e.turnId
          ? { ...message, attachments: message.attachments.map((a) => {
              const path = a.path && archived.get(a.path)
              return path ? { ...a, path } : a
            }) }
          : message) })
      }))
    }
    case 'step-add': {
      const msg: AssistantMessage = {
        role: 'assistant',
        id: e.stepId,
        turnId: e.turnId,
        agent: { profileId: e.profileId, name: e.name, kind: e.profileKind, model: e.model },
        actualModel: null,
        ...(e.autoRouted ? { autoRouted: e.autoRouted } : {}),
        dispatchedBy: e.dispatchedBy ? { profileId: e.dispatchedBy.profileId, name: e.dispatchedBy.name, kind: e.dispatchedBy.profileKind, model: null } : null,
        batchId: e.batchId ?? null,
        batchMode: e.batchMode ?? null,
        access: e.access ?? null,
        ...(e.files?.length ? { files: e.files } : {}),
        ...(e.worktreeIsolated !== undefined ? { worktreeIsolated: e.worktreeIsolated } : {}),
        status: 'queued',
        content: '',
        activity: [],
        thinking: null,
        usage: null,
        others: [],
        outputs: [],
        error: null,
        notices: [],
        review: e.review,
        retry: e.retry,
        verdict: null,
        startedAt: null,
        endedAt: null
      }
      return patchThread(e.threadId, (t) => {
        const at = e.after ? t.messages.findIndex((m) => m.id === e.after) : -1
        const messages = at < 0 ? [...t.messages, msg] : [...t.messages.slice(0, at + 1), msg, ...t.messages.slice(at + 1)]
        return { ...t, messages }
      })
    }
    case 'step-start':
      patchMsg(e.threadId, e.stepId, (m) => ({
        ...m,
        status: 'streaming',
        startedAt: now(),
        ...(e.worktreeIsolated !== undefined ? { worktreeIsolated: e.worktreeIsolated } : {})
      }))
      persistNow()
      return
    case 'agent': {
      const ev = e.event
      if (ev.t === 'title') {
        const title = cleanTitle(ev.title)
        if (title) {
          nativeTitleTurns.add(`${e.threadId}:${e.turnId}`)
          patchThread(e.threadId, (t) => (!t.titleLocked && t.titleTurn === e.turnId ? { ...t, title } : t))
        }
        return
      }
      if (ev.t === 'permission' && !permissionEventsDuringRestore?.has(ev.requestId)) permissionEventsDuringRestore?.set(ev.requestId, null)
      if (ev.t === 'permission_resolved') {
        const { t: _type, requestId, ...resolution } = ev
        permissionEventsDuringRestore?.set(requestId, resolution)
      }
      patchMsg(e.threadId, e.stepId, (m) => {
        switch (ev.t) {
          case 'permission':
            return { ...m, permissions: addPermission(m.permissions, ev), thinking: endThinking(m.thinking), phase: null }
          case 'permission_resolved': {
            const { t: _type, requestId, ...resolution } = ev
            return { ...m, permissions: resolvePermission(m.permissions, requestId, resolution) }
          }
          case 'text':
            return { ...m, content: m.content + ev.delta, thinking: endThinking(m.thinking), phase: null, tail: 'text' }
          case 'phase':
            return { ...m, phase: ev.tool ? { tool: ev.tool, bytes: ev.bytes, since: m.phase?.tool === ev.tool ? m.phase.since : now() } : null, thinking: endThinking(m.thinking), tail: 'tool' }
          case 'thinking': {
            const live = m.thinking && !m.thinking.endedAt
            // token count reported after the fact (agy totals, late claude estimates): update, don't reopen
            if (!ev.delta && ev.tokens !== undefined && !live) {
              const base = m.thinking ?? { text: '', tokens: null, startedAt: now(), endedAt: now(), timed: false }
              return { ...m, thinking: { ...base, tokens: ev.tokens } }
            }
            if (m.tail !== 'thinking') m = { ...m, tail: 'thinking' }
            const th: Thinking = live
              ? m.thinking!
              : { text: m.thinking?.text ? m.thinking.text + '\n\n' : '', tokens: m.thinking?.tokens ?? null, startedAt: m.thinking?.startedAt ?? now(), endedAt: null, timed: true }
            return { ...m, thinking: { ...th, text: th.text + ev.delta, tokens: ev.tokens ?? th.tokens, timed: true } }
          }
          case 'activity': {
            if (ev.type === 'write' && ev.status !== 'error') {
              const th = state.threads.find((t) => t.id === e.threadId)
              const dir = th?.workdir ?? th?.projectDir
              if (dir) markProjectDirty(dir, ev.target)
            }
            const a: Activity = { id: ev.id, type: ev.type, target: ev.target, status: ev.status, detail: ev.detail }
            const i = ev.id ? m.activity.findIndex((x) => x.id === ev.id) : -1
            const activity = i < 0 ? [...m.activity, { ...a, startedAt: now() }] : m.activity.map((x, j) => (j === i ? { ...x, ...a, detail: { ...x.detail, ...a.detail } } : x))
            return { ...m, activity, thinking: endThinking(m.thinking), phase: null, tail: 'tool' }
          }
          case 'usage':
            return { ...m, usage: { ...m.usage, ...ev.usage } }
          case 'other_event':
            return m.others && m.others.length >= 16 ? m : { ...m, others: [...(m.others ?? []), { kind: ev.kind, payload: ev.payload }] }
          case 'output':
            return m.outputs.includes(ev.path) ? m : { ...m, outputs: [...m.outputs, ev.path] }
          case 'session':
            return { ...m, actualModel: ev.model }
          case 'error':
            return { ...m, error: ev.message }
          case 'notice':
            return { ...m, notices: [...(m.notices ?? []), ev.message] }
          case 'rate_limited':
            return { ...m, error: m.error ?? tr('chat.rateLimited') }
          default:
            return m // e.g. quota: consumed by the main process
        }
      })
      // Persist critical lifecycle transitions immediately instead of waiting for the 900ms debounce.
      if (ev.t === 'session' || ev.t === 'permission' || ev.t === 'permission_resolved') persistNow()
      return
    }
    case 'relay-consumed': {
      patchThread(e.threadId, (t) => {
        const raw = t.messages.find((m) => m.id === e.stepId)
        if (raw?.role !== 'assistant' || raw.turnId !== e.turnId || raw.relay) return t
        return { ...t, messages: t.messages.map((m) => m === raw ? { ...raw, relay: e.relay } : m) }
      })
      persistNow()
      return
    }
    case 'sentinel-stall':
      return
    case 'step-end': {
      const endedAt = now()
      patchThread(e.threadId, (t) => {
        const raw = t.messages.find((m) => m.id === e.stepId)
        if (raw?.role !== 'assistant') return t
        const marks = e.marks ?? readMarks(raw.content)
        const body = stripMarks(raw.content)
        const content = marks.title || marks.next || marks.task ? body.trimEnd() : body
        const summary = e.status === 'done' ? marks.task ?? fallbackTaskSummary(content) : null
        const markTitle = marks.title && !nativeTitleTurns.has(`${e.threadId}:${e.turnId}`) ? marks.title : null
        const reply = { ...raw, content, phase: null, status: e.status, endedAt, verdict: e.verdict ?? null, thinking: endThinking(raw.thinking),
          ...(e.verification ? { verification: e.verification } : {}),
          ...(e.relay && !raw.relay ? { relay: e.relay } : {}) }
        return {
          ...t,
          messages: t.messages.map((m) => m === raw ? reply : m),
          ...(markTitle && !t.titleLocked && t.titleTurn === e.turnId ? { title: markTitle, titleTurn: null } : {}),
          ...(marks.next ? { suggestedInput: marks.next } : {}),
          ...(summary ? { taskSummary: { text: summary, updatedAt: endedAt } } : {})
        }
      })
      persistNow()
      return
    }
    case 'batch-merge': {
      return patchThread(e.threadId, (t) => ({
        ...t,
        messages: t.messages.map((m) =>
          m.role === 'assistant' && m.batchId === e.report.batchId ? { ...m, batchMerge: e.report } : m
        )
      }))
    }
    case 'handoff': {
      const toNew = handoffToNewThread.delete(e.threadId)
      if (e.ok && toNew) {
        const src = state.threads.find((t) => t.id === e.threadId)
        if (src) {
          patchThread(e.threadId, (t) => ({ ...t, handoffFailed: null }))
          newThread({
            projectDir: src.projectDir,
            participants: src.participants,
            driver: { profileId: e.to, model: src.driver.profileId === e.to ? src.driver.model : null },
            handoff: { to: e.to, path: e.path, from: lastSpeaker(src)?.name ?? src.title }
          })
          return
        }
      }
      return patchThread(e.threadId, (t) =>
        e.ok ? { ...t, handoff: { to: e.to, path: e.path, from: lastSpeaker(t)?.name ?? '' }, handoffFailed: null } : { ...t, handoffFailed: { to: e.to, error: e.error ?? tr('chat.genFailed') } }
      )
    }
    case 'paused': {
      const th = state.threads.find((t) => t.id === e.threadId)
      if (th?.activeTurn !== e.turnId) return
      const bg = state.activeId !== e.threadId
      const unfocused = typeof document !== 'undefined' && !document.hasFocus()
      patchThread(e.threadId, (t) => ({
        ...t,
        pause: { turnId: e.turnId, reason: e.reason },
        queueHold: 'manual',
        ...(bg || unfocused ? { unread: 'paused' as const } : {})
      }))
      if (th) notifyTurnDone({ threadId: e.threadId, title: th.title, outcome: 'paused', background: bg })
      return
    }
    case 'turn-end': {
      nativeTitleTurns.delete(`${e.threadId}:${e.turnId}`)
      const prev = state.threads.find((t) => t.id === e.threadId)
      const prevProjectDir = prev?.workdir ?? prev?.projectDir
      if (prevProjectDir) markProjectDirty(prevProjectDir)
      const autoSend = prev && shouldAutoSendQueued(prev, e.turnId, e.status)
      const turnSteps = prev ? prev.messages.filter((m): m is AssistantMessage => m.role === 'assistant' && m.turnId === e.turnId) : []
      const hadError = turnSteps.some((m) => m.status === 'error' || !!m.error)
      const hadDone = turnSteps.some((m) => m.status === 'done')
      const outcome: 'done' | 'error' | null = hadError ? 'error' : hadDone ? 'done' : null
      const bg = state.activeId !== e.threadId
      const unfocused = typeof document !== 'undefined' && !document.hasFocus()
      patchThread(e.threadId, (t) => {
        const next: Thread = {
        ...t,
        activeTurn: t.activeTurn === e.turnId ? null : t.activeTurn,
        ...(t.titleTurn === e.turnId ? { titleTurn: null } : {}),
        ...(t.activeTurn === e.turnId && e.status !== 'done' && t.queuedMessages?.length ? { queueHold: 'manual' as const } : {}),
        pause: t.pause?.turnId === e.turnId ? null : t.pause,
        updatedAt: now(),
        ...(outcome && (bg || unfocused) ? { unread: outcome } : {}),
        messages: t.messages.map((m) =>
          m.role === 'assistant' && m.turnId === e.turnId && (m.status === 'queued' || m.status === 'streaming') ? { ...m, status: 'stopped', endedAt: m.startedAt ? now() : null } : m
        )
        }
        return e.status === 'error' && !turnHasAgentOutput(next, e.turnId) ? restoreTurnReviewNotes(next, e.turnId) : next
      })
      persistNow()
      if (autoSend) void sendNextQueued(e.threadId)
      const ended = getThread(e.threadId)
      if (ended) nameWorktreeBranch(ended)
      if (prev && outcome) notifyTurnDone({ threadId: e.threadId, title: prev.title, outcome, background: bg })
      return
    }
  }
}

const namingBranch = new Set<string>()

/** After a worktree chat's turn: give its branch the final name from the chat title (once; main decides). */
function nameWorktreeBranch(thread: Thread): void {
  const wt = thread.worktree
  if (!wt || wt.state !== 'active' || wt.named || !thread.projectDir || thread.titleTurn || namingBranch.has(thread.id)) return
  namingBranch.add(thread.id)
  window.agentswitch.chat.worktreeNameBranch(thread.id, thread.projectDir, thread.title)
    .then((named) => patchThread(thread.id, (t) => t.worktree?.state === 'active' && t.worktree.path === named.path
      ? { ...t, worktree: { ...t.worktree, branch: named.branch, named: true } }
      : t), () => {})
    .finally(() => namingBranch.delete(thread.id))
}

const isStandaloneGitWindow = typeof window !== 'undefined'
  && typeof window.location?.search === 'string'
  && new URLSearchParams(window.location.search).get('window') === 'git'

if (!isStandaloneGitWindow) {
  window.agentswitch.chat.onPrChecks?.(async ({ threadId, snapshot, completed }) => {
    if (!completed || !snapshot) return
    const id = `ci-${snapshot.number}-${snapshot.headSha}`
    const current = await ensureThreadLoaded(threadId).catch(() => null)
    if (!current || current.pullRequest?.url !== snapshot.url || current.messages.some((m) => m.id === id)) return
    patchThread(threadId, (thread) => thread.pullRequest?.url !== snapshot.url || thread.messages.some((m) => m.id === id)
      ? thread : { ...thread, messages: [...thread.messages, {
        role: 'system', kind: 'pr-checks', id, turnId: '', createdAt: now(), ci: {
          number: snapshot.number, failures: snapshot.checks.filter((check) => check.bucket === 'fail' || check.bucket === 'cancel')
            .map(({ name, link }) => ({ name, link }))
        }
      }] })
    persistNow()
  })
  window.agentswitch.sentinel?.onLaunchRoutine?.((req) => {
    let error: string | null = null
    try {
      if (!launchRoutineThread(req)) error = 'Could not start routine'
    } catch (e) {
      error = String(e instanceof Error ? e.message : e)
    }
    void window.agentswitch.sentinel.routineLaunched(req.requestId, error)
  })
  window.agentswitch.chat.onEvent((event) => {
    if (eventsDuringLoad) eventsDuringLoad.push(event)
    else onEvent(event)
  })
  window.agentswitch.chat.onFlushRequest?.((req) => {
    void handleFlushRequest(req)
  })
}

/**
 * A window reload (incl. dev hot reload) loses the event stream but not the runs in the main
 * process. Re-attach to the turns still running — the composer keeps its stop button and the
 * live reply keeps streaming — and settle only what really ended meanwhile.
 */
async function reattach() {
  const loaded = new Map(state.threads.filter((t) => t.activeTurn).map((t) => [t.id, t.activeTurn!]))
  const paused = new Map(state.threads.map((t) => [t.id, t.pause]))
  const inflight = (m: Message) => m.role === 'assistant' && (m.status === 'streaming' || m.status === 'queued')
  const recoverTurns = loaded.size > 0 || state.threads.some((t) => t.messages.some(inflight))
  if (!recoverTurns && !state.threads.length) {
    permissionEventsDuringRestore = null
    return
  }
  const [live, pending] = await Promise.all([
    recoverTurns ? window.agentswitch.chat.active().catch(() => []) : Promise.resolve([]),
    window.agentswitch.chat.pendingPermissions().catch(() => [])
  ])
  const observed = permissionEventsDuringRestore ?? new Map()
  permissionEventsDuringRestore = null
  if (!recoverTurns && !pending.length && !observed.size) return
  const byThread = new Map(live.map((x) => [x.threadId, x]))
  const pendingByStep = new Map<string, PermissionEvent[]>()
  const stepKey = (threadId: string, turnId: string, stepId: string) => JSON.stringify([threadId, turnId, stepId])
  for (const { threadId, turnId, stepId, event } of pending) {
    const key = stepKey(threadId, turnId, stepId)
    const events = pendingByStep.get(key) ?? []
    events.push(event)
    pendingByStep.set(key, events)
  }
  set({
    ...state,
    threads: state.threads.map((t) => {
      const run = byThread.get(t.id)
      const endedSinceLoad = loaded.has(t.id) && !t.activeTurn
      const turnId = run && !endedSinceLoad && (!t.activeTurn || t.activeTurn === run.turnId) ? run.turnId : null
      // a turn started after this window loaded is not ours to settle
      if (t.activeTurn && t.activeTurn !== loaded.get(t.id) && t.activeTurn !== turnId) return t
      if (!turnId && !t.activeTurn && !t.messages.some((m) => inflight(m) || (m.role === 'assistant' && m.permissions?.some(isPendingPermission)))) return t
      const pause = turnId && run?.pauseReason && t.pause === paused.get(t.id) ? { turnId, reason: run.pauseReason } : t.pause
      return {
        ...t,
        activeTurn: turnId,
        pause: turnId ? pause : null,
        ...(pause || (!turnId && t.queuedMessages?.length) ? { queueHold: t.queueHold ?? 'manual' as const } : {}),
        messages: t.messages.map((m) => {
          if (m.role !== 'assistant') return m
          const snapshot = pendingByStep.get(stepKey(t.id, m.turnId, m.id)) ?? []
          const running = turnId === m.turnId && inflight(m) && !!run?.running.includes(m.id)
          const permissions = reconcilePermissions(m.permissions, snapshot, running, observed)
          const message = permissions === m.permissions ? m : { ...m, permissions }
          if (running && m.status === 'queued' && permissions?.length) return { ...message, status: 'streaming' as const }
          if (!inflight(m) || running || (turnId === m.turnId && m.status === 'queued')) return message
          return healInterruptedMessage(message)
        })
      }
    })
  })
}

const titleFrom = (text: string) => {
  const t = text
    .replace(/(然后|最后|接着|并且|再)?(让|由|请)?\s*@\S+(\s*账号\s*\d+)?(\([^)]*\))?\s*/g, '')
    .replace(/^[，,、\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  return (t.length > 22 ? t.slice(0, 22) + '…' : t) || tr('chat.newThread')
}

// ---- helpers -----------------------------------------------------------------------------

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/i

/** Edge of the stored square thumbnail: 2× the largest tile it fills (96px bubble), so Retina stays sharp. */
const THUMB = 240

/**
 * Thumbnail as a data: URL (CSP allows img-src data: but not blob:). Every place shows it as an
 * object-cover square, so it is the centre square crop at THUMB px: a wide screenshot keeps its
 * full resolution on the short side instead of being shrunk by its long side and blown up again.
 */
function thumbnail(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => {
      const img = new Image()
      img.onload = () => {
        const side = Math.min(img.width, img.height)
        if (!side) return resolve(null)
        const out = Math.max(1, Math.min(THUMB, side))
        const c = document.createElement('canvas')
        c.width = c.height = out
        const g = c.getContext('2d')!
        g.fillStyle = '#fff' // transparent PNGs: JPEG would otherwise turn them black
        g.fillRect(0, 0, out, out)
        g.imageSmoothingQuality = 'high'
        g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, out, out)
        resolve(c.toDataURL('image/jpeg', 0.9))
      }
      img.onerror = () => resolve(null)
      img.src = String(reader.result)
    }
    reader.readAsDataURL(file)
  })
}

export async function toAttachment(file: File | { isDirectory: true, path: string }, projectDir?: string | null): Promise<Attachment> {
  if ("isDirectory" in file) {
    const relativePath = deriveRelativePath(file.path, projectDir) ?? undefined
    const name = file.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || file.path
    return {
      id: uid(), name, path: file.path, size: 0, isImage: false, isDirectory: true, thumb: null,
      source: relativePath ? "workspace-file" : "chat-attachment", relativePath
    }
  }
  const isImage = file.type.startsWith('image/') || IMAGE_RE.test(file.name)
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
  const name = file.name || `pasted-${Date.now()}.${ext}`
  let path = await window.agentswitch.attach.registerFile(file).catch(() => null) || window.agentswitch.sys.pathForFile(file) || null
  if (path && await window.agentswitch.sys.isDirectory(path)) {
    const relativePath = deriveRelativePath(path, projectDir) ?? undefined
    return {
      id: uid(), name, path, size: 0, isImage: false, isDirectory: true, thumb: null,
      source: relativePath ? "workspace-file" : "chat-attachment", relativePath
    }
  }
  // pasted images live only in memory: stage a real file so the CLIs can read it
  if (!path) path = await window.agentswitch.attach.stage(name, await file.arrayBuffer()).catch(() => null)
  const relativePath = path ? deriveRelativePath(path, projectDir) ?? undefined : undefined
  return {
    id: uid(), name, path, size: file.size, isImage, thumb: isImage ? await thumbnail(file) : null,
    source: relativePath ? 'workspace-file' : 'chat-attachment', relativePath
  }
}

// ---- handoff ---------------------------------------------------------------------------------

/** Prepare a local handoff through the existing next-turn document flow. */
export async function exportHandoff(threadId: string, to: AgentRef, toNewThread = false, reason: RelayReason = 'manual'): Promise<void> {
  const thread = await ensureThreadLoaded(threadId)
  if (!thread) return
  await flushChatsForExport()
  const destination = { profileId: to.profileId, model: to.model }
  const { path, ref } = thread.preview && thread.imported
    ? await window.agentswitch.relay.buildThread(threadId, destination, reason, thread.imported.key)
    : await window.agentswitch.relay.buildThread(threadId, destination, reason)
  const handoff = { to: to.profileId, path, from: tr('chat.exportedFrom'), relay: ref }
  if (!getThread(threadId)) return
  if (toNewThread) {
    patchThread(threadId, (current) => ({ ...current, handoffFailed: null }))
    newThread({ projectDir: thread.projectDir, participants: thread.participants,
      driver: { profileId: to.profileId, model: to.model }, handoff })
    return
  }
  patchThread(threadId, (current) => ({ ...current, handoff, handoffFailed: null }))
}

export function updateMessageRelay(threadId: string, messageId: string, relay: RelayRef): void {
  patchThread(threadId, (thread) => ({
    ...thread,
    messages: thread.messages.map((message) => message.role !== 'system' && message.id === messageId &&
      message.relay?.packetPath === relay.packetPath ? { ...message, relay } : message)
  }))
}

export const skipHandoff = (threadId: string, to: ProfileId) => patchThread(threadId, (t) => ({ ...t, handoffSkip: [...new Set([...(t.handoffSkip ?? []), to])], handoffFailed: null }))

/**
 * 「压缩上下文 / 新开会话并交接核心上下文」: unbinds the accounts' CLI sessions of the thread (the
 * chat history stays visible) and appends a lightweight system divider so the next turn starts a
 * fresh session with the P0-3 budgeted handoff (16k + read_thread). false: nothing was bound or
 * the thread is busy.
 */
export async function compactContext(threadId: string, profileIds: string[], messageId: string, userTurns: number): Promise<boolean> {
  const ok = await window.agentswitch.chat.compactSessions(threadId, profileIds)
  patchThread(threadId, (t) => {
    if (!ok) return messageId ? { ...t, contextCostDismissed: { messageId, userTurns, compacted: true } } : t
    const divider: SystemMessage = {
      role: 'system',
      id: uid(),
      turnId: '',
      kind: 'compact',
      profileIds: [...profileIds],
      createdAt: now()
    }
    return {
      ...t,
      messages: [...t.messages, divider],
      ...(messageId ? { contextCostDismissed: { messageId, userTurns, compacted: true } } : {}),
      updatedAt: now()
    }
  })
  if (ok) persist()
  return ok
}

export async function applyContextRelay(threadId: string, to: AgentRef, trim: boolean, messageId: string, userTurns: number): Promise<boolean> {
  const thread = getThread(threadId)
  if (!thread || isThreadBusy(thread) || thread.pause) return false
  if (trim && !await compactContext(threadId, [to.profileId], messageId, userTurns)) return false
  await exportHandoff(threadId, to, !trim, 'context-doctor')
  return true
}

export function dismissContextCost(threadId: string, messageId: string, userTurns: number): void {
  patchThread(threadId, (thread) => ({
    ...thread, contextCostDismissed: { messageId, userTurns,
      compacted: thread.contextCostDismissed?.messageId === messageId && thread.contextCostDismissed.compacted }
  }))
}

// ---- cross-machine thread export / import -----------------------------------------------------

export { parseThreadBundle, type ExportedThread, type ThreadBundle } from '@shared/transfer'

const folderBase = (p: string | null | undefined): string | null => {
  if (!p) return null
  const name = toPosixPath(p).split('/').filter(Boolean).pop()
  return name || null
}

async function fullThreadForExport(id: string): Promise<Thread | null> {
  const thread = getThread(id)
  if (!thread) return null
  if (thread.messageCount !== undefined) return window.agentswitch.chat.loadThread(id, true)
  if (!thread.messages.some((message) => message.role === 'assistant' &&
      (message.activity.some((activity) => activity.detailDeferred) || message.others?.some((entry) => entry.payloadLength !== undefined)))) return thread
  const stored = await window.agentswitch.chat.loadThread(id, true)
  if (!stored) throw new Error(tr('chat.loadFailed'))
  const originals = new Map(stored.messages.map((message) => [message.id, message]))
  return {
    ...thread,
    messages: thread.messages.map((message) => {
      const original = originals.get(message.id)
      if (message.role !== 'assistant' || original?.role !== 'assistant') return message
      return {
        ...message,
        activity: message.activity.map(({ detailDeferred, ...activity }, i) => detailDeferred
          ? { ...activity, detail: original.activity[i]?.detail } : activity),
        others: message.others?.map(({ payloadLength, ...entry }, i) => payloadLength !== undefined ? original.others?.[i] ?? entry : entry) ?? []
      }
    })
  }
}

/** Collects conversations and their source locations for the main process to archive. */
function* exportItems(ids: Set<string>, profiles: { id: ProfileId; kind: ProfileKind }[], threads = state.threads): Generator<ExportedThread> {
  const kindOf = new Map(profiles.map((p) => [p.id, p.kind]))
  for (const th of threads) {
    if (th.preview || !ids.has(th.id)) continue
    // Bake imported history messages into `messages` so nothing is lost on another machine.
    const merged = threadMessages(th)
    let driverKind = (th.driver.profileId ? kindOf.get(th.driver.profileId) : undefined) ?? th.imported?.kind ?? null
    for (let i = merged.length - 1; !driverKind && i >= 0; i--) {
      const message = merged[i]
      if (message.role === 'assistant') driverKind = message.agent.kind
    }
    const cleaned: Thread = {
      id: th.id,
      title: th.title,
      projectDir: th.projectDir,
      workdir: null,
      sourceProjectDir: th.sourceProjectDir,
      sourceProjectName: th.sourceProjectName,
      participants: th.participants,
      driver: th.driver,
      messages: merged,
      activeTurn: null,
      pause: null,
      createdAt: th.createdAt,
      updatedAt: th.updatedAt,
      ...(th.titleLocked ? { titleLocked: true } : {}),
      ...(th.carriedMessageCount ? { carriedMessageCount: th.carriedMessageCount } : {}),
      ...(th.suggestedInput ? { suggestedInput: th.suggestedInput } : {}),
      ...(th.taskSummary ? { taskSummary: th.taskSummary } : {}),
      ...(th.pinned ? { pinned: true } : {})
    }
    yield {
      thread: cleaned,
      projectName: folderBase(th.projectDir),
      sourceProjectDir: th.projectDir,
      sourceWorkdir: th.workdir ?? th.projectDir,
      driverKind
    }
  }
}

export function buildThreadBundle(ids: Set<string>, profiles: { id: ProfileId; kind: ProfileKind }[]): ThreadBundle {
  return { format: LEGACY_BUNDLE_FORMAT, version: 1, exportedAt: Date.now(), threads: [...exportItems(ids, profiles)] }
}

export async function buildThreadBundleAsync(
  ids: Set<string>, profiles: { id: ProfileId; kind: ProfileKind }[]
): Promise<ThreadBundle> {
  const bundle: ThreadBundle = { format: LEGACY_BUNDLE_FORMAT, version: 1, exportedAt: Date.now(), threads: [] }
  for (const summary of state.threads) {
    if (summary.preview || !ids.has(summary.id)) continue
    const thread = await fullThreadForExport(summary.id)
    if (!thread) throw new Error(tr('chat.loadFailed'))
    bundle.threads.push(...exportItems(ids, profiles, [thread]))
    if (bundle.threads.length % 15 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return bundle
}

/** Map of known local project directories keyed by folder basename (most recently updated wins). */
export function localProjectsByName(): Record<string, string> {
  const map: Record<string, string> = Object.create(null)
  const sorted = [...state.threads].sort((a, b) => b.updatedAt - a.updatedAt)
  for (const th of sorted) {
    const name = folderBase(th.projectDir)
    if (name && th.projectDir && !(name in map)) map[name] = th.projectDir
  }
  return map
}

export type ImportConflictMode = 'replace' | 'duplicate'

/**
 * Applies selected imported threads into the local store:
 *  - Uses the project and file paths resolved by the main process.
 *  - Remaps driver & participants to accounts available on this machine.
 *  - Respects `conflictMode` ('replace' updates matching id; 'duplicate' keeps both with a new id).
 */
export function applyPullRequest(threadId: string, pullRequest: NonNullable<Thread['pullRequest']>, created: boolean) {
  const previous = getThread(threadId)?.pullRequest
  if (!created && previous && previous.url === pullRequest.url && previous.state === pullRequest.state &&
      previous.isDraft === pullRequest.isDraft && previous.headBranch === pullRequest.headBranch &&
      previous.baseBranch === pullRequest.baseBranch) return
  patchThread(threadId, (thread) => ({
    ...thread, pullRequest,
    messages: created ? [...thread.messages, {
      role: 'system', id: uid(), turnId: '', kind: 'pull-request', pullRequest, createdAt: now()
    }] : thread.messages
  }))
  persistNow()
}

export function applyThreadImport(
  items: ExportedThread[],
  profiles: { id: ProfileId; kind: ProfileKind; status: string; rateLimitedUntil?: number | null }[],
  conflictMode: ImportConflictMode
): { added: number; replaced: number } {
  const ready = profiles.filter((p) => p.status === 'idle' || p.status === 'running' || p.status === 'rate_limited')
  const healthy = ready.filter((p) => !isProfileRateLimited(p))
  const readyIds = ready.map((p) => p.id)
  const validIds = new Set(profiles.map((p) => p.id))
  const pickAccount = (origId: ProfileId | null, kind: ProfileKind | null): ProfileId | null => {
    if (origId && validIds.has(origId)) return origId
    if (kind) {
      const sameReady = healthy.find((p) => p.kind === kind) ?? ready.find((p) => p.kind === kind) ?? profiles.find((p) => p.kind === kind)
      if (sameReady) return sameReady.id
    }
    return healthy[0]?.id ?? ready[0]?.id ?? profiles[0]?.id ?? null
  }

  const threads = [...state.threads]
  const originalCount = threads.length
  const byIdMap = new Map(threads.map((t, i) => [t.id, i]))
  const mappedParticipants = readyIds.length ? readyIds : profiles.map((p) => p.id)
  let replaced = 0

  for (const item of items) {
    const src = item.thread
    const mappedDriverId = pickAccount(src.driver?.profileId ?? null, item.driverKind)
    const existingIdx = byIdMap.get(src.id)
    const makeCopy = existingIdx !== undefined && conflictMode === 'duplicate'
    let id = src.id
    if (makeCopy) {
      do { id = `${src.id}-${uid().slice(0, 4)}` } while (byIdMap.has(id))
    }

    const nextThread: Thread = {
      ...src,
      id,
      sourceProjectDir: src.sourceProjectDir ?? item.sourceProjectDir,
      sourceProjectName: src.sourceProjectName ?? item.projectName,
      // An imported archive cannot grant permissions. Keep any existing local setting on replace.
      autoApprove: existingIdx !== undefined && !makeCopy ? threads[existingIdx].autoApprove : undefined,
      // A worktree lives on the machine that made it; keep only this machine's own on replace.
      worktree: existingIdx !== undefined && !makeCopy ? threads[existingIdx].worktree : undefined,
      pullRequest: existingIdx !== undefined && !makeCopy ? threads[existingIdx].pullRequest : undefined,
      worktreeRequest: undefined,
      driver: { profileId: mappedDriverId, model: src.driver?.model ?? null },
      participants: mappedParticipants,
      activeTurn: null,
      pause: null,
      handoff: null,
      handoffFailed: null,
      unread: null,
      preview: false,
      imported: undefined,
      sessionScope: uid() + uid()
    }

    if (existingIdx !== undefined && !makeCopy) {
      threads[existingIdx] = nextThread
      replaced++
    } else {
      byIdMap.set(id, threads.length)
      threads.push(nextThread)
    }
  }

  const added = threads.splice(originalCount).reverse()
  set({ ...state, threads: [...added, ...threads] })
  return { added: added.length, replaced }
}

/**
 * After a worktree is merged or discarded: the chat continues in the main working tree with fresh
 * native sessions (theirs were tied to the worktree folder), and file links follow the artefacts
 * the main process copied into the project.
 */
export function leaveThreadWorktree(threadId: string, state: 'merged' | 'discarded'): void {
  patchThread(threadId, (t) => {
    if (!t.worktree || t.worktree.state !== 'active') return t
    const from = t.workdir
    const to = t.projectDir
    const move = (path: string): string =>
      from && to && from !== to && (path === from || path.startsWith(from + '/')) ? to + path.slice(from.length) : path
    const moveMessage = (message: Message): Message => {
      if (message.role === 'user') return { ...message, attachments: message.attachments.map((a) => a.path ? { ...a, path: move(a.path) } : a) }
      if (message.role !== 'assistant') return message
      return {
        ...message,
        ...(message.outputs ? { outputs: message.outputs.map(move) } : {}),
        ...(message.outputFiles ? { outputFiles: message.outputFiles.map((ref) => ({ ...ref, path: move(ref.path) })) } : {})
      }
    }
    return {
      ...t,
      worktree: { ...t.worktree, state },
      workdir: to,
      sessionScope: uid() + uid(),
      messages: t.messages.map(moveMessage),
      updatedAt: now()
    }
  })
}

/** Reassociate an idle chat and force its next turn to start a session in the selected folder. */
export function rebindThreadProject(threadId: string, newProjectDir: string): boolean {
  const thread = getThread(threadId)
  if (!thread || thread.preview || thread.activeTurn || thread.pause || !newProjectDir) return false
  if (thread.projectDir === newProjectDir && thread.workdir === newProjectDir) return true

  const previousDir = thread.projectDir
  const sourceProjectDir = thread.sourceProjectDir ?? previousDir
  const relativeOf = (path: string | null, relativePath?: string) =>
    relativePath ?? (path ? deriveRelativePath(path, previousDir) ?? deriveRelativePath(path, sourceProjectDir) ?? undefined : undefined)
  const rebindAttachment = (attachment: Attachment): Attachment => {
    if (attachment.source !== 'workspace-file' || !attachment.relativePath) return attachment
    const path = joinPosixRelative(newProjectDir, attachment.relativePath, { literalPosix: true })
    return path ? { ...attachment, path } : attachment
  }
  const rebindMessage = (message: Message): Message => {
    if (message.role === 'user') return { ...message, attachments: message.attachments.map(rebindAttachment) }
    if (message.role !== 'assistant') return message
    const outputFiles = outputRefsForMessage(message, previousDir, sourceProjectDir).map((ref) => {
      if (ref.source !== 'workspace-file') return ref
      const relativePath = relativeOf(ref.path, ref.relativePath)
      const path = relativePath ? joinPosixRelative(newProjectDir, relativePath) : null
      return path ? { ...ref, relativePath, path, sourcePath: ref.sourcePath ?? ref.path } : ref
    })
    return { ...message, outputFiles, outputs: outputFiles.filter((ref) => !ref.inlineOnly).map((ref) => ref.path) }
  }
  patchThread(threadId, (current) => ({
    ...current,
    projectDir: newProjectDir,
    workdir: newProjectDir,
    sourceProjectDir,
    sourceProjectName: current.sourceProjectName ?? folderBase(sourceProjectDir),
    sessionScope: (current.workdir ?? current.projectDir) !== newProjectDir ? uid() + uid() : current.sessionScope,
    messages: current.messages.map(rebindMessage),
    history: current.history?.map(rebindMessage),
    queuedMessages: current.queuedMessages?.map((entry) => entry.projectDir === previousDir
      ? { ...entry, projectDir: newProjectDir, attachments: entry.attachments.map(rebindAttachment) }
      : entry),
    updatedAt: now()
  }))
  return true
}

// ---- imported CLI history ----------------------------------------------------------------------

function fromHistory(h: { messages: HistoryMessage[] }, agent: AgentRef): Message[] {
  const seen = new Map<string, number>()
  return h.messages.map((m: HistoryMessage, i): Message => {
    // keyed by time, not position: ids stay put when external turns are merged in
    const base = `h${m.role[0]}${m.at}`
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    const id = n ? `${base}-${n}` : base
    if (m.role === 'user') return { role: 'user', id, turnId: `hist-${i}`, text: m.text, attachments: [], driver: agent, mentions: [], createdAt: m.at }
    return {
      role: 'assistant',
      id,
      turnId: `hist-${i}`,
      agent: { ...agent, model: m.model },
      actualModel: m.model,
      dispatchedBy: null,
      status: 'done',
      content: m.text,
      activity: m.activity,
      thinking: m.thinking ? { text: m.thinking, tokens: null, startedAt: m.at, endedAt: m.endAt, timed: false } : null,
      usage: null,
      others: [],
      outputs: m.outputs,
      error: null,
      notices: [],
      review: false,
      retry: 0,
      verdict: null,
      startedAt: m.at,
      endedAt: m.endAt
    }
  })
}

export const importedThreadOf = (key: string): Thread | null => state.threads.find((t) => t.imported?.key === key) ?? null

/** Shows a CLI history entry (a preview; or selects the chat it was already continued in). */
export async function openHistory(entry: HistoryEntry, agent: AgentRef, participants: ProfileId[], targetMessageId?: string): Promise<string> {
  const existing = importedThreadOf(entry.key)
  if (existing) {
    selectThread(existing.id, targetMessageId)
    if (!existing.history) void loadHistory(existing.id, agent)
    return existing.id
  }
  const stat = await window.agentswitch.history.stat(entry.key).catch(() => null)
  const h = await window.agentswitch.history.open(entry.key)
  const id = uid()
  syncBase.set(id, { stat, agent })
  const projectDir = h.cwdExists ? entry.cwd : null
  const t: Thread = {
    id,
    title: entry.title,
    projectDir,
    workdir: projectDir,
    participants: [...new Set([entry.profileId, ...participants])],
    driver: { profileId: entry.profileId, model: null },
    messages: [],
    activeTurn: null,
    pause: null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    imported: {
      key: entry.key,
      profileId: entry.profileId,
      kind: entry.kind,
      nativeId: entry.nativeId,
      importedAt: Date.now(),
      notice: [h.notice, entry.cwd && !h.cwdExists ? tr('chat.cwdMissing', { dir: entry.cwd }) : null].filter(Boolean).join(' ') || null
    },
    history: fromHistory(h, agent),
    preview: true
  }
  if (targetMessageId) requestMessageJump(id, targetMessageId)
  else clearPendingMessageJump()
  set({ threads: [t, ...state.threads], activeId: id })
  return id
}

/**
 * Time windows of AgentSwitch's own runs on the imported session: the CLI records those turns in
 * the same file, but they are already in t.messages. Anything outside them came from elsewhere.
 */
function ownWindows(t: Thread): [number, number][] {
  const pid = t.imported?.profileId
  const asked = new Map<string, number>()
  for (const m of t.messages) if (m.role === 'user') asked.set(m.turnId, m.createdAt)
  const out: [number, number][] = []
  for (const m of t.messages) {
    if (m.role !== 'assistant' || m.agent.profileId !== pid || !m.startedAt) continue
    const from = Math.min(asked.get(m.turnId) ?? m.startedAt, m.startedAt) - 1500
    const to = m.endedAt ?? (t.activeTurn === m.turnId ? Infinity : m.startedAt + 10 * 60_000)
    out.push([from, to + 5000])
  }
  return out
}

/** CLI turns that are not AgentSwitch's own (from before the import, or continued elsewhere). */
const foreignTurns = (t: Thread, messages: HistoryMessage[]): HistoryMessage[] => {
  const wins = ownWindows(t)
  return wins.length ? messages.filter((m) => !wins.some(([a, b]) => m.at >= a && m.at <= b)) : messages
}

/** What the thread's history was last parsed from (not persisted: a restart re-reads anyway). */
const syncBase = new Map<string, { stat: HistoryStat | null; agent: AgentRef }>()

/** Re-reads an imported thread's history (after app restart): every CLI turn except AgentSwitch's own. */
export async function loadHistory(threadId: string, agent: AgentRef): Promise<void> {
  const t = state.threads.find((x) => x.id === threadId)
  if (!t?.imported || t.historyState === 'loading') return
  patchThread(threadId, (x) => ({ ...x, historyState: 'loading' }))
  try {
    const stat = await window.agentswitch.history.stat(t.imported.key).catch(() => null)
    const h = await window.agentswitch.history.open(t.imported.key)
    const cur = state.threads.find((x) => x.id === threadId) ?? t
    syncBase.set(threadId, { stat, agent })
    patchThread(threadId, (x) => ({ ...x, history: fromHistory({ messages: foreignTurns(cur, h.messages) }, agent), historyState: undefined }))
  } catch {
    patchThread(threadId, (x) => ({ ...x, history: [], historyState: 'error' }))
  }
}

// ---- external changes: the same CLI session continued in a terminal or another app -------------

export interface ExternalSync {
  threadId: string
  /** New messages merged into the thread. */
  added: number
  /** The session file was written moments ago by something other than AgentSwitch. */
  writing: boolean
}

/** Writes this recent (and not from our own run) suggest a reply is being generated elsewhere. */
const BUSY_MS = 2000
const syncing = new Map<string, Promise<ExternalSync>>()
const syncSubs = new Set<(e: ExternalSync) => void>()
/** Merged-in external turns (for the lightweight notice). */
export const onExternalSync = (cb: (e: ExternalSync) => void) => (syncSubs.add(cb), () => void syncSubs.delete(cb))

/**
 * Stats the session's files (cheap); when they changed since the last parse, re-reads them and
 * merges the new turns. AgentSwitch's own state (its turns, handoff cards, usage) is untouched.
 */
export function syncExternal(threadId: string, checkUnloaded = false): Promise<ExternalSync> {
  const running = syncing.get(threadId)
  if (running) return running
  const none: ExternalSync = { threadId, added: 0, writing: false }
  const t = state.threads.find((x) => x.id === threadId)
  const base = syncBase.get(threadId)
  const canMerge = !!t?.history && !t.historyState && !!base
  // Queued sends still need to check for external writes if history has not loaded.
  if (!t?.imported || t.activeTurn || (!canMerge && !checkUnloaded)) return Promise.resolve(none)
  const { key, profileId } = t.imported
  const p = (async (): Promise<ExternalSync> => {
    const stat = await window.agentswitch.history.stat(key).catch(() => null)
    if (!stat) return none
    const lastOwn = Math.max(0, ...t.messages.map((m) => (m.role === 'assistant' && m.agent.profileId === profileId ? (m.endedAt ?? 0) : 0)))
    const writing = Date.now() - stat.mtimeMs < BUSY_MS && stat.mtimeMs > lastOwn + 1500
    if (!canMerge) return { ...none, writing }
    if (base.stat && base.stat.mtimeMs === stat.mtimeMs && base.stat.size === stat.size) return { ...none, writing }
    const h = await window.agentswitch.history.open(key).catch(() => null)
    const cur = state.threads.find((x) => x.id === threadId)
    if (!h || !cur?.history || cur.activeTurn) return { ...none, writing }
    syncBase.set(threadId, { ...base, stat })
    const next = fromHistory({ messages: foreignTurns(cur, h.messages) }, base.agent)
    const prev = cur.history
    const bodyOf = (m: Message) => (m.role === 'user' ? m.text : m.role === 'assistant' ? m.content : '')
    const same = next.length === prev.length && next.every((m, i) => m.id === prev[i].id && bodyOf(m) === bodyOf(prev[i]))
    if (same) return { ...none, writing }
    const known = new Set(prev.map((m) => m.id))
    const added = next.filter((m) => !known.has(m.id)).length
    const lastAt = Math.max(0, ...next.map(msgAt))
    patchThread(threadId, (x) => ({ ...x, history: next, updatedAt: Math.max(x.updatedAt, lastAt) }))
    const e = { threadId, added, writing }
    if (added) for (const cb of syncSubs) cb(e)
    return e
  })().finally(() => syncing.delete(threadId))
  syncing.set(threadId, p)
  return p
}

// the window coming back to the front: someone may have continued the open chat elsewhere
if (!isStandaloneGitWindow) {
  window.addEventListener('focus', () => {
    if (state.activeId) void syncExternal(state.activeId)
  })
}

async function initializeChats() {
  try {
    const api = window.agentswitch.chat
    const loaded = await openChats(localStorage, api.open, api.matchesLegacyBackup)
    const background = loaded.threads.filter((thread) => thread.messageCount !== undefined && thread.activeTurn)
    if (background.length) {
      const live = new Set((await api.active().catch(() => [])).map(({ threadId }) => threadId))
      for (const summary of background) {
        const index = loaded.threads.indexOf(summary)
        if (live.has(summary.id)) {
          const body = await api.loadThread(summary.id)
          if (body) loaded.threads[index] = body
        } else {
          // Old interrupted turns are settled in the view when opened, without reading their body at startup.
          loaded.threads[index] = {
            ...summary, activeTurn: null, pause: null,
            ...(summary.queuedMessages?.length ? { queueHold: summary.queueHold ?? 'manual' } : {})
          }
        }
      }
    }
    const { state: restored, viewedOnly } = restoreChats(loaded)

    state = { threads: loaded.threads, activeId: loaded.activeId }
    session = loaded.session
    if (restored.activeId) recentChats.set(restored.activeId, true)
    set(restored)
    for (const thread of viewedOnly) {
      void api.deleteThread({ threadId: thread.id, projectDir: null, turnIds: [], purgeCli: false }).catch(() => {})
    }
    const queued = eventsDuringLoad ?? []
    eventsDuringLoad = null
    for (const event of queued) onEvent(event)
    setStatus('ready')
    void reattach()
  } catch {
    eventsDuringLoad = null
    setStatus('loadFailed')
  }
}

if (!isStandaloneGitWindow) {
  void initializeChats()
}
