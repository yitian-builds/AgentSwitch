import type { ContextPayloadSize } from '@shared/contextDoctor'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { ChatSearchIndex } from './chatSearchIndex'
import { chatMetadata } from './chatSummary'
import { limitConcurrency } from './ioLimit'
import { isAutoApprove } from './autoApprove'
import { dirname, isAbsolute, join } from 'node:path'
import { storedThread, type ChatChanges, type ChatIndex, type ChatSaveResult, type ChatSearchHit, type ChatSearchRequest, type ChatState, type ChatThreadPatch, type Thread, type Message, type OpenChats, type OutputFileRef, type QueuedMessage, type StoredThread, type ThreadWorktree } from '@shared/chat'
import { sanitizeReviewNotes } from '@shared/reviewNotes'
import { parseStoredPullRequest } from './pullRequestParse'
import { SessionVault } from './sessionVault'
import { hasExternalizablePayload, hydrateThread, hydrateThreadAsync, pruneThreadBlobs,
  serializeThreadForDisk, serializeThreadForDiskAsync } from './vaultBlobs'

const INDEX = 'index.json'
const BACKUP = 'legacy-localstorage-backup.json'
const chatIo = limitConcurrency(2)
const chatFile = (name: string) => /^(?:[a-z0-9_-]{1,160}|~[a-f0-9]{64})\.json$/.test(name) && name !== INDEX && name !== BACKUP

export function threadFile(id: string): string {
  // Use a distinct namespace for imported IDs that may collide on a case-insensitive filesystem.
  if (/^[a-z0-9_-]{1,160}$/.test(id) && !/^(index|legacy-localstorage-backup|con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id)) {
    return id + '.json'
  }
  return '~' + createHash('sha256').update(JSON.stringify(id)).digest('hex') + '.json'
}

export function atomicWrite(path: string, data: string): void {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true })
    JSON.parse(data)
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* Preserve the original write error. */ }
    throw error
  }
}

function hasChatFields(value: unknown): value is Pick<StoredThread, 'id' | 'title' | 'messages'> {
  const t = value as Partial<StoredThread> | null
  return typeof t?.id === 'string' && typeof t.title === 'string' && Array.isArray(t.messages)
}

function isChatChanges(value: unknown): value is ChatChanges {
  const changes = value as Partial<ChatChanges> | null
  if (!Array.isArray(changes?.upserts) || !changes.upserts.every(hasChatFields) ||
      !Array.isArray(changes.deletes) || !changes.deletes.every((id) => typeof id === 'string')) return false
  if (changes.patches !== undefined && (!Array.isArray(changes.patches) ||
      !changes.patches.every((patch) => typeof patch?.fields?.id === 'string' &&
        (patch.unset === undefined || (Array.isArray(patch.unset) && patch.unset.every((key: unknown) => typeof key === 'string' && key !== 'messages' && key !== 'id'))) &&
        (patch.messages === undefined || (Array.isArray(patch.messages) && patch.messages.every((m) => typeof m?.id === 'string'))) &&
        (patch.order === undefined || (Array.isArray(patch.order) && patch.order.every((id) => typeof id === 'string')))))) return false
  const index = changes.index
  return index === undefined || (!!index && (index.activeId === null || typeof index.activeId === 'string') &&
    Array.isArray(index.order) && index.order.every((id) => typeof id === 'string'))
}

function parseOutputFiles(files: unknown[]): OutputFileRef[] {
  const parsed: OutputFileRef[] = []
  for (const file of files as (Partial<OutputFileRef> | null)[]) {
    if (typeof file?.path !== 'string' || typeof file.name !== 'string' ||
        (file.source !== 'chat-attachment' && file.source !== 'workspace-file')) continue
    const { path, name, source, sourcePath, relativePath, mimeType, size, bundlePath, fallbackPath, skippedReason, inlineOnly } = file
    parsed.push({
      path, name, source,
      ...(typeof sourcePath === 'string' ? { sourcePath } : {}),
      ...(typeof relativePath === 'string' ? { relativePath } : {}),
      ...(typeof mimeType === 'string' ? { mimeType } : {}),
      ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
      ...(typeof bundlePath === 'string' ? { bundlePath } : {}),
      ...(typeof fallbackPath === 'string' ? { fallbackPath } : {}),
      ...(skippedReason === 'too-large' || skippedReason === 'missing' || skippedReason === 'unreadable' ||
        skippedReason === 'filtered' ? { skippedReason } : {}),
      ...(typeof inlineOnly === 'boolean' ? { inlineOnly } : {})
    })
  }
  return parsed
}

