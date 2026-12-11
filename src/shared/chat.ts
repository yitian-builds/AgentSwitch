import type { RelayRef } from './relay'
import type { ExecutionVerification } from './sentinel'
import type { AutoRouteMeta } from './modelRouter'
import type { VaultBlobRef } from './vault'
import type { ActivityDetail, ActivityType, AutoApprove, DispatchAccess, DispatchBatchMergeReport, DispatchMode, PermissionEvent, PermissionResolution, ProfileId, ProfileKind, ThreadWorktree, Usage } from './types'
export type { ThreadWorktree } from './types'
import type { ReplyMarks } from './markers'
import type { ReviewNote } from './reviewNotes'
import type { PullRequest } from './types'


export const CHAT_CLOSE_EVENT = 'agentswitch:close-chats'
export type ChatCloseDecision = 'saved' | 'cancelled' | 'discarded'

export type PendingPermission = PermissionEvent & { resolved?: PermissionResolution; expired?: true }

export type AttachmentSource = 'chat-attachment' | 'workspace-file'
export type BundleSkipReason = 'too-large' | 'missing' | 'unreadable' | 'filtered'

export interface OutputFileRef {
  path: string
  name: string
  source: AttachmentSource
  /** Original path used by Markdown before the file was relocated during import. */
  sourcePath?: string
  relativePath?: string
  mimeType?: string
  size?: number
  bundlePath?: string
  fallbackPath?: string
  skippedReason?: BundleSkipReason
  /** Referenced in Markdown only, so it does not need a separate output card. */
  inlineOnly?: boolean
}

export interface Attachment {
  id: string
  name: string
  /** Absolute path on disk (dropped files, or staged copies of pasted images). */
  path: string | null
  size: number
  isImage: boolean
  isDirectory?: boolean
  /** Small JPEG data URL for images (≈160px). */
  thumb: string | null
  source?: AttachmentSource
  relativePath?: string
  refLabel?: string
  mimeType?: string
  bundlePath?: string
  fallbackPath?: string
  skippedReason?: BundleSkipReason
}

/** Who speaks: account + sub-model (null = account/CLI default). */
export interface AgentRef {
  profileId: ProfileId
  name: string
  kind: ProfileKind
  model: string | null
}

export interface MessageQuote {
  messageId: string
  role: 'user' | 'assistant'
  /** Display name of the quoted author (e.g. user label or model account name). */
  author: string
  /** Cleaned snippet shown in composer preview, sent bubble and prompt context. */
  excerpt: string
}

export interface MessageInput {
  planFirst?: boolean
  text: string
  attachments: Attachment[]
  driver: AgentRef
  mentions: AgentRef[]
  participants: ProfileId[]
  projectDir: string | null
  quote?: MessageQuote | null
  /** Diff line comments attached in the composer. */
  reviewNotes?: ReviewNote[]
}

export interface QueuedMessage extends MessageInput {
  id: string
}

export interface UserMessage {
  relay?: RelayRef
  role: 'user'
  recovered?: { source: 'vault'; engineSessionId: string }
  id: string
  turnId: string
  text: string
  attachments: Attachment[]
  /** Driver account chosen in the composer. */
  driver: AgentRef
  /** @-mentioned accounts, in order of appearance. */
  mentions: AgentRef[]
  createdAt: number
  /** 'handoff': the request that made the driver write a handoff document. */
  kind?: 'handoff'
  /** Small system line under the bubble (e.g. handoff synced). */
  note?: string
  /** Optional quoted earlier message attached when sending. */
  quote?: MessageQuote | null
  /** Diff line comments sent with this message. */
  reviewNotes?: ReviewNote[]
}

export interface Activity {
  blobRef?: VaultBlobRef
  id?: string
  type: ActivityType
  target: string
  /** Startup healing rewrites a leftover 'running' to 'error' (the tool never finished). */
  status?: 'running' | 'done' | 'error'
  detail?: ActivityDetail
  detailDeferred?: true
  /** When it started running (live progress line). */
  startedAt?: number
}

export interface Thinking {
  text: string
  /** Latest token estimate (claude live estimate, agy/codex totals). */
  tokens: number | null
  startedAt: number
  /** Set when the answer (text or a tool call) starts. */
  endedAt: number | null
  /** false: only a token total was reported afterwards, so the duration is unknown. */
  timed?: boolean
}

