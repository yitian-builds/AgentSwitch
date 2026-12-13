import { diagnoseThreadContext } from './contextDoctor'
import { buildThreadRelay, readRelayPacket, relaySourceFromHistory, resolveRelayPath, updateRelayPacket } from './relayPacket'
import type { RelayReason } from '@shared/relay'
import { redactCommand as redactEvidenceCommand } from './extensions'
import { parseRoutineSpec, RoutineScheduler, StallWatchdog } from './routineSentinel'
import { activeProcessRegistry } from './processRegistry'
import { app, BrowserWindow, clipboard, dialog, ipcMain, powerSaveBlocker, shell } from 'electron'
import {
  IPC,
  KINDS,
  REASONIX_MODELS,
  installSessionId,
  kindOfInstallSession,
  type AppInfo,
  type CliUpdateSource,
  type KindConfig,
  type KindState,
  type ProfileConfig,
  type ProfileConnect,
  type ReasonixModel,
  type ProfileId,
  type ProfileKind,
  type PtyExitEvent,
  type PtyMode,
  type SessionId,
  type Snapshot,
  type StartPtyRequest
} from '@shared/types'
import {
  KIND_LABEL,
  addProfile,
  addReasonixProfile,
  buildInstallSpec,
  buildSpawnSpec,
  claudeDirs,
  cliVersion,
  clearIsolatedCredentials,
  clearProfileKeychainCache,
  ensureProfileDir,
  envPreview,
  expandHome,
  getConfig,
  getKindConfig,
  firstRun,
  getState,
  hasProfile,
  installCommand,
  invalidateCliPathCache,
  invalidateCliVersionCache,
  isApiKeyAccount,
  missingInstallTool,
  isLoggedIn,
  cachedKiroIdentity,
  cachedKiroProbeTimedOut,
  clearKiroIdentityCache,
  refreshKiroIdentity,
  kindBinaryPath,
  listConfigs,
  loginSignature,
  removeProfile,
  resolveProfileDir,
  reasonixCanImport,
  resetKindConfig,
  resetProfile,
  setReasonixKey,
  updateKindConfig,
  updateProfile
} from './profiles'
import { canRevealExtFile, extOverview, listMcp, listSkills, openExtFile, prepareRuleTarget, readExtDetail, readExtFile, writeRuleFile } from './extensions'
import {
  cancelCapabilityOAuth, cancelPendingCapabilityOAuth, checkCapabilitySystemPermission, confirmCapabilityOAuthAllowlist,
  getCatalog, getMcpConfig, getStoreCatalog, importFromUrl, importLocalPath, importMcpJson, installStoreEntry, mutate,
  onCapabilitiesChanged, onCapabilityOAuthProgress, openSystemPermissionSettings, readCapabilityDetail, revokeCapabilityAuth,
  saveCapabilityAuthSecrets, saveCapabilityContent, saveMcp, setCapabilitySharedClis, startCapabilityOAuth, testMcp,
  trustCapabilityScript
} from './capabilities/service'
import { agentIndexProvider, clearAgentIndexCache, getAgentIndexSettings, setAgentIndexSyncEnabled } from './capabilities/agentIndexProvider'
import { pruneRuntimeFiles } from './capabilities/runtime'
import { isMcpProfile, type McpConfig } from '@shared/capabilities'
import { readSettings, writeSettings } from './appSettings'
import { CliInstallerManager } from './cliInstaller'
import { normalizeProxyUrl } from './cliInstallProxy'
import { i18nState, t } from './i18n'
import { LOCALES, type Locale } from '@shared/i18n'
import { cancelExtensionTranslation, startExtensionTranslation } from './extensionTranslator'
import { secrets } from './secrets'
import { permissions } from './acp/permissions'
import { agyAcpPool, kiroAcpPool } from './acp/pool'
import { codexAppServerPool } from './provider/codexAppServer/pool'
import { claudeStreamPool } from './provider/claudeStream/pool'
import { ptyModeAllowed } from './apiKey'
import { extractLatestPtyRunOutput, isKiroAlreadyLoggedInOutput } from './kiro'
import { capChatProcessEvent, chatEventBatchKey, createIpcBatch, isChatDelta, mergeChatDelta, mergePtyData } from './ipcBatch'
import { limitConcurrency } from './ioLimit'
import { storedThread } from '@shared/chat'
import { ChatTransport } from './chatTransport'
import { ChatStore } from './chatStore'
import { isAutoApprove } from './autoApprove'
import { PullRequests } from './pullRequest'
import { PrChecksPoller, readPullRequestChecks } from './prChecks'
import { attachCiCheck } from './ciLog'
import { readPullRequestReviews } from './prReviews'
import { notifyDesktopCi } from './desktopNotify'
import { GitHubError } from './githubCli'
import type { PullRequestAction, PullRequestChecks, PullRequestResult } from '@shared/types'
import { writeCrashLog } from './crashLog'
import { createCliUpdateHandler } from './cliUpdate'
import { createStartupEngineSync, type StartupEngineSyncController } from './startupEngineSync'
import { getProviderCapabilities } from '@shared/providerCapabilities'
import type { ApiKeyConfig } from '@shared/types'

function assertConnect(kind: ProfileKind, v: unknown): ProfileConnect {
  if (kind === 'reasonix') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(t('reasonix.badConnection'))
    const o = v as Record<string, unknown>
    if (o.reasonix === 'import' && Object.keys(o).length === 1) return { reasonix: 'import' }
    if (o.reasonix === 'managed' && Object.keys(o).length === 3 && typeof o.key === 'string' &&
      typeof o.defaultModel === 'string' && REASONIX_MODELS.some((m) => m === o.defaultModel))
      return { reasonix: 'managed', key: o.key, defaultModel: o.defaultModel as ReasonixModel }
    throw new Error(t('reasonix.badConnection'))
  }
  const o = v as { apiKey?: Partial<ApiKeyConfig>; key?: unknown }
  const a = o?.apiKey
  if (!a || typeof a !== 'object' || typeof a.provider !== 'string') throw new Error(t('apikey.badProvider'))
  return {
    apiKey: {
      provider: a.provider as ApiKeyConfig['provider'],
      baseUrl: typeof a.baseUrl === 'string' ? a.baseUrl : undefined,
      models: Array.isArray(a.models) ? a.models.filter((m): m is string => typeof m === 'string') : undefined
    },
    key: typeof o.key === 'string' ? o.key : ''
  }
}

/** SecretStore throws i18n codes; never includes the key itself. */
function keyError(e: unknown): Error {
  const code = e instanceof Error ? e.message : ''
  return new Error(code.startsWith('apikey.') ? t(code as Parameters<typeof t>[0]) : t('apikey.noKeychain'))
}
import { PtyManager } from './ptyManager'
import { Orchestrator, importSession, threadCwd, threadWorktreesRoot } from './orchestrator'
import { getSetupCommand, runSetupCommand, setSetupCommand } from './worktreeSetup'
import { readReviewNotes, writeReviewNotes } from './reviewNotes'
import { sanitizeReviewNotes } from '@shared/reviewNotes'
import { abortThreadWorktreeMerge, createThreadWorktree, discardThreadWorktree, mergeThreadWorktree, nameThreadWorktreeBranch, pruneOrphanThreadWorktrees, repoBranches, resolveThreadWorktree, restoreThreadWorktree, threadWorktreeLost, threadWorktreeStatus, ThreadWorktreeError } from './threadWorktree'
import { cwdExists, historyStat, listHistory, openHistory, searchHistory, writeHandoff } from './history'
import { deleteThreadData, reviewNotesRoot, trashHistorySession } from './threadDelete'
import { clearAccountRateLimitState, clearAccountUsageCache, getAccountQuotaRateLimit, nextQuotaRateLimitExpiry, onQuotaReconcile, onUsageChange, pruneExpiredQuotaErrors, pauseAccountQuota, refreshAccountQuota, refreshUsage, setCustomPrice, syncPrices, snapshot as usageSnapshot, startUsage } from './usage'
import { onRequestLogChange, queryRequestLogs, summarizeAccountWindowLogs } from './requestLog'
import { forgetModels, invalidateModelRuntimeByKind, listModels, refreshModelsByKind, setModelsChangedListener } from './models'
import { gitChanges, gitCommitDetail, gitStashDetail } from './gitChanges'
import { clearGitCommandLog, git, gitCommandLog, gitConflictFile, gitFileBaseline, gitGraph, gitLog, gitMutate, gitRemotes, gitStashes, gitStatus, gitTags, invalidateGitStatus, isInside, parseStatus, redactGitSecrets } from './gitOps'
import { ProjectContinuity } from './projectContinuity'
import { GitMetaWatcher } from './gitMetaWatcher'
import { broadcastGitRepoChanged, gitWindowManager } from './gitWindowManager'
import { storeWindowManager } from './storeWindowManager'
import { windowZoomController } from './windowZoom'
import { invalidateFileIndex, searchProjectFiles, setFileSearchCacheStore } from './fileSearch'
import { allowFile, allowedAttachmentPath, allowRoot, attachmentsDir, fileAccessSnapshot, isAllowedEditorAttachment, isAllowedEditorWorkspace, isAllowedPath } from './fileProtocol'
import { EditorFileWatcher, WorkspaceSingleWatcher, listEditorDir, readEditorFile, resolveAuthorizedEditorPath, saveEditorFile, statEditorFile } from './editorFiles'
import { IoLatencyObserver } from './ioLatency'
import { WorkspaceCacheStore } from './workspaceCache'
import { WorkspaceTextSearcher } from './workspaceSearch'
import type { EditorActionResult, EditorListDirRequest, EditorReadRequest, EditorSaveRequest, EditorStatRequest, EditorWatchRequest, WorkspaceActiveTabCache, WorkspaceSearchRequest, WorkspaceSearchResult, WorkspaceTreeCache, WorkspaceUnsavedDraftCache, WorkspaceWatchRequest } from '@shared/editor'
import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { mkdir, open, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, sep } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AttachmentText, FileSearchRequest, OnboardingState, RoutineLaunchRequest, RunRequest, WorktreeSetupResult } from '@shared/types'
import type { RoutineTaskSpec } from '@shared/sentinel'
import { findOnPath, getBaseEnv, realHome, refreshRuntimePaths, shellEnvStatus } from './shellEnv'
import { cliNodeRuntime } from './runtime'
import { isTranscriptEntry } from '@shared/transcript'
import type {
  CommitImportRequest, CommitImportResult, ExportThreadsOptions, ThreadBundle, TransferExportResult, TransferImportResult, TransferProgressEvent, TransferType
} from '@shared/transfer'
import { buildThreadBundleFromStore, describeTransferError, isThreadTransferring, runTransferExclusive, runTransferWorker } from './threadTransfer'
import { appUpdater } from './appUpdater'
import type { TransferUpdate } from './threadTransferCore'

const assertId = (x: unknown): ProfileId => {
  if (!hasProfile(x)) throw new Error(`unknown account: ${String(x)}`)
  return x
}
const assertKind = (x: unknown): ProfileKind => {
  if (!KINDS.includes(x as ProfileKind)) throw new Error(`bad kind ${String(x)}`)
  return x as ProfileKind
}
const isTermSession = (x: unknown): x is SessionId => typeof x === 'string' && /^term:\d+$/.test(x)
const isSessionId = (x: unknown): x is SessionId => hasProfile(x) || isTermSession(x) || (typeof x === 'string' && kindOfInstallSession(x) !== null)
const PROFILE_MODES: PtyMode[] = ['login', 'run', 'test', 'shell']

const LOGIN_POLL_MS = 1200
/** After success, give the CLI a moment to finish writing before killing its TUI. */
const LOGIN_KILL_DELAY_MS = 1500

const STAGE_MAX = 50 * 1024 * 1024