function parseMessage(message: Message | null): Message {
  if (message?.role === 'user' && typeof message.text === 'string' && message.driver) {
    return {
      ...message,
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      mentions: Array.isArray(message.mentions) ? message.mentions : [],
      ...(message.reviewNotes === undefined ? {} : { reviewNotes: sanitizeReviewNotes(message.reviewNotes) })
    }
  }
  if (message?.role === 'assistant' && typeof message.content === 'string' && message.agent) {
    const { outputFiles, ...assistant } = message
    return {
      ...assistant,
      activity: Array.isArray(message.activity) ? message.activity : [],
      outputs: Array.isArray(message.outputs) ? message.outputs : [],
      ...(Array.isArray(outputFiles) ? { outputFiles: parseOutputFiles(outputFiles) } : {}),
      permissions: Array.isArray(message.permissions) ? message.permissions.filter(Boolean) : undefined
    }
  }
  if (message?.role === 'system' && message.kind === 'compact' && typeof message.id === 'string') {
    return {
      role: 'system',
      id: message.id,
      turnId: typeof message.turnId === 'string' ? message.turnId : '',
      kind: 'compact',
      ...(Array.isArray(message.profileIds) ? { profileIds: message.profileIds.filter((id): id is string => typeof id === 'string') } : {}),
      createdAt: Number.isFinite(message.createdAt) ? message.createdAt : 0
    }
  }
  if (message?.role === 'system' && message.kind === 'pull-request' && typeof message.id === 'string') {
    return {
      role: 'system', id: message.id, turnId: '', kind: 'pull-request',
      pullRequest: parseStoredPullRequest(message.pullRequest),
      createdAt: Number.isFinite(message.createdAt) ? message.createdAt : 0
    }
  }
  if (message?.role === 'system' && message.kind === 'pr-checks' && typeof message.id === 'string') {
    const ci = message.ci
    return {
      role: 'system', kind: 'pr-checks', id: message.id, turnId: '',
      createdAt: Number.isFinite(message.createdAt) ? message.createdAt : 0,
      ...(ci && Number.isSafeInteger(ci.number) && Array.isArray(ci.failures) && { ci: {
        number: ci.number,
        failures: ci.failures.filter((item) => typeof item?.name === 'string' && typeof item?.link === 'string')
          .map((item) => ({ name: item.name.slice(0, 250), link: /^https:\/\//i.test(item.link) ? item.link.slice(0, 2048) : '' }))
      } })
    }
  }
  throw new Error('Invalid chat message')
}

function isQueuedMessage(message: QueuedMessage | null): message is QueuedMessage {
  return typeof message?.id === 'string' && typeof message.text === 'string' &&
    typeof message.driver?.profileId === 'string' && Array.isArray(message.mentions) &&
    message.mentions.every((mention) => typeof mention?.profileId === 'string') &&
    Array.isArray(message.participants) && (message.projectDir === null || typeof message.projectDir === 'string') &&
    Array.isArray(message.attachments) && message.attachments.every((attachment) => typeof attachment?.name === 'string')
}

const WORKTREE_STATES = new Set(['active', 'merged', 'discarded'])

/** Drops a malformed `worktree` field instead of rejecting the whole chat. */
export function parseThreadWorktree(value: unknown): ThreadWorktree | undefined {
  if (!value || typeof value !== 'object') return undefined
  const w = value as Partial<ThreadWorktree>
  if (typeof w.path !== 'string' || !isAbsolute(w.path) || typeof w.branch !== 'string' || !w.branch.startsWith('agentswitch/')
    || typeof w.baseRef !== 'string' || typeof w.baseCommit !== 'string' || !WORKTREE_STATES.has(w.state as string)) return undefined
  return { path: w.path, branch: w.branch, baseRef: w.baseRef, baseCommit: w.baseCommit, state: w.state!, ...(w.named === true && { named: true }) }
}

export function parseThread(value: unknown): StoredThread {
  if (!hasChatFields(value)) throw new Error('Invalid chat')
  const { sourceProjectDir, sourceProjectName, worktree: rawWorktree, pullRequest: rawPullRequest, ...t } = value as StoredThread
  const worktree = parseThreadWorktree(rawWorktree)
  const pullRequest = parseStoredPullRequest(rawPullRequest)
  return storedThread({
    ...t,
    messages: t.messages.map(parseMessage),
    ...(t.queuedMessages === undefined ? {} : {
      queuedMessages: Array.isArray(t.queuedMessages) ? t.queuedMessages.filter(isQueuedMessage).map((message) =>
        message.reviewNotes === undefined ? message : { ...message, reviewNotes: sanitizeReviewNotes(message.reviewNotes) }) : []
    }),
    ...(t.queueHold === undefined || t.queueHold === 'manual' || t.queueHold === 'external' ? {} : { queueHold: undefined }),
    ...(t.autoApprove === undefined || isAutoApprove(t.autoApprove) ? {} : { autoApprove: undefined }),
    projectDir: typeof t.projectDir === 'string' ? t.projectDir : null,
    ...(typeof sourceProjectDir === 'string' || sourceProjectDir === null ? { sourceProjectDir } : {}),
    ...(typeof sourceProjectName === 'string' || sourceProjectName === null ? { sourceProjectName } : {}),
    workdir: typeof t.workdir === 'string' ? t.workdir : null,
    ...(worktree ? { worktree } : {}),
    ...(pullRequest ? { pullRequest } : {}),
    ...(t.worktreeRequest && typeof t.worktreeRequest === 'object'
      ? { worktreeRequest: { baseRef: typeof t.worktreeRequest.baseRef === 'string' ? t.worktreeRequest.baseRef : null } }
      : { worktreeRequest: undefined }),
    participants: Array.isArray(t.participants) ? t.participants : [],
    driver: t.driver ?? { profileId: null, model: null },
    activeTurn: t.activeTurn ?? null,
    pause: t.pause ?? null,
    createdAt: Number.isFinite(t.createdAt) ? t.createdAt : 0,
    updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : 0
  })
}

function parseThreadFile(raw: string, name: string): StoredThread {
  const thread = parseThread(JSON.parse(raw))
  if (threadFile(thread.id) !== name) throw new Error('Chat ID does not match its file')
  return thread
}

function readThread(path: string, name: string): StoredThread {
  return hydrateThread(parseThreadFile(readFileSync(path, 'utf8'), name), dirname(path))
}

function healInterruptedThread(thread: StoredThread): StoredThread {
  const interruptedTurns = new Set<string>()
  let changed = false
  const messages = thread.messages.map((message): Message => {
    if (message.role !== 'assistant') return message
    const interrupted = message.status === 'streaming' || message.status === 'queued'
    if (interrupted) interruptedTurns.add(message.turnId)
    if (!interrupted && !message.activity.some((item) => item?.status === 'running')) return message
    changed = true
    return {
      ...message,
      status: interrupted ? 'interrupted' : message.status,
      activity: message.activity.map((item) => item?.status === 'running' ? { ...item, status: 'error' } : item)
    }
  })
  const clearPause = thread.pause &&
    (thread.pause.turnId === thread.activeTurn || interruptedTurns.has(thread.pause.turnId))
  return changed || thread.activeTurn !== null || clearPause
    ? { ...thread, messages, activeTurn: null, pause: clearPause ? null : thread.pause }
    : thread
}

type IndexedChat = { file: string; bytes: number; mtime: number; summary: Thread }
type StagedThread = { thread: StoredThread; file: string; bytes: number; mtime: number }
type DiskIndex = ChatIndex & { legacyDeleted?: string[]; summaries?: IndexedChat[] }

function projectThread(thread: StoredThread): StoredThread {
  return {
    ...thread,
    messages: thread.messages.map((message) => message.role !== 'assistant' ? message : {
      ...message,
      activity: message.activity.map(({ detail, ...activity }) => {
        if (!detail) return activity
        return { ...activity, detailDeferred: true, detail: { tool: detail.tool, exitCode: detail.exitCode } }
      }),
      others: (message.others ?? []).map(({ kind, payload, payloadLength }) => ({
        kind, payload: '', payloadLength: payloadLength ?? (typeof payload === 'string' ? payload.length : 0)
      }))
    })
  }
}

function mergePatch(previous: StoredThread | null, { fields, unset, messages, order }: ChatThreadPatch): StoredThread {
  const existing = new Map(previous?.messages.map((message) => [message.id, message]))
  for (const message of messages ?? []) {
    const old = existing.get(message.id)
    if (message.role !== 'assistant') {
      existing.set(message.id, message)
      continue
    }
    const original = old?.role === 'assistant' ? old : undefined
    existing.set(message.id, {
      ...message,
      activity: message.activity.map(({ detailDeferred, ...entry }, index) => ({
        ...entry,
        ...(detailDeferred && original ? { detail: { ...original.activity[index]?.detail, ...entry.detail } } : {})
      })),
      others: (message.others ?? []).map(({ payloadLength, ...entry }, index) =>
        payloadLength !== undefined && original ? (original.others?.[index] ?? entry) : entry)
    })
  }
  const ordered = order ?? previous?.messages.map((message) => message.id) ?? []
  const next = ordered.map((id) => {
    const message = existing.get(id)
    if (!message) throw new ChatSaveError('E_PATCH_CONFLICT', `patch references unavailable message ${id}`, fields.id)
    return message
  })
  // Metadata-only changes must retain the original array even for old messages without unique IDs.
  const merged = { ...previous, ...fields, messages: messages === undefined && order === undefined ? previous?.messages ?? [] : next }
  for (const key of unset ?? []) delete merged[key]
  return parseThread(merged)
}
type ChatFault = { code?: string; name?: string; message?: string }

/** A save failure with a stable code, so the UI and logs can show what actually went wrong. */
export class ChatSaveError extends Error {
  constructor(readonly code: string, message: string, readonly threadId?: string) {
    super(message)
    this.name = 'ChatSaveError'
  }
}

export type ChatStoreLog = (event: string, details: Record<string, unknown>) => void

/** Short summary for the renderer. The full message stays in the log file. */
export function chatSaveFailure(error: unknown, threadId?: string): Extract<ChatSaveResult, { ok: false }> {
  const fault = (error ?? {}) as ChatFault & { threadId?: string }
  const code = typeof fault.code === 'string' && fault.code ? fault.code : (typeof fault.name === 'string' && fault.name ? fault.name : 'UNKNOWN')
  const message = (typeof fault.message === 'string' ? fault.message : String(error)).replace(/\s+/g, ' ').slice(0, 160)
  const thread = typeof fault.threadId === 'string' ? fault.threadId : threadId
  return { ok: false, code, message, ...(thread ? { threadId: thread } : {}) }
}

const withThread = (error: unknown, threadId: string): unknown => {
  if (error && typeof error === 'object' && !('threadId' in error && (error as { threadId?: unknown }).threadId)) {
    try { Object.assign(error, { threadId }) } catch { /* Frozen errors keep their own context. */ }
  }
  return error
}
const missing = (error: unknown) => (error as ChatFault | null)?.code === 'ENOENT'

function fileExists(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file')
    return true
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

function parseIndex(raw: string): DiskIndex | null {
  try {
    const index = JSON.parse(raw) as DiskIndex | null
    if (index && (index.activeId === null || typeof index.activeId === 'string') &&
        Array.isArray(index.order) && index.order.every((id) => typeof id === 'string')) {
      return {
        order: index.order, activeId: index.activeId,
        ...(Array.isArray(index.legacyDeleted) && index.legacyDeleted.every((id) => typeof id === 'string') ? { legacyDeleted: index.legacyDeleted } : {}),
        ...(Array.isArray(index.summaries) ? { summaries: index.summaries } : {})
      }
    }
  } catch {
    // Chat files can restore the list if the index is damaged.
  }
  return null
}

async function optional<T>(operation: Promise<T>): Promise<T | null> {
  try { return await operation } catch (error) { if (missing(error)) return null; throw error }
}

async function readThreadAsync(path: string, name: string): Promise<StoredThread> {
  return hydrateThreadAsync(parseThreadFile(await readFile(path, 'utf8'), name), dirname(path))
}

function summarize(thread: StoredThread, count = thread.messages.length): Thread {
  const { messages: _messages, queuedMessages, ...fields } = thread
  // Large process state is read with the body. Queue attachment references keep staging cleanup safe.
  const { suggestedInput: _input, taskSummary: _task, ...summary } = fields
  return {
    ...summary,
    messages: [],
    messageCount: count,
    ...(queuedMessages?.length ? {
      queuedMessages: queuedMessages.map((message) => ({
        ...message, text: '', quote: null, reviewNotes: undefined,
        attachments: message.attachments.map((attachment) => ({ ...attachment, thumb: null }))
      }))
    } : {})
  }
}

async function stageWrite(path: string, data: string): Promise<string> {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(data, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    JSON.parse(data)
    return temp
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function atomicWriteAsync(path: string, data: string): Promise<void> {
  const temp = await stageWrite(path, data)
  try { await rename(temp, path) } finally { await rm(temp, { force: true }).catch(() => {}) }
}

export class ChatStore {
  readonly vault: SessionVault
  private readonly dir: string
  private session = 0
  private revision = 0
  private migrationPending = false
  private legacyDeleted = new Set<string>()
  private selection: ChatIndex = { activeId: null, order: [] }
  private summaries = new Map<string, IndexedChat>()
  private searchIndex = new ChatSearchIndex()
  private pending: Promise<unknown> = Promise.resolve()

  constructor(
    userData: string,
    private readonly hasActiveTurn?: (threadId: string) => boolean,
    private readonly log: ChatStoreLog = () => {}
  ) {
    this.dir = join(userData, 'chats')
    this.vault = new SessionVault(userData, (id) => this.loadThread(id, true), hasActiveTurn)
  }

  private reportFailure(event: string, error: unknown, threadId?: string): Extract<ChatSaveResult, { ok: false }> {
    const failure = chatSaveFailure(error, threadId)
    console.error(`[chatStore] ${event}`, failure.code, failure.threadId ?? '-', failure.message)
    try {
      this.log(event, { code: failure.code, threadId: failure.threadId ?? null, message: (error as ChatFault | null)?.message ?? String(error) })
    } catch { /* Logging must never turn a save failure into a crash. */ }
    return failure
  }

  private runSerial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.pending.then(job)
    this.pending = run.catch(() => {})
    return run
  }

  private async readIndex(): Promise<DiskIndex | null> {
    try {
      const raw = await optional(readFile(join(this.dir, INDEX), 'utf8'))
      if (raw === null) return null
      const index = parseIndex(raw)
      if (!index) console.warn('[chatStore] ignoring a damaged chat index')
      return index
    } catch {
      console.warn('[chatStore] ignoring an unreadable chat index')
      return null
    }
  }

  private async readChats(full: boolean, repair = true): Promise<{ state: ChatState; index: DiskIndex | null }> {
    const index = await this.readIndex()
    const cached = new Map(index?.summaries?.filter((entry) => entry && typeof entry.file === 'string')
      .map((entry) => [entry.file, entry]))
    const entries = await optional(readdir(this.dir, { withFileTypes: true })) ?? []
    const threads = new Map<string, Thread>()
    const summaries = new Map<string, IndexedChat>()
    await Promise.all(entries.filter((entry) => entry.isFile() && chatFile(entry.name)).map(({ name }) =>
      chatIo(async () => {
        const path = join(this.dir, name)
        try {
          const info = await lstat(path)
          if (!info.isFile()) return
          const old = cached.get(name)
          if (!full && old && old.mtime === info.mtimeMs && old.bytes === info.size &&
              typeof old.summary?.id === 'string' && threadFile(old.summary.id) === name &&
              typeof old.summary.messageCount === 'number' && old.summary.messages?.length === 0) {
            threads.set(old.summary.id, old.summary)
            summaries.set(old.summary.id, old)
            this.searchIndex.updateMetadata(old.summary, name, info.mtimeMs, info.size)
            return
          }
          let metadata = null
          let thread: StoredThread | null
          let fingerprint: NonNullable<ReturnType<typeof lstatSync>> = info
          try {
            metadata = full ? null : await chatMetadata(createReadStream(path, { encoding: 'utf8' }) as AsyncIterable<string>)
            thread = metadata ? parseThreadFile(metadata.json, name) : await readThreadAsync(path, name)
          } catch (error) {
            if (!repair || (error as ChatFault).code) throw error
            thread = this.recoverDamagedThread(path, name, info)
            if (!thread) throw error
            fingerprint = lstatSync(path)!
          }
          if (!thread) return
          if (thread.preview) return
          const summary = summarize(thread, metadata?.messageCount)
          summaries.set(thread.id, { file: name, bytes: fingerprint.size, mtime: fingerprint.mtimeMs, summary })
          threads.set(thread.id, full ? thread : summary)
          if (full || !metadata) {
            this.searchIndex.indexThread(thread, name, fingerprint.mtimeMs, fingerprint.size)
          } else {
            this.searchIndex.updateMetadata(summary, name, fingerprint.mtimeMs, fingerprint.size)
          }
        } catch {
          console.warn('[chatStore] skipping unreadable chat file', name)
        }
      })))
    const ordered: Thread[] = []
    for (const id of index?.order ?? []) {
      const thread = threads.get(id)
      if (thread) ordered.push(thread)
      threads.delete(id)
    }
    const all = [...threads.values()].sort((a, b) => b.createdAt - a.createdAt).concat(ordered)
    const activeId = index?.activeId
    const selected = activeId != null && all.some((t) => t.id === activeId) ? activeId : (all[0]?.id ?? null)
    this.summaries = summaries
    return { state: { threads: all, activeId: selected }, index }
  }

  /** Full read for offline verification and compatibility tests. */
  async load(): Promise<ChatState> {
    return this.runSerial(async () => (await this.readChats(true)).state)
  }

  listSummaries(): Promise<ChatState> {
    return this.runSerial(() => this.readSummaries())
  }

  private async readSummaries(): Promise<ChatState> {
    const { state, index } = await this.readChats(false)
    if (this.summaries.size && (index?.summaries?.length !== this.summaries.size ||
        index.summaries.some((entry) => this.summaries.get(entry?.summary?.id) !== entry))) {
      const selection: ChatIndex = index
        ? { activeId: index.activeId, order: index.order }
        : { activeId: state.activeId, order: state.threads.map((thread) => thread.id) }
      await atomicWriteAsync(join(this.dir, INDEX), this.serializeIndex(selection)).catch(() => {})
    }
    return state
  }

  open(legacy: string | null, aliasOnly: boolean, full = false): Promise<OpenChats> {
    return this.runSerial(async () => {
      const backup = join(this.dir, BACKUP)
      let hasBackup = false
      let migrationComplete = false
      try {
        hasBackup = (await optional(lstat(backup)))?.isFile() ?? false
        if (legacy !== null && (!aliasOnly || !hasBackup)) {
          migrationComplete = await this.migrate(legacy)
          hasBackup ||= migrationComplete
        }
      } catch (error) {
        console.warn('[chatStore] could not complete legacy migration', (error as ChatFault).code ?? (error as ChatFault).name)
      }

      const { state: loaded, index } = await this.readChats(full, legacy === null || migrationComplete)
      this.legacyDeleted = new Set(index?.legacyDeleted)
      this.migrationPending = legacy !== null && !migrationComplete && !(aliasOnly && hasBackup)
      this.selection = { order: loaded.threads.map((thread) => thread.id), activeId: loaded.activeId }
      this.revision = 0
      if (this.summaries.size && (index?.summaries?.length !== this.summaries.size ||
          index.summaries.some((entry) => this.summaries.get(entry?.summary?.id) !== entry))) {
        await atomicWriteAsync(join(this.dir, INDEX), this.serializeIndex(this.selection)).catch(() => {})
      }
      if (loaded.activeId && (!full || this.hasActiveTurn)) {
        const active = await this.readThreadBody(loaded.activeId, full, true)
        if (active) loaded.threads = loaded.threads.map((thread) => thread.id === active.id ? active : thread)
      }
      return { ...loaded, hasBackup, migrationComplete, session: ++this.session }
    })
  }

  /** In-memory summaries (no disk scan), as last saved by the renderer. */
  getSummariesSnapshot(): Thread[] {
    return [...this.summaries.values()].map((entry) => entry.summary)
  }

  /** Read-only diagnosis path. Recovery, migration and blob hydration belong to normal chat reads. */
  async readContextSource(id: string): Promise<StoredThread | null> {
    const name = threadFile(id)
    const path = join(this.dir, name)
    return chatIo(async () => {
      if (!(await optional(lstat(path)))?.isFile()) return null
      const raw = await optional(readFile(path, 'utf8'))
      return raw === null ? null : parseThreadFile(raw, name)
    })
  }

  async payloadSizes(threadId: string, source?: StoredThread): Promise<ContextPayloadSize[]> {
    const thread = source ?? await this.readContextSource(threadId)
    const sizes: ContextPayloadSize[] = []
    for (const message of thread?.messages ?? []) {
      if (message.role !== 'assistant') continue
      message.activity.forEach((entry, index) => {
        sizes.push({ messageId: message.id, turnId: message.turnId, index, kind: 'activity',
          tool: entry.detail?.tool ?? entry.type,
          bytes: entry.blobRef?.bytes ?? (entry.detail ? Buffer.byteLength(JSON.stringify(entry.detail)) : 0) })
      })
      message.others?.forEach((entry, index) => {
        sizes.push({ messageId: message.id, turnId: message.turnId, index, kind: 'other', tool: entry.kind,
          bytes: entry.blobRef?.bytes ?? Math.max(Buffer.byteLength(entry.payload ?? ''), entry.payloadLength ?? 0) })
      })
    }
    return sizes
  }

  loadThread(id: string, full = false): Promise<StoredThread | null> {
    return this.runSerial(() => this.readThreadBody(id, full, true))
  }

  private needsRecovery(id: string, thread: StoredThread): boolean {
    return !!this.hasActiveTurn && !this.hasActiveTurn(id) && healInterruptedThread(thread) !== thread
  }

  private readThreadBody(id: string, full: boolean, heal = false): Promise<StoredThread | null> {
    return chatIo(async () => {
      const name = threadFile(id)
      const path = join(this.dir, name)
      for (;;) {
        const info = await optional(lstat(path))
        if (!info?.isFile()) return null
        const raw = await optional(readFile(path, 'utf8'))
        if (raw === null) return null
        let disk: StoredThread
        try {
          disk = parseThreadFile(raw, name)
        } catch {
          if (!this.sameFile(path, info)) continue
          const recovered = this.recoverDamagedThread(path, name, info)
          if (!recovered) return null
          continue
        }
        const needsHeal = heal && this.needsRecovery(id, disk)
        const migrate = heal && info.size > 2 * 1024 * 1024 && hasExternalizablePayload(disk)
        const thread = await hydrateThreadAsync(disk, this.dir, !full && !needsHeal && !migrate)
        let fingerprint: NonNullable<ReturnType<typeof lstatSync>> = info
        const healed = needsHeal ? healInterruptedThread(thread) : thread
        if (needsHeal || migrate) {
          try {
            // A synchronous renderer flush can publish during the async read. Re-read the
            // replacement before committing a repair and keep the check and rename synchronous.
            if (!this.sameFile(path, info)) continue
            if (migrate) this.vault.snapshotThread(thread, 'pre-recovery')
            const data = serializeThreadForDisk(healed, this.dir)
            atomicWrite(path, data)
            this.pruneBlobs(data)
            fingerprint = lstatSync(path)!
            this.summaries.set(id, { file: name, bytes: fingerprint.size, mtime: fingerprint.mtimeMs, summary: summarize(healed) })
            atomicWrite(join(this.dir, INDEX), this.serializeIndex(this.selection))
          } catch (error) {
            if (missing(error) && !fileExists(path)) return null
            console.warn('[chatStore] could not persist interruption recovery', (error as ChatFault).code ?? (error as ChatFault).name)
            if (fingerprint === info) return full ? healed : projectThread(healed)
          }
        }
        if (!this.sameFile(path, fingerprint)) continue
        this.searchIndex.indexThread(healed, name, fingerprint.mtimeMs, fingerprint.size)
        return full ? healed : projectThread(healed)
      }
    })
  }

  private sameFile(path: string, previous: NonNullable<ReturnType<typeof lstatSync>>): boolean {
    const current = lstatSync(path, { throwIfNoEntry: false })
    return !!current && current.ino === previous.ino && current.mtimeMs === previous.mtimeMs && current.size === previous.size
  }

  private recoverDamagedThread(path: string, name: string, info: NonNullable<ReturnType<typeof lstatSync>>): StoredThread | null {
    if (!this.sameFile(path, info)) return null
    const result = this.vault.quarantine(name)
    if (!result) return null
    atomicWrite(path, serializeThreadForDisk(result.thread, this.dir))
    this.vault.recordRestore(result.thread.id, result.snapshotId)
    return result.thread
  }

  private pruneBlobs(data: string): void {
    pruneThreadBlobs(JSON.parse(data) as StoredThread, this.dir)
  }

  private prunePublishedBlobs(path: string): void {
    try { this.pruneBlobs(readFileSync(path, 'utf8')) } catch { /* Cleanup is best effort. */ }
  }

  async detail(threadId: string, messageId: string, index: number, type: 'activity' | 'other') {
    const thread = await this.loadThread(threadId, true)
    const message = thread?.messages.find((item) => item.id === messageId)
    if (message?.role !== 'assistant') return null
    return type === 'activity' ? message.activity[index]?.detail ?? null : message.others?.[index]?.payload ?? null
  }

  async matchesLegacyBackup(digest: string): Promise<boolean> {
    const path = join(this.dir, BACKUP)
    try {
      if (!(await lstat(path)).isFile()) return false
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      return hash.digest('hex') === digest
    } catch {
      return false
    }
  }

  queuedAttachmentPaths(): Set<string> {
    return new Set([...this.summaries.values()].flatMap(({ summary }) =>
      summary.queuedMessages?.flatMap((message) => message.attachments.flatMap(({ path }) => path ? [path] : [])) ?? []
    ))
  }

  async search(query: string, isCurrent: () => boolean): Promise<string[]> {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
    if (!terms.length) return []
    const hits: string[] = []
    for (const { bytes, mtime, summary } of this.summaries.values()) {
      if (!isCurrent()) break
      const title = summary.title.toLowerCase()
      const missing = terms.filter((term) => !title.includes(term))
      if (missing.length === 0) {
        hits.push(summary.id)
        continue
      }
      let indexed = this.searchIndex.getEntry(summary.id)
      if (!indexed || indexed.mtimeMs !== mtime || indexed.bytes !== bytes) {
        const thread = await this.loadThread(summary.id, true).catch(() => null)
        if (!isCurrent()) break
        if (!thread) continue
        indexed = this.searchIndex.getEntry(summary.id)
      }
      if (!indexed) continue
      if (missing.every((term) => indexed.messages.some((msg) => msg.lowerText.includes(term)))) hits.push(summary.id)
    }
    return hits
  }

  async searchMessages(request: ChatSearchRequest | string, isCurrent: () => boolean = () => true): Promise<ChatSearchHit[]> {
    await this.searchIndex.syncWithDisk(this.dir, this.summaries)
    if (!isCurrent()) return []
    return this.searchIndex.search(request, isCurrent)
  }

  private valid(session: unknown, revision: unknown): revision is number {
    return session === this.session && !!session && typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0
  }

  /** Close/reload can supersede a staged asynchronous save. No async rename is left in flight. */
  flush(session: unknown, revision: unknown, changes: unknown): boolean {
    return this.flushDetailed(session, revision, changes).ok
  }

  flushDetailed(session: unknown, revision: unknown, changes: unknown): ChatSaveResult {
    const rejected = this.rejectRequest(session, revision, changes)
    if (rejected) return this.reportFailure('chat flush rejected', rejected)
    if ((revision as number) <= this.revision) return { ok: true }
    const request = changes as ChatChanges
    let threadId: string | undefined
    try {
      mkdirSync(this.dir, { recursive: true })
      const flushedThreads: { thread: StoredThread; file: string }[] = []
      for (const thread of request.upserts) {
        if (!thread.preview) {
          threadId = thread.id
          const name = threadFile(thread.id)
          const stored = storedThread(thread)
          atomicWrite(join(this.dir, name), serializeThreadForDisk(stored, this.dir))
          flushedThreads.push({ thread: stored, file: name })
        }
      }
      for (const patch of request.patches ?? []) {
        threadId = patch.fields.id
        const name = threadFile(patch.fields.id)
        const path = join(this.dir, name)
        const prior = fileExists(path) ? readThread(path, name) : null
        if (!prior) throw new ChatSaveError('E_PATCH_BASE_MISSING', 'cannot apply a chat patch without its original file', patch.fields.id)
        const merged = mergePatch(prior, patch)
        atomicWrite(path, serializeThreadForDisk(merged, this.dir))
        flushedThreads.push({ thread: merged, file: name })
      }
      threadId = undefined
      if (this.migrationPending && request.deletes.length) {
        const deleted = new Set([...this.legacyDeleted, ...request.deletes])
        atomicWrite(join(this.dir, INDEX), this.serializeIndex(request.index ?? this.selection, this.summaries, deleted))
      }
      const summaries: IndexedChat[] = flushedThreads.map(({ thread, file }) => {
        try {
          const st = lstatSync(join(this.dir, file))
          return { file, bytes: st.size, mtime: st.mtimeMs, summary: summarize(thread) }
        } catch {
          return { file, bytes: 0, mtime: Date.now(), summary: summarize(thread) }
        }
      })
      const indexedThreads = flushedThreads.map((item, idx) => ({
        ...item,
        bytes: summaries[idx].bytes,
        mtime: summaries[idx].mtime
      }))
      this.publish([], request, summaries, indexedThreads)
      atomicWrite(join(this.dir, INDEX), this.serializeIndex(this.selection))
      // Changed files will be re-indexed on the next open via the file fingerprint.
      this.revision = revision as number
      // A synchronous quit flush can overtake a staged save. Wait for that save to
      // publish or withdraw before using the final on-disk references for cleanup.
      if (flushedThreads.length) void this.runSerial(async () => {
        for (const { file } of flushedThreads) this.prunePublishedBlobs(join(this.dir, file))
      })
      return { ok: true }
    } catch (error) {
      return this.reportFailure('chat flush failed', error, threadId)
    }
  }

  save(session: unknown, revision: unknown, changes: unknown): Promise<boolean> {
    return this.saveDetailed(session, revision, changes).then((result) => result.ok)
  }

  /** Debounced renderer save. Never rejects: failures come back as a short coded summary. */
  saveDetailed(session: unknown, revision: unknown, changes: unknown): Promise<ChatSaveResult> {
    return this.writeBatch(session, revision, changes, () => true).then((result) =>
      result.ok ? result : this.reportFailure('chat save rejected', result), (error) =>
      this.reportFailure('chat save failed', error))
  }

  saveImportBatch(session: unknown, revision: unknown, changes: unknown, isCurrent: () => boolean): Promise<boolean> {
    return this.writeBatch(session, revision, changes, isCurrent).then((result) => result.ok, (error) => {
      this.reportFailure('chat import batch failed', error)
      throw error
    })
  }

  /** Why a request cannot be applied at all, or null. A stale session means another window reopened the store. */
  private rejectRequest(session: unknown, revision: unknown, changes: unknown): ChatSaveError | null {
    if (session !== this.session || !session) {
      return new ChatSaveError('E_STALE_SESSION', `save for session ${String(session)} but the store is on session ${this.session}`)
    }
    if (!this.valid(session, revision)) return new ChatSaveError('E_BAD_REVISION', `invalid revision ${String(revision)}`)
    if (!isChatChanges(changes)) return new ChatSaveError('E_INVALID_CHANGES', 'malformed chat changes')
    return null
  }

  private writeBatch(session: unknown, revision: unknown, changes: unknown, isCurrent: () => boolean): Promise<ChatSaveResult> {
    return this.runSerial(async (): Promise<ChatSaveResult> => {
      const rejected = this.rejectRequest(session, revision, changes)
      if (rejected) return chatSaveFailure(rejected)
      const superseded = (): ChatSaveResult => chatSaveFailure(new ChatSaveError('E_SUPERSEDED', 'a newer store session or import replaced this save'))
      if (!isCurrent()) return superseded()
      if ((revision as number) <= this.revision) return { ok: true }
      const request = changes as ChatChanges
      const staged: { temp: string; target: string }[] = []
      const summaries: IndexedChat[] = []
      const stagedThreads: StagedThread[] = []
      const stage = async (thread: StoredThread) => {
        if (thread.preview) return
        const file = threadFile(thread.id)
        const target = join(this.dir, file)
        try {
          const data = await serializeThreadForDiskAsync(thread, this.dir)
          const temp = await stageWrite(target, data)
          staged.push({ temp, target })
          const { size, mtimeMs } = await lstat(temp)
          summaries.push({ file, bytes: size, mtime: mtimeMs, summary: summarize(thread) })
          stagedThreads.push({ thread, file, bytes: size, mtime: mtimeMs })
        } catch (error) {
          throw withThread(error, thread.id)
        }
      }
      try {
        await mkdir(this.dir, { recursive: true })
        for (const thread of request.upserts) await stage(storedThread(thread))
        for (const patch of request.patches ?? []) {
          const prior = await this.readThreadBody(patch.fields.id, true).catch((error) => { throw withThread(error, patch.fields.id) })
          if ((revision as number) <= this.revision) return { ok: true }
          if (!prior) throw new ChatSaveError('E_PATCH_BASE_MISSING', 'cannot apply a chat patch without its original file', patch.fields.id)
          let merged: StoredThread
          try { merged = mergePatch(prior, patch) } catch (error) { throw withThread(error, patch.fields.id) }
          await stage(merged)
        }
        if (!this.valid(session, revision) || !isCurrent()) return superseded()
        if ((revision as number) <= this.revision) return { ok: true }
        const selection = request.index ?? this.selection
        const indexed = new Map(this.summaries)
        summaries.forEach((entry) => indexed.set(entry.summary.id, entry))
        request.deletes.forEach((id) => indexed.delete(id))
        const deleted = this.migrationPending ? new Set([...this.legacyDeleted, ...request.deletes]) : this.legacyDeleted
        const indexPath = join(this.dir, INDEX)
        const indexTemp = await stageWrite(indexPath, this.serializeIndex(selection, indexed, deleted))
        try {
          if (!this.valid(session, revision) || !isCurrent()) return superseded()
          if ((revision as number) <= this.revision) return { ok: true }
          // Publish only after the last async step. Close/reload can never interleave a newer flush with these renames.
          if (this.migrationPending && request.deletes.length) renameSync(indexTemp, indexPath)
          this.publish(staged, request, summaries, stagedThreads)
          if (!(this.migrationPending && request.deletes.length)) renameSync(indexTemp, indexPath)
          this.revision = revision as number
          return { ok: true }
        } finally {
          await rm(indexTemp, { force: true }).catch(() => {})
        }
      } finally {
        await Promise.allSettled(staged.map(({ temp }) => rm(temp, { force: true })))
      }
    })
  }

  private publish(
    staged: { temp: string; target: string }[],
    changes: ChatChanges,
    summaries: IndexedChat[],
    stagedThreads: StagedThread[] = []
  ): void {
    if (this.migrationPending) for (const id of changes.deletes) this.legacyDeleted.add(id)
    for (const { temp, target } of staged) renameSync(temp, target)
    for (const id of changes.deletes) {
      rmSync(join(this.dir, threadFile(id)), { force: true })
      this.vault.archiveDeletedThread(id)
      this.summaries.delete(id)
      this.searchIndex.removeThread(id)
    }
    for (const entry of summaries) this.summaries.set(entry.summary.id, entry)
    for (const item of stagedThreads) this.searchIndex.indexThread(item.thread, item.file, item.mtime, item.bytes)
    if (changes.index) this.selection = changes.index
    // A rebase may have published a different file. Prune only from its final references.
    for (const { target } of staged) this.prunePublishedBlobs(target)
  }

  private serializeIndex(selection: ChatIndex, summaries = this.summaries, deleted = this.legacyDeleted): string {
    return JSON.stringify({ ...selection, summaries: [...summaries.values()], ...(deleted.size ? { legacyDeleted: [...deleted] } : {}) })
  }

  private async migrate(raw: string): Promise<boolean> {
    const legacy = JSON.parse(raw) as Partial<ChatState> | null
    if (!Array.isArray(legacy?.threads)) throw new Error('Invalid legacy chats')
    const indexPath = join(this.dir, INDEX)
    const priorIndex = await this.readIndex()
    const prior = (await this.readChats(false, false)).state
    const deleted = new Set(priorIndex?.legacyDeleted)
    await mkdir(this.dir, { recursive: true })

    let complete = true
    const legacyIds: string[] = []
    for (const [position, value] of legacy.threads.entries()) {
      try {
        if (hasChatFields(value) && deleted.has(value.id)) continue
        const thread = parseThread(value)
        if (thread.preview) continue
        const name = threadFile(thread.id)
        const path = join(this.dir, name)
        const info = await optional(lstat(path))
        if (info) {
          if (!info.isFile()) throw new Error('Expected a regular file')
          await readThreadAsync(path, name)
        } else {
          const data = await serializeThreadForDiskAsync(thread, this.dir)
          await atomicWriteAsync(path, data)
          if (await readFile(path, 'utf8') !== data) throw new Error('Chat read-back failed')
        }
        legacyIds.push(thread.id)
      } catch (error) {
        complete = false
        console.warn('[chatStore] skipping legacy chat', position + 1, (error as ChatFault).code ?? (error as ChatFault).name)
      }
    }

    const priorIds = prior.threads.map((t) => t.id)
    const available = new Set([...legacyIds, ...priorIds])
    const order = [...new Set([...(priorIndex?.order ?? []).filter((id) => available.has(id)), ...legacyIds, ...priorIds])]
    const activeId = [priorIndex?.activeId, legacy.activeId].find((id) => typeof id === 'string' && available.has(id))
    if (order.length || complete) {
      const data = this.serializeIndex({ activeId: activeId ?? order[0] ?? null, order }, this.summaries, deleted)
      await atomicWriteAsync(indexPath, data)
      if (await readFile(indexPath, 'utf8') !== data) throw new Error('Chat index read-back failed')
    }
    if (!complete) return false
    const backup = join(this.dir, BACKUP)
    if (!(await optional(lstat(backup)))) await atomicWriteAsync(backup, raw)
    return true
  }
}