/**
 * 'interrupted': the app exited (quit, crash, force-kill) while this step was queued or streaming.
 * Set by startup healing in the main process (or by the renderer when it reattaches and the turn is gone).
 * Not busy: the composer stays unlocked. Content, thinking, activity, outputs and dispatchedBy are kept.
 */
export type AssistantMessageStatus = 'queued' | 'streaming' | 'done' | 'stopped' | 'error' | 'interrupted'

export interface AssistantMessage {
  relay?: RelayRef
  verification?: ExecutionVerification
  role: 'assistant'
  recovered?: { source: 'vault'; engineSessionId: string }
  id: string
  turnId: string
  agent: AgentRef
  /** Model the CLI reported it actually used. */
  actualModel: string | null
  /** Set when Auto sub-model routing selected the model for this step. */
  autoRouted?: AutoRouteMeta
  /** Set when this reply was dispatched by the driver rather than asked directly. */
  dispatchedBy: AgentRef | null
  status: AssistantMessageStatus
  /** Live only: tool-call arguments still being generated (e.g. a whole file for Write). */
  phase?: { tool: string; bytes: number; since: number } | null
  /** Live only: what the latest event was (drives the progress line at the bottom). */
  tail?: 'text' | 'tool' | 'thinking'
  /** Markdown. */
  content: string
  activity: Activity[]
  permissions?: PendingPermission[]
  thinking: Thinking | null
  usage: Usage | null
  /** Structured CLI events no adapter rule handles (kept visible, never dropped). */
  others: { kind: string; payload: string; payloadLength?: number; blobRef?: VaultBlobRef }[]
  /** Absolute paths of files this step produced. */
  outputs: string[]
  outputFiles?: OutputFileRef[]
  error: string | null
  /** Non-fatal warnings (e.g. auto-denied tool calls). */
  notices: string[]
  review: boolean
  retry: number
  verdict: { status: 'PASS' | 'REJECT'; reason: string } | null
  startedAt: number | null
  endedAt: number | null
  /** Parallel/serial dispatch batch metadata when this step was scheduled in a batch. */
  batchId?: string | null
  batchMode?: DispatchMode | null
  access?: DispatchAccess | null
  files?: string[]
  worktreeIsolated?: boolean
  /** Merge & conflict report attached to steps of a parallel batch once wave merge completes. */
  batchMerge?: DispatchBatchMergeReport | null
}

export interface SystemMessage {
  role: 'system'
  id: string
  turnId: string
  kind: 'compact' | 'pull-request' | 'pr-checks'
  pullRequest?: PullRequest
  ci?: { number: number; failures: { name: string; link: string }[] }
  /** Accounts whose native CLI sessions were unbound by this compaction (omitted = all). */
  profileIds?: ProfileId[]
  createdAt: number
}

export type Message = UserMessage | AssistantMessage | SystemMessage

