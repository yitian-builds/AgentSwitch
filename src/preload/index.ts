import type { ContextDiagnosis } from '@shared/contextDoctor'
import type { RelayDocument, RelayPatch, RelayReason, RelayRef, ThreadRelayResult } from '@shared/relay'
import type { RoutineExecutionReceipt, RoutineTaskSpec, SentinelProcessEntry, StallState } from '@shared/sentinel'
import type { ProjectContinuitySnapshot } from '@shared/continuity'
import type { VaultReconcileDiff, VaultRecoveryNotice, VaultRecoveryPlan, VaultSnapshotMeta, VaultThreadStats } from '@shared/vault'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import type { AppInstallRestriction, AppUpdateState } from '@shared/appUpdate'
import type { CheckpointChoice, CheckpointResult, RewindCheckResult, RewindExecuteResult, TurnCheckpoint } from '@shared/checkpoints'
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { ChatBodyPage, ChatChanges, ChatSaveResult, ChatSearchHit, ChatSearchRequest, OpenChats, StoredThread } from '@shared/chat'
import type { ReviewNotesState } from '@shared/reviewNotes'
import type { EditorActionResult, EditorFileChangedEvent, EditorListDirRequest, EditorListDirResult, EditorReadRequest, EditorReadResult, EditorSaveRequest, EditorSaveResult, EditorStatRequest, EditorStatResult, EditorWatchRequest, WorkspaceActiveTabCache, WorkspaceCacheSnapshot, WorkspaceFsChangedEvent, WorkspaceSearchRequest, WorkspaceSearchResult, WorkspaceTreeCache, WorkspaceUnsavedDraftCache, WorkspaceWatchRequest } from '@shared/editor'
import type { CommitImportRequest, CommitImportResult, ExportThreadsOptions, ImportPreviewResult, ThreadBundle, TransferExportResult, TransferImportResult, TransferProgressEvent } from '@shared/transfer'
import type { I18nState, LanguagePref, Locale } from '@shared/i18n'
import type { CapabilityAuthSaveResult, CapabilityAuthSaveSecretsInput, CapabilityCatalog, CapabilityDetail, CapabilityMcpTestResult, CapabilityMutation, CapabilityOAuthCancelPendingInput, CapabilityOAuthConfirmAllowlistInput, CapabilityOAuthOptions, CapabilityOAuthProgress, CapabilityOAuthResult, McpConfig, McpDraft, StoreCatalog } from '@shared/capabilities'
import type { AgentIndexInstallSpecPreview, AgentIndexL1InstallResult, AgentIndexSettings, AgentIndexSnapshot, StoreNavigateEvent, StoreOpenParams, StoreOpenWindowResult, StoreSendToChatPayload, StoreWorkspaceChangedEvent } from '@shared/agentIndex'
import {
  IPC,
  type PermissionAnswer,
  type PermissionAnswerResult,
  type CliInstallProgressState,
  type CliUpdatedEvent,
  type EngineAutoSyncState,
  type ProfileConnect,
  type AppInfo,
  type FileChanges,
  type FileSearchRequest,
  type FileSearchResponse,
  type GitCommit,
  type GitCommitDetail,
  type GitCommandLogEntry,
  type GitConflictFile,
  type GitFileBaselineResult,
  type GitGraphData,
  type GitGraphOptions,
  type GitMutation,
  type GitMutationResult,
  type GitOpenWindowRequest,
  type GitOpenWindowResult,
  type GitRemote,
  type GitRepoChangedEvent,
  type GitResult,
  type GitStatus,
  type GitStashEntry,
  type GitStashDetail,
  type GitTag,
  type GitWindowInitialTab,
  type GitWindowNavigateEvent,
  type DeleteThreadRequest,
  type ThemeMode,
  type MenuCommand,
  type McpList,
  type ExtOverview,
  type ExtTranslateProgressEvent,
  type ExtTranslateRequest,
  type ExtTranslateResult,
  type AttachmentText,
  type ExtFileText,
  type ExtDetail,
  type RuleTarget,
  type OnboardingState,
  type SkillList,
  type ThemeState,
  type DeleteThreadResult,
  type ChatEvent,
  type ActivityDetail,
  type PendingPermissionEntry,
  type ModelList,
  type RunRequest,
  type EnvPreview,
  type HistoryEntry,
  type UsageSnapshot,
  type PriceRate,
  type RequestLogPage,
  type RequestLogQuery,
  type AccountWindowLogRequest,
  type AccountWindowLogSummary,
  type HistoryStat,
  type HistoryThread,
  type KindConfig,
  type LoginSuccessEvent,
  type ProfileConfig,
  type ProfileId,
  type ProfileKind,
  type PtyBuffer,
  type PtyDataEvent,
  type PtyExitEvent,
  type PtyMode,
  type PtyUrlEvent,
  type SessionId,
  type SessionInfo,
  type Snapshot,
  type StartPtyRequest,
  type ChatFlushRequest,
  type ChatFlushAck,
  type RoutineLaunchRequest
} from '@shared/types'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const decompressChat = promisify(gunzip)
async function collectChatBody(first: ChatBodyPage): Promise<StoredThread> {
  const chunks = [Buffer.from(first.bytes)]
  let cursor = first.cursor
  while (cursor) {
    const page: ChatBodyPage = await ipcRenderer.invoke(IPC.chatLoadPage, cursor)
    chunks.push(Buffer.from(page.bytes))
    cursor = page.cursor
  }
  return JSON.parse((await decompressChat(Buffer.concat(chunks))).toString('utf8')) as StoredThread
}