export function registerIpc(getWindow: () => BrowserWindow | null, shutdown: {
  sendsPaused: () => boolean
  installUpdate: () => ReturnType<typeof appUpdater.installAndRestart>
}): {
  ptys: PtyManager
  orchestrator: Orchestrator
  editorWatcher: EditorFileWatcher
  workspaceWatcher: WorkspaceSingleWatcher
  sentinel: RoutineScheduler
  startupEngineSync: StartupEngineSyncController
  broadcastAll: () => void
} {
  const send = (channel: string, payload: unknown): void => {
    const w = getWindow()
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload)
  }

  setModelsChangedListener((profileId, list) => send(IPC.modelsChanged, { profileId, ...(list ? { list } : {}) }))

  ipcMain.on(IPC.windowFullScreenGetSync, (e) => {
    const senderWindow = BrowserWindow.fromWebContents(e.sender) ?? getWindow()
    e.returnValue = senderWindow && !senderWindow.isDestroyed() ? senderWindow.isFullScreen() : false
  })
  ipcMain.on(IPC.windowZoomStateGetSync, (e) => {
    const senderWindow = BrowserWindow.fromWebContents(e.sender) ?? getWindow()
    e.returnValue = senderWindow && !senderWindow.isDestroyed() ? windowZoomController.isWindowZoomed(senderWindow) : false
  })
  ipcMain.handle(IPC.windowToggleMaximize, (e) => {
    const senderWindow = BrowserWindow.fromWebContents(e.sender) ?? getWindow()
    if (!senderWindow || senderWindow.isDestroyed()) return { action: 'none' }
    return windowZoomController.toggleZoom(senderWindow)
  })

  // ---- state snapshot ---------------------------------------------------------
  const snapshot = (): Snapshot => {
    const kinds: KindState[] = KINDS.map((k) => ({
      ...getKindConfig(k),
      binaryPath: kindBinaryPath(k),
      installing: cliInstaller.isInstalling(k) || ptys.sessionMode(installSessionId(k)) !== null
    }))
    const byKind = new Map(kinds.map((k) => [k.kind, k]))
    const profiles = listConfigs().map((cfg) => {
      const k = byKind.get(cfg.kind)!
      const mode = ptys.sessionMode(cfg.id) ?? (orchestrator.isRunning(cfg.id) ? 'run' : null)
      if (cfg.kind === 'kiro' && k.binaryPath && !cfg.apiKey && mode !== 'login') {
        const before = JSON.stringify({ identity: cachedKiroIdentity(cfg.id), timedOut: cachedKiroProbeTimedOut(cfg.id) })
        void refreshKiroIdentity(cfg).then((identity) => {
          const after = JSON.stringify({ identity, timedOut: cachedKiroProbeTimedOut(cfg.id) })
          if (after !== before && hasProfile(cfg.id)) {
            broadcast()
            send(IPC.usageChanged, usageSnapshot())
          }
        })
      }
      const now = Date.now()
      const rateLimit = [orchestrator.getRateLimit(cfg.id, now), ptys.getRateLimit(cfg.id, now), getAccountQuotaRateLimit(cfg, now)]
        .reduce((latest, entry) => entry && (!latest || entry.until > latest.until) ? entry : latest, null)
      return getState(cfg, k.binaryPath, mode, rateLimit, k.installing)
    })
    return { kinds, profiles }
  }
  // coalesce bursts (e.g. several pty state changes in one tick)
  let pending: NodeJS.Timeout | null = null
  let expiryTimer: NodeJS.Timeout | undefined
  const scheduleRateLimitExpiry = (): void => {
    clearTimeout(expiryTimer)
    const now = Date.now()
    const next = Math.min(orchestrator.nextRateLimitExpiry(now) ?? Infinity, ptys.nextRateLimitExpiry(now) ?? Infinity,
      nextQuotaRateLimitExpiry(now) ?? Infinity)
    if (!Number.isFinite(next)) return
    expiryTimer = setTimeout(() => {
      pruneRateLimits()
      send(IPC.usageChanged, usageSnapshot())
      broadcast()
    }, Math.min(2_147_483_647, Math.max(0, next - Date.now())))
    expiryTimer.unref()
  }
  const pruneRateLimits = (): void => {
    const now = Date.now()
    orchestrator.pruneExpiredRateLimits(now)
    ptys.pruneExpiredRateLimits(now)
    pruneExpiredQuotaErrors(now)
  }
  const broadcast = (): void => {
    if (pending) return
    pending = setTimeout(() => {
      pending = null
      send(IPC.stateChanged, snapshot())
      scheduleRateLimitExpiry()
    }, 30)
  }

  const termDirs = new Map<SessionId, string>()
  const installSources = new Map<ProfileKind, Extract<CliUpdateSource, 'install' | 'update'>>()
  const sessionLabel = (id: SessionId): string => {
    const k = kindOfInstallSession(id)
    if (k) return t('main.installSession', { name: KIND_LABEL[k] })
    if (id.startsWith('term:')) {
      const d = termDirs.get(id)
      if (!d || d === realHome) return '~'
      return basename(d) || d
    }
    if (id.startsWith('run:')) {
      const pid = id.slice(4)
      return t('main.runSession', { name: hasProfile(pid) ? getConfig(pid).name : pid })
    }
    return hasProfile(id) ? getConfig(id).name : id
  }

  const ptyData = createIpcBatch((event) => send(IPC.ptyData, event), mergePtyData, (event) => event.sessionId)
  const chatEvents = createIpcBatch((event) => send(IPC.chatEvent, event), mergeChatDelta, chatEventBatchKey)
  const ptys = new PtyManager({
    onData: ptyData.push,
    onExit: (e) => {
      ptyData.flush(e.sessionId)
      const installKind = kindOfInstallSession(e.sessionId)
      if (installKind) {
        const source = installSources.get(installKind) ?? 'install'
        installSources.delete(installKind)
        refreshRuntimePaths()
        if (e.exitCode === 0 && kindBinaryPath(installKind)) void onCliUpdated(installKind, { source })
      }
      if (e.mode === 'login') finishLogin(e.sessionId, e.exitCode === 0, e)
      if ((e.mode === 'run' || e.mode === 'test') && hasProfile(e.sessionId)) {
        startupEngineSync.notifyEngineIdle(getConfig(e.sessionId).kind)
      }
      send(IPC.ptyExit, e)
    },
    onUrl: (e) => { ptyData.flush(e.sessionId); send(IPC.ptyUrl, e) },
    onStateChange: () => broadcast()
  })

  const registry = activeProcessRegistry()
  let routineScheduler: RoutineScheduler | undefined
  const sentinelChanged = () => send(IPC.sentinelChanged, null)
  const sentinelThreshold = readSettings().sentinelStallMs
  const stallWatchdog = new StallWatchdog(
    (state) => {
      const event = { kind: 'sentinel-stall' as const, ...state }
      routineScheduler?.observe(event)
      chatEvents.flushPrefix(state.threadId)
      chatEvents.push(event, false)
      sentinelChanged()
    },
    () => {
      if (readSettings().sentinelAlerts !== false) {
        void notifyDesktopCi(t('sentinel.title'), t('sentinel.stall.simple')).catch(() => {})
      }
    },
    typeof sentinelThreshold === 'number' && Number.isFinite(sentinelThreshold) && sentinelThreshold >= 15_000 ? sentinelThreshold : undefined,
    Date.now,
    () => { void registry?.scanLeftovers() }
  )
  registry?.onSentinelChange(sentinelChanged)
  const orchestrator = new Orchestrator(
    (e) => {
      routineScheduler?.observe(e)
      const bounded = capChatProcessEvent(e)
      if (bounded) {
        if (bounded.kind === 'turn-end') {
          chatEvents.flushPrefix(bounded.threadId)
          chatStore.vault.scheduleSnapshot(bounded.threadId)
          startupEngineSync.notifyEngineIdle()
        }
        chatEvents.push(bounded, isChatDelta(bounded))
      }
      if (e.kind === 'agent' && e.event.t === 'permission') {
        const window = getWindow()
        if (!window || window.isDestroyed() || !window.isFocused()) app.dock?.bounce('informational')
      }
    },
    (pid, text) => ptys.log(`run:${pid}`, text),
    () => broadcast(),
    undefined,
    (pid) => ptys.clearRateLimit(pid),
    stallWatchdog
  )
  const isProfileRunning = (id: ProfileId): boolean => {
    const mode = ptys.sessionMode(id)
    return orchestrator.isRunning(id) || mode === 'run' || mode === 'test' || agyAcpPool.hasActive(id) || kiroAcpPool.hasActive(id)
  }

  const onCliUpdated = createCliUpdateHandler({
    invalidateCliPathCache,
    invalidateCliVersionCache,
    kindBinaryPath,
    probeCliVersion: (kind) => cliVersion(kind, true),
    retireAgyAcpOnCliUpdate: () => agyAcpPool.retireOnCliUpdate(),
    retireKiroAcpOnCliUpdate: () => kiroAcpPool.retireOnCliUpdate(),
    retireCodexAppServerOnCliUpdate: () => codexAppServerPool.retireOnCliUpdate(),
    retireClaudeStreamOnCliUpdate: () => claudeStreamPool.retireOnCliUpdate(),
    listProfiles: listConfigs,
    isProfileRunning,
    forgetModelsByKind: invalidateModelRuntimeByKind,
    refreshModelsByKind,
    broadcastState: () => send(IPC.stateChanged, snapshot()),
    broadcastCliUpdated: (event) => send(IPC.cliUpdated, event)
  })

  const cliInstaller = new CliInstallerManager({
    broadcastProgress: (state) => send(IPC.cliInstallProgress, state),
    broadcastState: () => broadcast(),
    onCliUpdated
  })

  const startupEngineSync = createStartupEngineSync({
    readSettings,
    writeSettings,
    getInstalledKinds: () => KINDS.filter((kind) => Boolean(kindBinaryPath(kind))),
    canUpdateKind: (kind) => !getProviderCapabilities(kind).isUnmaintained || Boolean(getKindConfig(kind).updateCommand),
    isKindBusy: (kind) => listConfigs().some((cfg) => cfg.kind === kind && isProfileRunning(cfg.id)),
    isKindUpdating: (kind) => cliInstaller.hasActiveJob(kind) || ptys.sessionMode(installSessionId(kind)) !== null,
    probeCliVersion: (kind) => cliVersion(kind, false),
    runSilentCliUpdate: (kind, previousVersion) => cliInstaller.start(kind, true, { silent: true, previousVersion }),
    refreshModelsByKind,
    broadcastState: (state) => send(IPC.cliAutoSyncChanged, state)
  })

  // ---- login success watcher ----------------------------------------------------
  const loginWatchers = new Map<ProfileId, { before: string; timer?: NodeJS.Timeout; verified: boolean }>()
  const stopWatch = (id: ProfileId): void => {
    const watch = loginWatchers.get(id)
    if (watch) clearTimeout(watch.timer)
    loginWatchers.delete(id)
    pauseAccountQuota(id, false)
  }
  const loginChanged = (id: ProfileId, before: string): boolean =>
    hasProfile(id) && loginSignature(id) !== before && isLoggedIn(id)

  const finishLogin = (id: ProfileId, exitedSuccessfully: boolean, exitEvent?: PtyExitEvent): void => {
    const watch = loginWatchers.get(id)
    if (!watch) return
    stopWatch(id)
    if (!hasProfile(id)) return
    const cfg = getConfig(id)
    const complete = () => {
      orchestrator.clearRateLimit(id)
      ptys.clearRateLimit(id)
      clearAccountRateLimitState(id)
      forgetModels(id)
      send(IPC.loginSuccess, { profileId: id })
      broadcast()
    }
    if (cfg.kind === 'kiro') {
      const latestOutput = extractLatestPtyRunOutput(ptys.getBuffer(id).data)
      const alreadyLoggedIn = !exitedSuccessfully && exitEvent?.exitCode === 1 && isKiroAlreadyLoggedInOutput(latestOutput)
      if (!exitedSuccessfully && !alreadyLoggedIn) return
      void refreshKiroIdentity(cfg, true).then((identity) => {
        if (!identity?.loggedIn || !hasProfile(id) || loginWatchers.has(id)) return
        kiroAcpPool.retire(id)
        complete()
        send(IPC.usageChanged, usageSnapshot())
      })
      return
    }
    if ((!watch.verified && !exitedSuccessfully) || !loginChanged(id, watch.before)) return
    clearProfileKeychainCache(resolveProfileDir(cfg))
    agyAcpPool.retire(id)
    codexAppServerPool.retire(id)
    claudeStreamPool.retire(id)
    complete()
    void refreshAccountQuota(id).catch((err) => console.warn('[usage] refreshing account quota failed', err))
  }

  const watchLogin = (id: ProfileId, before: string): void => {
    if (getConfig(id).kind === 'kiro') {
      loginWatchers.set(id, { before, verified: false })
      return
    }
    const timer = setInterval(() => {
      const watch = loginWatchers.get(id)
      if (!watch || !loginChanged(id, before)) return
      clearInterval(timer)
      watch.verified = true
      watch.timer = setTimeout(() => ptys.kill(id), LOGIN_KILL_DELAY_MS)
    }, LOGIN_POLL_MS)
    loginWatchers.set(id, { before, timer, verified: false })
  }

  // ---- accounts -------------------------------------------------------------------
  ipcMain.handle(IPC.stateGet, () => snapshot())
  ipcMain.handle(IPC.reasonixCanImport, () => reasonixCanImport())
  ipcMain.handle(IPC.profilesAdd, (_e, kind: unknown, name?: string, connect?: unknown) => {
    const k = assertKind(kind)
    const conn = k !== 'reasonix' && (connect === undefined || connect === null) ? null : assertConnect(k, connect)
    const label = typeof name === 'string' ? name : undefined
    if (conn && 'reasonix' in conn) {
      const p = addReasonixProfile(label, conn)
      broadcast()
      return p.id
    }
    const p = addProfile(k, label, conn?.apiKey)
    if (conn) {
      try {
        secrets().set(p.id, conn.key)
      } catch (e) {
        removeProfile(p.id) // no half-created account
        throw keyError(e)
      }
      if (p.kind === 'gemini' && p.apiKey) void refreshAccountQuota(p.id)
    }
    broadcast()
    return p.id
  })
  ipcMain.handle(IPC.profilesSetKey, (_e, id: unknown, key: unknown) => {
    const pid = assertId(id)
    const cfg = getConfig(pid)
    const value = typeof key === 'string' ? key : ''
    if (cfg.kind === 'reasonix') setReasonixKey(cfg, value)
    else {
      if (!isApiKeyAccount(cfg)) throw new Error(t('apikey.notApiKeyAccount'))
      ensureProfileDir(cfg)
      try {
        secrets().set(pid, value)
      } catch (e) {
        throw keyError(e)
      }
    }
    forgetModels(pid)
    if (cfg.kind === 'kiro') kiroAcpPool.retireWhenIdle(pid)
    if (cfg.kind === 'gemini' && cfg.apiKey) void refreshAccountQuota(pid)
    broadcast()
  })
  ipcMain.handle(IPC.profilesUpdate, (_e, id: unknown, patch: Partial<ProfileConfig>) => {
    const pid = assertId(id)
    const before = getConfig(pid)
    const after = updateProfile(pid, patch)
    const endpointChanged = JSON.stringify(before.extraEnv) !== JSON.stringify(after.extraEnv)
      || JSON.stringify(before.apiKey) !== JSON.stringify(after.apiKey)
    if (before.configDir !== after.configDir || endpointChanged) forgetModels(pid)
    if (after.kind === 'gemini' && after.apiKey && endpointChanged) void refreshAccountQuota(pid)
    broadcast()
  })
  ipcMain.handle(IPC.profilesReset, (_e, id: unknown) => {
    const pid = assertId(id)
    resetProfile(pid)
    forgetModels(pid)
    broadcast()
  })
  ipcMain.handle(IPC.profilesRemove, (_e, id: unknown) => {
    const pid = assertId(id)
    const reasonix = getConfig(pid).kind === 'reasonix'
    stopWatch(pid)
    if (!reasonix) orchestrator.abortProfile(pid)
    ptys.forget(pid, reasonix ? undefined : 'SIGKILL')
    ptys.forget(`run:${pid}`)
    if (!reasonix) agyAcpPool.retire(pid, undefined, true)
    codexAppServerPool.retire(pid)
    claudeStreamPool.retire(pid)
    if (getConfig(pid).kind === 'kiro') kiroAcpPool.retire(pid, undefined, true)
    forgetModels(pid)
    if (!reasonix) clearAccountUsageCache(pid)
    removeProfile(pid)
    broadcast()
  })
  ipcMain.handle(IPC.profilesEnvPreview, (_e, id: unknown, mode: PtyMode) => envPreview(assertId(id), mode))

  // ---- CLIs -----------------------------------------------------------------------
  const changeKindConfig = (kind: ProfileKind, change: () => KindConfig): void => {
    const before = getKindConfig(kind).binary
    const pathBefore = kindBinaryPath(kind)
    const after = change().binary
    if (before !== after || pathBefore !== kindBinaryPath(kind)) void onCliUpdated(kind, { source: 'config' })
    broadcast()
  }
  ipcMain.handle(IPC.kindsUpdate, (_e, kind: unknown, patch: Partial<KindConfig>) => {
    const k = assertKind(kind)
    changeKindConfig(k, () => updateKindConfig(k, patch))
  })
  ipcMain.handle(IPC.kindsReset, (_e, kind: unknown) => {
    const k = assertKind(kind)
    changeKindConfig(k, () => resetKindConfig(k))
  })
  ipcMain.handle(IPC.cliVersion, (_e, kind: unknown, force?: boolean) => cliVersion(assertKind(kind), force === true))
  /** Managed install/update with direct-first -> proxy fallback and streaming progress. */
  ipcMain.handle(IPC.cliInstall, (_e, kind: unknown, update = false): SessionId => {
    const k = assertKind(kind)
    const sid = installSessionId(k)
    if (ptys.sessionMode(sid)) ptys.kill(sid)
    void cliInstaller.start(k, update === true)
    return sid
  })
  ipcMain.handle(IPC.cliInstallCancel, (_e, kind: unknown): void => {
    cliInstaller.cancel(assertKind(kind))
  })
  ipcMain.handle(IPC.cliInstallState, () => cliInstaller.getAllStates())
  ipcMain.handle(IPC.cliAutoSyncGetState, () => startupEngineSync.getState())
  ipcMain.handle(IPC.cliAutoSyncSetEnabled, (_e, enabled: unknown) => startupEngineSync.setEnabled(enabled === true))
  ipcMain.handle(IPC.proxyGet, (): string => {
    const raw = readSettings().networkProxy
    return typeof raw === 'string' ? raw : ''
  })
  ipcMain.handle(IPC.proxySet, (_e, raw: unknown): string => {
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) {
      writeSettings({ networkProxy: '' })
      return ''
    }
    const normalized = normalizeProxyUrl(text)
    if (!normalized) throw new Error('Invalid proxy URL (expected http://host:port or socks5://host:port)')
    writeSettings({ networkProxy: normalized })
    return normalized
  })

  // ---- pty --------------------------------------------------------------------------
  ipcMain.handle(IPC.ptyStart, async (_e, req: StartPtyRequest): Promise<SessionId> => {
    const id = assertId(req.profileId)
    if (!PROFILE_MODES.includes(req.mode)) throw new Error(`bad mode ${req.mode}`)
    if (req.mode === 'test' && !req.command?.trim()) throw new Error('test mode needs a command')
    const cfg = getConfig(id)
    if (!ptyModeAllowed(cfg, req.mode)) throw new Error(t('apikey.noLogin'))
    const forceRelogin = req.forceRelogin === true
    if (req.mode === 'login') {
      if (cfg.kind === 'kiro' && !cfg.apiKey && !forceRelogin) {
        const identity = await refreshKiroIdentity(cfg, true)
        if (!hasProfile(id)) return id
        if (identity?.loggedIn) {
          orchestrator.clearRateLimit(id)
          ptys.clearRateLimit(id)
          clearAccountRateLimitState(id)
          kiroAcpPool.retire(id)
          forgetModels(id)
          send(IPC.loginSuccess, { profileId: id })
          broadcast()
          send(IPC.usageChanged, usageSnapshot())
          return id
        }
      }
      stopWatch(id)
      orchestrator.abortProfile(id)
      ptys.forget(id, 'SIGKILL')
      ptys.forget(`run:${id}`)
      agyAcpPool.retire(id, undefined, true)
      codexAppServerPool.retire(id)
      claudeStreamPool.retire(id)
      if (cfg.kind === 'kiro') {
        kiroAcpPool.retire(id, undefined, true)
        if (forceRelogin) clearKiroIdentityCache(id)
      }
      forgetModels(id)
      clearAccountUsageCache(id, { keepStats: true })
      clearProfileKeychainCache(resolveProfileDir(cfg))
      clearIsolatedCredentials(cfg)
    }
    const spec = buildSpawnSpec(id, req.mode, req.command, true, forceRelogin)
    // the chat's project folder, when it still exists
    if (typeof req.cwd === 'string' && isAbsolute(req.cwd)) {
      try {
        if (statSync(req.cwd).isDirectory()) spec.cwd = req.cwd
      } catch {
        /* moved or deleted: keep the home folder */
      }
    }
    if (req.mode === 'login') {
      const before = loginSignature(id)
      pauseAccountQuota(id, true)
      watchLogin(id, before)
    }
    ptys.start(id, req.mode, spec, req.cols, req.rows)
    return id
  })
  let termSeq = 0
  ipcMain.handle(IPC.ptyShell, (_e, cwd: unknown, cols: number, rows: number): SessionId => {
    const id: SessionId = `term:${++termSeq}`
    let dir = realHome
    if (typeof cwd === 'string' && isAbsolute(cwd)) {
      try {
        if (statSync(cwd).isDirectory()) dir = cwd
      } catch {
        /* moved or deleted: fall back to home */
      }
    }
    const shell = process.env.SHELL || '/bin/zsh'
    const env = { ...getBaseEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor' }
    termDirs.set(id, dir)
    ptys.start(id, 'shell', { shell, args: ['-i'], cwd: dir, env, injected: {} }, cols, rows)
    return id
  })
  ipcMain.on(IPC.ptyWrite, (_e, id: unknown, data: string) => isSessionId(id) && ptys.write(id, data))
  ipcMain.on(IPC.ptyResize, (_e, id: unknown, cols: number, rows: number) => isSessionId(id) && ptys.resize(id, cols, rows))
  ipcMain.handle(IPC.ptyKill, (_e, id: unknown) => {
    if (isSessionId(id)) ptys.kill(id)
  })
  ipcMain.handle(IPC.ptyBuffer, (_e, id: unknown) => ptys.getBuffer(typeof id === 'string' ? id : ''))
  ipcMain.handle(IPC.ptySessions, () => ptys.list(sessionLabel))
  ipcMain.handle(IPC.filesSearch, (_e, request: FileSearchRequest) => searchProjectFiles(request))

  const workspaceCache = new WorkspaceCacheStore(app.getPath('userData'))
  void workspaceCache.pruneExpired().catch(() => {})
  setFileSearchCacheStore(workspaceCache)
  const ioLatency = new IoLatencyObserver()
  const editorWatcher = new EditorFileWatcher((event) => send(IPC.editorFileChanged, event))
  const workspaceWatcher = new WorkspaceSingleWatcher((event) => send(IPC.editorWorkspaceChanged, event))
  const editorOptions = {
    isExtraAllowed: isAllowedEditorAttachment,
    isWorkspaceAllowed: isAllowedEditorWorkspace,
    watcher: editorWatcher,
    workspaceWatcher,
    ioLatency
  }
  const resolveEditorRequest = (req: EditorWatchRequest) =>
    resolveAuthorizedEditorPath(req?.path, req?.workspaceDir, editorOptions.isExtraAllowed, editorOptions.isWorkspaceAllowed)
  const pendingEditorWatches = new Map<string, symbol>()
  let latestWorkspaceWatchGen = 0

  ipcMain.handle(IPC.editorReadFile, (_e, req: EditorReadRequest) => readEditorFile(req, editorOptions))
  ipcMain.handle(IPC.editorStatFile, (_e, req: EditorStatRequest) => statEditorFile(req, editorOptions))
  ipcMain.handle(IPC.editorSaveFile, (_e, req: EditorSaveRequest) => saveEditorFile(req, editorOptions))
  ipcMain.handle(IPC.editorCacheGet, (_e, workspaceDir: unknown) =>
    typeof workspaceDir === 'string' && workspaceDir.trim() ? workspaceCache.getSnapshot(workspaceDir) : null)
  ipcMain.handle(IPC.editorCacheSaveTree, (_e, workspaceDir: unknown, tree: WorkspaceTreeCache) => {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || !tree) return
    return workspaceCache.saveTree(workspaceDir, tree)
  })
  ipcMain.handle(IPC.editorCacheSaveEditor, (
    _e,
    workspaceDir: unknown,
    activeTab: WorkspaceActiveTabCache | null,
    unsavedDrafts: Record<string, WorkspaceUnsavedDraftCache>
  ) => {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return
    return workspaceCache.saveEditor(workspaceDir, activeTab ?? null, unsavedDrafts ?? {})
  })
  ipcMain.handle(IPC.editorWatchFile, async (e, req: EditorWatchRequest): Promise<EditorActionResult> => {
    const path = req?.path
    const request = Symbol()
    if (typeof path === 'string') pendingEditorWatches.set(path, request)
    const resolved = await resolveEditorRequest(req)
    const isPending = pendingEditorWatches.get(path) === request
    if (isPending) pendingEditorWatches.delete(path)
    if (!resolved.ok) return resolved
    if (!isPending || e.sender.isDestroyed() || getWindow()?.webContents !== e.sender) {
      return { ok: false, code: 'IO_ERROR', message: 'Watch request was cancelled' }
    }
    return editorWatcher.watch(path, resolved.realPath)
  })
  ipcMain.handle(IPC.editorUnwatchFile, (_e, path: unknown) => {
    if (typeof path !== 'string') return
    pendingEditorWatches.delete(path)
    editorWatcher.unwatch(path)
  })
  ipcMain.handle(IPC.editorWatchWorkspace, async (e, req: WorkspaceWatchRequest): Promise<EditorActionResult> => {
    const workspaceDir = req?.workspaceDir
    const generationId = typeof req?.generationId === 'number' && Number.isFinite(req.generationId) ? req.generationId : 0
    if (generationId < latestWorkspaceWatchGen) {
      return { ok: false, code: 'IO_ERROR', message: 'Stale workspace watch request' }
    }
    latestWorkspaceWatchGen = generationId
    if (e.sender.isDestroyed() || getWindow()?.webContents !== e.sender) {
      return { ok: false, code: 'IO_ERROR', message: 'Watch request was cancelled' }
    }
    workspaceWatcher.setDebounceMs(ioLatency.getProfile(workspaceDir).debounceMs)
    const result = await workspaceWatcher.subscribe(workspaceDir, generationId, editorOptions.isWorkspaceAllowed)
    if (latestWorkspaceWatchGen !== generationId || e.sender.isDestroyed() || getWindow()?.webContents !== e.sender) {
      workspaceWatcher.unsubscribe(generationId)
      return { ok: false, code: 'IO_ERROR', message: 'Watch request was superseded' }
    }
    return result
  })
  ipcMain.handle(IPC.editorUnwatchWorkspace, (_e, generationId?: unknown) => {
    if (typeof generationId === 'number' && Number.isFinite(generationId)) {
      if (generationId >= latestWorkspaceWatchGen) {
        latestWorkspaceWatchGen = generationId
        workspaceWatcher.unsubscribe()
      }
      return
    }
    workspaceWatcher.unsubscribe()
  })
  ipcMain.handle(IPC.editorRevealInFinder, async (_e, req: EditorWatchRequest): Promise<EditorActionResult> => {
    const resolved = await resolveEditorRequest(req)
    if (!resolved.ok) return resolved
    shell.showItemInFolder(resolved.realPath)
    return { ok: true }
  })
  ipcMain.handle(IPC.editorOpenExternal, async (_e, req: EditorWatchRequest): Promise<EditorActionResult> => {
    const resolved = await resolveEditorRequest(req)
    if (!resolved.ok) return resolved
    const error = await shell.openPath(resolved.realPath)
    return error ? { ok: false, code: 'IO_ERROR', message: error } : { ok: true }
  })
  ipcMain.handle(IPC.editorListDir, (_e, req: EditorListDirRequest) => listEditorDir(req, editorOptions))
  const workspaceSearcher = new WorkspaceTextSearcher()
  ipcMain.handle(IPC.editorSearchText, async (_e, req: WorkspaceSearchRequest): Promise<WorkspaceSearchResult> => {
    const requestId = typeof req?.requestId === 'number' ? req.requestId : 0
    const workspaceDir = typeof req?.workspaceDir === 'string' ? req.workspaceDir.trim() : ''
    if (!workspaceDir || !isAbsolute(workspaceDir)) {
      return { ok: false, requestId, error: 'Invalid workspace directory' }
    }
    let realWorkspace: string
    try {
      realWorkspace = realpathSync(workspaceDir)
      if (!statSync(realWorkspace).isDirectory()) {
        return { ok: false, requestId, error: 'Workspace directory not found' }
      }
    } catch {
      return { ok: false, requestId, error: 'Workspace directory not found' }
    }
    if (!isAllowedEditorWorkspace(realWorkspace) && !isAllowedEditorWorkspace(workspaceDir)) {
      return { ok: false, requestId, error: 'Workspace directory is not authorized' }
    }
    return workspaceSearcher.search({ ...req, requestId, workspaceDir: realWorkspace })
  })
  ipcMain.handle(IPC.editorCancelSearchText, () => {
    workspaceSearcher.cancel()
  })
  ipcMain.handle(IPC.gitChanges, (_e, dir: unknown, split: unknown) => gitChanges(dir, split === true))
  ipcMain.handle(IPC.gitStatus, (_e, dir: unknown, fresh: unknown) => gitStatus(dir, fresh !== true))
  ipcMain.handle(IPC.gitLog, (_e, dir: unknown, limit?: unknown) => gitLog(dir, limit))
  ipcMain.handle(IPC.gitGraph, (_e, dir: unknown, options?: unknown) => gitGraph(dir, options))
  ipcMain.handle(IPC.gitCommitDetail, (_e, dir: unknown, hash: unknown, metadataOnly: unknown) => gitCommitDetail(dir, hash, metadataOnly === true))
  ipcMain.handle(IPC.gitStashes, (_e, dir: unknown) => gitStashes(dir))
  ipcMain.handle(IPC.gitStashDetail, (_e, dir: unknown, ref: unknown) => gitStashDetail(dir, ref))
  ipcMain.handle(IPC.gitConflictFile, (_e, dir: unknown, path: unknown, repoRelative: unknown) => gitConflictFile(dir, path, repoRelative === true))
  ipcMain.handle(IPC.gitGetFileBaseline, (_e, dir: unknown, relPath: unknown) => gitFileBaseline(dir, relPath))
  ipcMain.handle(IPC.gitTags, (_e, dir: unknown, remote?: unknown, pushDestination?: unknown) => gitTags(dir, remote, pushDestination === true))
  ipcMain.handle(IPC.gitRemotes, (_e, dir: unknown) => gitRemotes(dir))
  ipcMain.handle(IPC.gitCommandLog, (_e, dir?: unknown) => gitCommandLog(dir))
  ipcMain.handle(IPC.gitCommandLogClear, () => clearGitCommandLog())
  ipcMain.handle(IPC.gitOpenWindow, (_e, req: unknown) => gitWindowManager.openWindow(req))
  // Git operations done outside the app (terminal, IDE) only show up through metadata watching.
  const gitMetaWatcher = new GitMetaWatcher((root) => {
    invalidateGitStatus(root)
    invalidateFileIndex(root)
    broadcastGitRepoChanged(root)
  })
  const notifyInternalGitWrite = (root: string) => {
    gitMetaWatcher.noteInternalWrite(root)
    invalidateFileIndex(root)
    broadcastGitRepoChanged(root)
  }
  const gitMetaOwners = new Set<number>()
  ipcMain.handle(IPC.gitWatchRepo, (e, dir: unknown) => {
    const owner = e.sender.id
    if (!gitMetaOwners.has(owner)) {
      gitMetaOwners.add(owner)
      e.sender.once('destroyed', () => {
        gitMetaOwners.delete(owner)
        gitMetaWatcher.unwatch(owner)
      })
    }
    return gitMetaWatcher.watch(owner, typeof dir === 'string' && dir ? dir : null)
  })
  ipcMain.handle(IPC.gitMutate, async (_e, dir: unknown, op: unknown) => {
    let repoRoot: string | undefined
    const result = await gitMutate(dir, op, (root) => {
      repoRoot = root
      return orchestrator.checkpoints.isRestoring(root)
    }, t('git.checkpointBusy'))
    if (repoRoot) notifyInternalGitWrite(repoRoot)
    return result
  })
  /** Closes a drawer tab: kills the process (if any) and drops its scrollback. */
  ipcMain.handle(IPC.ptyForget, (_e, id: unknown) => {
    if (typeof id === 'string' && id) {
      termDirs.delete(id)
      ptys.forget(id)
    }
  })

  // ---- models / chat ------------------------------------------------------------------
  ipcMain.handle(IPC.modelsList, (_e, id: unknown, refresh?: boolean) => listModels(assertId(id), refresh === true))
  const chatSaveLog = join(app.getPath('logs'), 'chat-save.log')
  const chatStore = new ChatStore(app.getPath('userData'), (threadId) => orchestrator.hasActiveTurn(threadId),
    (event, details) => writeCrashLog(chatSaveLog, event, details))
  const chatTransport = new ChatTransport()
  let stageCleanup: ReturnType<typeof setTimeout> | undefined
  let worktreePruneScheduled = false
  let searchSequence = 0
  const vault = chatStore.vault
  const vaultId = (id: unknown): string => {
    if (typeof id !== 'string' || !id || id.length > 1024 || /[\x00-\x1f]/.test(id)) throw new Error('Invalid chat ID')
    return id
  }
  ipcMain.handle(IPC.vaultStats, (_e, id: unknown) => vault.stats(vaultId(id)))
  ipcMain.handle(IPC.vaultSnapshots, (_e, id: unknown) => vault.snapshots(vaultId(id)))
  ipcMain.handle(IPC.vaultSnapshot, (_e, id: unknown) => vault.takeSnapshot(vaultId(id), 'manual'))
  ipcMain.handle(IPC.vaultPrepareRestore, async (e, id: unknown, snapshotId: unknown) => {
    if (typeof snapshotId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(snapshotId)) throw new Error('Invalid snapshot ID')
    return chatTransport.encode(e.sender.id, await vault.prepareRestore(vaultId(id), snapshotId))
  })
  ipcMain.handle(IPC.vaultReconcile, async (_e, id: unknown) => {
    const threadId = vaultId(id)
    const thread = await chatStore.loadThread(threadId)
    return thread ? vault.reconcileThread(threadId, thread) : null
  })
  ipcMain.handle(IPC.vaultPrepareRecovery, (_e, id: unknown) => vault.prepareRecovery(vaultId(id)))
  ipcMain.handle(IPC.vaultNotices, () => vault.recoveryNotices())
  ipcMain.handle(IPC.vaultExport, async (_e, ids: unknown) => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000) throw new Error('Invalid chat selection')
    const threadIds = ids.map(vaultId)
    const w = getWindow()
    const options = { defaultPath: 'AgentSwitch-vault.zip', filters: [{ name: 'ZIP', extensions: ['zip'] }, { name: 'JSON', extensions: ['json'] }] }
    const result = w ? await dialog.showSaveDialog(w, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    await vault.exportVault(threadIds, result.filePath)
    return true
  })
  ipcMain.handle(IPC.vaultImport, async () => {
    const w = getWindow()
    const options: Electron.OpenDialogOptions = { properties: ['openFile'], filters: [{ name: 'ZIP / JSON', extensions: ['zip', 'json'] }] }
    const result = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options)
    return result.canceled || !result.filePaths[0] ? null : vault.importVault(result.filePaths[0])
  })
  ipcMain.handle(IPC.chatStoreOpen, async (_e, legacy: unknown, aliasOnly: unknown) => {
    if ((legacy !== null && typeof legacy !== 'string') || typeof aliasOnly !== 'boolean') throw new Error('bad request')
    const opened = await chatStore.open(legacy, aliasOnly)
    for (const dir of new Set(opened.threads.map((thread) => thread.projectDir))) {
      if (typeof dir === 'string' && isAbsolute(dir) && (await stat(dir).catch(() => null))?.isDirectory()) allowRoot(dir)
    }
    clearTimeout(stageCleanup)
    if (!worktreePruneScheduled) {
      // Once per launch, after the chat list is known: drop clean worktrees of deleted chats (branches stay).
      worktreePruneScheduled = true
      const opening = opened.threads.map((thread) => thread.id)
      setTimeout(() => {
        // Read the list when pruning so chats created since launch count as live.
        void chatStore.listSummaries()
          .then((current) => pruneOrphanThreadWorktrees(threadWorktreesRoot(), new Set([...opening, ...current.threads.map((thread) => thread.id)])))
          .catch(() => {})
      }, 60_000).unref()
    }
    // Give Local Storage migration a chance to merge any queued attachments before cleanup.
    if (opened.hasBackup || legacy === null) {
      stageCleanup = setTimeout(() => {
        void cleanStaging(chatStore.queuedAttachmentPaths()).catch(() => {})
      }, 30_000)
      stageCleanup.unref()
    }
    const active = opened.threads.find((thread) => thread.id === opened.activeId && thread.messageCount === undefined)
    const body = active ? await chatTransport.encode(_e.sender.id, storedThread(active)) : null
    return { ...opened, threads: active ? opened.threads.filter((thread) => thread !== active) : opened.threads, body,
      activePosition: active ? opened.threads.indexOf(active) : -1 }
  })
  ipcMain.handle(IPC.chatLoadThread, async (e, id: unknown, full: unknown) => {
    if (typeof id !== 'string' || id.length > 1024) throw new Error('bad chat id')
    const thread = await chatStore.loadThread(id, full === true)
    return thread ? chatTransport.encode(e.sender.id, thread) : null
  })
  ipcMain.handle(IPC.chatDiagnoseContext, (_e, id: unknown) => {
    if (typeof id !== 'string' || !id || id.length > 1024) throw new Error('bad chat id')
    return diagnoseThreadContext(chatStore, id, {
      profiles: listConfigs,
      isHealthy: (cfg, now) => !!kindBinaryPath(cfg.kind) && isLoggedIn(cfg.id) &&
        !ptys.sessionMode(cfg.id) && !orchestrator.isRunning(cfg.id) &&
        !orchestrator.getRateLimit(cfg.id, now) && !ptys.getRateLimit(cfg.id, now) &&
        !getAccountQuotaRateLimit(cfg, now)
    })
  })
  ipcMain.handle(IPC.chatLoadPage, (e, cursor: unknown) => {
    if (typeof cursor !== 'string') throw new Error('bad chat cursor')
    return chatTransport.read(e.sender.id, cursor)
  })
  ipcMain.handle(IPC.chatLoadActivityDetail, (_e, id: unknown, messageId: unknown, index: unknown, kind: unknown) => {
    if (typeof id !== 'string' || typeof messageId !== 'string' || typeof index !== 'number' ||
        !Number.isSafeInteger(index) || index < 0 || (kind !== 'activity' && kind !== 'other')) throw new Error('bad chat detail')
    return chatStore.detail(id, messageId, index, kind)
  })
  ipcMain.handle(IPC.chatVerifyLegacyBackup, (_e, digest: unknown) =>
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) ? chatStore.matchesLegacyBackup(digest) : false)
  ipcMain.handle(IPC.chatSearch, (_e, query: unknown) => {
    const seq = ++searchSequence
    return typeof query === 'string' && query.trim() ? chatStore.search(query.slice(0, 500), () => seq === searchSequence) : []
  })
  let searchMessagesSequence = 0
  ipcMain.handle(IPC.chatSearchMessages, (_e, raw: unknown) => {
    const seq = ++searchMessagesSequence
    if (typeof raw === 'string') {
      return raw.trim() ? chatStore.searchMessages({ query: raw.slice(0, 500) }, () => seq === searchMessagesSequence) : []
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const req = raw as Record<string, unknown>
    const query = typeof req.query === 'string' ? req.query.slice(0, 500).trim() : ''
    if (!query) return []
    const limit = typeof req.limit === 'number' && Number.isFinite(req.limit) ? req.limit : undefined
    const projectId = typeof req.projectId === 'string' ? req.projectId : undefined
    const projectDir = typeof req.projectDir === 'string' ? req.projectDir : undefined
    return chatStore.searchMessages({ query, limit, projectId, projectDir }, () => seq === searchMessagesSequence)
  })
  ipcMain.handle(IPC.chatStoreSave, (_e, session: unknown, revision: unknown, changes: unknown) => chatStore.saveDetailed(session, revision, changes))
  ipcMain.handle(IPC.chatStoreSaveImportBatch, async (e, session: unknown, revision: unknown, changes: unknown) => {
    const active = finishingImport
    if (active?.sender !== e.sender) throw new Error(t('xfer.rendererStopped'))
    active.keepAlive()
    try {
      return await chatStore.saveImportBatch(session, revision, changes, () => finishingImport === active)
    } catch (error) {
      throw new Error(describeTransferError(error))
    }
  })
  ipcMain.on(IPC.chatStoreFlush, (e, session: unknown, revision: unknown, changes: unknown) => {
    e.returnValue = chatStore.flushDetailed(session, revision, changes)
  })
  const pullRequests = new PullRequests(threadWorktreesRoot(), (id) => orchestrator.hasActiveTurn(id) || setupRuns.has(id))
  const pullRequestThread = async (id: unknown) => {
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new GitHubError('invalid-context')
    const thread = await chatStore.loadThread(id)
    if (!thread?.projectDir || thread.preview || !isAbsolute(thread.projectDir) ||
        !isAllowedPath(thread.projectDir)) throw new GitHubError('invalid-context')
    return { ...thread, projectDir: thread.projectDir }
  }
  const prResult = async <T>(run: () => Promise<T>): Promise<PullRequestResult<T>> => {
    try { return { ok: true, value: await run() } }
    catch (error) {
      return {
        ok: false, code: error instanceof GitHubError ? error.code : 'github',
        message: redactGitSecrets(error instanceof Error ? error.message : String(error)).slice(0, 2000),
        ...(error instanceof GitHubError && error.host ? { host: error.host } : {})
      }
    }
  }
  const ciPrefs = readSettings().prChecks as {
    pushed?: Record<string, number>; heads?: string[]; notices?: Record<string, PullRequestChecks>
  } | undefined
  const ciPushed = Object.assign(Object.create(null) as Record<string, number>, ciPrefs?.pushed)
  const ciNotices = Object.assign(Object.create(null) as Record<string, PullRequestChecks>, ciPrefs?.notices)
  const ciNotified = new Set(Array.isArray(ciPrefs?.heads) ? ciPrefs.heads.filter((head) => typeof head === 'string') : [])
  const saveCi = () => writeSettings({ prChecks: { pushed: ciPushed, heads: [...ciNotified], notices: ciNotices } })
  let activeCiChat: string | null = null
  const ciPoller = new PrChecksPoller({
    now: Date.now, pushed: ciPushed, notified: ciNotified,
    read: async (id) => readPullRequestChecks(threadWorktreesRoot(), await pullRequestThread(id)),
    save: saveCi,
    publish: (update) => {
      if (update.completed && update.snapshot) {
        ciNotices[update.threadId] = update.snapshot
        saveCi()
      }
      send(IPC.prChecksUpdate, update)
      if (update.completed && update.snapshot &&
          !(getWindow()?.isFocused() && activeCiChat === update.threadId)) {
        const n = update.snapshot.number
        const failures = update.snapshot.checks.filter((check) => check.bucket === 'fail' || check.bucket === 'cancel').length
        void notifyDesktopCi(t('ci.notification', { n }), t(failures ? 'ci.failures' : 'ci.complete', { n: failures })).catch(() => {})
      }
    }
  })
  const ciTimer = setInterval(() => ciPoller.tick(), 1000)
  ciTimer.unref()
  app.once('will-quit', () => clearInterval(ciTimer))
  ipcMain.handle(IPC.prChecksWatch, (_e, id: unknown) => {
    activeCiChat = typeof id === 'string' && /^[\w-]{1,128}$/.test(id) ? id : null
    if (activeCiChat && ciNotices[activeCiChat]) send(IPC.prChecksUpdate, {
      threadId: activeCiChat, snapshot: ciNotices[activeCiChat], completed: true, noticeOnly: true
    })
    ciPoller.watch(activeCiChat)
  })
  ipcMain.handle(IPC.prCheckAttach, (_e, id: unknown, sha: unknown, index: unknown, name: unknown, link: unknown) => prResult(async () => {
    if (typeof sha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(sha) ||
        typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
        typeof name !== 'string' || typeof link !== 'string') throw new GitHubError('invalid-context')
    return attachCiCheck(threadWorktreesRoot(), app.getPath('userData'), await pullRequestThread(id), sha, index, name, link)
  }))
  ipcMain.handle(IPC.prReviews, (_e, id: unknown) => prResult(async () =>
    readPullRequestReviews(threadWorktreesRoot(), await pullRequestThread(id))))
  ipcMain.handle(IPC.pullRequestPreview, (_e, id: unknown) => prResult(async () =>
    pullRequests.preview(await pullRequestThread(id))))
  ipcMain.handle(IPC.pullRequestLogin, (_e, id: unknown) => prResult(async () => {
    const host = await pullRequests.loginHost(await pullRequestThread(id))
    const bin = findOnPath('gh')
    if (!bin) throw new GitHubError('missing-cli')
    const sessionId = `term:${++termSeq}`
    const env = { ...getBaseEnv(), TERM: 'xterm-256color', GH_NO_UPDATE_NOTIFIER: '1' }
    delete (env as NodeJS.ProcessEnv).GH_PROMPT_DISABLED
    ptys.start(sessionId, 'shell', {
      shell: bin, args: ['auth', 'login', '--hostname', host, '--web'], cwd: realHome, env, injected: {}
    }, 80, 20)
    return sessionId
  }))
  ipcMain.handle(IPC.pullRequestAction, (_e, id: unknown, token: unknown, raw: unknown) => prResult(async () => {
    if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token) || !raw || typeof raw !== 'object')
      throw new GitHubError('invalid-context')
    const input = raw as Record<string, unknown>
    let action: PullRequestAction
    switch (input.kind) {
      case 'create':
        if (typeof input.title !== 'string' || typeof input.base !== 'string' || typeof input.body !== 'string' || typeof input.draft !== 'boolean')
          throw new GitHubError('invalid-context')
        action = { kind: 'create', title: input.title, base: input.base, body: input.body, draft: input.draft }
        break
      case 'cleanup':
        action = { kind: 'cleanup', deleteBranch: input.deleteBranch === true }
        break
      case 'associate': case 'push': case 'open': case 'draft-start': case 'draft-read':
        action = { kind: input.kind }
        break
      default: throw new GitHubError('invalid-context')
    }
    const thread = await pullRequestThread(id)
    const result = await pullRequests.action(thread, token, action)
    if (result.url) await shell.openExternal(result.url)
    if (result.pushedHead) ciPoller.push(thread.id, result.pushedHead)
    return result
  }))
  ipcMain.handle(IPC.chatSend, async (_e, req: RunRequest) => {
    if (shutdown.sendsPaused()) throw new Error(t('main.busy'))
    if (!req || typeof req.threadId !== 'string' || typeof req.turnId !== 'string' || typeof req.text !== 'string') throw new Error('bad request')
    if (pullRequests.busy(req.threadId)) throw new Error(t('main.busy'))
    const attachments = Array.isArray(req.attachments) ? req.attachments.flatMap((a) => {
      if (typeof a?.path !== 'string' || !isAbsolute(a.path) || a.path.includes('\0')) return []
      return [{
        path: a.path,
        name: typeof a.name === 'string' ? a.name : basename(a.path),
        isImage: a.isImage === true,
        source: a.source === 'workspace-file' || a.source === 'chat-attachment' ? a.source : undefined,
        relativePath: typeof a.relativePath === 'string' ? a.relativePath : undefined,
        refLabel: typeof a.refLabel === 'string' ? a.refLabel : undefined,
        fallbackPath: typeof a.fallbackPath === 'string' && isAllowedPath(a.fallbackPath) ? a.fallbackPath : undefined
      }]
    }) : []
    for (const { path } of attachments) allowFile(path)
    const sanitizedProjectDir = typeof req.projectDir === 'string' ? req.projectDir : null
    const sanitizedMode = req.mode === 'handoff' ? 'handoff' as const : 'chat' as const

    // A chat that recorded a worktree whose folder is gone: rebuild it from the branch rather than
    // quietly running the agent in the main working tree.
    const expected = req.expectWorktree && typeof req.expectWorktree === 'object' ? req.expectWorktree : null
    let worktreeSetup: WorktreeSetupResult | null = null
    if (expected && sanitizedProjectDir && !orchestrator.hasActiveTurn(req.threadId))
      worktreeSetup = await ensureThreadWorktree(req.threadId, sanitizedProjectDir, expected)

    // A chat set to run in its own worktree (new, or moved from the main working tree): create it before anything is recorded.
    if (!expected && req.worktree && typeof req.worktree === 'object' && sanitizedProjectDir && sanitizedMode === 'chat'
      && !orchestrator.hasActiveTurn(req.threadId) && !resolveThreadWorktree(threadWorktreesRoot(), req.threadId, sanitizedProjectDir)) {
      const rawBase = (req.worktree as { baseRef?: unknown }).baseRef
      try {
        const created = await createThreadWorktree({
          root: threadWorktreesRoot(), threadId: req.threadId, projectDir: sanitizedProjectDir, title: req.text.slice(0, 200),
          baseRef: typeof rawBase === 'string' ? rawBase.slice(0, 250) : null
        })
        allowRoot(created.path)
      } catch (error) {
        throw new Error(t('main.worktreeFailed', { error: worktreeErrorText(error) }))
      }
      worktreeSetup = await runThreadWorktreeSetup(req.threadId, sanitizedProjectDir)
    }
    if (worktreeSetup?.stopped) throw new Error(t('main.worktreeSetupStopped'))

    if (pullRequests.busy(req.threadId)) throw new Error(t('main.busy'))
    return orchestrator.start({
      threadId: req.threadId,
      turnId: req.turnId,
      projectDir: sanitizedProjectDir,
      text: req.text,
      attachments,
      driver: { profileId: assertId(req.driver?.profileId), model: req.driver?.model || null },
      mentions: (Array.isArray(req.mentions) ? req.mentions : []).filter((m) => hasProfile(m?.profileId)).map((m) => ({ profileId: m.profileId, model: m.model || null })),
      participants: (Array.isArray(req.participants) ? req.participants : []).filter((p) => hasProfile(p)),
      transcript: Array.isArray(req.transcript) ? req.transcript.filter(isTranscriptEntry) : [],
      sessionScope: typeof req.sessionScope === 'string' ? req.sessionScope : undefined,
      planFirst: req.planFirst === true,
      mode: sanitizedMode,
      handoffTo: hasProfile(req.handoffTo) ? req.handoffTo : undefined,
      handoffDoc: typeof req.handoffDoc === 'string' && isAbsolute(req.handoffDoc) ? req.handoffDoc : null,
      allowMissingProject: req.allowMissingProject === true,
      wantTitle: req.wantTitle === true,
      autoApprove: isAutoApprove(req.autoApprove) ? req.autoApprove : undefined,
      quote:
        req.quote &&
        typeof req.quote === 'object' &&
        (req.quote.role === 'user' || req.quote.role === 'assistant') &&
        typeof req.quote.author === 'string' &&
        typeof req.quote.excerpt === 'string' &&
        req.quote.excerpt.trim()
          ? {
              role: req.quote.role,
              author: req.quote.author.trim().slice(0, 80),
              excerpt: req.quote.excerpt.trim().slice(0, 1200)
            }
          : null,
      ...(sanitizedMode === 'chat' && req.reviewNotes !== undefined && { reviewNotes: sanitizeReviewNotes(req.reviewNotes) }),
      ...(worktreeSetup && { worktreeSetup })
    })
  })
  ipcMain.handle(IPC.worktreeBranches, async (_e, projectDir: unknown) =>
    typeof projectDir === 'string' && isAbsolute(projectDir) ? repoBranches(projectDir) : null)
  ipcMain.handle(IPC.worktreeStatus, async (_e, threadId: unknown, projectDir: unknown, branch: unknown) => {
    if (typeof threadId !== 'string' || typeof projectDir !== 'string' || !isAbsolute(projectDir)) return null
    const lost = await threadWorktreeLost(threadWorktreesRoot(), threadId, projectDir, branch).catch(() => null)
    if (lost) return lost
    return threadWorktreeStatus(threadWorktreesRoot(), threadId, projectDir).catch(() => null)
  })
  const worktreeArgs = (threadId: unknown, projectDir: unknown): { threadId: string; projectDir: string } => {
    if (typeof threadId !== 'string' || typeof projectDir !== 'string' || !isAbsolute(projectDir)) throw new Error('bad request')
    // Never move files under a running agent (or a running setup command).
    if (orchestrator.hasActiveTurn(threadId) || setupRuns.has(threadId) || pullRequests.busy(threadId)) throw new Error(t('main.busy'))
    return { threadId, projectDir }
  }
  ipcMain.handle(IPC.worktreeMerge, async (_e, threadId: unknown, projectDir: unknown, options: unknown) => {
    const args = worktreeArgs(threadId, projectDir)
    const o = (options && typeof options === 'object' ? options : {}) as { mode?: unknown; message?: unknown }
    return mergeThreadWorktree(threadWorktreesRoot(), args.threadId, args.projectDir, {
      mode: o.mode === 'merge' ? 'merge' : 'squash',
      message: typeof o.message === 'string' ? o.message : null
    })
  })
  ipcMain.handle(IPC.worktreeAbortMerge, async (_e, threadId: unknown, projectDir: unknown) => {
    const args = worktreeArgs(threadId, projectDir)
    await abortThreadWorktreeMerge(threadWorktreesRoot(), args.threadId, args.projectDir)
  })
  ipcMain.handle(IPC.worktreeRestore, async (_e, threadId: unknown, projectDir: unknown, recorded: unknown) => {
    const args = worktreeArgs(threadId, projectDir)
    const r = (recorded && typeof recorded === 'object' ? recorded : {}) as Partial<Record<'branch' | 'baseRef' | 'baseCommit', unknown>>
    try {
      const restored = await restoreThreadWorktree({
        root: threadWorktreesRoot(), threadId: args.threadId, projectDir: args.projectDir,
        branch: typeof r.branch === 'string' ? r.branch : '',
        baseRef: typeof r.baseRef === 'string' ? r.baseRef : '',
        baseCommit: typeof r.baseCommit === 'string' ? r.baseCommit : ''
      })
      allowRoot(restored.path)
      const setup = await runThreadWorktreeSetup(args.threadId, args.projectDir)
      return { worktree: restored, setup }
    } catch (error) {
      throw new Error(worktreeErrorText(error))
    }
  })
  ipcMain.handle(IPC.worktreeNameBranch, async (_e, threadId: unknown, projectDir: unknown, title: unknown) => {
    const args = worktreeArgs(threadId, projectDir)
    if (typeof title !== 'string') throw new Error('bad request')
    return nameThreadWorktreeBranch(threadWorktreesRoot(), args.threadId, args.projectDir, title.slice(0, 200))
  })
  ipcMain.handle(IPC.reviewNotesGet, (_e, threadId: unknown) => readReviewNotes(reviewNotesRoot(), threadId))
  ipcMain.handle(IPC.reviewNotesSet, (_e, threadId: unknown, state: unknown) => writeReviewNotes(reviewNotesRoot(), threadId, state))
  ipcMain.handle(IPC.worktreeSetupGet, (_e, projectDir: unknown) =>
    typeof projectDir === 'string' ? getSetupCommand(setupIO, projectDir) : '')
  ipcMain.handle(IPC.worktreeSetupSet, (_e, projectDir: unknown, command: unknown) => {
    if (typeof projectDir !== 'string' || typeof command !== 'string') throw new Error('bad request')
    return setSetupCommand(setupIO, projectDir, command)
  })
  ipcMain.handle(IPC.worktreeDiscard, async (_e, threadId: unknown, projectDir: unknown, deleteBranch: unknown) => {
    const args = worktreeArgs(threadId, projectDir)
    await discardThreadWorktree(threadWorktreesRoot(), args.threadId, args.projectDir, { deleteBranch: deleteBranch === true })
  })
  const relayWorkspace = async (cwd: unknown): Promise<string | null> => {
    if (cwd === null) return null
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Invalid relay workspace')
    const canonical = await realpath(cwd).catch(() => null)
    const root = await realpath(app.getPath('userData'))
    if (!canonical || !(isAllowedEditorWorkspace(canonical) || isInside(root, canonical))) throw new Error('Relay workspace unavailable')
    return canonical
  }
  ipcMain.handle(IPC.relayRead, async (_e, cwd: unknown, packetPath: unknown) => {
    if (typeof packetPath !== 'string' || packetPath.length > 1024) throw new Error('Invalid relay path')
    const target = await resolveRelayPath(await relayWorkspace(cwd), packetPath, app.getPath('userData'))
    return readRelayPacket(target.path)
  })
  ipcMain.handle(IPC.relayUpdate, async (_e, cwd: unknown, packetPath: unknown, patch: unknown) => {
    if (typeof packetPath !== 'string' || packetPath.length > 1024) throw new Error('Invalid relay path')
    return updateRelayPacket(await relayWorkspace(cwd), packetPath, patch, app.getPath('userData'), i18nState().locale)
  })
  ipcMain.handle(IPC.relayBuildThread, async (_e, threadId: unknown, to: unknown, reason: unknown, historyKey?: unknown) => {
    const target = to as { profileId?: unknown } | null
    if (typeof threadId !== 'string' || threadId.length > 1024 || !target || !hasProfile(target.profileId) ||
        typeof reason !== 'string' || !['manual', 'cache-reset', 'context-doctor', 'cross-model', 'worktree'].includes(reason) ||
        (historyKey !== undefined && (typeof historyKey !== 'string' || !historyKey || historyKey.length > 1024))) {
      throw new Error('Invalid thread relay request')
    }
    const thread = await chatStore.loadThread(threadId)
    const profile = getConfig(target.profileId)
    const destination = { profileId: profile.id, kind: profile.kind }
    const locale = i18nState().locale
    const userData = app.getPath('userData')
    if (!thread || thread.preview) {
      if (typeof historyKey !== 'string') throw new Error('Conversation unavailable')
      const history = await openHistory(historyKey)
      const workdir = await relayWorkspace(history.entry.cwd).catch(() => null)
      return buildThreadRelay(relaySourceFromHistory(history), destination, reason as RelayReason, workdir ?? userData,
        { storageRoot: userData, locale })
    }
    const workdir = await relayWorkspace(threadCwd(threadId, thread.projectDir)).catch(() => null)
    const project = await relayWorkspace(thread.projectDir).catch(() => null)
    const storageRoot = project ?? (workdir && isInside(await realpath(userData), workdir) ? workdir : userData)
    return buildThreadRelay(thread, destination, reason as RelayReason, workdir ?? storageRoot,
      { storageRoot, refRoot: project ?? userData, locale })
  })

  ipcMain.handle(IPC.chatExportHandoff, (_e, threadId: unknown, turnId: unknown, projectDir: unknown, markdown: unknown) => {
    if (typeof threadId !== 'string' || typeof turnId !== 'string' || typeof markdown !== 'string') throw new Error('bad request')
    const cwd = threadCwd(threadId, typeof projectDir === 'string' ? projectDir : null)
    allowRoot(cwd)
    return writeHandoff(cwd, turnId, markdown)
  })

  ipcMain.handle(IPC.chatCheckpoints, (_e, threadId: unknown) =>
    typeof threadId === 'string' ? orchestrator.checkpoints.list(threadId) : []
  )
  ipcMain.handle(IPC.chatCheckpointAction, (_e, threadId: unknown, turnId: unknown, token: unknown, choice: unknown) => {
    if (typeof threadId !== 'string' || typeof turnId !== 'string'
      || (token !== undefined && (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
        || (choice !== 'skip' && choice !== 'overwrite')))) return { kind: 'unavailable' }
    return orchestrator.checkpoints.action(
      threadId, turnId, (root) => orchestrator.isWorkspaceBusy(threadId, root),
      token, choice === 'skip' || choice === 'overwrite' ? choice : undefined
    )
  })
  ipcMain.handle(IPC.chatRewindPlan, (_e, threadId: unknown, turnIds: unknown) => {
    if (typeof threadId !== 'string' || !Array.isArray(turnIds)) return { kind: 'invalid' as const }
    if (orchestrator.hasActiveTurn(threadId)) return { kind: 'busy' as const }
    const ids = turnIds.filter((id): id is string => typeof id === 'string')
    return orchestrator.checkpoints.planRewind(threadId, ids, (root) => orchestrator.isWorkspaceBusy(threadId, root))
  })
  ipcMain.handle(IPC.chatRewind, async (_e, threadId: unknown, turnIds: unknown, restoreFiles: unknown, choice: unknown) => {
    if (typeof threadId !== 'string' || !Array.isArray(turnIds)) return { kind: 'invalid' as const }
    if (orchestrator.hasActiveTurn(threadId)) return { kind: 'busy' as const }
    const ids = turnIds.filter((id): id is string => typeof id === 'string')
    const res = await orchestrator.checkpoints.rewind(
      threadId,
      ids,
      restoreFiles === true,
      (root) => orchestrator.isWorkspaceBusy(threadId, root),
      choice === 'skip' ? 'skip' : 'overwrite'
    )
    if (res.kind !== 'ok') return res
    const clearedSessions = orchestrator.clearThreadSessions(threadId)
    return { ...res, clearedSessions }
  })
  ipcMain.handle(IPC.chatCompactSessions, (_e, threadId: unknown, profileIds: unknown) => {
    if (typeof threadId !== 'string' || !Array.isArray(profileIds)) return false
    return orchestrator.compactThreadSessions(threadId, profileIds.filter((id): id is string => typeof id === 'string'))
  })
  ipcMain.handle(IPC.chatDeleteThread, async (_e, req: unknown) => {
    const r = req as Record<string, unknown> | null
    if (!r || typeof r.threadId !== 'string') throw new Error('bad request')
    await orchestrator.stopAndWait(r.threadId)
    return deleteThreadData({
      threadId: r.threadId,
      projectDir: typeof r.projectDir === 'string' ? r.projectDir : null,
      turnIds: Array.isArray(r.turnIds) ? r.turnIds.filter((t): t is string => typeof t === 'string') : [],
      purgeCli: r.purgeCli === true
    }, orchestrator.checkpoints)
  })

  // ---- usage & quota ------------------------------------------------------------------------
  onQuotaReconcile((id) => {
    // The accepted provider snapshot is now the source of the account-wide deadline.
    orchestrator.clearRateLimit(id)
    ptys.clearRateLimit(id)
    broadcast()
  })
  onUsageChange((s) => {
    send(IPC.usageChanged, s)
    broadcast()
  })
  onRequestLogChange(() => send(IPC.requestLogsChanged, null))
  startUsage()
  scheduleRateLimitExpiry()
  ipcMain.handle(IPC.usageGet, () => usageSnapshot())
  ipcMain.handle(IPC.usageRefresh, async (_e, probe?: boolean) => {
    pruneRateLimits()
    const usage = await refreshUsage(probe === true)
    pruneRateLimits()
    broadcast()
    return usage
  })
  ipcMain.handle(IPC.usageSyncPrices, () => syncPrices(true))
  ipcMain.handle(IPC.usageSetPrice, (_e, model: unknown, rate: unknown) => {
    if (typeof model !== 'string' || !model.trim()) throw new Error('bad model')
    if (rate !== null && (typeof rate !== 'object' || Array.isArray(rate))) throw new Error('bad rate')
    return setCustomPrice(model, rate as Parameters<typeof setCustomPrice>[1])
  })
  ipcMain.handle(IPC.requestLogsWindowSummary, (_e, raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > 1_000) throw new Error('bad request log window batch')
    const requests = raw.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('bad request log window')
      const { accountId, resetAt, now } = item as Record<string, unknown>
      if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 512 ||
          typeof resetAt !== 'number' || !Number.isFinite(new Date(resetAt).getTime()) ||
          typeof now !== 'number' || !Number.isFinite(now) || now < 0 || resetAt <= now) {
        throw new Error('bad request log window')
      }
      return { accountId, resetAt, now }
    })
    return summarizeAccountWindowLogs(requests)
  })
  ipcMain.handle(IPC.requestLogsQuery, (_e, raw?: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return queryRequestLogs()
    const q = raw as Record<string, unknown>
    const statusRaw = q.statusCode
    const statusCode =
      statusRaw === 'all' || statusRaw === '2xx' || statusRaw === '429' || statusRaw === '4xx5xx'
        ? statusRaw
        : typeof statusRaw === 'number' && Number.isInteger(statusRaw)
          ? statusRaw
          : undefined
    const engineKind = KINDS.includes(q.engineKind as ProfileKind) ? (q.engineKind as ProfileKind) : undefined
    return queryRequestLogs({
      offset: typeof q.offset === 'number' && Number.isFinite(q.offset) ? q.offset : undefined,
      limit: typeof q.limit === 'number' && Number.isFinite(q.limit) ? q.limit : undefined,
      statusCode,
      accountId: typeof q.accountId === 'string' && q.accountId ? q.accountId : undefined,
      engineKind,
      model: typeof q.model === 'string' && q.model ? q.model : undefined
    })
  })

  // ---- local CLI history (read-only) ------------------------------------------------------
  ipcMain.handle(IPC.historyList, (_e, force?: boolean) => listHistory(force === true))
  let historySearchSequence = 0
  ipcMain.handle(IPC.historySearch, (_e, raw: unknown) => {
    const seq = ++historySearchSequence
    if (typeof raw === 'string') {
      return raw.trim() ? searchHistory({ query: raw.slice(0, 500) }, () => seq === historySearchSequence) : []
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const req = raw as Record<string, unknown>
    const query = typeof req.query === 'string' ? req.query.slice(0, 500).trim() : ''
    if (!query) return []
    const limit = typeof req.limit === 'number' && Number.isFinite(req.limit) ? req.limit : undefined
    const projectId = typeof req.projectId === 'string' ? req.projectId : undefined
    const projectDir = typeof req.projectDir === 'string' ? req.projectDir : undefined
    return searchHistory({ query, limit, projectId, projectDir }, () => seq === historySearchSequence)
  })
  ipcMain.handle(IPC.historyOpen, async (_e, key: unknown) => {
    if (typeof key !== 'string') throw new Error('bad key')
    const h = await openHistory(key)
    if (h.entry.cwd && cwdExists(h.entry.cwd)) allowRoot(h.entry.cwd)
    return { ...h, cwdExists: !!h.entry.cwd && cwdExists(h.entry.cwd) }
  })
  ipcMain.handle(IPC.historyStat, (_e, key: unknown) => (typeof key === 'string' ? historyStat(key) : null))
  ipcMain.handle(IPC.historyTrash, (_e, key: unknown) => {
    if (typeof key !== 'string') throw new Error('bad key')
    return trashHistorySession(key)
  })
  ipcMain.handle(IPC.historyImport, (_e, threadId: unknown, profileId: unknown, nativeId: unknown) => {
    if (typeof threadId === 'string' && typeof nativeId === 'string' && hasProfile(profileId)) importSession(threadId, profileId, nativeId)
  })
  ipcMain.handle(IPC.chatActive, () => orchestrator.active())
  ipcMain.handle(IPC.chatPermissionReply, (_e, requestId: unknown, optionId: unknown) =>
    typeof requestId === 'string' && (typeof optionId === 'string' || optionId === null) && permissions.reply(requestId, optionId, 'user'))
  ipcMain.handle(IPC.chatPermissionAnswer, (_e, requestId: unknown, answer: unknown) =>
    typeof requestId === 'string' ? permissions.answer(requestId, answer, 'user') : { ok: false, code: 'invalid_answer' })
  ipcMain.handle(IPC.chatPendingPermissions, () => permissions.pending())
  ipcMain.handle(IPC.chatCanSteer, (_e, threadId: unknown) => typeof threadId === 'string' && orchestrator.canSteer(threadId))
  ipcMain.handle(IPC.chatSteer, (_e, threadId: unknown, text: unknown) =>
    typeof threadId === 'string' && typeof text === 'string' && text.length <= 100_000 ? orchestrator.steer(threadId, text) : false)
  ipcMain.handle(IPC.chatStop, (_e, threadId: unknown) => {
    if (typeof threadId !== 'string') return false
    setupRuns.get(threadId)?.abort()
    return orchestrator.stop(threadId)
  })
  ipcMain.handle(IPC.chatStopStep, (_e, threadId: unknown, stepId: unknown) =>
    typeof threadId === 'string' && typeof stepId === 'string' ? orchestrator.stopStep(threadId, stepId) : false)
  ipcMain.handle(IPC.chatResume, (_e, threadId: unknown, turnId: unknown, action: unknown) => {
    if (shutdown.sendsPaused()) return
    if (typeof threadId === 'string' && typeof turnId === 'string' && (action === 'retry' || action === 'skip' || action === 'stop'))
      orchestrator.resume(threadId, turnId, action)
  })
  /** Pasted (in-memory) attachments get a real file so CLIs can read them. */
  const stageDir = join(app.getPath('userData'), 'staging')
  const attachmentIo = limitConcurrency(4)
  const cleanStaging = async (queuedPaths: Set<string>) => {
    const entries = await readdir(stageDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const path = join(stageDir, entry.name)
      if (queuedPaths.has(path)) continue
      const info = await stat(path).catch(() => null)
      if (info && Date.now() - info.mtimeMs > 3 * 86400_000) await rm(path, { force: true }).catch(() => {})
    }
  }
  ipcMain.handle(IPC.attachStage, (_e, name: unknown, data: unknown) => attachmentIo(async () => {
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) throw new Error('bad data')
    const buf = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
    if (buf.length > STAGE_MAX) throw new Error(t('main.attachTooLarge'))
    await mkdir(stageDir, { recursive: true })
    const safe = String(name || 'file').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80) || 'file'
    const p = join(stageDir, `${randomBytes(4).toString('hex')}-${safe}`)
    await writeFile(p, buf, { flag: 'wx', mode: 0o600 })
    allowFile(p)
    return p
  }))
  ipcMain.handle(IPC.attachRegister, async (_e, path: unknown): Promise<string | null> => {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null
    try {
      if (!(await stat(path)).isFile()) return null
      allowFile(path)
      return path
    } catch {
      return null
    }
  })
  /** Text preview of an attached file: allow-listed paths only, 64 KB, binary detected. */
  ipcMain.handle(IPC.attachRead, (_e, p: unknown) => attachmentIo(async (): Promise<AttachmentText> => {
    const real = typeof p === 'string' ? await allowedAttachmentPath(p) : null
    if (!real) throw new Error('not available')
    const fd = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await fd.stat()
      if (!st.isFile()) throw new Error('not available')
      const buf = Buffer.alloc(Math.min(st.size, 64 * 1024))
      const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
      const head = buf.subarray(0, bytesRead)
      const binary = head.subarray(0, 8000).includes(0)
      return { text: binary ? '' : head.toString('utf8'), bytes: st.size, truncated: st.size > bytesRead, binary }
    } finally {
      await fd.close()
    }
  }))

  // ---- system -----------------------------------------------------------------------
  ipcMain.handle(IPC.clipboardWrite, (_e, text: string) => clipboard.writeText(String(text)))
  ipcMain.handle(IPC.openExternal, (_e, url: string) => {
    if (!/^https?:\/\//.test(url)) throw new Error('only http(s) urls')
    return shell.openExternal(url)
  })
  ipcMain.handle(IPC.openPath, async (_e, p: string) => {
    const err = await shell.openPath(expandHome(p))
    if (err) throw new Error(err)
  })
  ipcMain.handle(IPC.isDirectory, (_e, p: string) => {
    try { return statSync(p).isDirectory() } catch { return false }
  })
  ipcMain.handle(IPC.pickFolders, async (_e, defaultPath?: string, title?: string) => {
    const w = getWindow()
    const opts: Electron.OpenDialogOptions = {
      title, buttonLabel: t("main.choose"),
      properties: ["openDirectory", "multiSelections", "showHiddenFiles"],
      defaultPath: defaultPath ? expandHome(defaultPath) : realHome
    }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? [] : r.filePaths
  })
  ipcMain.handle(IPC.pickDirectory, async (_e, defaultPath?: string, title?: string) => {
    const w = getWindow()
    const opts: Electron.OpenDialogOptions = {
      title,
      buttonLabel: t('main.choose'),
      properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'],
      defaultPath: defaultPath ? expandHome(defaultPath) : realHome
    }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : r.filePaths[0]
  })
  /** Project folder for a thread: also allow-listed for agentswitch-file:// image previews. */
  ipcMain.handle(IPC.pickProject, async (_e, defaultPath?: string) => {
    const w = getWindow()
    const opts: Electron.OpenDialogOptions = {
      title: t('main.pickProjectTitle'),
      buttonLabel: t('main.choose'),
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: defaultPath ? expandHome(defaultPath) : realHome
    }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled) return null
    allowRoot(r.filePaths[0])
    return r.filePaths[0]
  })
  // ---- skills / MCP (local config files only; no CLI, no model call) -----------------
  const cwdArg = (cwd: unknown): string | null => (typeof cwd === 'string' && cwd.trim() ? cwd : null)
  const localeArg = (locale: unknown): Locale | undefined => {
    if (locale === undefined) return
    if (LOCALES.includes(locale as Locale)) return locale as Locale
    throw new Error('bad locale')
  }
  ipcMain.handle(IPC.extSkills, (_e, id: unknown, cwd: unknown, refresh: unknown, locale: unknown) =>
    listSkills(assertId(id), cwdArg(cwd), refresh === true, localeArg(locale)))
  ipcMain.handle(IPC.extMcp, (_e, id: unknown, cwd: unknown, refresh: unknown) => listMcp(assertId(id), cwdArg(cwd), refresh === true))
  ipcMain.handle(IPC.extOverview, (_e, id: unknown, cwd: unknown, refresh: unknown, locale: unknown) =>
    extOverview(assertId(id), cwdArg(cwd), refresh === true, localeArg(locale)))
  ipcMain.handle(IPC.extTranslateDescriptions, (_e, request: unknown) => {
    if (!request || typeof request !== 'object') throw new Error('bad request')
    const cwd = 'cwd' in request ? cwdArg(request.cwd) : null
    const locale = 'locale' in request ? localeArg(request.locale) : undefined
    const profileId = 'profileId' in request && request.profileId !== undefined ? assertId(request.profileId) : undefined
    return startExtensionTranslation({ ...(profileId ? { profileId } : {}), cwd, locale }, (event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.extTranslateProgress, event)
      }
    })
  })
  ipcMain.handle(IPC.extCancelTranslate, () => cancelExtensionTranslation())
  // preview / reveal: only files an extensions scan listed (64 KB cap), never an arbitrary path
  ipcMain.handle(IPC.extRead, (_e, p: unknown) => {
    if (typeof p !== 'string') throw new Error('bad path')
    return readExtFile(p)
  })
  ipcMain.handle(IPC.extReadDetail, (_e, p: unknown) => {
    if (typeof p !== 'string') throw new Error('bad path')
    return readExtDetail(p)
  })
  ipcMain.handle(IPC.extOpenFile, async (_e, p: unknown) => {
    if (typeof p !== 'string') throw new Error('bad path')
    const error = await shell.openPath(openExtFile(p))
    if (error) throw new Error(error)
  })
  ipcMain.handle(IPC.extReveal, (_e, p: unknown) => {
    if (typeof p === 'string' && canRevealExtFile(p)) shell.showItemInFolder(p)
  })
  ipcMain.handle(IPC.extPrepareRule, (_e, id: unknown, cwd: unknown, scope: unknown) => {
    if (scope !== 'global' && scope !== 'project') throw new Error('bad scope')
    return prepareRuleTarget(assertId(id), cwdArg(cwd), scope)
  })
  ipcMain.handle(IPC.extWriteRule, (_e, p: unknown, content: unknown) => {
    if (typeof p !== 'string' || typeof content !== 'string') throw new Error('bad request')
    return writeRuleFile(p, content)
  })
  // pinned skills per CLI kind (names), shared by the panel and the / menu
  const pinKind = (k: unknown): ProfileKind => {
    if (k === 'claude' || k === 'codex' || k === 'gemini' || k === 'kiro') return k
    throw new Error('bad kind')
  }
  ipcMain.handle(IPC.extPinsGet, (): Record<string, string[]> => {
    const v = readSettings().skillPins
    return v && typeof v === 'object' ? (v as Record<string, string[]>) : {}
  })
  ipcMain.handle(IPC.extPinsSet, (_e, kind: unknown, names: unknown) => {
    const k = pinKind(kind)
    const list = Array.isArray(names) ? [...new Set(names.filter((n): n is string => typeof n === 'string' && n.length < 240))].slice(0, 400) : []
    const cur = readSettings().skillPins
    writeSettings({ skillPins: { ...(cur && typeof cur === 'object' ? cur : {}), [k]: list } })
  })

  // ---- global capability library (shared by every CLI and account) -----------------------------
  const capId = (id: unknown): string => {
    if (typeof id !== 'string' || !id || id.length > 400) throw new Error('bad id')
    return id
  }
  const broadcastCapabilities = () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.capChanged)
    }
  }
  onCapabilitiesChanged(broadcastCapabilities)
  pruneRuntimeFiles()
  ipcMain.handle(IPC.capCatalog, (_e, cwd: unknown, refresh: unknown, locale: unknown) =>
    getCatalog(cwdArg(cwd), localeArg(locale) ?? i18nState().locale, refresh === true))
  ipcMain.handle(IPC.capMutate, (_e, mutation: unknown) => {
    if (!mutation || typeof mutation !== 'object') throw new Error('bad mutation')
    const m = mutation as Record<string, unknown>
    if (m.op === 'unhide-all') return mutate({ op: 'unhide-all' })
    if (m.op === 'set-mcp-profile') {
      if (!isMcpProfile(m.profile)) throw new Error('bad mcp profile')
      return mutate({ op: 'set-mcp-profile', profile: m.profile })
    }
    if (m.op === 'set-rule-sync') {
      return mutate({
        op: 'set-rule-sync',
        enabled: m.enabled === true,
        ...(typeof m.id === 'string' && m.id ? { id: capId(m.id) } : {})
      })
    }
    const id = capId(m.id)
    if (m.op === 'enable') return mutate({ op: 'enable', id, enabled: m.enabled === true })
    if (m.op === 'pin') return mutate({ op: 'pin', id, pinned: m.pinned === true })
    if (m.op === 'hide') return mutate({ op: 'hide', id })
    if (m.op === 'remove') return mutate({ op: 'remove', id })
    throw new Error('bad mutation')
  })
  ipcMain.handle(IPC.capSaveMcp, (_e, draft: unknown) => {
    if (!draft || typeof draft !== 'object') throw new Error('bad draft')
    const d = draft as Record<string, unknown>
    if (typeof d.name !== 'string' || !d.config || typeof d.config !== 'object') throw new Error('bad draft')
    return saveMcp({
      name: d.name, config: d.config as McpConfig,
      ...(typeof d.description === 'string' ? { description: d.description } : {}),
      ...(typeof d.id === 'string' ? { id: d.id } : {})
    })
  })
  ipcMain.handle(IPC.capImportMcpJson, (_e, text: unknown) => {
    if (typeof text !== 'string' || text.length > 256 * 1024) throw new Error('bad json')
    return importMcpJson(text)
  })
  ipcMain.handle(IPC.capGetMcpConfig, (_e, id: unknown, cwd: unknown) => getMcpConfig(capId(id), cwdArg(cwd)))
  ipcMain.handle(IPC.capSaveContent, (_e, id: unknown, content: unknown) => {
    if (typeof content !== 'string') throw new Error('bad content')
    return saveCapabilityContent(capId(id), content)
  })
  ipcMain.handle(IPC.capImportPick, async (_e, kind: unknown) => {
    const w = getWindow()
    const opts: Electron.OpenDialogOptions = {
      title: t('main.choose'), buttonLabel: t('main.choose'),
      properties: kind === 'folder' ? ['openDirectory', 'showHiddenFiles'] : ['openFile', 'showHiddenFiles'],
      ...(kind === 'folder' ? {} : { filters: [{ name: 'Markdown / JSON', extensions: ['md', 'json'] }] }),
      defaultPath: realHome
    }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || !r.filePaths[0]) return []
    return importLocalPath(r.filePaths[0])
  })
  ipcMain.handle(IPC.capImportUrl, (_e, url: unknown) => {
    if (typeof url !== 'string' || url.length > 2048) throw new Error('bad url')
    return importFromUrl(url)
  })
  ipcMain.handle(IPC.capStore, (_e, cwd: unknown, locale: unknown) => getStoreCatalog(cwdArg(cwd), localeArg(locale) ?? i18nState().locale))
  ipcMain.handle(IPC.capInstall, (_e, entryId: unknown, values: unknown) => {
    const vals = values && typeof values === 'object' ? Object.fromEntries(Object.entries(values as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && /^[A-Z0-9_]{1,64}$/u.test(entry[0]))) : {}
    return installStoreEntry(capId(entryId), vals)
  })
  ipcMain.handle(IPC.capDetail, (_e, id: unknown) => readCapabilityDetail(capId(id)))
  ipcMain.handle(IPC.capTestMcp, (_e, id: unknown, cwd: unknown) => testMcp(capId(id), cwdArg(cwd)))
  onCapabilityOAuthProgress((progress) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.capAuthOAuthProgress, progress)
    }
  })
  ipcMain.handle(IPC.capAuthStartOAuth, (_e, id: unknown, cwd: unknown, rawOptions?: unknown) => {
    let options: { clientName?: string; clientId?: string; clientSecret?: string; redirectUri?: string } | undefined
    if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
      const o = rawOptions as Record<string, unknown>
      const clientName = typeof o.clientName === 'string' ? o.clientName.trim().slice(0, 128) : undefined
      const clientId = typeof o.clientId === 'string' ? o.clientId.trim().slice(0, 256) : undefined
      const clientSecret = typeof o.clientSecret === 'string' ? o.clientSecret.trim().slice(0, 512) : undefined
      const redirectUri = typeof o.redirectUri === 'string' ? o.redirectUri.trim().slice(0, 512) : undefined
      if (clientName !== undefined || clientId || clientSecret || redirectUri !== undefined) {
        options = {
          ...(clientName !== undefined ? { clientName } : {}),
          ...(clientId ? { clientId } : {}),
          ...(clientSecret ? { clientSecret } : {}),
          ...(redirectUri !== undefined ? { redirectUri } : {})
        }
      }
    }
    return startCapabilityOAuth(capId(id), cwdArg(cwd), options)
  })
  ipcMain.handle(IPC.capAuthConfirmOAuthAllowlist, (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('bad allowlist confirm payload')
    const r = raw as Record<string, unknown>
    const capabilityId = capId(r.capabilityId)
    const pendingSessionId = typeof r.pendingSessionId === 'string' && r.pendingSessionId.trim().length > 0 && r.pendingSessionId.length <= 128
      ? r.pendingSessionId.trim()
      : ''
    if (!pendingSessionId) throw new Error('bad pendingSessionId')
    if (r.clientName !== 'Claude Code' && r.clientName !== 'Codex') throw new Error('bad compat clientName')
    return confirmCapabilityOAuthAllowlist({ capabilityId, pendingSessionId, clientName: r.clientName })
  })
  ipcMain.handle(IPC.capAuthCancelPendingOAuth, (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const r = raw as Record<string, unknown>
    const capabilityId = capId(r.capabilityId)
    const pendingSessionId = typeof r.pendingSessionId === 'string' ? r.pendingSessionId.trim() : ''
    if (!pendingSessionId || pendingSessionId.length > 128) return false
    return cancelPendingCapabilityOAuth({ capabilityId, pendingSessionId })
  })
  ipcMain.handle(IPC.capAuthCancelOAuth, (_e, id: unknown) => cancelCapabilityOAuth(capId(id)))
  ipcMain.handle(IPC.capAuthSaveSecrets, (_e, id: unknown, input: unknown, cwd: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('bad secrets')
    const raw = input as Record<string, unknown>
    const cleanMap = (obj: unknown): Record<string, string> | undefined => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof v === 'string' && k.length > 0 && k.length <= 128) out[k] = v
      }
      return out
    }
    const sharedClis = Array.isArray(raw.sharedClis) ? raw.sharedClis.filter((c): c is ProfileKind => KINDS.includes(c as ProfileKind)) : undefined
    const capabilityId = capId(id)
    return saveCapabilityAuthSecrets(capabilityId, {
      capabilityId,
      env: cleanMap(raw.env),
      headers: cleanMap(raw.headers),
      replaceHeaders: raw.replaceHeaders === true,
      accountLabel: typeof raw.accountLabel === 'string' ? raw.accountLabel.slice(0, 120) : undefined,
      sharedClis,
      testConnection: raw.testConnection === true
    }, cwdArg(cwd))
  })
  ipcMain.handle(IPC.capAuthTrustScript, (_e, id: unknown, cwd: unknown) => trustCapabilityScript(capId(id), cwdArg(cwd)))
  ipcMain.handle(IPC.capAuthCheckPermission, (_e, id: unknown, cwd: unknown) => checkCapabilitySystemPermission(capId(id), cwdArg(cwd)))
  ipcMain.handle(IPC.capAuthOpenPermissionSettings, (_e, target: unknown) => {
    if (target !== 'automation' && target !== 'accessibility' && target !== 'xcode') throw new Error('bad permission target')
    return openSystemPermissionSettings(target)
  })
  ipcMain.handle(IPC.capAuthSetSharedClis, (_e, id: unknown, clis: unknown, cwd: unknown) => {
    const list = Array.isArray(clis) ? clis.filter((c): c is ProfileKind => KINDS.includes(c as ProfileKind)) : []
    setCapabilitySharedClis(capId(id), list, cwdArg(cwd))
  })
  ipcMain.handle(IPC.capAuthRevoke, (_e, id: unknown) => revokeCapabilityAuth(capId(id)))

  // ---- standalone capability & discovery store window + AgentIndex -----------------------------
  ipcMain.handle(IPC.storeOpenWindow, (_e, params: unknown) => storeWindowManager.openWindow(params))
  ipcMain.handle(IPC.storePushWorkspace, (_e, cwd: unknown) => {
    storeWindowManager.pushWorkspaceChanged(cwdArg(cwd))
  })
  ipcMain.handle(IPC.storeSendToChat, (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('bad payload')
    const payload = raw as Record<string, unknown>
    const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim().slice(0, 32_000) : ''
    if (!prompt) return { ok: false }
    const title = typeof payload.title === 'string' ? payload.title.slice(0, 200) : undefined
    const focusMain = payload.focusMain !== false
    const mainWin = getWindow()
    if (mainWin && !mainWin.isDestroyed()) {
      if (focusMain) {
        if (mainWin.isMinimized()) mainWin.restore()
        mainWin.show()
        mainWin.focus()
      }
      if (!mainWin.webContents.isDestroyed()) {
        mainWin.webContents.send(IPC.storeSendToChat, { prompt, title, focusMain })
      }
      return { ok: true }
    }
    return { ok: false }
  })
  ipcMain.handle(IPC.agentIndexCatalog, (_e, cwd: unknown, refresh: unknown) =>
    agentIndexProvider.getSnapshot({ cwd: cwdArg(cwd), refresh: refresh === true }))
  ipcMain.handle(IPC.agentIndexInstallSpec, (_e, slug: unknown, cwd: unknown) => {
    if (typeof slug !== 'string' || !slug || slug.length > 200) throw new Error('bad slug')
    return agentIndexProvider.getInstallSpecPreview(slug, cwdArg(cwd))
  })
  ipcMain.handle(IPC.agentIndexInstallL1, (_e, slug: unknown, cwd: unknown) => {
    if (typeof slug !== 'string' || !slug || slug.length > 200) throw new Error('bad slug')
    return agentIndexProvider.installL1(slug, cwdArg(cwd))
  })
  ipcMain.handle(IPC.agentIndexGetSettings, () => getAgentIndexSettings())
  ipcMain.handle(IPC.agentIndexSetSyncEnabled, (_e, enabled: unknown) => setAgentIndexSyncEnabled(enabled === true))
  ipcMain.handle(IPC.agentIndexClearCache, () => clearAgentIndexCache())

  // ---- onboarding ------------------------------------------------------------------------
  ipcMain.handle(IPC.onboardingGet, (): OnboardingState => ({ completed: readSettings().onboardingCompleted === true, firstRun }))
  ipcMain.handle(IPC.onboardingSet, (_e, done: unknown) => writeSettings({ onboardingCompleted: done === true }))

  ipcMain.handle(IPC.showDataDir, () => shell.showItemInFolder(app.getPath('userData')))
  const assertTransferIdle = () => {
    if (isThreadTransferring()) throw new Error(t('xfer.alreadyRunning'))
  }
  async function reportTransfer<T>(
    type: TransferType,
    task: (id: string, update: (progress: TransferUpdate) => void) => Promise<{ value: T; result?: TransferProgressEvent['result'] }>
  ): Promise<T> {
    const transferId = randomUUID()
    let progress: TransferUpdate = { phase: type === 'export' ? 'preparing' : 'validating', current: 0, total: 0, percent: 0 }
    const emit = (update: TransferUpdate, terminal?: { result?: TransferProgressEvent['result']; error?: string }) => {
      const event: TransferProgressEvent = { ...update, transferId, type, ...terminal }
      const window = getWindow()
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
      try {
        window.webContents.send(IPC.threadTransferProgress, event)
      } catch (error) {
        console.warn('[threadTransfer] could not send progress', error)
      }
    }
    let started = false
    try {
      const { value, result } = await runTransferExclusive(type, async () => {
        started = true
        emit(progress)
        return task(transferId, (update) => {
          if (progress.phase === update.phase && progress.current === update.current && progress.total === update.total) return
          progress = update
          emit(update)
        })
      })
      if (result) emit({ ...progress, phase: 'success', current: progress.total, percent: 100 }, { result })
      return value
    } catch (error) {
      const reason = describeTransferError(error)
      if (started) emit({ ...progress, phase: 'error' }, { error: reason })
      throw new Error(reason)
    }
  }

  function waitForTransferRenderer<T>(
    sender: Electron.WebContents, register: (respond: (reply: T) => void, keepAlive: () => void) => void
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (sender.isDestroyed() || sender.isCrashed()) {
        reject(new Error(t('xfer.rendererStopped')))
        return
      }
      const timer = setTimeout(() => stop('xfer.rendererTimeout'), 120_000)
      const cleanup = () => {
        clearTimeout(timer)
        sender.off('render-process-gone', interrupted)
        sender.off('destroyed', interrupted)
        sender.off('did-start-navigation', navigation)
      }
      const stop = (key: 'xfer.rendererStopped' | 'xfer.rendererTimeout') => {
        cleanup()
        reject(new Error(t(key)))
      }
      const interrupted = () => stop('xfer.rendererStopped')
      const navigation = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame && !isInPlace) interrupted()
      }
      sender.once('render-process-gone', interrupted)
      sender.once('destroyed', interrupted)
      sender.on('did-start-navigation', navigation)
      register((reply) => {
        cleanup()
        resolve(reply)
      }, () => timer.refresh())
    })
  }

  type ExportInput = { bundle: ThreadBundle } | { error: string }
  let pendingExport: { id: string; sender: Electron.WebContents; submit: (input: ExportInput) => void } | null = null

  ipcMain.handle(IPC.provideThreadExportBundle, (e, id: string, input: ExportInput) => {
    const pending = pendingExport
    if (!pending || pending.id !== id || pending.sender !== e.sender) throw new Error(t('xfer.rendererStopped'))
    if (!input || typeof input !== 'object' || (!('error' in input) && !('bundle' in input))) {
      pending.submit({ error: t('xfer.invalidFormat') })
    } else {
      pending.submit(input)
    }
  })

  ipcMain.handle(IPC.exportThreadsFile, async (e, defaultName: unknown, rawOptions?: unknown) => {
    assertTransferIdle()
    const options = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
      ? (rawOptions as ExportThreadsOptions)
      : null
    const threadIds = Array.isArray(options?.threadIds)
      ? [...new Set(options.threadIds.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 1024))]
      : null
    const includeAttachments = options?.includeAttachments !== false
    const w = getWindow()
    const name = typeof defaultName === 'string' && defaultName.trim()
      ? basename(defaultName.trim()).replace(/\.(?:json|zip)$/i, '') + '.zip'
      : 'AgentSwitch-chats.zip'
    const opts: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath('downloads'), name),
      filters: [{ name: 'AgentSwitch Chats', extensions: ['zip'] }]
    }
    const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    const path = r.filePath
    return reportTransfer('export', async (id, update) => {
      let bundle: ThreadBundle
      if (threadIds !== null) {
        const kindByProfileId = new Map(listConfigs().map((p) => [p.id, p.kind]))
        bundle = await buildThreadBundleFromStore(chatStore, threadIds, kindByProfileId)
      } else {
        const input = await waitForTransferRenderer<ExportInput>(e.sender, (submit) => {
          pendingExport = { id, sender: e.sender, submit }
        }).finally(() => { pendingExport = null })
        if ('error' in input) throw new Error(input.error)
        bundle = input.bundle
      }
      try {
        const manifest = await runTransferWorker({
          job: 'export', bundle, path, userData: app.getPath('userData'), stageDir, appVersion: app.getVersion(),
          access: fileAccessSnapshot(), tempSuffix: id, includeAttachments
        }, update)
        const result: TransferExportResult = { path, manifest, exportedCount: bundle.threads.length }
        return { value: result, result }
      } finally {
        await rm(path + '.' + id + '.tmp', { force: true }).catch(() => undefined)
      }
    })
  })
  let previewedImport: { path: string; sender: Electron.WebContents } | null = null
  ipcMain.handle(IPC.importThreadsFile, async (e) => {
    assertTransferIdle()
    const w = getWindow()
    const opts: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [{ name: 'AgentSwitch Chats', extensions: ['zip', 'json'] }]
    }
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts)
    const path = r.filePaths[0]
    if (r.canceled || !path) return null
    return reportTransfer('import', async (_id, update) => {
      previewedImport = null
      const preview = await runTransferWorker({ job: 'preview', path }, update)
      previewedImport = { path: preview.filePath, sender: e.sender }
      return { value: preview }
    })
  })

  // Keep close protection until the renderer has persisted the merged histories and index.
  type ImportOutcome = { result: TransferImportResult } | { error: string }
  let finishingImport: {
    id: string
    sender: Electron.WebContents
    settle: (outcome: ImportOutcome) => void
    keepAlive: () => void
    completed: Promise<void>
  } | null = null

  ipcMain.handle(IPC.commitThreadsImport, (e, request: CommitImportRequest) => {
    assertTransferIdle()
    if (!request || typeof request.filePath !== 'string' || request.filePath !== previewedImport?.path ||
        e.sender !== previewedImport.sender ||
        !Array.isArray(request.selectedThreadIds) || !request.selectedThreadIds.every((id) => typeof id === 'string') ||
        !request.projectMap || typeof request.projectMap !== 'object' || Array.isArray(request.projectMap)) {
      throw new Error(t('xfer.invalidFile'))
    }
    previewedImport = null
    type ReadyImport = CommitImportResult & { transferId: string }
    return new Promise<ReadyImport>((resolve, reject) => {
      const completed = reportTransfer('import', async (id, update) => {
        const { threads, roots } = await runTransferWorker({
          job: 'import', request, userData: app.getPath('userData'), access: fileAccessSnapshot()
        }, update)
        for (const root of roots) allowRoot(root)
        const sender = e.sender
        if (sender.isDestroyed() || sender.isCrashed() || !e.senderFrame) throw new Error(t('xfer.rendererStopped'))
        const outcome = await waitForTransferRenderer<ImportOutcome>(sender, (settle, keepAlive) => {
          finishingImport = { id, sender, settle, keepAlive, completed }
          resolve({ threads, transferId: id })
        }).finally(() => { finishingImport = null })
        if ('error' in outcome) throw new Error(outcome.error)
        return { value: undefined, result: outcome.result }
      })
      void completed.catch(reject)
    })
  })

  ipcMain.handle(IPC.finishThreadImport, async (e, id: string, outcome: ImportOutcome) => {
    const active = finishingImport
    if (!active || active.id !== id || active.sender !== e.sender) throw new Error(t('xfer.rendererStopped'))
    if (!outcome || typeof outcome !== 'object' || (!('error' in outcome) && !('result' in outcome))) {
      active.settle({ error: t('xfer.invalidFile') })
    } else {
      active.settle(outcome)
    }
    await active.completed
  })
  ipcMain.handle(IPC.pathsExist, async (_e, paths: unknown): Promise<Record<string, boolean>> => {
    if (!Array.isArray(paths)) return {}
    const unique = [...new Set(paths.slice(0, 200).filter((path): path is string => typeof path === 'string'))]
    return Object.fromEntries(await Promise.all(unique.map((path) => attachmentIo(async () =>
      [path, isAbsolute(path) && await stat(path).then(() => true, () => false)] as const))))
  })
  ipcMain.handle(IPC.showInFolder, (_e, p: unknown) => {
    if (typeof p !== 'string' || !p.trim()) return
    const target = expandHome(p.trim())
    if (isAbsolute(target) && existsSync(target)) shell.showItemInFolder(target)
  })
  ipcMain.handle(IPC.updateGetState, () => appUpdater.getState())
  ipcMain.handle(IPC.updateCheck, (_e, force?: unknown) => appUpdater.checkForUpdates({ silent: false, force: force === true }))
  ipcMain.handle(IPC.updateDownload, () => appUpdater.downloadUpdate())
  ipcMain.handle(IPC.updateCancel, () => appUpdater.cancelDownload())
  ipcMain.handle(IPC.updateInstall, shutdown.installUpdate)
  ipcMain.handle(IPC.updateRevealInstaller, () => appUpdater.revealDownloadedInstaller())

  // ---- Routine Sentinel: scheduled routines run as background chats opened by the renderer ----
  // Keeps the Mac awake while any routine is in flight (one blocker shared by all tokens).
  const routineAwake = (() => {
    const tokens = new Set<string>()
    let blockerId: number | null = null
    const sync = (): void => {
      if (tokens.size && blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension')
      else if (!tokens.size && blockerId !== null) {
        if (powerSaveBlocker.isStarted(blockerId)) powerSaveBlocker.stop(blockerId)
        blockerId = null
      }
    }
    return {
      acquire: (token: string) => { tokens.add(token); sync() },
      release: (token: string) => { tokens.delete(token); sync() }
    }
  })()
  const pendingRoutineLaunches = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  const launchRoutine = (spec: RoutineTaskSpec, threadId: string, turnId: string): Promise<void> => {
    const profile = snapshot().profiles.find((entry) => entry.id === spec.profileId && entry.loggedIn)
    if (!profile) return Promise.reject(new Error('Routine account is unavailable'))
    const w = getWindow()
    if (!w || w.isDestroyed()) return Promise.reject(new Error('Routine needs the app window'))
    const request: RoutineLaunchRequest = {
      requestId: randomUUID(), threadId, turnId, projectDir: spec.projectDir, title: 'Routine · ' + spec.name, prompt: spec.prompt,
      driver: { profileId: profile.id, kind: profile.kind, name: profile.name, model: spec.model ?? (profile.defaultModel || null) }
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRoutineLaunches.delete(request.requestId)
        reject(new Error('Routine launch timed out'))
      }, 30_000)
      pendingRoutineLaunches.set(request.requestId, { resolve, reject, timer })
      w.webContents.send(IPC.sentinelLaunchRoutine, request)
    })
  }
  ipcMain.handle(IPC.sentinelRoutineLaunched, (_e, requestId: unknown, error: unknown) => {
    const pending = typeof requestId === 'string' ? pendingRoutineLaunches.get(requestId) : undefined
    if (!pending) return
    pendingRoutineLaunches.delete(requestId as string)
    clearTimeout(pending.timer)
    if (typeof error === 'string' && error) pending.reject(new Error(error))
    else pending.resolve()
  })
  const sentinel = new RoutineScheduler(app.getPath('userData'), {
    launch: async (spec, threadId, turnId) => {
      if (shutdown.sendsPaused() || !(await stat(spec.projectDir).catch(() => null))?.isDirectory()) {
        throw new Error('Routine workspace unavailable')
      }
      allowRoot(spec.projectDir)
      await launchRoutine(spec, threadId, turnId)
    },
    acquire: (token) => routineAwake.acquire(token),
    release: (token) => routineAwake.release(token),
    alert: (receipt, name) => {
      const outcome = receipt.outcome
      void notifyDesktopCi(name, t(`sentinel.outcome.${outcome}`)).catch(() => {})
    },
    changed: sentinelChanged,
    stopPaused: (threadId) => orchestrator.stop(threadId),
    orphanCleanedCount: (threadId) => registry?.cleanedCount(threadId) ?? 0,
    redact: redactEvidenceCommand
  })
  routineScheduler = sentinel
  sentinel.start()
  const sentinelId = (input: unknown): string => {
    if (typeof input !== 'string' || !/^[\w-]{1,128}$/.test(input)) throw new Error('Invalid Sentinel ID')
    return input
  }
  ipcMain.handle(IPC.sentinelProcesses, async () => {
    await registry?.scanLeftovers()
    const stalls = stallWatchdog.current()
    return { entries: registry?.processes(new Set(stalls.map((s) => s.stepId))) ?? [], stalls, alerts: readSettings().sentinelAlerts !== false }
  })
  ipcMain.handle(IPC.sentinelCleanOrphans, (_e, pids: unknown) => {
    if (!Array.isArray(pids) || pids.length > 128 || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 1)) {
      throw new Error('Invalid process list')
    }
    return registry?.cleanOrphans(pids) ?? 0
  })
  ipcMain.handle(IPC.sentinelRoutines, () => sentinel.routines())
  ipcMain.handle(IPC.sentinelSaveRoutine, async (_e, input: unknown) => {
    const spec = parseRoutineSpec(input)
    if (!hasProfile(spec.profileId) || !(await stat(spec.projectDir).catch(() => null))?.isDirectory()) throw new Error('Invalid routine account or workspace')
    return sentinel.save(spec)
  })
  ipcMain.handle(IPC.sentinelDeleteRoutine, (_e, id: unknown) => sentinel.remove(sentinelId(id)))
  ipcMain.handle(IPC.sentinelRunRoutine, (_e, id: unknown) => sentinel.run(sentinelId(id)))
  ipcMain.handle(IPC.sentinelReceipts, (_e, id: unknown) => sentinel.receipts(sentinelId(id)))
  ipcMain.handle(IPC.sentinelRestartStep, (_e, threadId: unknown, stepId: unknown) =>
    orchestrator.restartStalledStep(sentinelId(threadId), sentinelId(stepId)))
  // Project Continuity: computed only for the project the renderer is showing, on request.
  const continuity = new ProjectContinuity({
    summaries: () => chatStore.getSummariesSnapshot(),
    loadThread: (id) => chatStore.loadThread(id),
    isRunning: (threadId) => orchestrator.hasActiveTurn(threadId),
    git: async (projectDir) => {
      const status = await gitStatus(projectDir, true)
      if (!status.ok || !status.repo) return null
      const [log, porcelainOutput] = await Promise.all([
        gitLog(projectDir, 5),
        status.dirty ? git(status.repoPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).catch(() => null) : Promise.resolve('')
      ])
      const files = porcelainOutput === null ? null : parseStatus(porcelainOutput)
      return {
        branch: status.branch,
        recentCommits: log.ok ? log.commits.map((commit) => ({ sha: commit.shortHash, subject: commit.subject, authoredAt: commit.timestamp })) : [],
        // Count files, not states: `unstaged` already includes untracked files and an `MM` file is both staged and unstaged.
        dirtyFilesCount: files ? files.length : Math.max(status.staged, status.unstaged),
        dirtySample: (files ?? []).slice(0, 5).map((file) => ({ path: file.path, status: file.xy.trim() || file.xy }))
      }
    },
    processes: async () => {
      const stalls = stallWatchdog.current()
      return registry?.processes(new Set(stalls.map((s) => s.stepId))) ?? []
    },
    routines: () => sentinel.routines(),
    receipts: (id) => { try { return sentinel.receipts(id) } catch { return [] } },
    missingTurns: (threadId) => vault.knownMissingTurns(threadId),
    exists: (path) => existsSync(path)
  })
  const continuityDir = (input: unknown): string => {
    if (typeof input !== 'string' || input.length > 4096 || !isAbsolute(input)) throw new Error('Invalid project folder')
    try { if (statSync(input).isDirectory()) return input } catch { /* Reported below. */ }
    throw new Error('Project folder unavailable')
  }
  ipcMain.handle(IPC.projectContinuity, (_e, projectDir: unknown, force: unknown) =>
    continuity.snapshot(continuityDir(projectDir), force === true))
  ipcMain.handle(IPC.projectRevealArtifact, (_e, projectDir: unknown, path: unknown) => {
    // Only a path the latest overview listed for this project can be revealed.
    if (typeof path !== 'string' || !continuity.isShownArtifact(continuityDir(projectDir), path)) throw new Error('Unknown artifact')
    shell.showItemInFolder(path)
  })
  ipcMain.handle(IPC.sentinelSetAlerts, (_e, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid alert preference')
    writeSettings({ sentinelAlerts: enabled })
    sentinelChanged()
  })

  ipcMain.handle(IPC.appInfo, (): AppInfo => {
    const s = shellEnvStatus()
    return {
      userData: app.getPath('userData'),
      realHome,
      shellEnvSource: s.source,
      shellEnvError: s.error,
      path: getBaseEnv().PATH ?? '',
      electron: process.versions.electron,
      node: process.versions.node,
      nodeRuntime: cliNodeRuntime(findOnPath('node')),
      chrome: process.versions.chrome,
      version: app.getVersion(),
      arch: process.arch,
      osVersion: process.getSystemVersion(),
      claudeDirs: claudeDirs().map((n) => `~/${n}`)
    }
  })

  return { ptys, orchestrator, editorWatcher, workspaceWatcher, sentinel, startupEngineSync, broadcastAll: broadcast }
}