export interface Thread {
  id: string
  title: string
  projectDir: string | null
  sourceProjectDir?: string | null
  sourceProjectName?: string | null
  /** Folder runs actually use (projectDir, or AgentSwitch's private workspace). */
  workdir: string | null
  /** Accounts allowed to take part in this thread. */
  participants: ProfileId[]
  driver: { profileId: ProfileId | null; model: string | null }
  messages: Message[]
  queuedMessages?: QueuedMessage[]
  queueHold?: 'manual' | 'external'
  /** Keeps a portable import separate from any native sessions previously bound to this ID. */
  sessionScope?: string
  /** Optional permission mode applied to each account in this chat on the next turn. */
  autoApprove?: AutoApprove
  /** Set when the chat runs in its own worktree; the main process re-checks it before use. */
  worktree?: ThreadWorktree
  pullRequest?: PullRequest
  /** Chat not started yet whose first turn should create a worktree (from this base; null = current HEAD). */
  worktreeRequest?: { baseRef: string | null }
  /** History copied when starting a fresh native session in a new chat. */
  carriedMessageCount?: number
  /** Running turn, if any. */
  activeTurn: string | null
  /** Turn whose "resume interrupted task" banner the user dismissed (or resumed); hides the banner for it. */
  interruptedDismissedTurnId?: string | null
  /** Review gave up after max retries; waiting for the user. */
  pause: { turnId: string; reason: string } | null
  createdAt: number
  updatedAt: number
  /** Imported from a local CLI session (read-only source; the same account resumes it). */
  imported?: { key: string; profileId: ProfileId; kind: ProfileKind; nativeId: string; importedAt: number; notice: string | null }
  /** Just viewing a CLI history entry: not listed or persisted; becomes a real thread on first send. */
  preview?: boolean
  /** Messages parsed from the CLI history (never persisted: re-read on demand). */
  history?: Message[]
  /** Renderer-only marker for a thread that still needs its messages loaded. */
  messageCount?: number
  historyState?: 'loading' | 'error'
  /** Handoff document waiting to be injected into the target account's first message. */
  handoff?: { to: ProfileId; path: string; from: string; relay?: RelayRef } | null
  /** Handoff generation failed for this target (offer the export fallback). */
  handoffFailed?: { to: ProfileId; error: string } | null
  /** Accounts the user chose to switch to without a handoff. */
  handoffSkip?: ProfileId[]
  /** Renamed by the user: the model's title marker no longer replaces it. */
  titleLocked?: boolean
  /** Turn whose title marker may replace the placeholder title (the first one). */
  titleTurn?: string | null
  /** Next input the model suggested at the end of its last reply (ghost text in the composer). */
  suggestedInput?: string | null
  /** Progress captured from the latest completed replies, with a timestamp in milliseconds. */
  taskSummary?: { text: string; updatedAt: number } | null
  /** User turn count when the user dismissed the long-context warning. */
  contextWarnDismissedAt?: number
  /**
   * The costly-context notice was handled for the reply `messageId` (whose context crossed the
   * threshold): dismissed at `userTurns`, or `compacted` (sessions unbound for a fresh handoff).
   */
  contextCostDismissed?: { messageId: string; userTurns: number; compacted?: boolean }
  /** Unread completion badge for turns that finished in the background (or while unfocused). */
  unread?: 'done' | 'error' | 'paused' | null
  /** Kept at the top of its project group in the sidebar. */
  pinned?: boolean
  /** Archived / finished chat: hidden from the active sidebar list until expanded or resumed. */
  archived?: boolean
  /** Timestamp (ms) when the thread was archived. */
  archivedAt?: number
}

export interface ChatState {
  threads: Thread[]
  activeId: string | null
}

export type StoredThread = Omit<Thread, 'history' | 'historyState' | 'messageCount'>

export interface ChatIndex {
  activeId: string | null
  order: string[]
}

export interface ChatThreadPatch {
  fields: Partial<Omit<StoredThread, 'messages'>> & { id: string }
  unset?: (keyof Omit<StoredThread, 'messages' | 'id'>)[]
  messages?: Message[]
  order?: string[]
}

export interface ChatChanges {
  upserts: StoredThread[]
  deletes: string[]
  patches?: ChatThreadPatch[]
  index?: ChatIndex
}

/**
 * Result of a chat save/flush. A failure carries a short, real error summary (errno code such as
 * ENOSPC/EACCES, or a store code such as E_PATCH_CONFLICT) so the UI does not have to guess.
 */
export type ChatSaveResult =
  | { ok: true }
  | { ok: false; code: string; message: string; threadId?: string }

export interface ChatBodyPage {
  bytes: Uint8Array
  cursor: string | null
}

export interface OpenChats extends ChatState {
  session: number
  hasBackup: boolean
  migrationComplete: boolean
}

export interface ChatSearchBestMatch {
  messageId: string
  role: 'user' | 'assistant'
  snippet: string
  matchStart: number
  matchEnd: number
  timestamp: number
}

export interface ChatSearchHit {
  chatId: string
  title: string
  titleMatch: boolean
  matchCount: number
  bestMatch?: ChatSearchBestMatch
}

export interface ChatSearchRequest {
  query: string
  limit?: number
  projectDir?: string | null
  projectId?: string | null
}

export function storedThread({ history: _history, historyState: _historyState, messageCount: _messageCount, ...thread }: Thread): StoredThread {
  return thread
}