const api = {
  state: {
    get: (): Promise<Snapshot> => ipcRenderer.invoke(IPC.stateGet),
    onChanged: (cb: (s: Snapshot) => void) => subscribe(IPC.stateChanged, cb)
  },
  profiles: {
    /** Returns the new account id. */
    add: (kind: ProfileKind, name?: string, connect?: ProfileConnect): Promise<ProfileId> =>
      ipcRenderer.invoke(IPC.profilesAdd, kind, name, connect),
    reasonixCanImport: (): Promise<boolean> => ipcRenderer.invoke(IPC.reasonixCanImport),
    /** Replaces an API-key account's key (stored encrypted in the main process). */
    setKey: (id: ProfileId, key: string): Promise<void> => ipcRenderer.invoke(IPC.profilesSetKey, id, key),
    update: (id: ProfileId, patch: Partial<ProfileConfig>): Promise<void> => ipcRenderer.invoke(IPC.profilesUpdate, id, patch),
    reset: (id: ProfileId): Promise<void> => ipcRenderer.invoke(IPC.profilesReset, id),
    /** Removes the account from AgentSwitch; files on disk are kept. */
    remove: (id: ProfileId): Promise<void> => ipcRenderer.invoke(IPC.profilesRemove, id),
    envPreview: (id: ProfileId, mode: PtyMode): Promise<EnvPreview> => ipcRenderer.invoke(IPC.profilesEnvPreview, id, mode),
    onLoginSuccess: (cb: (e: LoginSuccessEvent) => void) => subscribe(IPC.loginSuccess, cb)
  },
  cli: {
    update: (kind: ProfileKind, patch: Partial<KindConfig>): Promise<void> => ipcRenderer.invoke(IPC.kindsUpdate, kind, patch),
    reset: (kind: ProfileKind): Promise<void> => ipcRenderer.invoke(IPC.kindsReset, kind),
    version: (kind: ProfileKind, force = false): Promise<string | null> => ipcRenderer.invoke(IPC.cliVersion, kind, force),
    onUpdated: (cb: (e: CliUpdatedEvent) => void) => subscribe(IPC.cliUpdated, cb),
    /** update=true runs the CLI's update command instead of the installer. */
    install: (kind: ProfileKind, update = false): Promise<SessionId> => ipcRenderer.invoke(IPC.cliInstall, kind, update),
    cancelInstall: (kind: ProfileKind): Promise<boolean> => ipcRenderer.invoke(IPC.cliInstallCancel, kind),
    installState: (): Promise<Partial<Record<ProfileKind, CliInstallProgressState>>> => ipcRenderer.invoke(IPC.cliInstallState),
    onInstallProgress: (cb: (state: CliInstallProgressState) => void) => subscribe(IPC.cliInstallProgress, cb),
    autoSyncState: (): Promise<EngineAutoSyncState> => ipcRenderer.invoke(IPC.cliAutoSyncGetState),
    setAutoSyncEnabled: (enabled: boolean): Promise<EngineAutoSyncState> => ipcRenderer.invoke(IPC.cliAutoSyncSetEnabled, enabled),
    onAutoSyncChanged: (cb: (state: EngineAutoSyncState) => void) => subscribe(IPC.cliAutoSyncChanged, cb)
  },
  pty: {
    start: (req: StartPtyRequest): Promise<SessionId> => ipcRenderer.invoke(IPC.ptyStart, req),
    shell: (cwd: string | null, cols: number, rows: number): Promise<SessionId> => ipcRenderer.invoke(IPC.ptyShell, cwd, cols, rows),
    write: (id: SessionId, data: string): void => ipcRenderer.send(IPC.ptyWrite, id, data),
    resize: (id: SessionId, cols: number, rows: number): void => ipcRenderer.send(IPC.ptyResize, id, cols, rows),
    kill: (id: SessionId): Promise<void> => ipcRenderer.invoke(IPC.ptyKill, id),
    buffer: (id: SessionId): Promise<PtyBuffer> => ipcRenderer.invoke(IPC.ptyBuffer, id),
    sessions: (): Promise<SessionInfo[]> => ipcRenderer.invoke(IPC.ptySessions),
    forget: (id: SessionId): Promise<void> => ipcRenderer.invoke(IPC.ptyForget, id),
    onData: (cb: (e: PtyDataEvent) => void) => subscribe(IPC.ptyData, cb),
    onExit: (cb: (e: PtyExitEvent) => void) => subscribe(IPC.ptyExit, cb),
    onUrl: (cb: (e: PtyUrlEvent) => void) => subscribe(IPC.ptyUrl, cb)
  },
  models: {
    list: (id: ProfileId, refresh = false): Promise<ModelList> => ipcRenderer.invoke(IPC.modelsList, id, refresh),
    onChanged: (cb: (e: { profileId: ProfileId; list?: ModelList }) => void) => subscribe(IPC.modelsChanged, cb)
  },
  sentinel: {
    processes: (): Promise<{ entries: SentinelProcessEntry[]; stalls: StallState[]; alerts: boolean }> => ipcRenderer.invoke(IPC.sentinelProcesses),
    cleanOrphans: (pids: number[]): Promise<number> => ipcRenderer.invoke(IPC.sentinelCleanOrphans, pids),
    routines: (): Promise<RoutineTaskSpec[]> => ipcRenderer.invoke(IPC.sentinelRoutines),
    saveRoutine: (spec: RoutineTaskSpec): Promise<RoutineTaskSpec> => ipcRenderer.invoke(IPC.sentinelSaveRoutine, spec),
    deleteRoutine: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.sentinelDeleteRoutine, id),
    runRoutine: (id: string): Promise<RoutineExecutionReceipt> => ipcRenderer.invoke(IPC.sentinelRunRoutine, id),
    receipts: (id: string): Promise<RoutineExecutionReceipt[]> => ipcRenderer.invoke(IPC.sentinelReceipts, id),
    restartStep: (threadId: string, stepId: string): Promise<boolean> => ipcRenderer.invoke(IPC.sentinelRestartStep, threadId, stepId),
    setAlerts: (enabled: boolean): Promise<void> => ipcRenderer.invoke(IPC.sentinelSetAlerts, enabled),
    onChanged: (callback: () => void): (() => void) => subscribe(IPC.sentinelChanged, callback),
    onLaunchRoutine: (callback: (req: RoutineLaunchRequest) => void): (() => void) => subscribe(IPC.sentinelLaunchRoutine, callback),
    routineLaunched: (requestId: string, error: string | null): Promise<void> => ipcRenderer.invoke(IPC.sentinelRoutineLaunched, requestId, error)
  },
  continuity: {
    snapshot: (projectDir: string, force = false): Promise<ProjectContinuitySnapshot> =>
      ipcRenderer.invoke(IPC.projectContinuity, projectDir, force),
    reveal: (projectDir: string, path: string): Promise<void> => ipcRenderer.invoke(IPC.projectRevealArtifact, projectDir, path)
  },
  relay: {
    read: (cwd: string | null, packetPath: string): Promise<RelayDocument> =>
      ipcRenderer.invoke(IPC.relayRead, cwd, packetPath),
    update: (cwd: string | null, packetPath: string, patch: RelayPatch): Promise<RelayRef> =>
      ipcRenderer.invoke(IPC.relayUpdate, cwd, packetPath, patch),
    buildThread: (threadId: string, to: { profileId: string; model?: string | null }, reason: RelayReason, historyKey?: string): Promise<ThreadRelayResult> =>
      ipcRenderer.invoke(IPC.relayBuildThread, threadId, to, reason, historyKey)
  },
  vault: {
    stats: (id: string): Promise<VaultThreadStats> => ipcRenderer.invoke(IPC.vaultStats, id),
    snapshots: (id: string): Promise<VaultSnapshotMeta[]> => ipcRenderer.invoke(IPC.vaultSnapshots, id),
    snapshot: (id: string): Promise<VaultSnapshotMeta> => ipcRenderer.invoke(IPC.vaultSnapshot, id),
    prepareRestore: async (id: string, snapshotId: string): Promise<StoredThread> =>
      collectChatBody(await ipcRenderer.invoke(IPC.vaultPrepareRestore, id, snapshotId)),
    reconcile: (id: string): Promise<VaultReconcileDiff | null> => ipcRenderer.invoke(IPC.vaultReconcile, id),
    prepareRecovery: (id: string): Promise<VaultRecoveryPlan> => ipcRenderer.invoke(IPC.vaultPrepareRecovery, id),
    export: (ids: string[]): Promise<boolean> => ipcRenderer.invoke(IPC.vaultExport, ids),
    import: (): Promise<number | null> => ipcRenderer.invoke(IPC.vaultImport),
    notices: (): Promise<VaultRecoveryNotice[]> => ipcRenderer.invoke(IPC.vaultNotices)
  },
  chat: {
    open: async (legacy: string | null, aliasOnly = false): Promise<OpenChats> => {
      const { body, activePosition, ...opened }: OpenChats & { body: ChatBodyPage | null; activePosition: number } =
        await ipcRenderer.invoke(IPC.chatStoreOpen, legacy, aliasOnly)
      if (body) opened.threads.splice(activePosition, 0, await collectChatBody(body))
      return opened
    },
    loadThread: async (id: string, full = false): Promise<StoredThread | null> => {
      const body: ChatBodyPage | null = await ipcRenderer.invoke(IPC.chatLoadThread, id, full)
      return body ? collectChatBody(body) : null
    },
    diagnoseContext: (id: string): Promise<ContextDiagnosis | null> => ipcRenderer.invoke(IPC.chatDiagnoseContext, id),
    matchesLegacyBackup: (raw: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.chatVerifyLegacyBackup, createHash('sha256').update(raw).digest('hex')),
    activityDetail: (id: string, messageId: string, index: number): Promise<ActivityDetail | null> =>
      ipcRenderer.invoke(IPC.chatLoadActivityDetail, id, messageId, index, 'activity'),
    otherPayload: (id: string, messageId: string, index: number): Promise<string | null> =>
      ipcRenderer.invoke(IPC.chatLoadActivityDetail, id, messageId, index, 'other'),
    search: (query: string): Promise<string[]> => ipcRenderer.invoke(IPC.chatSearch, query),
    searchMessages: (req: ChatSearchRequest | string): Promise<ChatSearchHit[]> =>
      ipcRenderer.invoke(IPC.chatSearchMessages, typeof req === 'string' ? { query: req } : req),
    saveImportBatch: (session: number, revision: number, changes: ChatChanges): Promise<boolean> =>
      ipcRenderer.invoke(IPC.chatStoreSaveImportBatch, session, revision, changes),
    save: (session: number, revision: number, changes: ChatChanges): Promise<ChatSaveResult> =>
      ipcRenderer.invoke(IPC.chatStoreSave, session, revision, changes),
    flush: (session: number, revision: number, changes: ChatChanges): ChatSaveResult =>
      ipcRenderer.sendSync(IPC.chatStoreFlush, session, revision, changes),
    /** Main asks for an immediate flush before quitting; reply with ackFlush using the same requestId. */
    onFlushRequest: (cb: (req: ChatFlushRequest) => void): (() => void) => subscribe(IPC.chatFlushRequest, cb),
    ackFlush: (ack: ChatFlushAck): void => ipcRenderer.send(IPC.chatFlushAck, ack),
    send: (req: RunRequest): Promise<void> => ipcRenderer.invoke(IPC.chatSend, req),
    /** Local branches to start a worktree from; null when the folder is not a Git repo. */
    worktreeBranches: (projectDir: string): Promise<import('@shared/types').RepoBranches | null> =>
      ipcRenderer.invoke(IPC.worktreeBranches, projectDir),
    /** Changes in a chat's worktree; `{ lost }` when its folder is gone (pass the recorded branch); null when unavailable. */
    worktreeStatus: (threadId: string, projectDir: string, branch?: string):
      Promise<import('@shared/types').ThreadWorktreeStatus | import('@shared/types').ThreadWorktreeLost | null> =>
      ipcRenderer.invoke(IPC.worktreeStatus, threadId, projectDir, branch),
    pullRequestPreview: (threadId: string): Promise<import('@shared/types').PullRequestResult<import('@shared/types').PullRequestPreview>> =>
      ipcRenderer.invoke(IPC.pullRequestPreview, threadId),
    watchPrChecks: (id: string | null): Promise<void> => ipcRenderer.invoke(IPC.prChecksWatch, id),
    onPrChecks: (cb: (update: import('@shared/types').PullRequestChecksUpdate) => void) => subscribe(IPC.prChecksUpdate, cb),
    attachPrCheck: (id: string, head: string, index: number, name: string, link: string):
      Promise<import('@shared/types').PullRequestResult<import('@shared/reviewNotes').ReviewNote>> =>
      ipcRenderer.invoke(IPC.prCheckAttach, id, head, index, name, link),
    prReviews: (id: string): Promise<import('@shared/types').PullRequestResult<import('@shared/reviewNotes').PrReviews>> =>
      ipcRenderer.invoke(IPC.prReviews, id),
    pullRequestLogin: (threadId: string): Promise<import('@shared/types').PullRequestResult<SessionId>> =>
      ipcRenderer.invoke(IPC.pullRequestLogin, threadId),
    pullRequestAction: (threadId: string, token: string, action: import('@shared/types').PullRequestAction):
      Promise<import('@shared/types').PullRequestResult<import('@shared/types').PullRequestActionValue>> =>
      ipcRenderer.invoke(IPC.pullRequestAction, threadId, token, action),
    /** Rebuilds a lost worktree folder from the chat's branch. */
    worktreeRestore: (threadId: string, projectDir: string, recorded: { branch: string; baseRef: string; baseCommit: string }):
      Promise<{ worktree: import('@shared/types').ThreadWorktree; setup: import('@shared/types').WorktreeSetupResult | null }> =>
      ipcRenderer.invoke(IPC.worktreeRestore, threadId, projectDir, recorded),
    /** Renames the worktree branch from the chat title, once (after the first turn); returns the updated worktree. */
    worktreeNameBranch: (threadId: string, projectDir: string, title: string): Promise<import('@shared/types').ThreadWorktree> =>
      ipcRenderer.invoke(IPC.worktreeNameBranch, threadId, projectDir, title),
    /** The project's worktree setup command ('' when none). */
    worktreeSetupGet: (projectDir: string): Promise<string> => ipcRenderer.invoke(IPC.worktreeSetupGet, projectDir),
    reviewNotesGet: (threadId: string): Promise<ReviewNotesState> => ipcRenderer.invoke(IPC.reviewNotesGet, threadId),
    reviewNotesSet: (threadId: string, state: ReviewNotesState): Promise<ReviewNotesState> => ipcRenderer.invoke(IPC.reviewNotesSet, threadId, state),
    worktreeSetupSet: (projectDir: string, command: string): Promise<string> => ipcRenderer.invoke(IPC.worktreeSetupSet, projectDir, command),
    worktreeMerge: (threadId: string, projectDir: string, options: { mode: import('@shared/types').ThreadWorktreeMergeMode; message: string }):
      Promise<import('@shared/types').ThreadWorktreeMergeResult> => ipcRenderer.invoke(IPC.worktreeMerge, threadId, projectDir, options),
    worktreeAbortMerge: (threadId: string, projectDir: string): Promise<void> => ipcRenderer.invoke(IPC.worktreeAbortMerge, threadId, projectDir),
    /** Removes the worktree; the branch is kept (with uncommitted work saved onto it) unless deleteBranch. */
    worktreeDiscard: (threadId: string, projectDir: string, deleteBranch: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.worktreeDiscard, threadId, projectDir, deleteBranch),
    stop: (threadId: string): Promise<void> => ipcRenderer.invoke(IPC.chatStop, threadId),
    stopStep: (threadId: string, stepId: string): Promise<boolean> => ipcRenderer.invoke(IPC.chatStopStep, threadId, stepId),
    /** Turns the main process is still running (after a window reload). */
    active: (): Promise<{ threadId: string; turnId: string; running: string[]; pauseReason: string | null }[]> => ipcRenderer.invoke(IPC.chatActive),
    permissionAnswer: (requestId: string, answer: PermissionAnswer): Promise<PermissionAnswerResult> => ipcRenderer.invoke(IPC.chatPermissionAnswer, requestId, answer),
    permissionReply: (requestId: string, optionId: string | null): Promise<boolean> => ipcRenderer.invoke(IPC.chatPermissionReply, requestId, optionId),
    pendingPermissions: (): Promise<PendingPermissionEntry[]> => ipcRenderer.invoke(IPC.chatPendingPermissions),
    canSteer: (threadId: string): Promise<boolean> => ipcRenderer.invoke(IPC.chatCanSteer, threadId),
    steer: (threadId: string, text: string): Promise<boolean> => ipcRenderer.invoke(IPC.chatSteer, threadId, text),
    resume: (threadId: string, turnId: string, action: 'retry' | 'skip' | 'stop'): Promise<void> =>
      ipcRenderer.invoke(IPC.chatResume, threadId, turnId, action),
    onEvent: (cb: (e: ChatEvent) => void) => subscribe(IPC.chatEvent, cb),
    /** Writes a handoff document (exported transcript); returns its absolute path. */
    exportHandoff: (threadId: string, turnId: string, projectDir: string | null, markdown: string): Promise<string> =>
      ipcRenderer.invoke(IPC.chatExportHandoff, threadId, turnId, projectDir, markdown),
    checkpoints: (threadId: string): Promise<TurnCheckpoint[]> => ipcRenderer.invoke(IPC.chatCheckpoints, threadId),
    checkpointAction: (threadId: string, turnId: string, token?: string, choice?: CheckpointChoice): Promise<CheckpointResult> =>
      ipcRenderer.invoke(IPC.chatCheckpointAction, threadId, turnId, token, choice),
    rewindPlan: (threadId: string, turnIds: string[]): Promise<RewindCheckResult> =>
      ipcRenderer.invoke(IPC.chatRewindPlan, threadId, turnIds),
    rewind: (threadId: string, turnIds: string[], restoreFiles: boolean, choice?: CheckpointChoice): Promise<RewindExecuteResult> =>
      ipcRenderer.invoke(IPC.chatRewind, threadId, turnIds, restoreFiles, choice),
    deleteThread: (req: DeleteThreadRequest): Promise<DeleteThreadResult> => ipcRenderer.invoke(IPC.chatDeleteThread, req),
    /** Unbinds these accounts' CLI sessions of the thread: their next turn starts fresh with a budgeted handoff. */
    compactSessions: (threadId: string, profileIds: string[]): Promise<boolean> => ipcRenderer.invoke(IPC.chatCompactSessions, threadId, profileIds)
  },
  usage: {
    get: (): Promise<UsageSnapshot> => ipcRenderer.invoke(IPC.usageGet),
    /** probe=true sends one tiny haiku message per claude account to pull fresh quota (uses quota). */
    refresh: (probe = false): Promise<UsageSnapshot> => ipcRenderer.invoke(IPC.usageRefresh, probe),
    syncPrices: (): Promise<UsageSnapshot> => ipcRenderer.invoke(IPC.usageSyncPrices),
    setPrice: (model: string, rate: PriceRate | null): Promise<UsageSnapshot> => ipcRenderer.invoke(IPC.usageSetPrice, model, rate),
    onChanged: (cb: (s: UsageSnapshot) => void) => subscribe(IPC.usageChanged, cb),
    requestLogs: (query?: RequestLogQuery): Promise<RequestLogPage> => ipcRenderer.invoke(IPC.requestLogsQuery, query),
    requestLogWindowSummary: (requests: AccountWindowLogRequest[]): Promise<AccountWindowLogSummary[]> =>
      ipcRenderer.invoke(IPC.requestLogsWindowSummary, requests),
    onRequestLogsChanged: (cb: () => void) => subscribe(IPC.requestLogsChanged, () => cb())
  },
  history: {
    list: (force = false): Promise<HistoryEntry[]> => ipcRenderer.invoke(IPC.historyList, force),
    search: (req: ChatSearchRequest | string): Promise<ChatSearchHit[]> =>
      ipcRenderer.invoke(IPC.historySearch, typeof req === 'string' ? { query: req } : req),
    open: (key: string): Promise<HistoryThread & { cwdExists: boolean }> => ipcRenderer.invoke(IPC.historyOpen, key),
    /** Links an AgentSwitch thread to the native session so the same account resumes it. */
    import: (threadId: string, profileId: ProfileId, nativeId: string): Promise<void> => ipcRenderer.invoke(IPC.historyImport, threadId, profileId, nativeId),
    stat: (key: string): Promise<HistoryStat | null> => ipcRenderer.invoke(IPC.historyStat, key),
    /** Moves one CLI session's files to the Trash. */
    trash: (key: string): Promise<DeleteThreadResult> => ipcRenderer.invoke(IPC.historyTrash, key)
  },
  attach: {
    /** Only Electron's native path for a dropped or uploaded File can be registered here. */
    registerFile: (file: File): Promise<string | null> => {
      const path = webUtils.getPathForFile(file)
      return path ? ipcRenderer.invoke(IPC.attachRegister, path) : Promise.resolve(null)
    },
    /** Writes an in-memory file (e.g. pasted image) to disk; returns its absolute path. */
    stage: (name: string, data: ArrayBuffer): Promise<string> => ipcRenderer.invoke(IPC.attachStage, name, data),
    /** Text preview of an attached file (allow-listed, 64 KB). */
    read: (path: string): Promise<AttachmentText> => ipcRenderer.invoke(IPC.attachRead, path)
  },
  theme: {
    /** Sync on purpose: applied before the first paint. */
    get: (): ThemeState => ipcRenderer.sendSync(IPC.themeGetSync),
    set: (mode: ThemeMode): Promise<ThemeState> => ipcRenderer.invoke(IPC.themeSet, mode),
    onChanged: (cb: (s: ThemeState) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, s: ThemeState) => cb(s)
      ipcRenderer.on(IPC.themeChanged, h)
      return () => ipcRenderer.removeListener(IPC.themeChanged, h)
    }
  },
  i18n: {
    /** Sync on purpose: the first render already uses the right language. */
    get: (): I18nState => ipcRenderer.sendSync(IPC.i18nGetSync),
    set: (pref: LanguagePref): Promise<I18nState> => ipcRenderer.invoke(IPC.i18nSet, pref),
    onChanged: (cb: (s: I18nState) => void) => subscribe(IPC.i18nChanged, cb)
  },
  /** Native menu bar commands (About, Settings…, New Chat, Search). */
  onMenu: (cb: (cmd: MenuCommand) => void) => subscribe(IPC.menuCommand, cb),
  /** Skills / MCP servers an account would load in a project (read from local config files). */
  ext: {
    skills: (id: ProfileId, cwd: string | null, refresh = false, locale?: Locale): Promise<SkillList> => ipcRenderer.invoke(IPC.extSkills, id, cwd, refresh, locale),
    mcp: (id: ProfileId, cwd: string | null, refresh = false): Promise<McpList> => ipcRenderer.invoke(IPC.extMcp, id, cwd, refresh),
    overview: (id: ProfileId, cwd: string | null, refresh = false, locale?: Locale): Promise<ExtOverview> => ipcRenderer.invoke(IPC.extOverview, id, cwd, refresh, locale),
    translateDescriptions: (request: ExtTranslateRequest): Promise<ExtTranslateResult> => ipcRenderer.invoke(IPC.extTranslateDescriptions, request),
    cancelTranslate: (): Promise<void> => ipcRenderer.invoke(IPC.extCancelTranslate),
    onTranslateProgress: (cb: (event: ExtTranslateProgressEvent) => void) => subscribe(IPC.extTranslateProgress, cb),
    /** Only files listed by a scan (64 KB max). */
    read: (path: string): Promise<ExtFileText> => ipcRenderer.invoke(IPC.extRead, path),
    readDetail: (path: string): Promise<ExtDetail> => ipcRenderer.invoke(IPC.extReadDetail, path),
    openFile: (path: string): Promise<void> => ipcRenderer.invoke(IPC.extOpenFile, path),
    reveal: (path: string): Promise<void> => ipcRenderer.invoke(IPC.extReveal, path),
    prepareRule: (id: ProfileId, cwd: string | null, scope: 'global' | 'project'): Promise<RuleTarget> =>
      ipcRenderer.invoke(IPC.extPrepareRule, id, cwd, scope),
    writeRule: (path: string, content: string): Promise<{ bytes: number; lines: number }> =>
      ipcRenderer.invoke(IPC.extWriteRule, path, content),
    pins: (): Promise<Partial<Record<ProfileKind, string[]>>> => ipcRenderer.invoke(IPC.extPinsGet),
    setPins: (kind: ProfileKind, names: string[]): Promise<void> => ipcRenderer.invoke(IPC.extPinsSet, kind, names)
  },
  /** Global capability library: one set shared by every CLI and account (never writes CLI config files). */
  cap: {
    catalog: (cwd: string | null, refresh = false, locale?: Locale): Promise<CapabilityCatalog> => ipcRenderer.invoke(IPC.capCatalog, cwd, refresh, locale),
    mutate: (mutation: CapabilityMutation): Promise<void> => ipcRenderer.invoke(IPC.capMutate, mutation),
    saveMcp: (draft: McpDraft & { id?: string }): Promise<string> => ipcRenderer.invoke(IPC.capSaveMcp, draft),
    importMcpJson: (text: string): Promise<string[]> => ipcRenderer.invoke(IPC.capImportMcpJson, text),
    getMcpConfig: (id: string, cwd: string | null): Promise<McpConfig | null> => ipcRenderer.invoke(IPC.capGetMcpConfig, id, cwd),
    saveContent: (id: string, content: string): Promise<string> => ipcRenderer.invoke(IPC.capSaveContent, id, content),
    importPick: (kind: 'file' | 'folder'): Promise<string[]> => ipcRenderer.invoke(IPC.capImportPick, kind),
    importUrl: (url: string): Promise<string[]> => ipcRenderer.invoke(IPC.capImportUrl, url),
    store: (cwd: string | null, locale?: Locale): Promise<StoreCatalog> => ipcRenderer.invoke(IPC.capStore, cwd, locale),
    install: (entryId: string, values?: Record<string, string>): Promise<string> => ipcRenderer.invoke(IPC.capInstall, entryId, values),
    detail: (id: string): Promise<CapabilityDetail> => ipcRenderer.invoke(IPC.capDetail, id),
    testMcp: (id: string, cwd: string | null): Promise<CapabilityMcpTestResult> => ipcRenderer.invoke(IPC.capTestMcp, id, cwd),
    onChanged: (cb: () => void) => subscribe<void>(IPC.capChanged, () => cb()),
    startOAuth: (id: string, cwd: string | null, options?: CapabilityOAuthOptions): Promise<CapabilityOAuthResult> =>
      ipcRenderer.invoke(IPC.capAuthStartOAuth, id, cwd, options),
    confirmOAuthAllowlist: (input: CapabilityOAuthConfirmAllowlistInput): Promise<CapabilityOAuthResult> =>
      ipcRenderer.invoke(IPC.capAuthConfirmOAuthAllowlist, input),
    cancelPendingOAuth: (input: CapabilityOAuthCancelPendingInput): Promise<boolean> =>
      ipcRenderer.invoke(IPC.capAuthCancelPendingOAuth, input),
    cancelOAuth: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.capAuthCancelOAuth, id),
    onOAuthProgress: (cb: (progress: CapabilityOAuthProgress) => void) => subscribe(IPC.capAuthOAuthProgress, cb),
    saveAuthSecrets: (id: string, input: CapabilityAuthSaveSecretsInput, cwd: string | null): Promise<CapabilityAuthSaveResult> =>
      ipcRenderer.invoke(IPC.capAuthSaveSecrets, id, input, cwd),
    trustScript: (id: string, cwd: string | null): Promise<void> => ipcRenderer.invoke(IPC.capAuthTrustScript, id, cwd),
    checkPermission: (id: string, cwd: string | null): Promise<{ granted: boolean; detail: string }> =>
      ipcRenderer.invoke(IPC.capAuthCheckPermission, id, cwd),
    openPermissionSettings: (target: 'automation' | 'accessibility' | 'xcode'): Promise<void> =>
      ipcRenderer.invoke(IPC.capAuthOpenPermissionSettings, target),
    setSharedClis: (id: string, clis: ProfileKind[], cwd: string | null): Promise<void> =>
      ipcRenderer.invoke(IPC.capAuthSetSharedClis, id, clis, cwd),
    revokeAuth: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.capAuthRevoke, id)
  },
  /** Standalone two-in-one Capability & Discovery Store window + AgentIndex catalog. */
  store: {
    openWindow: (params?: StoreOpenParams): Promise<StoreOpenWindowResult> =>
      ipcRenderer.invoke(IPC.storeOpenWindow, params),
    pushWorkspace: (cwd: string | null): Promise<void> =>
      ipcRenderer.invoke(IPC.storePushWorkspace, cwd),
    sendToChat: (payload: StoreSendToChatPayload): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.storeSendToChat, payload),
    onNavigate: (cb: (event: StoreNavigateEvent) => void) => subscribe(IPC.storeNavigate, cb),
    onWorkspaceChanged: (cb: (event: StoreWorkspaceChangedEvent) => void) => subscribe(IPC.storeWorkspaceChanged, cb),
    onSendToChat: (cb: (payload: StoreSendToChatPayload) => void) => subscribe(IPC.storeSendToChat, cb),
    agentIndexCatalog: (cwd: string | null, refresh = false): Promise<AgentIndexSnapshot> =>
      ipcRenderer.invoke(IPC.agentIndexCatalog, cwd, refresh),
    agentIndexInstallSpec: (slug: string, cwd: string | null): Promise<AgentIndexInstallSpecPreview> =>
      ipcRenderer.invoke(IPC.agentIndexInstallSpec, slug, cwd),
    agentIndexInstallL1: (slug: string, cwd: string | null): Promise<AgentIndexL1InstallResult> =>
      ipcRenderer.invoke(IPC.agentIndexInstallL1, slug, cwd),
    agentIndexGetSettings: (): Promise<AgentIndexSettings> =>
      ipcRenderer.invoke(IPC.agentIndexGetSettings),
    agentIndexSetSyncEnabled: (enabled: boolean): Promise<AgentIndexSettings> =>
      ipcRenderer.invoke(IPC.agentIndexSetSyncEnabled, enabled),
    agentIndexClearCache: (): Promise<AgentIndexSettings> =>
      ipcRenderer.invoke(IPC.agentIndexClearCache)
  },
  onboarding: {
    get: (): Promise<OnboardingState> => ipcRenderer.invoke(IPC.onboardingGet),
    set: (completed: boolean): Promise<void> => ipcRenderer.invoke(IPC.onboardingSet, completed)
  },
  files: {
    search: (req: FileSearchRequest): Promise<FileSearchResponse> => ipcRenderer.invoke(IPC.filesSearch, req)
  },
  editor: {
    readFile: (req: EditorReadRequest): Promise<EditorReadResult> => ipcRenderer.invoke(IPC.editorReadFile, req),
    statFile: (req: EditorStatRequest): Promise<EditorStatResult> => ipcRenderer.invoke(IPC.editorStatFile, req),
    saveFile: (req: EditorSaveRequest): Promise<EditorSaveResult> => ipcRenderer.invoke(IPC.editorSaveFile, req),
    watchFile: (req: EditorWatchRequest): Promise<EditorActionResult> => ipcRenderer.invoke(IPC.editorWatchFile, req),
    unwatchFile: (path: string): Promise<void> => ipcRenderer.invoke(IPC.editorUnwatchFile, path),
    onFileChanged: (cb: (event: EditorFileChangedEvent) => void) => subscribe(IPC.editorFileChanged, cb),
    watchWorkspace: (req: WorkspaceWatchRequest): Promise<EditorActionResult> => ipcRenderer.invoke(IPC.editorWatchWorkspace, req),
    unwatchWorkspace: (generationId?: number): Promise<void> => ipcRenderer.invoke(IPC.editorUnwatchWorkspace, generationId),
    onWorkspaceChanged: (cb: (event: WorkspaceFsChangedEvent) => void) => subscribe(IPC.editorWorkspaceChanged, cb),
    revealInFinder: (req: EditorWatchRequest): Promise<EditorActionResult> => ipcRenderer.invoke(IPC.editorRevealInFinder, req),
    openExternal: (req: EditorWatchRequest): Promise<EditorActionResult> => ipcRenderer.invoke(IPC.editorOpenExternal, req),
    listDir: (req: EditorListDirRequest): Promise<EditorListDirResult> => ipcRenderer.invoke(IPC.editorListDir, req),
    searchText: (req: WorkspaceSearchRequest): Promise<WorkspaceSearchResult> => ipcRenderer.invoke(IPC.editorSearchText, req),
    cancelSearchText: (): Promise<void> => ipcRenderer.invoke(IPC.editorCancelSearchText),
    getWorkspaceCache: (workspaceDir: string): Promise<WorkspaceCacheSnapshot | null> => ipcRenderer.invoke(IPC.editorCacheGet, workspaceDir),
    saveWorkspaceTreeCache: (workspaceDir: string, tree: WorkspaceTreeCache): Promise<void> => ipcRenderer.invoke(IPC.editorCacheSaveTree, workspaceDir, tree),
    saveWorkspaceEditorCache: (workspaceDir: string, activeTab: WorkspaceActiveTabCache | null, unsavedDrafts: Record<string, WorkspaceUnsavedDraftCache>): Promise<void> => ipcRenderer.invoke(IPC.editorCacheSaveEditor, workspaceDir, activeTab, unsavedDrafts)
  },
  git: {
    /** Changed files of a project folder (read-only git status / diff). */
    changes: (dir: string, split = false): Promise<FileChanges> => ipcRenderer.invoke(IPC.gitChanges, dir, split),
    status: (dir: string, fresh = false): Promise<GitResult<GitStatus>> => ipcRenderer.invoke(IPC.gitStatus, dir, fresh),
    log: (dir: string, limit?: number): Promise<GitResult<{ commits: GitCommit[] }>> => ipcRenderer.invoke(IPC.gitLog, dir, limit),
    graph: (dir: string, options?: number | GitGraphOptions): Promise<GitResult<GitGraphData>> => ipcRenderer.invoke(IPC.gitGraph, dir, options),
    commitDetail: (dir: string, hash: string, metadataOnly = false): Promise<GitResult<{ commit: GitCommitDetail }>> => ipcRenderer.invoke(IPC.gitCommitDetail, dir, hash, metadataOnly),
    stashes: (dir: string): Promise<GitResult<{ stashes: GitStashEntry[] }>> => ipcRenderer.invoke(IPC.gitStashes, dir),
    stashDetail: (dir: string, ref: string): Promise<GitResult<{ stash: GitStashDetail }>> => ipcRenderer.invoke(IPC.gitStashDetail, dir, ref),
    conflictFile: (dir: string, path: string, repoRelative = false): Promise<GitResult<{ file: GitConflictFile }>> => ipcRenderer.invoke(IPC.gitConflictFile, dir, path, repoRelative),
    getFileBaseline: (dir: string, relPath: string): Promise<GitFileBaselineResult> => ipcRenderer.invoke(IPC.gitGetFileBaseline, dir, relPath),
    tags: (dir: string, remote?: string, pushDestination = false): Promise<GitResult<{ tags: GitTag[] }>> => ipcRenderer.invoke(IPC.gitTags, dir, remote, pushDestination),
    remotes: (dir: string): Promise<GitResult<{ remotes: GitRemote[] }>> => ipcRenderer.invoke(IPC.gitRemotes, dir),
    commandLog: (dir?: string | null): Promise<GitCommandLogEntry[]> => ipcRenderer.invoke(IPC.gitCommandLog, dir),
    clearCommandLog: (): Promise<void> => ipcRenderer.invoke(IPC.gitCommandLogClear),
    mutate: (dir: string, op: GitMutation, _threadId?: string | null): Promise<GitMutationResult> => ipcRenderer.invoke(IPC.gitMutate, dir, op),
    openWindow: (req: GitOpenWindowRequest | string, initialTab?: GitWindowInitialTab): Promise<GitOpenWindowResult> =>
      ipcRenderer.invoke(IPC.gitOpenWindow, typeof req === 'string' ? { repoPath: req, initialTab } : req),
    /** Watches this window's open repo for Git changes made outside the app; null stops watching. */
    watchRepo: (dir: string | null): Promise<void> => ipcRenderer.invoke(IPC.gitWatchRepo, dir),
    onRepoChanged: (cb: (event: GitRepoChangedEvent) => void) => subscribe(IPC.gitRepoChanged, cb),
    onWindowNavigate: (cb: (event: GitWindowNavigateEvent) => void) => subscribe(IPC.gitWindowNavigate, cb)
  },
  update: {
    getState: (): Promise<AppUpdateState> => ipcRenderer.invoke(IPC.updateGetState),
    check: (force = true): Promise<AppUpdateState> => ipcRenderer.invoke(IPC.updateCheck, force),
    download: (): Promise<AppUpdateState> => ipcRenderer.invoke(IPC.updateDownload),
    cancel: (): Promise<AppUpdateState> => ipcRenderer.invoke(IPC.updateCancel),
    install: (): Promise<{ ok: boolean; restriction?: AppInstallRestriction; error?: string }> => ipcRenderer.invoke(IPC.updateInstall),
    revealInstaller: (): Promise<boolean> => ipcRenderer.invoke(IPC.updateRevealInstaller),
    onChanged: (cb: (state: AppUpdateState) => void) => subscribe(IPC.updateStateChanged, cb)
  },
  sys: {
    platform: process.platform,
    isFullScreen: (): boolean => ipcRenderer.sendSync(IPC.windowFullScreenGetSync),
    onFullScreenChanged: (cb: (fullScreen: boolean) => void) => subscribe(IPC.windowFullScreenChanged, cb),
    isWindowZoomed: (): boolean => ipcRenderer.sendSync(IPC.windowZoomStateGetSync),
    onWindowZoomStateChanged: (cb: (zoomed: boolean) => void) => subscribe(IPC.windowZoomStateChanged, cb),
    toggleMaximizeWindow: (): Promise<{ action: string }> => ipcRenderer.invoke(IPC.windowToggleMaximize),
    copy: (text: string): Promise<void> => ipcRenderer.invoke(IPC.clipboardWrite, text),
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),
    openPath: (p: string): Promise<void> => ipcRenderer.invoke(IPC.openPath, p),
    isDirectory: (p: string): Promise<boolean> => ipcRenderer.invoke(IPC.isDirectory, p),
    pickFolders: (defaultPath?: string, title?: string): Promise<string[]> =>
      ipcRenderer.invoke(IPC.pickFolders, defaultPath, title),
    pickDirectory: (defaultPath?: string, title?: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC.pickDirectory, defaultPath, title),
    info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.appInfo),
    /** Picks a thread's project folder (and allow-lists it for image previews). */
    pickProject: (defaultPath?: string): Promise<string | null> => ipcRenderer.invoke(IPC.pickProject, defaultPath),
    showInFolder: (p: string): Promise<void> => ipcRenderer.invoke(IPC.showInFolder, p),
    /** Opens AgentSwitch's userData folder in Finder (outside the file allowlist on purpose). */
    showDataDir: (): Promise<void> => ipcRenderer.invoke(IPC.showDataDir),
    exportThreadsFile: (defaultName: string, options?: ExportThreadsOptions): Promise<TransferExportResult | null> =>
      ipcRenderer.invoke(IPC.exportThreadsFile, defaultName, options),
    provideThreadExportBundle: (id: string, input: { bundle: ThreadBundle } | { error: string }): Promise<void> =>
      ipcRenderer.invoke(IPC.provideThreadExportBundle, id, input),
    importThreadsFile: (): Promise<ImportPreviewResult | null> =>
      ipcRenderer.invoke(IPC.importThreadsFile),
    commitThreadsImport: (request: CommitImportRequest): Promise<CommitImportResult & { transferId: string }> =>
      ipcRenderer.invoke(IPC.commitThreadsImport, request),
    finishThreadImport: (transferId: string, outcome: { result: TransferImportResult } | { error: string }): Promise<void> =>
      ipcRenderer.invoke(IPC.finishThreadImport, transferId, outcome),
    onTransferProgress: (cb: (progress: TransferProgressEvent) => void): (() => void) =>
      subscribe(IPC.threadTransferProgress, cb),
    pathsExist: (paths: string[]): Promise<Record<string, boolean>> => ipcRenderer.invoke(IPC.pathsExist, paths),
    /** Absolute path of a File picked/dropped in the renderer ('' for in-memory files). */
    pathForFile: (file: File): string => webUtils.getPathForFile(file),
    getProxy: (): Promise<string> => ipcRenderer.invoke(IPC.proxyGet),
    setProxy: (proxy: string): Promise<string> => ipcRenderer.invoke(IPC.proxySet, proxy)
  }
}

export type AgentSwitchApi = typeof api

contextBridge.exposeInMainWorld('agentswitch', api)