const setupIO = { read: readSettings, write: writeSettings }
/** Setup commands in flight, by chat: Stop aborts them, merge/discard wait for them. */
const setupRuns = new Map<string, AbortController>()

/** Runs the project's setup command in the chat's (new or rebuilt) worktree; null when none is set. */
async function runThreadWorktreeSetup(threadId: string, projectDir: string): Promise<WorktreeSetupResult | null> {
  const command = getSetupCommand(setupIO, projectDir)
  const cwd = command ? resolveThreadWorktree(threadWorktreesRoot(), threadId, projectDir) : null
  if (!command || !cwd || setupRuns.has(threadId)) return null
  const controller = new AbortController()
  setupRuns.set(threadId, controller)
  try {
    return await runSetupCommand({ command, cwd, env: getBaseEnv(), signal: controller.signal })
  } finally {
    setupRuns.delete(threadId)
  }
}

/**
 * Rebuilds a chat's recorded worktree if its folder is gone (then runs the setup command);
 * throws instead of letting the turn fall back to the main tree.
 */
async function ensureThreadWorktree(threadId: string, projectDir: string, recorded: { branch?: unknown; baseRef?: unknown; baseCommit?: unknown }): Promise<WorktreeSetupResult | null> {
  if (resolveThreadWorktree(threadWorktreesRoot(), threadId, projectDir)) return null
  try {
    const restored = await restoreThreadWorktree({
      root: threadWorktreesRoot(), threadId, projectDir,
      branch: typeof recorded.branch === 'string' ? recorded.branch : '',
      baseRef: typeof recorded.baseRef === 'string' ? recorded.baseRef : '',
      baseCommit: typeof recorded.baseCommit === 'string' ? recorded.baseCommit : ''
    })
    allowRoot(restored.path)
  } catch (error) {
    throw new Error(t('main.worktreeLost', { error: worktreeErrorText(error) }))
  }
  return runThreadWorktreeSetup(threadId, projectDir)
}

function worktreeErrorText(error: unknown): string {
  if (error instanceof ThreadWorktreeError) {
    const key = ({
      'not-git-repo': 'main.worktreeNotRepo',
      'bad-base-ref': 'main.worktreeBadBase',
      'branch-exists': 'main.worktreeBranchExists',
      'branch-missing': 'main.worktreeBranchMissing',
      'already-exists': 'main.worktreeFolderBlocked'
    } as const)[error.code as 'not-git-repo' | 'bad-base-ref' | 'branch-exists' | 'branch-missing' | 'already-exists']
    if (key) return t(key)
  }
  return error instanceof Error ? error.message : String(error)
}
