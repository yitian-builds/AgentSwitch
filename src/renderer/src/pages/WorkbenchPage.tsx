import type { DoctorAction } from '@shared/contextDoctor'
import { AUTO_MODEL_ID, isAutoModel, pickModelForTier, supportsAutoRouting } from '@shared/modelRouter'
import { ContextDoctorPopover, showContextCost, useContextDiagnosis } from '../components/ContextDoctor'
import { RelayCard } from '../components/RelayCard'
import type { RelayReason } from '@shared/relay'
import { SentinelNotice, SentinelVerification } from '../components/RoutineSentinel'
import { VaultBanner } from '../components/SessionVault'
import { PrChecksBadge } from '../components/PrChecksBadge'
import { isPermissionModeSupported, resolvePermissionMode } from '@shared/providerCapabilities'
import { lazy, memo, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type SetStateAction } from 'react'
import { readCodeEditorSelection } from '../lib/editorSelectionBridge'
import type { CheckpointStatus, RewindPlan } from '@shared/checkpoints'
import type { OutputFileRef } from '@shared/chat'
import { noteRangeLabel, type ReviewNote } from '@shared/reviewNotes'
import { restoreReviewNotes, setReviewNotesAttached, takeAttachedReviewNotes, useReviewNotes } from '../state/reviewNotes'
import { deriveRelativePath, extractMarkdownImageTargets, findMatchingOutputFile, isPreviewableImagePath, joinPosixRelative, outputRefsForMessage, prepareOutputFilePills, resolveOutputFileCandidates } from '@shared/fileResolve'
import { defaultContextWindowFor, getProviderCapabilities } from '@shared/providerCapabilities'
import type { AutoApprove, ModelOption, ProfileId, ProfileState, RepoBranches, ThreadWorktree, ThreadWorktreeLost, ThreadWorktreeMergeMode, ThreadWorktreeMergeResult, ThreadWorktreeStatus } from '@shared/types'
import { AnchoredPopover } from '../components/AnchoredPopover'
import { ComposerAddMenu, insertComposerTrigger } from '../components/ComposerAddMenu'
import { CapabilityStoreButton, ComposerToolbar, countEnabledNeedsAuth } from '../components/ComposerToolbar'
import { QuickSkillsButton, QuickSkillsPopover } from '../components/Extensions'
import { FileSearchMenu } from '../components/FileSearchMenu'
import {
  catalogPins, catalogToOverview, COMPOSER_INSERT_EVENT, countEnabledKind, pinKeyToId, recordGlobalRecent, requestStoreView, setCapabilityPinned,
  setMcpProfile, useCapabilities, useGlobalRecent
} from '../state/capabilities'
import { ComposerMcpPanel } from '../components/ComposerMcpPanel'
import { ComposerSkillsPanel } from '../components/ComposerSkillsPanel'
import { useFileSearch, type ComposerFileCandidate } from '../state/useFileSearch'
import { UiModeControl } from '../components/UiModeControl'
import { StarterScenes } from '../components/StarterScenes'
import { ProjectContinuityCard } from '../components/ProjectContinuity'
import { ZeroAccountWizard } from '../components/ZeroAccountWizard'
import { fillStarterPrompt, shouldShowZeroAccountWizard } from '../lib/starterCards'
import { getModeCopyKey, getSimpleEngineNameKey, getUiModeVisibility } from '../lib/uiMode'
import { useAppActions, useAppData, useAppDrawer, useAppLayout, useSortedAccounts } from '../state/AppContext'
import { applyCapabilityInsert, buildCapabilityInsert, buildCommandMenuView, extensionPinKey, hasFriendlyDescription, isEverydayCapability, matchSlashTrigger, scanCapabilityReferences, type QuickCapabilityItem } from '../lib/slashTrigger'
import { handleTitleBarDoubleClick } from '../lib/titleBarZoom'
import { closedComposerPopovers, ComposerPopoverAnchorContext, composerPopoverPosition, updateComposerPopovers } from '../lib/composerPopover'
import {
  clampFileTreeWidth, clampPanelHeight, clampPanelWidth, defaultPanelWidth, EDITOR_CHAT_MIN_W,
  EDITOR_PANEL_DEFAULT_H, EDITOR_PANEL_RESET_RATIO, EDITOR_TREE_DEFAULT_W, setEditorDockPosition,
  shouldAutoCollapseSidebar, TRAFFIC_LIGHT_SAFE_LEFT_PX, type EditorDockPosition, type EditorFileTreePosition
} from '../lib/editorLayout'
import { ENGINE_TONE, EXT_CAPABILITY_TONE, KIND_META, accountBadge, btnPrimary, btnSecondary, desktopToolbarButton, contextMenuWidth, inputCls, menuItemCls, menuSepCls, isReady, isSignedIn, popover } from '../lib/ui'
import { defaultHint, effectiveModel, modelLabel, resolveSpec, withEffort } from '../lib/models'
import { KindAvatar, Modal, ModalBody, ModalFooter, ProfileAvatar } from '../components/common'
import { AttachmentViewer } from '../components/AttachmentViewer'
import { attachmentPaths, MissingFile, usePathsExist, type PathExistence } from '../components/FilePreview'
import { AttachmentBar, attachmentTitle } from '../components/AttachmentBar'
import { stripMarks } from '@shared/markers'
import { kiroMentions, maskCode } from '@shared/mentions'
import { prepareUserMarkdown } from '../lib/userMarkdown'
import { EffortBar } from '../components/EffortBar'
import { QuotaDot } from '../components/QuotaDot'
import { estimateMessageCost, fmtTokens, useUsage } from '../state/usage'
import { ActivityBar, LiveProgress, PermissionCard, ThinkingCard, UsageLine } from '../components/Process'
import { CHANGES_PANEL_MIN_W, ChangesPanel, Counts, useFileChanges } from '../components/ChangesPanel'
import { QuickOpenModal } from '../components/QuickOpenModal'
import { useCodeEditor } from '../state/useCodeEditor'
import { useWindowActive } from '../state/workspaceIoGate'

const CodeEditorPanel = lazy(() => import('../components/CodeEditorPanel').then((m) => ({ default: m.CodeEditorPanel })))
import { gitConflictLabel } from '../components/GitConflicts'
import { ProjectBar } from '../components/ProjectBar'
import { GitBranchMenu, GitSyncBar } from '../components/GitBranchMenu'
import { PullRequestDialog, PullRequestLogin, PullRequestMenu, type PullRequestModalState } from '../components/PullRequestMenu'
import { useProjectGit } from '../state/useProjectGit'
import { CheckpointUndo, useCheckpoints } from '../components/CheckpointUndo'
import { CollapsibleBody } from '../components/CollapsibleBody'
import { escLayers, useEscape } from '../lib/escStack'
import { COMPOSER_MAX_HEIGHT, composerEscapeAction, nextComposerExpanded, showComposerExpand } from '../lib/composerExpand'
import { applyFileReference, insertFileReferenceAtCaret, matchFileTrigger, type FileTrigger } from '../lib/fileMention'
import { attachmentRefLabel, COMPOSER_ATTACHMENT_LIMIT, formatLineRangeSuffix, mergeAttachments, removeFileReferences, scanFileReferences, type FileLineRange, type FileReferenceSpan } from '@shared/fileReferences'
import { scrollListTo } from '../lib/scrollList'
import {
  CHAT_SCROLL_BOTTOM_THRESHOLD_PX,
  clearProgrammaticScroll,
  clearUserUpwardIntent,
  createChatScrollState,
  disengageStickToBottom,
  engageStickToBottom,
  hasScrollableUpwardAncestor,
  markProgrammaticScrollToBottom,
  markUserUpwardIntent,
  shouldSnapOnResize,
  syncScrollMetrics,
  transitionOnScroll,
  transitionOnThreadSwitch,
  type ChatScrollState,
  type ScrollMetrics
} from '../lib/chatScroll'
import { shouldShowTaskSummaryBar, TASK_SUMMARY_IDLE_MS } from '../lib/taskSummaryNotice'
import { loadInputHistory, pushInputHistory, stepInputHistory, type HistoryCursor } from '../lib/inputHistory'
import {
  CACHE_COLD_GAP_MS,
  CACHE_COLD_MIN_TOKENS,
  computeContextNotice,
  computeContextState,
  isCompactCommand,
  makeCompactSlashItem,
  type ContextNoticeDismissal
} from '../lib/compactCommand'
import { useStartThread } from '../state/threads'
import { CacheColdBanner } from '../components/CacheColdBanner'
import { InterruptedBanner, buildInterruptedResumePrompt, deriveInterruptedTurn } from '../components/InterruptedBanner'
import { Markdown, MarkdownBase, OutputImage, OutputVideo } from '../components/Markdown'
import { MediaGalleryModal } from '../components/MediaGalleryModal'
import { fileUrl, isVideoPath } from '../lib/fileUrl'
import { collectThreadMedia, findMediaIndex, isAttachmentMedia, isAttachmentVideo, type MediaGalleryItem, type MediaTarget } from '../lib/mediaGallery'
import { TurnNavigator } from '../components/TurnNavigator'
import { IconAlert, IconArchive, IconBranch, IconArrowRight, IconArrowUp, IconAt, IconChat, IconCheck, IconChevronDown, IconClock, IconCompact, IconCopy, IconDiff, IconEdit, IconFile, IconFolder, IconFolderTree, IconLock, IconMaximize, IconMinimize, IconPlus, IconQuote, IconRefresh, IconSidebar, IconSparkle, IconStop, IconTerminal, IconUndo, IconX, Spinner } from '../components/icons'
import { findModel, getModelList, loadModels, useModels, useModelsVersion } from '../state/models'
import { computeExpandedWindowForMessage } from '../lib/chatSearchUi'
import {
  activeThread,
  setThreadAutoApprove,
  clearPendingMessageJump,
  clearQueuedMessages,
  clearSuggestion,
  continueInNewThread,
  continueQueuedMessages,
  compactContext,
  applyContextRelay,
  dismissContextCost,
  dismissInterruptedTurn,
  editQueuedMessage,
  exportHandoff,
  getThread,
  isThreadBusy,
  leaveThreadWorktree,
  lastSpeaker,
  loadHistory,
  newThread,
  rebindThreadProject,
  removeQueuedMessage,
  rewindThread,
  selectThread,
  skipHandoff,
  threadMessages,
  onExternalSync,
  resolvePause,
  send,
  stop,
  stopStep,
  toAttachment,
  unarchiveThread,
  updateThread,
  useChat,
  usePendingMessageJump,
  type Activity,
  type AgentRef,
  type AssistantMessage,
  type Attachment,
  type MessageQuote,
  type SystemMessage,
  type Thread,
  type UserMessage,
  NEW_DRAFT,
  clearComposerDraft,
  composerDraft,
  saveComposerDraft
} from '../state/chat'
import { fmtAgo, fmtDuration, t, tNode, useI18n } from '../state/i18n'
import { isPendingPermission } from '../state/permissionState'
import { stripLatest } from '@shared/i18n'
import { patchDraft, pickDriver, useDraft, type DraftCtx } from '../state/draft'
import { sendKeys, setSetting, useSettings } from '../state/settings'

type Ctx = DraftCtx

const shortPath = (p: string) => p.replace(/^\/Users\/[^/]+/, '~')
const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p
const fmtDur = fmtDuration
const pad2 = (n: number) => String(n).padStart(2, '0')
/** Message time: today HH:mm · 昨天 HH:mm · MM-DD HH:mm (hover: full). */
function msgTime(ts: number): string {
  const d = new Date(ts)
  const day = new Date()
  day.setHours(0, 0, 0, 0)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (ts >= day.getTime()) return hm
  if (ts >= day.getTime() - 86400_000) return t('time.yesterday', { time: hm })
  return `${d.getFullYear() !== day.getFullYear() ? d.getFullYear() + '-' : ''}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}
const fullTime = (ts: number) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function makeQuote(msg: UserMessage | AssistantMessage): MessageQuote | null {
  const raw = msg.role === 'user' ? msg.text : stripMarks(msg.content)
  const excerpt = raw.replace(/\r\n/g, '\n').trim()
  if (!excerpt) return null
  const capped = excerpt.length > 360 ? excerpt.slice(0, 360).trimEnd() + '…' : excerpt
  return {
    messageId: msg.id,
    role: msg.role,
    author: msg.role === 'user' ? t('chat.mdYou') : msg.agent.name,
    excerpt: capped
  }
}

/** `@Name` or `@Name(model)` tokens for the given accounts, in text order (code blocks / inline code skipped). */
function parseMentions(text: string, accounts: ProfileState[], files: FileReferenceSpan[]): { p: ProfileState; model: string | null; index: number; length: number }[] {
  const out: { p: ProfileState; model: string | null; index: number; length: number }[] = []
  const taken: [number, number][] = files.map(({ start, end }) => [start, end])
  const plain = maskCode(text)
  for (const p of [...accounts].sort((a, b) => b.name.length - a.name.length)) {
    const re = new RegExp('@' + escapeRe(p.name) + '(?:\\(([^)\\s]+)\\))?', 'g')
    for (const m of plain.matchAll(re)) {
      const s = m.index!
      if (taken.some(([a, b]) => s < b && s + m[0].length > a)) continue
      taken.push([s, s + m[0].length])
      out.push({ p, model: m[1] ?? null, index: s, length: m[0].length })
    }
  }
  const kiro = accounts.find((account) => account.kind === 'kiro' && isSignedIn(account))
  if (kiro) {
    for (const match of kiroMentions(plain)) {
      const index = match.index!
      const length = match[0].length
      if (!taken.some(([a, b]) => index < b && index + length > a)) out.push({ p: kiro, model: match[1] ?? null, index, length })
    }
  }
  return out.sort((a, b) => a.index - b.index)
}

/**
 * Text of the composer mirror: plain runs as-is, mentions as accent capsules. The capsule
 * background reaches past the glyphs through box-shadow only (no padding / margin), so every
 * character keeps the exact position it has in the textarea above and the caret lines up.
 */
function mirrorSegments(text: string, spans: { index: number; length: number; capability?: QuickCapabilityItem['type'] }[]): ReactNode[] {
  const out: ReactNode[] = []
  let at = 0
  for (const s of spans) {
    if (s.index < at) continue
    const tone = s.capability ? EXT_CAPABILITY_TONE[s.capability] : undefined
    if (s.index > at) out.push(text.slice(at, s.index))
    out.push(
      <span key={s.index} spellCheck={false} className={tone ? `capability-capsule ${tone.soft} ${tone.text}` : 'mention-capsule text-accent'}>
        {text.slice(s.index, s.index + s.length)}
      </span>
    )
    at = s.index + s.length
  }
  if (at < text.length) out.push(text.slice(at))
  // a trailing newline only gets its own line box when something follows it
  out.push('\u200b')
  return out
}

/**
 * Context window when the CLI doesn't report one (tokens). Claude: 200k, or 1M for `[1m]`
 * variants; Codex: 272k (its runs normally report the real window); Gemini and Reasonix: 1M.
 */
function contextWindow(kind: ProfileState['kind'], model: string | null): number {
  return defaultContextWindowFor(kind, model)
}

function DebugTerminalButton() {
  const { info } = useAppData()
  const { drawer } = useAppDrawer()
  const { openDrawer, closeDrawer } = useAppActions()
  return (
    <button
      onClick={() => (drawer.open ? closeDrawer() : openDrawer())}
      className={`${desktopToolbarButton} relative w-7 justify-center`}
      aria-pressed={drawer.open}
      title={
        t('nav.debugLog') +
        (info
          ? '\n' +
            (info.shellEnvSource === 'login' ? t('nav.shellLogin') : info.shellEnvSource === 'cache' ? t('nav.shellCache') : t('nav.shellFallback', { error: info.shellEnvError ?? '' }))
          : '')
      }
    >
      <IconTerminal size={15} className={drawer.open ? 'text-accent' : 'text-cap-agents'} />
      {info && <span className={`absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${info.shellEnvSource === 'fallback' ? 'bg-orange' : 'bg-green'}`} />}
    </button>
  )
}

export const WorkbenchPage = memo(function WorkbenchPage() {
  const { byId, profiles, info, loaded } = useAppData()
  const { sidebarOpen, trafficLightOwner, editorLayout: layout } = useAppLayout()
  const { confirm, toast, navigate, openSettings, setSidebarOpen, toggleSidebar, setEditorLayout, setEditorMaximized, setWorkspaceEditorOpen } = useAppActions()
  const settings = useSettings()
  const { uiMode, showGitTools } = settings
  const visibility = getUiModeVisibility(uiMode, settings)
  const developer = visibility.sidebarEngineering
  const chat = useChat()
  const thread = activeThread(chat)
  const sorted = useSortedAccounts()

  // settings for a conversation that hasn't been created yet (no thread selected)
  const draft = useDraft()

  const ctx: Ctx = thread ?? draft
  const update = (patch: Partial<Ctx>) => (thread ? updateThread(thread.id, patch) : patchDraft(patch))

  // participants default to every signed-in account when unset
  const participants = ctx.participants.length ? ctx.participants.filter((id) => byId(id)) : sorted.filter(isSignedIn).map((p) => p.id)
  const driverP = pickDriver(ctx, sorted, participants)
  const driverModel = ctx.driver.profileId === driverP?.id ? ctx.driver.model : null
  const setDriver = (id: ProfileId, model: string | null) =>
    update({ driver: { profileId: id, model }, participants: participants.includes(id) ? participants : [...participants, id] })

  // Started chats change their folder through rebind so old CLI sessions cannot resume there.
  const projectLocked = !!thread && (!!thread.imported || thread.messages.some((m) => m.role === 'user'))
  const [previewRevision, refreshPreviews] = useReducer((n: number) => n + 1, 0)
  const projectDir = ctx.projectDir
  // A chat running in its own worktree: files, Git and changes come from there, not the main checkout.
  const activeWorktree = thread?.worktree?.state === 'active' ? thread.worktree : null
  const workDir = activeWorktree && thread?.workdir ? thread.workdir : ctx.projectDir
  const sourceProjectDir = thread?.sourceProjectDir
  const projectExists = usePathsExist(projectDir ? [projectDir] : [], previewRevision)
  const projectMissing = !!thread && (projectDir ? projectExists[projectDir] === false : !!sourceProjectDir)
  const rebinding = useRef(false)
  const threadId = thread?.id
  const canRebindProject = !!thread && !thread.preview && !thread.pause && !isThreadBusy(thread)
  const rebindProject = useCallback(async () => {
    if (!threadId || !canRebindProject || rebinding.current) return
    rebinding.current = true
    try {
      const dir = await window.agentswitch.sys.pickProject(projectMissing ? undefined : projectDir ?? undefined)
      if (dir && rebindThreadProject(threadId, dir)) refreshPreviews()
    } catch (error) {
      toast({ kind: 'error', title: t('proj.rebindFailed'), desc: error instanceof Error ? error.message : String(error) })
    } finally {
      rebinding.current = false
    }
  }, [threadId, canRebindProject, projectMissing, projectDir, toast])
  const onRebindProject = useMemo(() => canRebindProject ? () => void rebindProject() : undefined, [canRebindProject, rebindProject])
  const startThread = useStartThread()
  const pickProject = async () => {
    if (projectLocked) return
    const dir = await window.agentswitch.sys.pickProject(ctx.projectDir ?? undefined)
    if (dir) update({ projectDir: dir })
  }

  const scroller = useRef<HTMLDivElement>(null)
  const scrollerContent = useRef<HTMLDivElement>(null)
  const scrollStateRef = useRef<ChatScrollState>(createChatScrollState(threadId ?? null))
  const smoothScrollingRef = useRef(false)
  const snapRafRef = useRef<number | null>(null)
  const clearProgrammaticRafRef = useRef<number | null>(null)
  const clearUpwardIntentRafRef = useRef<number | null>(null)
  const scrollTimer = useRef<number | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [composerH, setComposerH] = useState(150)
  const prependOffset = useRef<{ threadId: string | undefined; height: number; top: number } | null>(null)
  const readScrollMetrics = (el: HTMLElement): ScrollMetrics => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight
  })
  const cancelScheduledScrollWork = useCallback(() => {
    if (snapRafRef.current !== null) {
      window.cancelAnimationFrame(snapRafRef.current)
      snapRafRef.current = null
    }
    if (clearProgrammaticRafRef.current !== null) {
      window.cancelAnimationFrame(clearProgrammaticRafRef.current)
      clearProgrammaticRafRef.current = null
    }
    if (clearUpwardIntentRafRef.current !== null) {
      window.cancelAnimationFrame(clearUpwardIntentRafRef.current)
      clearUpwardIntentRafRef.current = null
    }
    if (scrollTimer.current !== null) {
      window.clearTimeout(scrollTimer.current)
      scrollTimer.current = null
    }
    smoothScrollingRef.current = false
  }, [])
  const snapToBottomInstant = useCallback(() => {
    const el = scroller.current
    if (!el) return
    if (scrollTimer.current !== null) {
      window.clearTimeout(scrollTimer.current)
      scrollTimer.current = null
    }
    smoothScrollingRef.current = false
    const beforeMetrics = readScrollMetrics(el)
    const targetTop = Math.max(0, beforeMetrics.scrollHeight - beforeMetrics.clientHeight)
    const willChange = Math.abs(targetTop - beforeMetrics.scrollTop) > 1
    scrollStateRef.current = markProgrammaticScrollToBottom(scrollStateRef.current, beforeMetrics, {
      expectScrollEvent: willChange,
      instant: true
    })
    setAtBottom(true)
    if (willChange) {
      el.scrollTop = el.scrollHeight
      if (clearProgrammaticRafRef.current !== null) window.cancelAnimationFrame(clearProgrammaticRafRef.current)
      clearProgrammaticRafRef.current = window.requestAnimationFrame(() => {
        clearProgrammaticRafRef.current = null
        scrollStateRef.current = clearProgrammaticScroll(scrollStateRef.current)
      })
    }
  }, [])
  const scheduleSnapToBottom = useCallback(() => {
    if (snapRafRef.current !== null) return
    snapRafRef.current = window.requestAnimationFrame(() => {
      snapRafRef.current = null
      if (!scrollStateRef.current.stickToBottom || prependOffset.current) return
      snapToBottomInstant()
    })
  }, [snapToBottomInstant])
  const engageAutoScroll = useCallback(() => {
    scrollStateRef.current = engageStickToBottom(scrollStateRef.current)
    setAtBottom(true)
  }, [])
  const disengageAutoScroll = useCallback(() => {
    cancelScheduledScrollWork()
    scrollStateRef.current = disengageStickToBottom(scrollStateRef.current)
  }, [cancelScheduledScrollWork])
  const scrollToBottom = useCallback(() => {
    const el = scroller.current
    if (!el) return
    cancelScheduledScrollWork()
    const metrics = readScrollMetrics(el)
    const targetTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
    const willChange = Math.abs(targetTop - metrics.scrollTop) > 1
    scrollStateRef.current = markProgrammaticScrollToBottom(scrollStateRef.current, metrics, {
      expectScrollEvent: willChange,
      instant: false
    })
    setAtBottom(true)
    if (!willChange) return
    smoothScrollingRef.current = true
    scrollTimer.current = window.setTimeout(() => {
      scrollTimer.current = null
      smoothScrollingRef.current = false
      scrollStateRef.current = clearProgrammaticScroll(scrollStateRef.current)
      if (scrollStateRef.current.stickToBottom) snapToBottomInstant()
    }, 650)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [cancelScheduledScrollWork, snapToBottomInstant])
  const messages = useMemo(() => threadMessages(thread), [thread?.messages, thread?.history])
  const [messageWindow, setMessageWindow] = useState({ threadId, count: 30 })
  const firstVisible = Math.max(0, messages.length - (messageWindow.threadId === threadId ? messageWindow.count : 30))
  const pendingJump = useRef<string | null>(null)
  const showEarlier = () => {
    const el = scroller.current
    if (!firstVisible || !el || prependOffset.current) return
    disengageAutoScroll()
    prependOffset.current = { threadId, height: el.scrollHeight, top: el.scrollTop }
    setMessageWindow({ threadId, count: messages.length - firstVisible + 30 })
  }
  const [flashingAnchorId, setFlashingAnchorId] = useState<string | null>(null)
  const flashTimerRef = useRef<number | null>(null)
  const [flashingMessageId, setFlashingMessageId] = useState<string | null>(null)
  const messageFlashTimerRef = useRef<number | null>(null)
  const pendingMessageJump = usePendingMessageJump()
  const scrollToTurn = useCallback((anchorId: string) => {
    const el = scroller.current
    if (!el) return
    const target = el.querySelector<HTMLElement>(`[data-turn-anchor="${CSS.escape(anchorId)}"]`)
    if (!target) return
    disengageAutoScroll()
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setFlashingAnchorId(null)
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    window.requestAnimationFrame(() => {
      setFlashingAnchorId(anchorId)
      flashTimerRef.current = window.setTimeout(() => {
        setFlashingAnchorId(null)
        flashTimerRef.current = null
      }, 850)
    })
  }, [disengageAutoScroll])
  const jumpToTurn = useCallback((anchorId: string) => {
    const index = messages.findIndex((message) => message.id === anchorId)
    if (index >= 0 && index < firstVisible) {
      pendingJump.current = anchorId
      disengageAutoScroll()
      setMessageWindow({ threadId, count: messages.length - index + 2 })
      return
    }
    scrollToTurn(anchorId)
  }, [disengageAutoScroll, firstVisible, messages, scrollToTurn, threadId])
  useLayoutEffect(() => {
    const jump = pendingJump.current
    if (jump) {
      pendingJump.current = null
      scrollToTurn(jump)
    }
    const previous = prependOffset.current
    prependOffset.current = null
    const el = scroller.current
    if (previous && previous.threadId === threadId && el) {
      el.scrollTop = previous.top + el.scrollHeight - previous.height
      scrollStateRef.current = syncScrollMetrics(scrollStateRef.current, readScrollMetrics(el))
    }
  }, [firstVisible, scrollToTurn, threadId])
  useLayoutEffect(() => {
    if (!pendingMessageJump || !threadId || pendingMessageJump.threadId !== threadId || !thread) return
    if (thread.messageCount !== undefined) return
    if (thread.imported && (!thread.history || thread.historyState === 'loading')) return
    const currentCount = messageWindow.threadId === threadId ? messageWindow.count : 30
    const { targetIndex, nextCount, needsExpansion } = computeExpandedWindowForMessage(
      messages,
      pendingMessageJump.messageId,
      currentCount
    )
    if (targetIndex < 0) {
      clearPendingMessageJump(threadId, pendingMessageJump.messageId)
      return
    }
    if (needsExpansion) {
      disengageAutoScroll()
      setMessageWindow({ threadId, count: nextCount })
      return
    }
    const el = scroller.current
    if (!el) return
    const targetId = pendingMessageJump.messageId
    const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(targetId)}"]`)
    if (!target) return
    clearPendingMessageJump(threadId, targetId)
    disengageAutoScroll()
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setFlashingMessageId(null)
    if (messageFlashTimerRef.current !== null) window.clearTimeout(messageFlashTimerRef.current)
    window.requestAnimationFrame(() => {
      setFlashingMessageId(targetId)
      messageFlashTimerRef.current = window.setTimeout(() => {
        setFlashingMessageId(null)
        messageFlashTimerRef.current = null
      }, 1800)
    })
  }, [
    pendingMessageJump,
    threadId,
    thread,
    messages,
    firstVisible,
    messageWindow.threadId,
    messageWindow.count,
    disengageAutoScroll
  ])
  useEffect(() => () => {
    cancelScheduledScrollWork()
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    if (messageFlashTimerRef.current !== null) window.clearTimeout(messageFlashTimerRef.current)
  }, [cancelScheduledScrollWork])
  const showWizard = thread?.messageCount === undefined && messages.length === 0 && shouldShowZeroAccountWizard(loaded, profiles)
  const wasInWizard = useRef(false)
  useEffect(() => {
    if (showWizard) wasInWizard.current = true
    else if (wasInWizard.current) {
      wasInWizard.current = false
      const ready = profiles.find(isSignedIn)
      if (ready) {
        if (!threadId) patchDraft({ driver: { profileId: ready.id, model: null } })
        toast({ kind: 'success', title: t('wizard.ready') })
      }
    }
  }, [showWizard, profiles, threadId, toast])
  const filePaths = useMemo(() => messages.slice(firstVisible).flatMap((msg) => {
    if (msg.role === 'user') return msg.attachments.flatMap((a) => attachmentPaths(a, projectDir))
    if (msg.role !== 'assistant') return []
    const rawFiles = outputRefsForMessage(msg, projectDir, sourceProjectDir)
      .filter((file) => !file.inlineOnly && !isOutputImage(file) && !isOutputVideo(file))
    return prepareOutputFilePills(rawFiles, projectDir)
      .slice(0, 12)
      .flatMap(({ file }) => resolveOutputFileCandidates(file, projectDir))
  }), [messages, firstVisible, projectDir, sourceProjectDir])
  const [readerOpen, setReaderOpen] = useState(false)
  const codeEditor = useCodeEditor(workDir, developer || readerOpen)
  const openDocument = useCallback((path: string) => {
    if (!developer) setReaderOpen(true)
    codeEditor.openFile(path)
  }, [developer, codeEditor.openFile])
  const editorOpen = developer ? codeEditor.open : readerOpen && codeEditor.open
  useEffect(() => {
    if (developer) setReaderOpen(false)
  }, [developer])
  const layoutRef = useRef<HTMLDivElement>(null)
  const [layoutSize, setLayoutSize] = useState<{ width: number; height: number }>()
  const { fileTreePosition, fileTreeVisible } = layout
  const panelWidth = layout.panelWidth === null
    ? defaultPanelWidth(layoutSize?.width)
    : clampPanelWidth(layout.panelWidth, layoutSize?.width)
  // Keep room for the chat and for the reader controls when the window narrows.
  const dockPosition = developer ? layout.dockPosition : panelWidth >= 300 ? 'right' : 'bottom'
  const editorMaximized = editorOpen && dockPosition === 'maximized'
  const editorOnLeft = editorOpen && dockPosition === 'left'
  const editorOnSide = editorOnLeft || (editorOpen && dockPosition === 'right')
  const editorOnBottom = editorOpen && dockPosition === 'bottom'
  const editorCollapsedByWidth = editorOnSide && layoutSize !== undefined && panelWidth <= 0
  const effectiveEditorOnSide = editorOnSide && !editorCollapsedByWidth
  const panelHeight = clampPanelHeight(layout.panelHeight, layoutSize?.height)
  const treeContainerWidth = effectiveEditorOnSide ? panelWidth - 1 : layoutSize?.width
  const treeWidth = clampFileTreeWidth(layout.fileTreeWidth, treeContainerWidth)
  const changesOverlay = layoutSize !== undefined
    && layoutSize.width - (effectiveEditorOnSide ? panelWidth : 0) < EDITOR_CHAT_MIN_W + CHANGES_PANEL_MIN_W

  const prevEditorOpenRef = useRef(editorOpen)
  useEffect(() => {
    const wasOpen = prevEditorOpenRef.current
    prevEditorOpenRef.current = editorOpen
    if (developer && !wasOpen && editorOpen && shouldAutoCollapseSidebar({
      layoutWidth: layoutSize?.width,
      sidebarOpen,
      dockPosition
    })) {
      setSidebarOpen(false)
    }
  }, [developer, editorOpen, layoutSize?.width, sidebarOpen, dockPosition, setSidebarOpen])

  useLayoutEffect(() => {
    setWorkspaceEditorOpen(developer && editorOpen)
  }, [developer, editorOpen, setWorkspaceEditorOpen])
  useLayoutEffect(() => () => setWorkspaceEditorOpen(false), [setWorkspaceEditorOpen])
  useLayoutEffect(() => {
    const container = layoutRef.current
    if (!container) return
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = container
      setLayoutSize((prior) => prior?.width === width && prior.height === height ? prior : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  const changeDock = (position: EditorDockPosition) => {
    setEditorLayout((prefs) => setEditorDockPosition(prefs, position))
  }
  const changeTreePosition = (position: EditorFileTreePosition | 'hidden') => {
    setEditorLayout((prefs) => ({
      ...prefs,
      fileTreePosition: position === 'hidden' ? prefs.fileTreePosition : position,
      fileTreeVisible: position !== 'hidden'
    }))
  }

  const [quickOpen, setQuickOpen] = useState(false)
  const [searchFocusRequest, setSearchFocusRequest] = useState<{ seq: number; initialQuery?: string } | null>(null)
  useEffect(() => {
    const onShortcutKey = (e: KeyboardEvent) => {
      if (!developer || e.isComposing || e.altKey) return
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      const key = e.key.toLowerCase()
      if (!e.shiftKey && key === 'p') {
        e.preventDefault()
        setQuickOpen(true)
        return
      }
      if (e.shiftKey && key === 'f') {
        e.preventDefault()
        let initialQuery: string | undefined
        const activeEl = document.activeElement
        if (activeEl instanceof HTMLElement) {
          const cmHost = activeEl.closest<HTMLElement>('.cm-editor')
          const selectedText = cmHost ? readCodeEditorSelection(cmHost) : null
          if (selectedText) {
            initialQuery = selectedText
          }
        }
        codeEditor.setOpen(true)
        setEditorLayout((prefs) => (prefs.fileTreeVisible ? prefs : { ...prefs, fileTreeVisible: true }))
        setSearchFocusRequest((prev) => ({ seq: (prev?.seq ?? 0) + 1, initialQuery }))
      }
    }
    window.addEventListener('keydown', onShortcutKey)
    return () => window.removeEventListener('keydown', onShortcutKey)
  }, [developer, codeEditor.setOpen, setEditorLayout])
  const fileExists = usePathsExist(filePaths, previewRevision)
  const [galleryState, setGalleryState] = useState<{ items: MediaGalleryItem[]; index: number } | null>(null)
  const threadMedia = useMemo(
    () => collectThreadMedia(messages, { baseDir: thread?.workdir ?? projectDir, home: info?.realHome ?? null, projectDir, sourceProjectDir }),
    [messages, thread?.workdir, projectDir, info?.realHome, sourceProjectDir]
  )
  const openMedia = useCallback((target: MediaTarget) => {
    const idx = findMediaIndex(threadMedia, target)
    if (idx >= 0) {
      setGalleryState({ items: threadMedia, index: idx })
      return
    }
    const fallbackSrc = target.src ?? (target.path ? fileUrl(target.path) : null)
    if (!fallbackSrc) return
    const fallbackItem: MediaGalleryItem = {
      id: target.path ? `path:${target.path}` : `src:${fallbackSrc}`,
      kind: target.kind ?? (isVideoPath(target.path ?? fallbackSrc) ? 'video' : 'image'),
      name: target.name || 'media',
      src: fallbackSrc,
      path: target.path ?? null,
      mimeType: target.mimeType ?? null
    }
    setGalleryState({ items: [fallbackItem], index: 0 })
  }, [threadMedia])
  const markdownBase = useMemo(() => ({
    baseDir: thread?.workdir ?? projectDir, home: info?.realHome ?? null, projectDir, sourceProjectDir, onRebindProject, onOpenEditorFile: openDocument, onOpenMedia: openMedia, revision: previewRevision
  }), [thread?.workdir, projectDir, info?.realHome, sourceProjectDir, onRebindProject, openDocument, openMedia, previewRevision])
  const checkpoints = useCheckpoints(thread?.id)
  const checkpointReplies = useMemo(() => {
    const turns = new Map(checkpoints.turns?.map(({ turnId, status }) => [turnId, status]))
    const replies = new Map<string, CheckpointStatus>()
    for (const message of [...messages].reverse()) {
      if (message.role !== 'assistant' || message.status === 'queued' || ((message.status === 'stopped' || message.status === 'interrupted') && !message.startedAt)) continue
      const status = turns.get(message.turnId)
      if (status) {
        replies.set(message.id, status)
        turns.delete(message.turnId)
      }
    }
    return replies
  }, [messages, checkpoints.turns])
  /** Text-only sent prompts for ↑/↓ recall: current thread's user messages, or recent global prompts in a new chat. */
  const inputHistory = useMemo(() => {
    const out: string[] = []
    for (const m of messages) {
      if (m.role !== 'user') continue
      const s = m.text.trim()
      if (s && out[out.length - 1] !== s) out.push(s)
    }
    return out.length ? out : loadInputHistory()
  }, [messages])
  // the newest turn's replies start expanded; older long replies start folded
  const lastReplyId = useMemo(() => [...messages].reverse().find((m) => m.role === 'assistant')?.id ?? null, [messages])
  const latestTurnId = useMemo(() => [...messages].reverse().find((m) => m.role === 'assistant')?.turnId ?? null, [messages])
  const lockedAutoModel = useMemo(() => {
    if (!driverP || !isAutoModel(effectiveModel(driverModel, driverP))) return null
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'system' && (!m.kind || m.kind === 'compact')) break
      if (m.role === 'assistant' && m.agent.profileId === driverP.id && !m.dispatchedBy) {
        const resolved = (m.actualModel || m.agent.model || '').trim()
        if (resolved && !isAutoModel(resolved)) return resolved
      }
    }
    return null
  }, [driverP, driverModel, messages])
  const [parallelFoldState, setParallelFoldState] = useState<ParallelFoldState>(() => ({
    foldedBatches: {},
    stepFoldOverrides: {}
  }))
  const toggleBatchFold = useCallback((batchId: string, batchSteps: Pick<AssistantMessage, 'id' | 'batchId' | 'batchMode'>[]) => {
    setParallelFoldState((prev) => toggleParallelBatchFold(prev, batchId, batchSteps))
  }, [])
  const toggleStepFold = useCallback((stepId: string, currentFolded: boolean) => {
    setParallelFoldState((prev) => setParallelStepFolded(prev, stepId, !currentFolded))
  }, [])
  const jumpToParallelStep = useCallback((stepId: string) => {
    disengageAutoScroll()
    setParallelFoldState((prev) => setParallelStepFolded(prev, stepId, false))
    setFlashingMessageId(stepId)
    requestAnimationFrame(() => {
      const el = scroller.current
      if (!el) return
      const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(stepId)}"]`)
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }, [disengageAutoScroll])
  // imported history is not persisted: re-read it from the CLI files when the thread opens
  useEffect(() => {
    if (!thread?.imported || thread.history || thread.historyState) return
    const p = byId(thread.imported.profileId)
    if (!p) return // wait for account names (or the account was removed: nothing to resume with)
    void loadHistory(thread.id, { profileId: p.id, name: p.name, kind: p.kind, model: null })
  }, [thread?.id, thread?.imported, thread?.history, thread?.historyState, byId])

  // ---- cross-model handoff: the driver switched away from the latest speaker's native session
  const speaker = thread ? lastSpeaker(thread) : null
  const srcP = speaker ? byId(speaker.profileId) : undefined
  const sameNativeSession =
    !!driverP &&
    !!speaker &&
    (speaker.profileId === driverP.id ||
      (!!srcP && srcP.kind === driverP.kind && !!srcP.sessionStoreKey && srcP.sessionStoreKey === driverP.sessionStoreKey))
  const handoffNeeded =
    !!thread &&
    !!driverP &&
    !!speaker &&
    !isThreadBusy(thread) &&
    !sameNativeSession &&
    thread.handoff?.to !== driverP.id &&
    !(thread.handoffSkip ?? []).includes(driverP.id)
  const handoffReady = !!thread?.handoff && !!driverP && thread.handoff.to === driverP.id && !isThreadBusy(thread)
  const handoffFailed = !!thread?.handoffFailed && thread.handoffFailed.to === driverP?.id
  const srcOk = !!srcP && isReady(srcP)
  const [exporting, setExporting] = useState(false)
  const startHandoff = () => {
    if (!thread || !driverP || !srcP || !speaker) return
    engageAutoScroll()
    void send(thread.id, {
      text: t('wb.handoffText', { name: driverP.name }),
      attachments: [],
      driver: { ...ref(srcP, null), model: speaker.model },
      mentions: [],
      participants,
      projectDir: ctx.projectDir,
      handoffTo: ref(driverP, driverModel)
    })
  }
  const doExport = async (toNewThread = false, reason: RelayReason = 'manual') => {
    if (!thread || !driverP) return
    setExporting(true)
    try {
      await exportHandoff(thread.id, ref(driverP, driverModel), toNewThread, reason)
    } catch {
      toast({ kind: 'error', title: t('relay.exportFailed') })
    } finally {
      setExporting(false)
    }
  }

  // ---- context notices: ephemeral per-visit dismissal so switching away and returning shows
  // them again while context stays above threshold.
  const [ctxDismissed, setCtxDismissed] = useState<ContextNoticeDismissal | null>(null)
  useEffect(() => {
    setCtxDismissed(null)
  }, [thread?.id])
  const contextStats = useMemo(() => {
    const state = computeContextState(messages, driverP?.id, thread?.carriedMessageCount ?? 0, thread?.imported, thread?.preview)
    // the window the CLI reported (codex, agy ACP) wins; otherwise it follows from the model
    const window = state.reportedWindow || (driverP ? contextWindow(driverP.kind, driverModel ?? state.model) : 0)
    return { ...state, window }
  }, [messages, driverP, driverModel, thread?.carriedMessageCount, thread?.imported, thread?.preview])
  // Wall clock for the cold-cache warning: only ticks while the lead session is large enough to warn about.
  const coldLimit = driverP ? CACHE_COLD_GAP_MS[driverP.kind] : undefined
  const coldCandidate = !!coldLimit && contextStats.lastEndedAt > 0 && contextStats.lastTokens >= CACHE_COLD_MIN_TOKENS
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!coldCandidate) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [coldCandidate, contextStats.lastEndedAt])
  // ---- interrupted turn recovery banner ----------------------------------------------------
  const interruptedTurn = useMemo(() => deriveInterruptedTurn(thread, messages), [thread, messages])
  const interruptedStepPaths = useMemo(
    () => interruptedTurn?.doneStepArtifacts.map((a) => a.absPath).filter((p): p is string => !!p) ?? [],
    [interruptedTurn]
  )
  const interruptedStepExists = usePathsExist(interruptedStepPaths, previewRevision)
  const interruptedStepArtifactCount = useMemo(
    () => interruptedTurn
      ? interruptedTurn.doneStepArtifacts.filter((a) => !!a.absPath && interruptedStepExists[a.absPath] === true).length
      : 0,
    [interruptedTurn, interruptedStepExists]
  )

  const canShowContextNotice =
    !!thread &&
    !!driverP &&
    !isThreadBusy(thread) &&
    !interruptedTurn &&
    !handoffNeeded &&
    !handoffReady &&
    !thread.pause
  const contextNotice = canShowContextNotice
    ? computeContextNotice({
        threadId: thread.id,
        lastTokens: contextStats.lastTokens,
        lastId: contextStats.lastId,
        window: contextStats.window,
        userTurns: contextStats.userTurns,
        dismissed: ctxDismissed,
        compactedMessageId: thread.contextCostDismissed?.compacted ? thread.contextCostDismissed.messageId : null,
        kind: driverP.kind,
        lastEndedAt: contextStats.lastEndedAt,
        now: coldCandidate ? Math.max(now, Date.now()) : undefined
      })
    : null
  const doctor = useContextDiagnosis(thread && !thread.preview && thread.messageCount === undefined ? thread.id : null,
    `${driverP?.id ?? ''}:${contextStats.lastId}:${contextStats.lastEndedAt}:${contextStats.userTurns}:${workDir}`, isThreadBusy(thread))
  const { diagnosis } = doctor
  const contextCostly = canShowContextNotice && showContextCost(diagnosis, contextNotice === 'costly', uiMode === 'simple',
    thread.contextCostDismissed, contextStats.lastId, contextStats.userTurns)
  const contextCold = !contextCostly && contextNotice === 'cold'
  const contextLong = !contextCostly && contextNotice === 'long'
  const dismissWarn = () => {
    if (!thread) return
    setCtxDismissed((prev) => ({
      ...(prev?.threadId === thread.id ? prev : { threadId: thread.id }),
      warnAt: contextStats.userTurns
    }))
  }
  const dismissCold = () => {
    if (!thread) return
    setCtxDismissed((prev) => ({
      ...(prev?.threadId === thread.id ? prev : { threadId: thread.id }),
      cold: contextStats.lastId
    }))
  }
  const dismissCost = () => {
    if (!thread) return
    dismissContextCost(thread.id, contextStats.lastId, contextStats.userTurns)
  }
  const [compacting, setCompacting] = useState(false)
  const canCompact = !!thread && !!driverP && !isThreadBusy(thread) && !thread.pause && contextStats.hasActiveSession
  const startCompact = useCallback(async () => {
    if (!driverP) return
    if (thread && (isThreadBusy(thread) || !!thread.pause)) {
      toast({ kind: 'warn', title: t('wb.compactBusy') })
      return
    }
    if (!thread || !contextStats.hasActiveSession) {
      toast({ kind: 'warn', title: t('wb.ctxCompactNone') })
      return
    }
    if (compacting) return
    setCompacting(true)
    try {
      engageAutoScroll()
      const ok = await compactContext(thread.id, [driverP.id], contextStats.lastId, contextStats.userTurns)
      toast(ok ? { kind: 'success', title: t('wb.ctxCompactDone', { name: driverP.name }) } : { kind: 'warn', title: t('wb.ctxCompactNone') })
    } finally {
      setCompacting(false)
    }
  }, [thread, driverP, contextStats.hasActiveSession, contextStats.lastId, contextStats.userTurns, compacting, toast])
  const [doctorApplying, setDoctorApplying] = useState(false)
  const runDoctorAction = async (action: DoctorAction) => {
    if (!thread || !driverP || isThreadBusy(thread) || thread.pause || doctorApplying) return
    if (action.type === 'set-mcp-profile') {
      setDoctorApplying(true)
      try {
        await setMcpProfile(action.profile)
        toast({ kind: 'success', title: t('doctor.downgradeMcpDone', { profile: t(`cap.mcpProfile.${action.profile}`) }) })
        void doctor.refresh()
      } catch {
        toast({ kind: 'error', title: t('cap.saveFailed') })
      } finally {
        setDoctorApplying(false)
      }
      return
    }
    if (action.type === 'manage-mcp') {
      void window.agentswitch.store.openWindow({ tab: 'installed', category: 'mcp', cwd: workDir ?? undefined })
      return
    }
    if (action.type === 'switch-account') {
      const profile = byId(action.targetProfileId)
      if (isReady(profile) && profile?.status === 'idle') setDriver(action.targetProfileId, null)
      else toast({ kind: 'warn', title: t('doctor.failed') })
      return
    }
    if (action.type === 'trim-tool-logs' && !canCompact) return
    setDoctorApplying(true)
    try {
      const applied = await applyContextRelay(thread.id, ref(driverP, driverModel),
        action.type === 'trim-tool-logs', contextStats.lastId, contextStats.userTurns)
      if (!applied) toast({ kind: 'warn', title: t('doctor.failed') })
    } catch {
      toast({ kind: 'warn', title: t('doctor.failed') })
    } finally {
      setDoctorApplying(false)
    }
  }
  const doctorCause = diagnosis?.causes[0]
  const doctorCopy = doctorCause?.simpleLabel
  const showRedlineCopy = doctorCause?.kind === 'context_redline'
  // The banner promises a lighter continuation, so only the relay actions may back its button.
  const doctorAction = diagnosis?.actions.find((action) => action.type === 'relay-new-thread' || action.type === 'trim-tool-logs')
  const ctxHandoffSrc = srcP && isReady(srcP) ? srcP : driverP && isReady(driverP) ? driverP : null
  const startHandoffToNew = () => {
    if (!thread || !driverP || !ctxHandoffSrc) return
    engageAutoScroll()
    void send(thread.id, {
      text: t('wb.handoffNewText', { name: driverP.name }),
      attachments: [],
      driver: { ...ref(ctxHandoffSrc, null), model: speaker?.profileId === ctxHandoffSrc.id ? speaker.model : driverModel },
      mentions: [],
      participants,
      projectDir: ctx.projectDir,
      handoffTo: ref(driverP, driverModel),
      newThreadOnHandoff: true
    })
  }
  const startWithHistory = () => {
    if (!thread || !driverP) return
    engageAutoScroll()
    void continueInNewThread(thread.id, { profileId: driverP.id, model: driverModel }, participants).catch(() => toast({ kind: 'error', title: t('chat.loadFailed') }))
  }
  const threadHydrated = !!thread && thread.messageCount === undefined && (!thread.imported || thread.historyState !== 'loading')
  const threadRunning = isThreadBusy(thread)
  useLayoutEffect(() => {
    cancelScheduledScrollWork()
    const hasPendingJump = !!threadId && pendingMessageJump?.threadId === threadId
    const switched = transitionOnThreadSwitch(scrollStateRef.current, threadId ?? null, {
      hasPendingJump,
      isRunning: threadRunning,
      hasNewMessages: true
    })
    scrollStateRef.current = switched.state
    setAtBottom(switched.state.atBottom)
    if (switched.shouldScrollToBottom) {
      setMessageWindow({ threadId, count: 30 })
      snapToBottomInstant()
      scheduleSnapToBottom()
    }
  }, [threadId, cancelScheduledScrollWork, snapToBottomInstant, scheduleSnapToBottom])
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || prependOffset.current) return
    if (scrollStateRef.current.stickToBottom) {
      if (!smoothScrollingRef.current) snapToBottomInstant()
    } else {
      const synced = syncScrollMetrics(scrollStateRef.current, readScrollMetrics(el))
      scrollStateRef.current = synced
      setAtBottom(synced.atBottom)
    }
  }, [messages, composerH, threadHydrated, snapToBottomInstant])
  useEffect(() => {
    const contentEl = scrollerContent.current
    const scrollerEl = scroller.current
    if (!contentEl || !scrollerEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (
        shouldSnapOnResize(scrollStateRef.current, {
          isPrependingHistory: prependOffset.current !== null,
          isSmoothScrolling: smoothScrollingRef.current
        })
      ) {
        scheduleSnapToBottom()
      }
    })
    observer.observe(contentEl)
    observer.observe(scrollerEl)
    return () => {
      observer.disconnect()
      if (snapRafRef.current !== null) {
        window.cancelAnimationFrame(snapRafRef.current)
        snapRafRef.current = null
      }
    }
  }, [threadId, scheduleSnapToBottom])

  const [composerSeed, setComposerSeed] = useState<{ seq: number; text: string; atts: Attachment[]; quote: MessageQuote | null; append?: boolean } | null>(null)
  // The capability store's "Use now" drops a command into the composer.
  useEffect(() => {
    const onInsert = (event: Event) => {
      const text = (event as CustomEvent<string>).detail
      if (typeof text !== 'string' || !text) return
      setComposerSeed((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: `${text} `, atts: [], quote: null, append: true }))
    }
    window.addEventListener(COMPOSER_INSERT_EVENT, onInsert)
    return () => window.removeEventListener(COMPOSER_INSERT_EVENT, onInsert)
  }, [])
  // Receive structured prompts from the standalone Capability & Discovery Store window (append only, never auto-submit).
  useEffect(() => {
    return window.agentswitch.store?.onSendToChat?.(({ prompt }) => {
      if (!prompt) return
      setComposerSeed((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: prompt, atts: [], quote: null, append: true }))
    })
  }, [])
  // Sync current workspace directory to the standalone Store window.
  useEffect(() => {
    window.agentswitch.store?.pushWorkspace?.(workDir ?? null)
  }, [workDir])
  const [fileRefSeed, setFileRefSeed] = useState<FileRefSeed | null>(null)
  const [quoteSeed, setQuoteSeed] = useState<{ seq: number; quote: MessageQuote } | null>(null)
  const [rewindModal, setRewindModal] = useState<{
    threadId: string
    message: UserMessage
    turnsCount: number
    plan: RewindPlan | null
    loading: boolean
    error: string | null
  } | null>(null)
  const [pullRequestModal, setPullRequestModal] = useState<PullRequestModalState | null>(null)
  const [pullRequestLogin, setPullRequestLogin] = useState<string | null>(null)

  const ref = (p: ProfileState, model: string | null): AgentRef => ({ profileId: p.id, name: p.name, kind: p.kind, model: effectiveModel(model, p) })
  /** 项目续接概览: reopen the thread, or start a clean chat from a fresh local hand-off of it. */
  const continueProject = async (next: { threadId: string; action: 'resume-thread' | 'continue-with-relay' }) => {
    const target = getThread(next.threadId)
    if (!target) return
    if (next.action === 'resume-thread') {
      selectThread(next.threadId)
      return
    }
    const profile = (target.driver.profileId ? byId(target.driver.profileId) : undefined) ?? driverP
    if (!profile || !isReady(profile)) {
      selectThread(next.threadId)
      return
    }
    try {
      await exportHandoff(next.threadId, ref(profile, target.driver.profileId === profile.id ? target.driver.model : null), true, 'manual')
    } catch {
      toast({ kind: 'warn', title: t('doctor.failed') })
    }
  }
  const confirmExternalBusy = () => confirm({ title: t('wb.extBusyTitle'), message: t('wb.extBusyDesc'), confirmLabel: t('wb.extBusySend') })

  const onSend = (text: string, attachments: Attachment[], quote: MessageQuote | null, planFirst = false, withReviewNotes = false) => {
    if (!driverP) return
    const found = parseMentions(text, profiles, scanFileReferences(text, attachments))
    const seen = new Set<string>()
    const mentions = found.filter((m) => !seen.has(m.p.id) && seen.add(m.p.id)).map((m) => ref(m.p, m.model))
    const joined = [...new Set([...participants, driverP.id, ...mentions.map((m) => m.profileId)])]
    let id = thread?.id
    if (!id) {
      id = newThread({ ...ctx, participants: joined, driver: { profileId: driverP.id, model: driverModel } })
      // Each worktree chat is a deliberate choice: the next new chat starts in the main working tree.
      if (ctx.worktreeRequest) patchDraft({ worktreeRequest: undefined })
    }
    else if (joined.length !== participants.length) updateThread(id, { participants: joined })
    engageAutoScroll()
    const reviewNotes = withReviewNotes ? takeAttachedReviewNotes(id) : []
    const body = text || (reviewNotes.length ? t('review.defaultPrompt') : text)
    const sent = send(id, { text: body, attachments, quote, planFirst, driver: ref(driverP, driverModel), mentions, participants: joined, projectDir: ctx.projectDir,
      ...(reviewNotes.length ? { reviewNotes } : {}) }, confirmExternalBusy)
    if (!reviewNotes.length) return sent
    return sent.catch(() => false).then((ok) => {
      if (!ok) restoreReviewNotes(id, reviewNotes)
      return ok
    })
  }

  const onResumeInterrupted = () => {
    if (!thread || !interruptedTurn || !driverP || !isReady(driverP)) return
    const prompt = buildInterruptedResumePrompt(interruptedTurn, interruptedStepExists)
    const { id, turnId } = { id: thread.id, turnId: interruptedTurn.turnId }
    void Promise.resolve(onSend(prompt, [], null)).then((sent) => {
      if (sent !== false) dismissInterruptedTurn(id, turnId)
    })
  }

  const onQuote = useCallback((msg: UserMessage | AssistantMessage) => {
    const q = makeQuote(msg)
    if (!q) return
    setQuoteSeed((prev) => ({ seq: (prev?.seq ?? 0) + 1, quote: q }))
  }, [])

  const retryWithFlagship = (msg: AssistantMessage) => {
    if (!thread || isThreadBusy(thread)) return
    const account = byId(msg.agent.profileId)
    if (!account) return
    const userMsg = [...messages].reverse().find((m): m is UserMessage => m.role === 'user' && m.turnId === msg.turnId && m.kind !== 'handoff')
    if (!userMsg) return
    const flagship = pickModelForTier(account.kind, getModelList(account.id)?.models ?? [], 'deep', { defaultModel: account.defaultModel })
    if (!flagship) return
    setDriver(account.id, flagship)
    engageAutoScroll()
    void send(thread.id, {
      text: userMsg.text,
      attachments: userMsg.attachments,
      quote: userMsg.quote ?? null,
      driver: ref(account, flagship),
      mentions: [],
      participants,
      projectDir: ctx.projectDir
    }, confirmExternalBusy)
  }

  // turns continued elsewhere (terminal, another app) merged into the open chat: a short notice
  const [synced, setSynced] = useState<{ n: number; seq: number } | null>(null)
  useEffect(
    () =>
      onExternalSync((e) => {
        if (e.threadId !== threadId) return
        engageAutoScroll()
        setSynced((s) => ({ n: e.added, seq: (s?.seq ?? 0) + 1 }))
      }),
    [threadId]
  )
  useEffect(() => {
    if (!synced) return
    const h = setTimeout(() => setSynced(null), 3800)
    return () => clearTimeout(h)
  }, [synced])
  useEffect(() => setSynced(null), [threadId])

  // 文件修改 panel: open state remembered across chats
  const [changesPreference, setChangesOpen] = useState(() => localStorage.getItem('agentswitch.changesOpen') === '1')
  const changesOpen = developer && changesPreference
  const setChangesVisible = (visible: boolean) => {
    localStorage.setItem('agentswitch.changesOpen', visible ? '1' : '0')
    setChangesOpen(visible)
  }
  const toggleChanges = () => setChangesVisible(!changesOpen)
  const openHistory = useCallback(() => {
    if (!workDir) return
    void window.agentswitch.git.openWindow({ repoPath: workDir, initialTab: 'history' }).catch((error) => {
      toast({ kind: 'error', title: t('git.failed'), desc: error instanceof Error ? error.message : String(error) })
    })
  }, [workDir, toast])
  const windowActive = useWindowActive()
  const agentRunning = isThreadBusy(thread)
  const changesGateActive = windowActive && (changesOpen || (developer && codeEditor.panelActive && !editorCollapsedByWidth && fileTreeVisible))
  const fc = useFileChanges(thread, workDir, agentRunning, showGitTools && changesOpen, changesGateActive)
  const git = useProjectGit(showGitTools ? workDir : null, thread?.id ?? null, agentRunning, fc.refresh, windowActive)
  const gitTools = showGitTools && git.status ? { status: git.status, disabled: git.disabled, run: git.run } : null
  const conflictLabel = gitTools ? gitConflictLabel(gitTools.status.inProgress, gitTools.status.conflicts) : null
  const nChanged = (fc.changes?.files.length ?? 0) + (fc.changes?.more ?? 0)

  const threadRef = useRef(thread)
  threadRef.current = thread
  const checkpointDepsRef = useRef({ checkpoints, showGitTools, git, fc })
  checkpointDepsRef.current = { checkpoints, showGitTools, git, fc }
  const onCheckpointChange = useCallback(() => {
    const { checkpoints: cp, showGitTools: useGit, git: g, fc: f } = checkpointDepsRef.current
    cp.refresh()
    if (useGit) g.refreshAll()
    else f.refresh()
  }, [])
  const editableIds = useMemo(() => new Set(thread?.messages.map((x) => x.id) ?? []), [thread?.messages])

  const openRewind = useCallback(
    async (msg: UserMessage) => {
      const current = threadRef.current
      if (!current) return
      if (isThreadBusy(current) || current.pause || (current.queuedMessages?.length ?? 0) > 0) {
        toast({ kind: 'warn', title: t('rewind.busy') })
        return
      }
      const idx = current.messages.findIndex((m) => m.id === msg.id)
      if (idx < 0) return
      const affected = current.messages.slice(idx)
      const turnIds = [...new Set(affected.map((m) => m.turnId).filter(Boolean))]
      const turnsCount = Math.max(1, affected.filter((m) => m.role === 'user' && m.kind !== 'handoff').length)
      setRewindModal({ threadId: current.id, message: msg, turnsCount, plan: null, loading: true, error: null })
      try {
        const res = await window.agentswitch.chat.rewindPlan(current.id, turnIds)
        if (res.kind === 'ready') {
          setRewindModal((cur) => (cur && cur.message.id === msg.id ? { ...cur, plan: res, loading: false } : cur))
        } else {
          const reason = res.kind === 'busy' ? t('rewind.busy') : res.reason || t('rewind.unavailable')
          setRewindModal((cur) => (cur && cur.message.id === msg.id ? { ...cur, loading: false, error: reason } : cur))
        }
      } catch (e) {
        setRewindModal((cur) => (cur && cur.message.id === msg.id ? { ...cur, loading: false, error: e instanceof Error ? e.message : String(e) } : cur))
      }
    },
    [toast]
  )

  const executeRewind = useCallback(
    async (restoreFiles: boolean) => {
      if (!rewindModal) return
      const { threadId: tid, message } = rewindModal
      setRewindModal((cur) => (cur ? { ...cur, loading: true, error: null } : null))
      const res = await rewindThread(tid, message.id, restoreFiles)
      if (res.kind !== 'ok') {
        const errMsg =
          res.kind === 'busy'
            ? t('rewind.busy')
            : res.kind === 'unavailable'
              ? t('rewind.unavailable')
              : res.kind === 'partial'
                ? t('rewind.partial', { restored: res.restored, failed: res.failed })
                : res.reason || t('rewind.failed')
        setRewindModal((cur) => (cur ? { ...cur, loading: false, error: errMsg } : null))
        return
      }
      setRewindModal(null)
      checkpoints.refresh()
      if (showGitTools) git.refreshAll()
      else fc.refresh()
      setComposerSeed((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        text: message.text,
        atts: message.attachments ?? [],
        quote: message.quote ?? null
      }))
      toast({
        kind: 'success',
        title: restoreFiles && res.restored > 0 ? t('rewind.doneWithFiles', { n: res.restored }) : t('rewind.done')
      })
    },
    [rewindModal, checkpoints, showGitTools, git, fc, toast]
  )

  const chatPanel = (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header
          data-workbench-header
          onDoubleClick={handleTitleBarDoubleClick}
          className="as-drag-region drag relative z-30 flex h-[var(--workbench-header-height)] shrink-0 items-center gap-1 border-b border-editor-hairline bg-chat-canvas px-3 select-none sm:gap-2.5"
          style={trafficLightOwner === 'chat' ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}
        >
          {!sidebarOpen && !editorOnLeft && (
            <button
              onClick={toggleSidebar}
              className="as-no-drag no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
              title={`${t('nav.showSidebar')} (⌘\\)`}
              aria-label={t('nav.showSidebar')}
            >
              <IconSidebar size={16} strokeWidth={1.7} />
            </button>
          )}
          <h1
            data-workbench-header-title
            className="as-drag-region drag min-w-0 shrink truncate text-[14px] font-semibold whitespace-nowrap text-ink select-none"
            title={thread?.title}
          >
            {thread && !thread.preview ? thread.title : t('nav.newChat')}
          </h1>
          <div
            data-workbench-header-drag-spacer
            aria-hidden="true"
            className="as-drag-region drag h-full min-w-4 flex-1"
          />
          {synced && (
            <div key={synced.seq} className="as-drag-region drag pointer-events-none absolute inset-x-0 top-3.5 z-20 flex justify-center px-3"
              style={trafficLightOwner === 'chat' ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}>
              <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-editor-hairline bg-elevated px-3 py-1 text-[12px] text-ink-2 shadow-[0_4px_16px_rgba(0,0,0,0.10)]">
                <IconRefresh size={12} className="shrink-0 text-accent" />
                <span className="truncate">{t('wb.extSynced', { n: synced.n })}</span>
              </div>
            </div>
          )}
          <div
            data-workbench-header-actions
            className="flex shrink-0 items-center gap-0.5 whitespace-nowrap sm:min-w-0 sm:gap-1.5"
          >
            {visibility.gitStatus && git.status && <GitSyncBar key={workDir} status={git.status} disabled={git.disabled}
              pending={git.pending} run={git.run} compact pullRequestMenu={thread && !thread.preview && !activeWorktree && git.status.branch
                ? (close) => <PullRequestMenu threadId={thread.id} branch={git.status!.branch!} busy={git.disabled || isThreadBusy(thread)}
                    onClose={close} onDialog={setPullRequestModal} onLogin={setPullRequestLogin} />
                : undefined} />}
            {developer && !changesOpen && conflictLabel && <button type="button" onClick={() => setChangesVisible(true)}
              className="as-no-drag no-drag flex shrink-0 items-center gap-1 rounded-md px-1 py-1 text-[12px] font-medium whitespace-nowrap text-danger hover:bg-danger-soft"
              title={conflictLabel}><IconAlert size={14} className="shrink-0" /><span className="hidden sm:inline">{conflictLabel}</span></button>}
            {developer && ctx.projectDir && (activeWorktree || !thread || (!thread.imported && !thread.preview)) && (
              <ThreadWorktreeButton key={`${thread?.id ?? 'draft'}:${ctx.projectDir}`} threadId={thread?.preview ? null : thread?.id ?? null}
                projectDir={ctx.projectDir} worktree={activeWorktree} request={ctx.worktreeRequest} started={projectLocked}
                onRequest={(worktreeRequest) => update({ worktreeRequest })}
                onViewChanges={() => setChangesVisible(true)}
                refreshKey={`${thread?.activeTurn ?? ''}:${nChanged}`}
                title={thread?.title ?? ''} busy={isThreadBusy(thread)}
                pullRequest={thread?.pullRequest} onPullRequest={setPullRequestModal} onPullRequestLogin={setPullRequestLogin}
                onAsk={(text) => void onSend(text, [], null)} />
            )}
            {thread && !thread.preview && thread.pullRequest && <PrChecksBadge key={`pr-checks:${thread.id}`} threadId={thread.id} pr={thread.pullRequest} />}
            {thread && !thread.preview && driverP && (
              <ThreadPermissionButton key={thread.id} threadId={thread.id} override={thread.autoApprove}
                driver={driverP} running={isThreadBusy(thread)} />
            )}
            <ParticipantsButton participants={participants} driverId={driverP?.id ?? null} onChange={(ids) => update({ participants: ids })} />
            {visibility.debugTerminal && <DebugTerminalButton />}
            {developer && (
              <>
                <button
                  onClick={toggleChanges}
                  aria-pressed={changesOpen}
                  className={`${desktopToolbarButton} px-1.5 sm:px-2`}
                  title={nChanged ? t('chg.btnHint', { n: nChanged }) : t('chg.title')}
                >
                  <IconFile size={15} className={changesOpen ? 'text-accent' : 'text-ink-2'} />
                  {nChanged > 0 ? (
                    <>
                      <span className="hidden text-[13px] tabular-nums sm:inline">{nChanged}</span>
                      <span className="hidden sm:inline"><Counts added={fc.changes!.added} removed={fc.changes!.removed} className="text-[11.5px]" /></span>
                    </>
                  ) : (
                    <span className="hidden text-[13px] text-ink-2 sm:inline">{t('chg.short')}</span>
                  )}
                </button>
                <button type="button" onClick={codeEditor.togglePanel}
                  className={`${desktopToolbarButton} px-1.5 sm:px-2`}
                  title={t('editor.togglePanel')} aria-label={t('editor.togglePanel')} aria-pressed={codeEditor.open}>
                  <IconFolderTree size={15} className={codeEditor.open ? 'text-accent' : undefined} />
                  <span className="hidden text-[13px] sm:inline">{t('editor.panelShort')}</span>
                </button>
              </>
            )}
            <UiModeControl />
          </div>
        </header>

        <div className="@container/chat-pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {thread && !thread.preview && <SentinelNotice key={thread.id} id={thread.id} simple={!developer} />}
          {!developer && thread && !thread.preview && <VaultBanner key={thread.id} id={thread.id} busy={!!(thread.activeTurn || thread.pause)} />}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <TurnNavigator
            threadId={thread?.id}
            messages={messages}
            scrollerRef={scroller}
            bottomInset={0}
            onJumpToTurn={jumpToTurn}
          />
        <div
          ref={scroller}
          data-scroller
          className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
          onWheel={(e) => {
            if (e.deltaY < 0 && !hasScrollableUpwardAncestor(e.target, e.currentTarget)) {
              if (scrollTimer.current !== null) {
                window.clearTimeout(scrollTimer.current)
                scrollTimer.current = null
              }
              smoothScrollingRef.current = false
              scrollStateRef.current = markUserUpwardIntent(scrollStateRef.current)
              if (clearUpwardIntentRafRef.current !== null) window.cancelAnimationFrame(clearUpwardIntentRafRef.current)
              clearUpwardIntentRafRef.current = window.requestAnimationFrame(() => {
                clearUpwardIntentRafRef.current = null
                scrollStateRef.current = clearUserUpwardIntent(scrollStateRef.current)
              })
            }
          }}
          onKeyDown={(e) => {
            if (e.key !== 'PageUp' && e.key !== 'ArrowUp' && e.key !== 'Home') return
            const target = e.target
            if (
              target instanceof HTMLElement &&
              (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
            ) {
              return
            }
            if (scrollTimer.current !== null) {
              window.clearTimeout(scrollTimer.current)
              scrollTimer.current = null
            }
            smoothScrollingRef.current = false
            scrollStateRef.current = markUserUpwardIntent(scrollStateRef.current)
            if (clearUpwardIntentRafRef.current !== null) window.cancelAnimationFrame(clearUpwardIntentRafRef.current)
            clearUpwardIntentRafRef.current = window.requestAnimationFrame(() => {
              clearUpwardIntentRafRef.current = null
              scrollStateRef.current = clearUserUpwardIntent(scrollStateRef.current)
            })
          }}
          onScroll={(e) => {
            const el = e.currentTarget
            const result = transitionOnScroll(scrollStateRef.current, readScrollMetrics(el), CHAT_SCROLL_BOTTOM_THRESHOLD_PX)
            scrollStateRef.current = result.state
            if (!result.state.programmaticScroll && smoothScrollingRef.current) {
              smoothScrollingRef.current = false
              if (scrollTimer.current !== null) {
                window.clearTimeout(scrollTimer.current)
                scrollTimer.current = null
              }
            }
            setAtBottom(result.state.atBottom)
            if (result.needsSnapToBottom && !prependOffset.current) {
              scheduleSnapToBottom()
            }
            if (!result.state.stickToBottom && !result.state.atBottom && el.scrollTop < 80) showEarlier()
          }}
        >
          <div ref={scrollerContent} className="mx-auto flex min-h-full w-full max-w-[var(--chat-content-max-width)] flex-col px-3.5 pt-2 @min-[640px]/chat-pane:px-5 @min-[720px]/chat-pane:pl-9 @min-[1040px]/chat-pane:pr-6 @min-[1160px]/chat-pane:pl-6" style={{ paddingBottom: 24 }}>
            {projectMissing && (
              <div className="project-missing-banner" role="status">
                <IconFolder size={16} className="shrink-0" />
                <span className="min-w-0 flex-1" title={developer ? projectDir ?? sourceProjectDir ?? undefined : undefined}>
                  <span className="block">{t(projectDir ? 'proj.missing' : 'proj.unlinked')}</span>
                  {developer && <span className="block truncate text-[11.5px] text-ink-2">{projectDir ?? sourceProjectDir}</span>}
                </span>
                {onRebindProject && <button type="button" className="file-preview-rebind shrink-0" onClick={onRebindProject}>{t('proj.rebind')}</button>}
              </div>
            )}
            {thread?.imported && (
              <div className="mb-5 flex items-start gap-2 rounded-xl bg-black/[0.035] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-2">
                <KindAvatar kind={thread.imported.kind} size={16} />
                <span className="min-w-0 flex-1">
                  {thread.preview
                    ? t('wb.previewBanner', { name: byId(thread.imported.profileId)?.name ?? t('wb.origAccount') })
                    : t('wb.importedBanner', { name: byId(thread.imported.profileId)?.name ?? t('wb.origAccount') })}
                  {thread.historyState === 'loading' && <span className="ml-1 text-ink-3">{t('wb.historyLoading')}</span>}
                  {thread.historyState === 'error' && <span className="ml-1 text-warn">{t('wb.historyError')}</span>}
                  {thread.imported.notice && <span className="block text-warn">{thread.imported.notice}</span>}
                </span>
              </div>
            )}
            {thread?.archived && (
              <div className="mb-4 flex items-center gap-2.5 rounded-xl bg-black/[0.04] px-3.5 py-2.5 text-[12.5px] text-ink-2 dark:bg-white/[0.05]">
                <IconArchive size={14} className="shrink-0 text-ink-3" />
                <span className="min-w-0 flex-1">{t('nav.archivedBanner')}</span>
                <button
                  onClick={() => unarchiveThread(thread.id)}
                  className="shrink-0 rounded-full bg-surface px-3 py-1 text-[12px] font-medium text-ink shadow-[0_0_0_1px_var(--ring)] hover:bg-surface-2"
                >
                  {t('nav.unarchive')}
                </button>
              </div>
            )}
            {thread?.messageCount !== undefined ? (
              <div className="py-6 text-center text-[12px] text-ink-3" role="status">{t('chat.loading')}</div>
            ) : messages.length === 0 ? (
              showWizard ? <ZeroAccountWizard /> : loaded && (<>
                {ctx.projectDir && !thread?.preview && (
                  <ProjectContinuityCard projectDir={ctx.projectDir} developer={developer} onContinue={continueProject}
                    notify={(title, kind = 'success') => toast({ kind, title })} />
                )}
                <StarterScenes mode={uiMode} profiles={sorted} driverId={driverP?.id ?? null}
                  onPick={(prompt, leadId) => {
                    if (leadId && leadId !== driverP?.id) setDriver(leadId, null)
                    setComposerSeed((prior) => ({
                      seq: (prior?.seq ?? 0) + 1, text: prompt, atts: [], quote: null, append: true
                    }))
                  }}
                  onConnect={() => navigate('engines')} />
              </>)
            ) : (
              <div className="space-y-6">
                {firstVisible > 0 && (
                  <button type="button" className="mx-auto block rounded-lg px-3 py-1.5 text-[12px] text-ink-2 tabular-nums hover:bg-fill" onClick={showEarlier}>
                    {t('chat.loadEarlier', { n: firstVisible })}
                  </button>
                )}
                <MarkdownBase.Provider value={markdownBase}>
                  {(() => {
                    const threadBusy = isThreadBusy(thread)
                    const rewindBlocked = !thread || threadBusy || !!thread.pause || (thread.queuedMessages?.length ?? 0) > 0
                    const activeThreadId = thread?.id ?? null
                    const visibleMessages = messages.slice(firstVisible)
                    return visibleMessages.map((m, idx) => {
                      if (m.role === 'system') return <SystemDivider key={m.id} msg={m} />
                      if (m.role === 'user') {
                        const canRewind = !!thread && editableIds.has(m.id) && m.kind !== 'handoff'
                        return (
                          <div
                            key={m.id}
                            data-message-id={m.id}
                            data-turn-anchor={m.kind !== 'handoff' ? m.id : undefined}
                            className={`scroll-mt-4 ${flashingAnchorId === m.id ? 'turn-jump-flash' : ''} ${flashingMessageId === m.id ? 'search-hit-flash' : ''}`}
                          >
                            {thread && m.relay && <RelayCard threadId={thread.id} messageId={m.id} reference={m.relay}
                              cwd={thread.projectDir} simple={!developer} profile={byId} />}
                            <UserBubble
                              msg={m}
                              fileExists={fileExists}
                              onQuote={m.kind !== 'handoff' && m.text.trim() ? onQuote : undefined}
                              onRewind={canRewind ? openRewind : undefined}
                              rewindDisabled={rewindBlocked}
                            />
                          </div>
                        )
                      }
                      const checkpoint = checkpointReplies.get(m.id)
                      const prevMsg = idx > 0 ? visibleMessages[idx - 1] : (firstVisible > 0 ? messages[firstVisible - 1] : null)
                      const isParallelStep = !!m.batchId && m.batchMode === 'parallel'
                      const isParallelBatchLeader =
                        isParallelStep &&
                        (!prevMsg || prevMsg.role !== 'assistant' || prevMsg.batchId !== m.batchId)
                      const batchSteps = isParallelBatchLeader
                        ? messages.filter((item): item is AssistantMessage => item.role === 'assistant' && item.batchId === m.batchId)
                        : null
                      const batchFolded = isParallelBatchLeader && batchSteps
                        ? isParallelBatchAllFolded(parallelFoldState, m.batchId!, batchSteps)
                        : !!(m.batchId && parallelFoldState.foldedBatches[m.batchId])
                      const stepFolded = isParallelStep ? isParallelStepFolded(parallelFoldState, m) : false
                      const isLatestTurnReply = (m.turnId === latestTurnId || m.id === lastReplyId || flashingMessageId === m.id) && !stepFolded
                      const flagshipModel = (() => {
                        if (m.id !== lastReplyId || threadBusy || m.dispatchedBy || !m.autoRouted) return null
                        if (m.autoRouted.tier !== 'fast' && m.autoRouted.tier !== 'balanced') return null
                        const acc = byId(m.agent.profileId)
                        if (!acc) return null
                        return pickModelForTier(acc.kind, getModelList(acc.id)?.models ?? [], 'deep', { defaultModel: acc.defaultModel })
                      })()
                      return (
                        <div
                          key={m.id}
                          data-message-id={m.id}
                          className={`scroll-mt-4 ${flashingMessageId === m.id ? 'search-hit-flash' : ''}`}
                        >
                          {batchSteps && batchSteps.length > 0 && (
                            <ParallelBatchStrip
                              steps={batchSteps}
                              folded={batchFolded}
                              onToggleFold={() => toggleBatchFold(m.batchId!, batchSteps)}
                              onJumpToStep={jumpToParallelStep}
                              threadId={activeThreadId}
                              scrollerRef={scroller}
                            />
                          )}
                          <AssistantBlock
                            msg={m}
                            fileExists={fileExists}
                            latest={isLatestTurnReply}
                            batchFolded={batchFolded}
                            stepFolded={stepFolded}
                            onToggleStepFold={isParallelStep ? () => toggleStepFold(m.id, stepFolded) : undefined}
                            onQuote={m.content.trim() ? onQuote : undefined}
                            flagshipModel={flagshipModel}
                            onRetryWithFlagship={flagshipModel ? retryWithFlagship : undefined}
                            checkpoint={checkpoint}
                            threadId={activeThreadId}
                            threadBusy={threadBusy}
                            onCheckpointChange={checkpoint ? onCheckpointChange : undefined}
                          />
                          {thread && m.relay && <RelayCard threadId={thread.id} messageId={m.id} reference={m.relay}
                            cwd={thread.workdir ?? thread.projectDir} simple={!developer} profile={byId} />}
                        </div>
                      )
                    })
                  })()}
                </MarkdownBase.Provider>
                {galleryState && (
                  <MediaGalleryModal
                    items={galleryState.items}
                    initialIndex={galleryState.index}
                    onClose={() => setGalleryState(null)}
                  />
                )}
              </div>
            )}
          </div>
        </div>

        <div
          className={`pointer-events-none absolute inset-x-0 z-10 flex justify-center transition-[transform,opacity] duration-200 ease-out ${
            !atBottom && messages.length > 0 ? 'translate-y-0 scale-100 opacity-100' : 'translate-y-2 scale-90 opacity-0'
          }`}
          style={{ bottom: 8 }}
        >
          <button
            type="button"
            onClick={scrollToBottom}
            tabIndex={!atBottom && messages.length > 0 ? 0 : -1}
            aria-label={t('wb.scrollToBottom')}
            title={t('wb.scrollToBottom')}
            className={`flex h-8 w-8 items-center justify-center rounded-lg border border-editor-hairline bg-elevated text-ink-2 shadow-[0_4px_14px_rgba(0,0,0,0.12)] transition-[background-color,color,transform] duration-150 hover:bg-fill hover:text-ink active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
              !atBottom && messages.length > 0 ? 'pointer-events-auto' : 'pointer-events-none'
            }`}
          >
            <IconArrowUp size={15} className="rotate-180" />
          </button>
        </div>

        </div>

        {!showWizard && <Composer
          driver={driverP ?? null}
          driverModel={driverModel}
          lockedAutoModel={lockedAutoModel}
          onDriver={setDriver}
          participants={participants}
          busy={isThreadBusy(thread)}
          threadId={thread?.id ?? null}
          projectDir={workDir}
          previewRevision={previewRevision}
          onRebindProject={onRebindProject}
          onOpenEditorFile={openDocument}
          onHeight={setComposerH}
          onSend={(text, attachments, quote, planFirst) => onSend(text, attachments, quote, planFirst, true)}
          onStop={() => thread && stop(thread.id)}
          canCompact={canCompact}
          compacting={compacting}
          contextTokens={contextStats.hasActiveSession ? contextStats.lastTokens : 0}
          contextWindow={contextStats.window}
          onCompact={startCompact}
          doctor={thread && !thread.preview ? doctor : null}
          doctorBusy={doctorApplying || !!thread?.pause}
          onDoctorAction={runDoctorAction}
          notice={
            <>
                {!thread?.pause && (handoffNeeded || handoffReady) && driverP && (
                  <div className="mb-2">
                    {handoffReady ? (
                      <div className="pointer-events-auto mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-center gap-2.5 rounded-xl bg-surface-2 px-4 py-2.5 text-[13px] text-info shadow-[0_0_0_1px_rgba(0,102,214,0.22),0_8px_24px_rgba(0,0,0,0.06)]">
                        <IconCheck size={15} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate">
                          {tNode('wb.handoffReady', { name: <span className="font-semibold">{driverP.name}</span> })}
                        </span>
                        <button className="h-7 shrink-0 rounded-full px-3 font-medium hover:bg-black/[0.05]" onClick={() => void window.agentswitch.sys.showInFolder(thread!.handoff!.path)} title={thread!.handoff!.path}>
                          {t('wb.viewDoc')}
                        </button>
                      </div>
                    ) : (
                      <div className="pointer-events-auto mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-center gap-2.5 rounded-xl border border-editor-hairline bg-elevated px-4 py-2.5 text-[13px] text-ink shadow-[0_8px_24px_rgba(0,0,0,0.08)]">
                        <button
                          onClick={() => skipHandoff(thread!.id, driverP.id)}
                          className="-ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                          title={t('common.close')}
                          aria-label={t('common.close')}
                        >
                          <IconX size={14} />
                        </button>
                        <span className="min-w-0 flex-1">
                          {tNode('wb.switchNeedsSync', { name: <span className="font-semibold">{driverP.name}</span> })}
                          {handoffFailed && <span className="block text-[12px] text-warn">{t('wb.handoffFailed', { name: srcP?.name ?? t('wb.origAccount'), suffix: thread!.handoffFailed!.error === 'rate_limited' ? t('wb.rateLimitedSuffix') : '' })}</span>}
                          {!srcOk && !handoffFailed && <span className="block text-[12px] text-warn">{t('wb.srcUnavailable', { name: srcP?.name ?? t('wb.origAccount') })}</span>}
                        </span>
                        <button disabled={exporting} className="h-7 shrink-0 whitespace-nowrap rounded-full bg-accent-solid px-3 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-60" onClick={() => void doExport(false)}>
                          {exporting ? t('wb.exporting') : t('relay.prepare')}
                        </button>
                        {srcOk && !handoffFailed && srcP && (
                          <button className="h-7 shrink-0 whitespace-nowrap rounded-full px-3 font-medium text-ink-2 hover:bg-fill" onClick={startHandoff} title={t('relay.aiHint', { name: srcP.name })}>
                            {t('relay.ai')}
                          </button>
                        )}
                        <button className="h-7 shrink-0 rounded-full px-3 font-medium text-ink-2 hover:bg-black/[0.05]" onClick={() => skipHandoff(thread!.id, driverP.id)}>
                          {t('wb.switchDirect')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {contextLong && thread && driverP && (
                  <div className="mb-2">
                    <div className="pointer-events-auto mx-auto flex w-full max-w-[var(--chat-content-max-width)] flex-wrap items-center gap-2.5 rounded-xl border border-editor-hairline bg-elevated px-4 py-2.5 text-[13px] text-ink shadow-[0_8px_24px_rgba(0,0,0,0.08)]">
                      {/* Sentence on its own row so the action row never squeezes it into a narrow column. */}
                      <div className="flex min-w-0 basis-full items-start gap-2.5">
                      <button
                        onClick={dismissWarn}
                        className="-ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                      >
                        <IconX size={14} />
                      </button>
                      <span className="min-w-0 flex-1 pt-0.5 tabular-nums" title={developer ? undefined : `${fmtTokens(contextStats.lastTokens)} / ${fmtTokens(contextStats.window)} tokens`}>
                        {developer ? t('wb.ctxLongTokens', {
                          name: driverP.name,
                          tokens: fmtTokens(contextStats.lastTokens),
                          window: fmtTokens(contextStats.window),
                          pct: Math.round((contextStats.lastTokens / contextStats.window) * 100)
                        }) : t('mode.longNotice')}
                        {handoffFailed && (
                          <span className="block text-[12px] text-warn">
                            {t('wb.handoffFailed', { name: ctxHandoffSrc?.name ?? t('wb.origAccount'), suffix: thread.handoffFailed!.error === 'rate_limited' ? t('wb.rateLimitedSuffix') : '' })}
                          </span>
                        )}
                      </span>
                      </div>
                      <button disabled={exporting} className="h-7 shrink-0 whitespace-nowrap rounded-full bg-accent-solid px-3 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-60" onClick={() => void doExport(true)}>
                        {exporting ? t('wb.exporting') : t('relay.quick')}
                      </button>
                      {ctxHandoffSrc && !handoffFailed && (
                        <button className="h-7 shrink-0 whitespace-nowrap rounded-full px-3 font-medium text-ink-2 hover:bg-fill" onClick={startHandoffToNew} title={t('relay.aiHint', { name: ctxHandoffSrc.name })}>
                          {t('relay.ai')}
                        </button>
                      )}
                      <button className="h-7 shrink-0 whitespace-nowrap rounded-full border border-accent/30 px-3 font-medium text-accent hover:bg-accent/10" onClick={startCompact} title={`${t('wb.ctxCompactHint')} · ${fmtTokens(contextStats.lastTokens)} / ${fmtTokens(contextStats.window)}`}>
                        {t(getModeCopyKey(uiMode, 'compact'))}
                      </button>
                      <button className="h-7 shrink-0 whitespace-nowrap rounded-full border border-accent/30 px-3 font-medium text-accent hover:bg-accent/10" onClick={startWithHistory}>
                        {t('wb.ctxCarryHistory')}
                      </button>
                      <button className="h-7 shrink-0 whitespace-nowrap rounded-full px-3 font-medium text-ink-2 hover:bg-black/[0.05] dark:hover:bg-white/[0.08]" onClick={() => startThread(ctx.projectDir)}>
                        {t('wb.ctxNewDirect')}
                      </button>
                      <button className="h-7 shrink-0 whitespace-nowrap rounded-full px-3 font-medium text-ink-2 hover:bg-black/[0.05] dark:hover:bg-white/[0.08]" onClick={dismissWarn}>
                        {t('wb.ctxContinue')}
                      </button>
                    </div>
                  </div>
                )}
                {contextCostly && thread && driverP && (
                  <div className="mb-2">
                    <div className="pointer-events-auto mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-center gap-2.5 rounded-xl border border-editor-hairline bg-surface px-4 py-2 text-[13px] text-ink">
                      <button
                        onClick={dismissCost}
                        className="-ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                      >
                        <IconX size={14} />
                      </button>
                      <span className="min-w-0 flex-1 truncate text-ink-2 tabular-nums">
                        {doctorCopy ? (showRedlineCopy ? t(doctorCopy.key, doctorCopy.vars)
                          : t('doctor.banner', { cause: t(doctorCopy.key, doctorCopy.vars) }))
                          : t('wb.ctxCostly', { name: driverP.name, tokens: fmtTokens(contextStats.lastTokens) })}
                      </span>
                      <button className="h-7 shrink-0 whitespace-nowrap rounded-full bg-accent-solid px-3 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-45"
                        disabled={doctorApplying} onClick={() => doctorAction ? void runDoctorAction(doctorAction) : void startCompact()}>
                        {showRedlineCopy ? t('doctor.relaySummary')
                          : diagnosis ? t('doctor.continueLight') : t(getModeCopyKey(uiMode, 'compact'))}
                      </button>
                    </div>
                  </div>
                )}
                {thread?.pause && (
                  <div className="mb-2">
                    <div className="pointer-events-auto mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-center gap-3 rounded-xl bg-surface-2 px-4 py-3 text-[13px] text-warn shadow-[0_0_0_1px_rgba(255,159,10,0.35),0_8px_24px_rgba(0,0,0,0.08)]">
                      <IconAlert size={16} className="shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="font-semibold">{t('wb.needHuman')}</span> · {thread.pause.reason}
                      </span>
                      <button className="h-7 shrink-0 rounded-full bg-orange px-3 font-medium text-white hover:bg-orange" onClick={() => resolvePause(thread.id, 'retry')}>
                        {t('wb.retryRound')}
                      </button>
                      <button className="h-7 shrink-0 rounded-full bg-surface px-3 font-medium text-ink shadow-[0_0_0_1px_var(--ring)] hover:bg-surface-2" onClick={() => resolvePause(thread.id, 'skip')}>
                        {t('wb.skipReview')}
                      </button>
                      <button className="h-7 shrink-0 rounded-full px-3 font-medium text-ink-2 hover:bg-black/[0.05]" onClick={() => resolvePause(thread.id, 'stop')}>
                        {t('wb.endTurn')}
                      </button>
                    </div>
                  </div>
                )}
              {interruptedTurn && thread && (
                <InterruptedBanner
                  parallelInterruptedCount={interruptedTurn.parallelInterruptedCount}
                  stepArtifactCount={interruptedStepArtifactCount}
                  runDirRel={interruptedTurn.runDirRel}
                  disabled={!driverP || !isReady(driverP)}
                  onResume={onResumeInterrupted}
                  onDismiss={() => dismissInterruptedTurn(thread.id, interruptedTurn.turnId)}
                />
              )}
              {contextCold && thread && driverP && (
                <CacheColdBanner
                  uiMode={uiMode}
                  accountName={driverP.name}
                  ago={fmtAgo(contextStats.lastEndedAt)}
                  fullTokens={fmtTokens(contextStats.lastTokens)}
                  compacting={compacting}
                  exporting={exporting}
                  canAiHandoff={!!ctxHandoffSrc && !handoffFailed}
                  aiHandoffSourceName={ctxHandoffSrc?.name}
                  handoffFailedMessage={
                    handoffFailed
                      ? t('wb.handoffFailed', {
                          name: ctxHandoffSrc?.name ?? t('wb.origAccount'),
                          suffix: thread.handoffFailed!.error === 'rate_limited' ? t('wb.rateLimitedSuffix') : ''
                        })
                      : null
                  }
                  onQuickHandoff={() => void doExport(true, 'cache-reset')}
                  onAiHandoff={startHandoffToNew}
                  onContinue={dismissCold}
                />
              )}
              {!interruptedTurn && <TaskSummaryBar thread={thread} />}
            </>
          }
          queue={thread?.messageCount === undefined && thread?.queuedMessages?.length ? <QueuedMessages key={thread.id} thread={thread} confirmBusy={confirmExternalBusy} /> : null}
          suggestion={thread && !isThreadBusy(thread) ? thread.suggestedInput : null}
          history={inputHistory}
          seed={composerSeed}
          fileRefSeed={fileRefSeed}
          quoteSeed={quoteSeed}
          gitMenuAvailable={visibility.gitStatus && !!git.status && !editorMaximized}
          footer={developer ? (gitMenu) => (
            <ProjectBar
              dir={ctx.projectDir}
              locked={projectLocked}
              projectMissing={projectMissing}
              onRebind={onRebindProject}
              onChange={(dir) => !projectLocked && update({ projectDir: dir })}
              onPick={() => void pickProject()}
              onNewHere={startThread}
              gitBranch={visibility.gitStatus && git.status && (
                <GitBranchMenu key={workDir} dir={workDir!} status={git.status} disabled={git.disabled} pending={git.pending}
                  {...gitMenu} run={git.run} onViewChanges={() => setChangesVisible(true)} onViewHistory={openHistory} />
              )}
            />
          ) : undefined}
        />}
        </div>

      </div>
  )

  return (
    <div ref={layoutRef} className={`relative flex h-full min-h-0 min-w-0 ${editorOnBottom ? 'flex-col' : ''}`}>
      {pullRequestLogin && <PullRequestLogin sessionId={pullRequestLogin} onClose={() => setPullRequestLogin(null)} />}
      {pullRequestModal && thread?.id === pullRequestModal.threadId && (
        <PullRequestDialog key={pullRequestModal.preview.token} state={pullRequestModal} activeTurn={thread.activeTurn}
          canAsk={!!driverP && isReady(driverP)} onAsk={(prompt) => onSend(prompt, [], null)}
          onClose={() => setPullRequestModal(null)} />
      )}
      <div className={`relative min-h-0 flex-1 ${effectiveEditorOnSide ? 'min-w-[380px]' : 'min-w-0'} ${editorMaximized ? 'hidden' : 'flex'} ${editorOnLeft ? 'order-1' : ''}`}>
        {chatPanel}
        {changesOpen && !editorMaximized && (
          <ChangesPanel key={workDir} changes={fc.changes} loading={fc.loading} readFailed={fc.readFailed} dir={workDir}
            overlay={changesOverlay} threadId={thread && !thread.preview ? thread.id : null} prUrl={thread && !thread.preview ? thread.pullRequest?.url ?? null : null}
            onRefresh={showGitTools ? git.refreshAll : fc.refresh} onClose={toggleChanges} onViewHistory={openHistory}
            onEditFile={(p) => codeEditor.openFile(p)} gitRevision={git.revision} gitTools={gitTools
              ? { ...gitTools, disabled: gitTools.disabled || fc.loading }
              : null} />
        )}
      </div>
      {editorOpen && (
        <Suspense fallback={null}>
        <CodeEditorPanel
          readerMode={visibility.readerMode}
          onSwitchToDeveloper={() => setSetting('uiMode', 'developer')}
          tabs={codeEditor.tabs}
          activeTab={codeEditor.activeTab}
          projectDir={workDir}
          home={info?.realHome ?? null}
          dockPosition={dockPosition}
          fileTreePosition={fileTreePosition}
          fileTreeVisible={fileTreeVisible}
          panelWidth={panelWidth}
          panelHeight={panelHeight}
          fileTreeWidth={treeWidth}
          collapsed={editorCollapsedByWidth}
          panelActive={codeEditor.panelActive && !editorCollapsedByWidth}
          needsTrafficLightSafeArea={trafficLightOwner === 'editor'}
          showSidebarToggle={editorMaximized || (!sidebarOpen && editorOnLeft)}
          onShowSidebar={toggleSidebar}
          onChangeDockPosition={changeDock}
          onChangeFileTreePosition={changeTreePosition}
          onToggleFileTree={() => setEditorLayout((prefs) => ({ ...prefs, fileTreeVisible: !prefs.fileTreeVisible }))}
          onResizePanelWidth={(width) => setEditorLayout((prefs) => ({
            ...prefs, panelWidth: clampPanelWidth(width, layoutSize?.width)
          }))}
          onResizePanelHeight={(height) => setEditorLayout((prefs) => ({
            ...prefs, panelHeight: clampPanelHeight(height, layoutSize?.height)
          }))}
          onResizeTreeWidth={(width) => setEditorLayout((prefs) => ({
            ...prefs, fileTreeWidth: clampFileTreeWidth(width, treeContainerWidth)
          }))}
          onResetPanelSize={() => setEditorLayout((prefs) => dockPosition === 'bottom'
            ? { ...prefs, panelHeight: EDITOR_PANEL_DEFAULT_H }
            : { ...prefs, panelWidth: defaultPanelWidth(layoutSize?.width, EDITOR_PANEL_RESET_RATIO) })}
          onResetTreeWidth={() => setEditorLayout((prefs) => ({ ...prefs, fileTreeWidth: EDITOR_TREE_DEFAULT_W }))}
          focusToken={codeEditor.focusToken}
          searchFocusRequest={searchFocusRequest}
          pendingClose={codeEditor.pendingClose}
          changedFiles={fc.changes?.files ?? []}
          onRefreshChangedFiles={fc.refresh}
          onToggleMaximize={() => setEditorMaximized(!editorMaximized)}
          onSelectTab={codeEditor.selectTab}
          onSelectAdjacentTab={codeEditor.selectAdjacentTab}
          onOpenFile={openDocument}
          onSetTabViewMode={codeEditor.setTabViewMode}
          onCloseTab={codeEditor.requestCloseTab}
          onClosePanel={developer ? codeEditor.requestClosePanel : () => setReaderOpen(false)}
          onChangeContent={codeEditor.updateContent}
          onSaveTab={(id, opts) => void codeEditor.saveTab(id, opts)}
          onReloadTab={codeEditor.reloadTab}
          onForceLoadLargeTab={codeEditor.forceLoadLargeTab}
          onDismissExternalChange={codeEditor.dismissExternalChange}
          onOpenConflictDiff={(id) => void codeEditor.openConflictDiff(id)}
          onToggleUnsavedDiff={codeEditor.toggleUnsavedDiff}
          onToggleGitDiff={codeEditor.toggleGitDiff}
          onExitDiff={codeEditor.exitDiff}
          onResolvePendingClose={(action) => void codeEditor.resolvePendingClose(action)}
          onReferenceToChat={({ path, realPath, lineRange }) => {
            if (editorMaximized) setEditorMaximized(false)
            setFileRefSeed((prior) => ({ seq: (prior?.seq ?? 0) + 1, path, realPath, lineRange }))
          }}
        />
        </Suspense>
      )}
      {developer && quickOpen && (
        <QuickOpenModal
          projectDir={workDir}
          onSelect={(absPath) => codeEditor.openFile(absPath)}
          onClose={() => setQuickOpen(false)}
        />
      )}
      {git.pullConflict && (
        <Modal role="alertdialog" label={t('git.errPullConflict')} onClose={git.dismissPullConflict} size="sm">
          <ModalBody className="space-y-3">
            <p className="text-[13px] text-ink-2">{t('git.pullConflictDetail')}</p>
            <ul className="space-y-1 rounded-lg bg-surface-2 p-3 font-mono text-[12px] text-ink">
              {git.pullConflict.files.map((path) => <li key={path} className="break-all whitespace-pre-wrap">{path}</li>)}
            </ul>
          </ModalBody>
          <ModalFooter><button type="button" autoFocus className={btnPrimary}
              onClick={git.dismissPullConflict}>{t('common.close')}</button></ModalFooter>
        </Modal>
      )}
      {rewindModal && (
        <RewindDialog
          turnsCount={rewindModal.turnsCount}
          plan={rewindModal.plan}
          loading={rewindModal.loading}
          error={rewindModal.error}
          onClose={() => !rewindModal.loading && setRewindModal(null)}
          onConfirm={(restoreFiles) => void executeRewind(restoreFiles)}
        />
      )}
    </div>
  )
})

function RewindDialog({
  turnsCount,
  plan,
  loading,
  error,
  onClose,
  onConfirm
}: {
  turnsCount: number
  plan: RewindPlan | null
  loading: boolean
  error: string | null
  onClose: () => void
  onConfirm: (restoreFiles: boolean) => void
}) {
  const hasRestorable = (plan?.checkpointTurnIds.length ?? 0) > 0
  const hasUnavailable = (plan?.unavailableTurnIds.length ?? 0) > 0
  const [restoreFiles, setRestoreFiles] = useState(true)
  useEffect(() => {
    if (!plan) return
    setRestoreFiles(plan.checkpointTurnIds.length > 0 && plan.unavailableTurnIds.length === 0)
  }, [plan])
  const blockedRestore = restoreFiles && hasUnavailable

  return (
    <Modal size="md" showClose={!loading} label={t('rewind.title')} onClose={onClose} escClose={!loading} closeOnCmdW={!loading}>
      <ModalBody>
        <p className="mt-2 min-w-0 text-[13.5px] leading-relaxed break-words [overflow-wrap:anywhere] text-ink-2">{t('rewind.desc', { n: turnsCount })}</p>

        {loading && !plan && !error && (
          <div className="mt-4 flex items-center gap-2 text-[13px] text-ink-3">
            <Spinner size={14} /> {t('rewind.checking')}
          </div>
        )}

        {plan && (hasRestorable || hasUnavailable) && (
          <div className="mt-4 rounded-xl bg-surface-2 p-3.5">
            {hasRestorable && (
              <label className="flex cursor-pointer items-start gap-2.5 text-[13px] text-ink">
                <input
                  type="checkbox"
                  checked={restoreFiles}
                  disabled={loading}
                  onChange={(e) => setRestoreFiles(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{t('rewind.restoreFiles')}</span>
                  <span className="mt-0.5 block text-[12px] text-ink-3">{t('rewind.fileCount', { n: plan.files.length })}</span>
                </span>
              </label>
            )}
            {hasUnavailable && (
              <div className={`${hasRestorable ? 'mt-2.5' : ''} rounded-lg bg-warn-soft px-2.5 py-2 text-[12px] leading-relaxed text-warn`}>
                {t('rewind.someUnavailable')}
              </div>
            )}
          </div>
        )}

        {error && <div className="mt-3 min-w-0 rounded-xl bg-danger-soft px-3 py-2 text-[12.5px] break-words [overflow-wrap:anywhere] text-danger">{error}</div>}

      </ModalBody>
      <ModalFooter>
        <button type="button" className={btnSecondary} disabled={loading} onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={btnPrimary}
          disabled={loading || (!plan && !error) || blockedRestore}
          onClick={() => onConfirm(hasRestorable && restoreFiles)}
        >
          {loading ? <Spinner size={13} /> : t('rewind.confirm')}
        </button>
      </ModalFooter>
    </Modal>
  )
}

// ---- header: participants ---------------------------------------------------------------

const threadPermissionLabels = {
  cli: 'chat.permissionCli',
  edits: 'chat.permissionEdits',
  full: 'chat.permissionFull'
} as const

function ThreadWorktreeButton({ threadId, projectDir, worktree, request, started, onRequest, onViewChanges, refreshKey, title: chatTitle, busy, onAsk, pullRequest, onPullRequest, onPullRequestLogin }: {
  threadId: string | null
  projectDir: string
  worktree: ThreadWorktree | null
  request: Thread['worktreeRequest']
  /** The chat already has messages: turning the worktree on moves it from the main working tree. */
  started: boolean
  onRequest: (request: Thread['worktreeRequest']) => void
  onViewChanges: () => void
  refreshKey: string
  /** Chat title: the default commit message. */
  title: string
  busy: boolean
  /** Sends a message in this chat (used to hand conflicts to the agent). */
  onAsk: (text: string) => void
  pullRequest: Thread['pullRequest']
  onPullRequest: (state: PullRequestModalState) => void
  onPullRequestLogin: (sessionId: string) => void
}) {
  const { toast, confirm } = useAppActions()
  const [merging, setMerging] = useState<{ mode: ThreadWorktreeMergeMode; message: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [reload, bumpReload] = useReducer((n: number) => n + 1, 0)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [branches, setBranches] = useState<RepoBranches | null | undefined>(undefined)
  const [status, setStatus] = useState<ThreadWorktreeStatus | null>(null)
  const [lost, setLost] = useState<ThreadWorktreeLost | null>(null)

  useEffect(() => {
    if (worktree) return
    let live = true
    window.agentswitch.chat.worktreeBranches(projectDir)
      .then((result) => { if (live) setBranches(result) }, () => { if (live) setBranches(null) })
    return () => { live = false }
  }, [projectDir, worktree])
  // A project that isn't a Git repo can't honour a leftover request (e.g. from the draft).
  useEffect(() => {
    if (branches === null && request) onRequest(undefined)
  }, [branches, request, onRequest])
  useEffect(() => {
    if (!worktree || !threadId) return
    let live = true
    window.agentswitch.chat.worktreeStatus(threadId, projectDir, worktree.branch)
      .then((result) => {
        if (!live) return
        setLost(result && 'lost' in result ? result : null)
        setStatus(result && !('lost' in result) ? result : null)
      }, () => {})
    return () => { live = false }
  }, [worktree, threadId, projectDir, refreshKey, open, reload])

  const mergeError = (r: Exclude<ThreadWorktreeMergeResult, { ok: true }>): string => {
    switch (r.reason) {
      case 'conflicts': return t('wt.err.conflicts')
      case 'nothing-to-merge': return t('wt.err.nothing')
      case 'main-dirty': return t('wt.err.mainDirty')
      case 'main-busy': return t('wt.err.mainBusy')
      case 'base-not-branch': return t('wt.err.notBranch')
      case 'worktree-busy': return t('wt.err.busy')
      case 'base-not-checked-out': return t('wt.err.wrongBranch', { base: r.base, current: r.current ?? 'HEAD' })
      case 'failed': return r.message
    }
  }

  async function act(run: () => Promise<void>) {
    if (!threadId || working) return
    setWorking(true)
    try {
      await run()
    } catch (error) {
      toast({ kind: 'error', title: t('wt.failed'), desc: error instanceof Error ? error.message : String(error) })
    } finally {
      setWorking(false)
      bumpReload()
    }
  }

  const merge = () => act(async () => {
    if (!worktree || !merging) return
    const result = await window.agentswitch.chat.worktreeMerge(threadId!, projectDir, merging)
    if (result.ok) {
      setOpen(false)
      setMerging(null)
      leaveThreadWorktree(threadId!, 'merged')
      toast({ kind: 'success', title: t('wt.merged', { base: worktree.baseRef }), desc: t('wt.backToMain') })
      return
    }
    if (result.reason === 'conflicts') setMerging(null)
    toast({ kind: 'error', title: t('wt.err.failed'), desc: mergeError(result) })
  })

  const discard = (deleteBranch: boolean) => act(async () => {
    if (!worktree) return
    setOpen(false)
    if (!await confirm({
      title: t('wt.discardTitle'),
      message: t(deleteBranch ? 'wt.discardDeleteMsg' : 'wt.discardKeepMsg', { branch: worktree.branch }),
      confirmLabel: t('wt.discardConfirm'),
      destructive: true
    })) return
    await window.agentswitch.chat.worktreeDiscard(threadId!, projectDir, deleteBranch)
    leaveThreadWorktree(threadId!, 'discarded')
    toast({ kind: 'success', title: t('wt.discarded'), desc: t('wt.backToMain') })
  })

  const restore = () => act(async () => {
    if (!worktree) return
    const { setup } = await window.agentswitch.chat.worktreeRestore(threadId!, projectDir,
      { branch: worktree.branch, baseRef: worktree.baseRef, baseCommit: worktree.baseCommit })
    if (setup && !setup.ok) {
      toast({ kind: 'warn', title: t('wt.restored'), desc: t('wt.setupFailed', {
        command: setup.command, log: setup.logPath,
        reason: setup.timedOut ? t('wt.setupTimeout') : t('wt.setupExit', { code: setup.exitCode ?? '?' })
      }) })
    } else {
      toast({ kind: 'success', title: t('wt.restored'),
        ...(setup && { desc: t('wt.setupOk', { command: setup.command, seconds: Math.max(1, Math.round(setup.ms / 1000)) }) }) })
    }
  })

  const leaveLost = () => {
    if (!threadId || busy) return
    setOpen(false)
    leaveThreadWorktree(threadId, 'discarded')
  }

  const askResolve = (files: string[]) => {
    if (!worktree) return
    setOpen(false)
    onAsk(t('wt.resolvePrompt', { base: worktree.baseRef, files: files.map((f) => `- ${f}`).join('\n') }))
  }

  if (!worktree && !branches) return null
  const shortBranch = worktree?.branch.replace(/^agentswitch\//, '')
  const label = worktree ? shortBranch : t('wt.button')
  const title = worktree ? `${t('wt.title')} · ${worktree.branch}` : request ? t('wt.toggle') : t('wt.off')

  const mergeEntry = worktree && (status && status.conflicts.length > 0 ? (
    <>
      <button type="button" disabled={busy || working} className={menuItemCls()} onClick={() => askResolve(status.conflicts)}>
        <IconSparkle size={14} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate">{t('wt.askResolve')}</span>
      </button>
      <button type="button" disabled={busy || working} className={menuItemCls()}
        onClick={() => void act(() => window.agentswitch.chat.worktreeAbortMerge(threadId!, projectDir))}>
        <IconUndo size={14} className="shrink-0 text-ink-2" />
        <span className="min-w-0 flex-1 truncate">{t('wt.abortMerge')}</span>
      </button>
    </>
  ) : merging ? (
    <div className="flex flex-col gap-2 px-1.5 pt-1 pb-1.5">
      <div className="px-1 text-[12px] font-medium text-ink">{t('wt.merge', { base: worktree.baseRef })}</div>
      {pullRequest?.state === 'open' && <p className="px-1 text-[12px] text-warn tabular-nums">{t('pr.localMerge', { n: pullRequest.number })}</p>}
      <div role="radiogroup" aria-label={t('wt.merge', { base: worktree.baseRef })} className="grid grid-cols-2 gap-0.5 rounded-[8px] bg-fill p-0.5">
        {(['squash', 'merge'] as const).map((mode) => (
          <button key={mode} type="button" role="radio" aria-checked={merging.mode === mode}
            onClick={() => setMerging({ ...merging, mode })}
            className={`h-7 min-w-0 truncate rounded-[6px] px-2 text-[12px] whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-accent ${merging.mode === mode
              ? 'bg-elevated font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.12)]' : 'text-ink-2 hover:text-ink'}`}>
            {t(mode === 'squash' ? 'wt.modeSquash' : 'wt.modeMerge')}
          </button>
        ))}
      </div>
      <textarea aria-label={t('wt.message')} placeholder={t('wt.message')} rows={3}
        className="block w-full resize-none rounded-[8px] bg-fill px-2.5 py-1.5 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-ink-3 focus:bg-surface focus:ring-2 focus:ring-accent/40"
        value={merging.message} onChange={(e) => setMerging({ ...merging, message: e.target.value })} />
      <div className="flex justify-end gap-1.5">
        <button type="button" className="h-7 rounded-[6px] px-2.5 text-[12.5px] whitespace-nowrap text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink"
          onClick={() => setMerging(null)}>{t('wt.cancel')}</button>
        <button type="button" disabled={busy || working || !merging.message.trim()}
          className="inline-flex h-7 min-w-[64px] items-center justify-center rounded-[6px] bg-accent-solid px-3 text-[12.5px] font-medium whitespace-nowrap text-white disabled:opacity-50"
          onClick={() => void merge()}>{working ? <Spinner size={12} /> : t('wt.mergeConfirm')}</button>
      </div>
    </div>
  ) : (
    <button type="button" disabled={busy || working} className={menuItemCls()}
      onClick={() => setMerging({ mode: 'squash', message: chatTitle })}>
      <IconBranch size={14} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate">{t('wt.merge', { base: worktree.baseRef })}</span>
    </button>
  ))
  const prMenu = worktree && threadId && !merging && status && !status.merging && status.conflicts.length === 0 && (
    <PullRequestMenu threadId={threadId} branch={worktree.branch} busy={busy || working} onDialog={onPullRequest}
      onClose={() => setOpen(false)} onLogin={onPullRequestLogin} />
  )

  return (
    <div className="as-no-drag no-drag shrink-0">
      <button ref={trigger} type="button" aria-expanded={open} aria-label={title} title={title}
        onClick={() => setOpen(!open)}
        className={`${desktopToolbarButton} max-w-[220px] px-1.5 ${lost ? 'text-danger' : worktree || request ? 'text-accent' : 'text-ink-2'}`}>
        {lost ? <IconAlert size={14} className="shrink-0" /> : <IconBranch size={14} className="shrink-0" />}
        <span className="hidden min-w-0 truncate text-[13px] lg:inline">{label}</span>
        {worktree && status && status.changedFiles > 0 && <span className="text-[12px] tabular-nums">{status.changedFiles}</span>}
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="bottom-end" className="as-popover-wide">
          {worktree && lost ? (
            <>
              <WorktreeHeader label={t('wt.lost')} branch={worktree.branch} danger />
              <p className="px-2.5 pb-2 text-[12px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
                {t(lost.branchExists ? 'wt.lostHint' : 'wt.lostNoBranch', { branch: worktree.branch })}
              </p>
              <div className={menuSepCls} />
              {lost.branchExists && (
                <button type="button" disabled={busy || working} className={menuItemCls()} onClick={() => void restore()}>
                  {working ? <Spinner size={14} /> : <IconRefresh size={14} className="shrink-0 text-ink-2" />}
                  <span className="min-w-0 flex-1 truncate">{t('wt.restore')}</span>
                </button>
              )}
              <button type="button" disabled={busy || working} className={menuItemCls()} onClick={leaveLost}>
                <IconArrowRight size={14} className="shrink-0 text-ink-2" />
                <span className="min-w-0 flex-1 truncate">{t('wt.leaveLost')}</span>
              </button>
            </>
          ) : worktree ? (
            <>
              <WorktreeHeader label={t('wt.title')} branch={worktree.branch}
                meta={[t('wt.basedOn', { base: worktree.baseRef }),
                  ...(status ? [status.changedFiles ? t('wt.files', { n: status.changedFiles }) : t('wt.clean')] : [])]}
                sync={status && (status.ahead > 0 || status.behind > 0)
                  ? [status.ahead > 0 && t('wt.ahead', { n: status.ahead }), status.behind > 0 && t('wt.behind', { n: status.behind })].filter(Boolean).join(' · ')
                  : undefined} />
              {status && status.conflicts.length > 0 && (
                <div className="mx-1 mb-1.5 rounded-[8px] bg-danger-soft px-2.5 py-2 text-[12px] text-danger">
                  <div className="flex items-center gap-1.5 font-medium">
                    <IconAlert size={13} className="shrink-0" />
                    <span className="min-w-0 truncate">{t('wt.conflicts', { n: status.conflicts.length })}</span>
                  </div>
                  <ul className="mt-1 space-y-0.5 ps-[19px]">
                    {status.conflicts.slice(0, 8).map((f) => <li key={f} className="truncate font-mono text-[11.5px] select-text" title={f}>{f}</li>)}
                  </ul>
                </div>
              )}
              {/* PR 已合并时，清理入口排在本地合并前面，避免误点合并；PullRequestMenu 自带顶部分隔线 */}
              {pullRequest?.state === 'merged' && prMenu}
              <div className={menuSepCls} />
              {mergeEntry}
              {pullRequest?.state !== 'merged' && prMenu}
              <button type="button" className={menuItemCls()} onClick={() => { setOpen(false); onViewChanges() }}>
                <IconDiff size={14} className="shrink-0 text-ink-2" />
                <span className="min-w-0 flex-1 truncate">{t('wt.viewChanges')}</span>
              </button>
              <button type="button" className={menuItemCls()} onClick={() => { setOpen(false); void window.agentswitch.sys.openPath(worktree.path) }}>
                <IconFolder size={14} className="shrink-0 text-ink-2" />
                <span className="min-w-0 flex-1 truncate">{t('wt.reveal')}</span>
              </button>
              <button type="button" className={menuItemCls()} onClick={() => {
                setOpen(false)
                void navigator.clipboard.writeText(worktree.path).then(() => toast({ kind: 'success', title: t('wt.copied') }), () => {})
              }}>
                <IconCopy size={14} className="shrink-0 text-ink-2" />
                <span className="min-w-0 flex-1 truncate">{t('wt.copyPath')}</span>
              </button>
              <div className={menuSepCls} />
              <button type="button" disabled={busy || working} className={menuItemCls(true)} onClick={() => void discard(false)}>
                <IconArchive size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{t('wt.discard')}</span>
              </button>
              {pullRequest?.state !== 'merged' && <button type="button" disabled={busy || working} className={menuItemCls(true)} onClick={() => void discard(true)}>
                <IconX size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{t('wt.discardDelete')}</span>
              </button>}
              <div className={menuSepCls} />
              <WorktreeSetupField projectDir={projectDir} />
            </>
          ) : (
            <>
              {([false, true] as const).map((on) => {
                const checked = !!request === on
                return (
                  <button key={String(on)} type="button" role="menuitemradio" aria-checked={checked} className={menuItemCls()}
                    onClick={() => onRequest(on ? { baseRef: request?.baseRef ?? null } : undefined)}>
                    {on ? <IconBranch size={14} className="shrink-0 text-ink-2" /> : <IconFolder size={14} className="shrink-0 text-ink-2" />}
                    <span className="min-w-0 flex-1 truncate">{t(on ? 'wt.toggle' : 'wt.off')}</span>
                    {checked && <IconCheck size={14} className="shrink-0 text-accent" />}
                  </button>
                )
              })}
              {request && branches && (
                <label className="flex items-center gap-2 px-2.5 pt-1 pb-1.5 text-[12px] text-ink-2">
                  <span className="shrink-0 whitespace-nowrap">{t('wt.base')}</span>
                  <select className="h-7 min-w-0 flex-1 truncate rounded-[6px] bg-fill px-2 text-[12.5px] text-ink outline-none focus:ring-2 focus:ring-accent/40"
                    value={request.baseRef ?? ''}
                    onChange={(e) => onRequest({ baseRef: e.target.value || null })}>
                    <option value="">{branches.current ? `${t('wt.currentHead')} (${branches.current})` : t('wt.currentHead')}</option>
                    {branches.branches.filter((b) => b !== branches.current).map((b) => <option key={b} value={b}>{b}</option>)}
                  </select>
                </label>
              )}
              <p className="px-2.5 pt-0.5 pb-1.5 text-[11.5px] leading-relaxed text-ink-3">{t(started ? 'wt.moveHint' : 'wt.toggleHint')}</p>
              {request && (
                <>
                  <div className={menuSepCls} />
                  <WorktreeSetupField projectDir={projectDir} />
                </>
              )}
            </>
          )}
        </AnchoredPopover>
      )}
    </div>
  )
}

/** Popover heading: a small label, the full branch name, then compact status lines. */
function WorktreeHeader({ label, branch, meta, sync, danger }: { label: string; branch: string; meta?: string[]; sync?: string; danger?: boolean }) {
  return (
    <div className="px-2.5 pt-1.5 pb-2">
      <div className={`flex items-center gap-1.5 text-[11.5px] font-medium ${danger ? 'text-danger' : 'text-ink-3'}`}>
        {danger ? <IconAlert size={13} className="shrink-0" /> : <IconBranch size={13} className="shrink-0" />}
        <span className="min-w-0 truncate">{label}</span>
      </div>
      <div className="mt-1 truncate font-mono text-[12.5px] text-ink select-text" title={branch}>{branch}</div>
      {meta && meta.length > 0 && <div className="mt-1 truncate text-[12px] text-ink-2 tabular-nums" title={meta.join(' · ')}>{meta.join(' · ')}</div>}
      {sync && <div className="truncate text-[12px] text-ink-2 tabular-nums" title={sync}>{sync}</div>}
    </div>
  )
}

/** Per-project command run in new or rebuilt worktrees (e.g. installing dependencies). Saved on blur / Enter. */
function WorktreeSetupField({ projectDir }: { projectDir: string }) {
  const { toast } = useAppActions()
  const id = useId()
  const [saved, setSaved] = useState<string | null>(null)
  const [value, setValue] = useState('')
  useEffect(() => {
    let live = true
    setSaved(null)
    window.agentswitch.chat.worktreeSetupGet(projectDir)
      .then((command) => { if (live) { setSaved(command); setValue(command) } }, () => { if (live) setSaved('') })
    return () => { live = false }
  }, [projectDir])
  const save = () => {
    if (saved === null || value.trim() === saved) return
    window.agentswitch.chat.worktreeSetupSet(projectDir, value).then((command) => {
      setSaved(command)
      setValue(command)
      toast({ kind: 'success', title: t('wt.setupSaved') })
    }, (error: unknown) => toast({ kind: 'error', title: t('wt.failed'), desc: error instanceof Error ? error.message : String(error) }))
  }
  return (
    <div className="px-2.5 pt-1 pb-1.5">
      <label htmlFor={id} className="block text-[12px] font-medium text-ink-2">{t('wt.setup')}</label>
      <input id={id} type="text" spellCheck={false} autoComplete="off" maxLength={1000} disabled={saved === null}
        placeholder={t('wt.setupPlaceholder')} value={value} title={value || undefined}
        onChange={(e) => setValue(e.target.value)} onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } }}
        className="mt-1.5 block h-7 w-full min-w-0 rounded-[6px] bg-fill px-2 font-mono text-[12px] text-ink outline-none placeholder:font-sans placeholder:text-ink-3 focus:bg-surface focus:ring-2 focus:ring-accent/40 disabled:opacity-50" />
      <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">{t('wt.setupHint')}</p>
    </div>
  )
}

function ThreadPermissionButton({ threadId, override, driver, running }: {
  threadId: string
  override?: AutoApprove
  driver: ProfileState
  running: boolean
}) {
  const { confirm } = useAppActions()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const effective = resolvePermissionMode(
    driver.kind,
    override && isPermissionModeSupported(driver.kind, override) ? override : driver.autoApprove
  )
  const label = t(threadPermissionLabels[effective])
  const choices = [null, 'cli', 'edits', 'full'] as const

  async function select(mode: AutoApprove | null) {
    setOpen(false)
    if ((mode ?? undefined) === override) return
    const enablesFull = mode === 'full' || (mode === null && effective !== 'full' && driver.autoApprove === 'full')
    if (enablesFull && !await confirm({
      title: t('chat.permissionFull'), message: t('chat.permissionFullConfirm'), confirmLabel: t('chat.permissionFull'), destructive: true
    })) return
    setThreadAutoApprove(threadId, mode)
  }

  return (
    <div className="as-no-drag no-drag shrink-0">
      <button ref={trigger} type="button" aria-expanded={open}
        aria-label={`${t('chat.permissionMode')} · ${label}`}
        title={`${t('chat.permissionMode')} · ${label}`}
        onClick={() => setOpen(!open)}
        className={`${desktopToolbarButton} px-1.5 ${effective === 'full' ? 'text-warn' : ''}`}>
        <IconLock size={14} />
        <span className="hidden lg:inline">{label}</span>
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="bottom-end" className={contextMenuWidth}>
          <div className="px-2.5 py-1.5 text-[12px] text-ink-2">{t('chat.permissionMode')} · {label}</div>
          {choices.map((mode) => {
            const checked = (mode ?? undefined) === override
            return (
              <button key={mode ?? 'inherit'} type="button" aria-pressed={checked}
                className={menuItemCls(mode === 'full')} onClick={() => void select(mode)}>
                <span className="flex-1 text-start">{t(mode ? threadPermissionLabels[mode] : 'chat.permissionInherit')}</span>
                {checked && <IconCheck size={14} />}
              </button>
            )
          })}
          {running && <div className="px-2.5 py-1.5 text-[12px] text-ink-3">{t('chat.permissionNextTurn')}</div>}
        </AnchoredPopover>
      )}
    </div>
  )
}

function ParticipantsButton({ participants, driverId, onChange }: { participants: ProfileId[]; driverId: ProfileId | null; onChange: (ids: ProfileId[]) => void }) {
  const { navigate } = useAppActions()
  const simple = useSettings().uiMode === 'simple'
  const accounts = useSortedAccounts()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const active = accounts.filter((p) => participants.includes(p.id))

  return (
    <div className="as-no-drag no-drag shrink-0 sm:relative">
      <button ref={trigger} onClick={() => setOpen((o) => !o)} aria-expanded={open} className={`${desktopToolbarButton} px-1 sm:px-1.5`} title={`${t('wb.participantsHint')}\n${active.map((p) => p.name).join(' · ')}`}>
        {active[0] ? (
          <span className="relative">
            <ProfileAvatar profile={active.find((p) => p.id === driverId) ?? active[0]} size={18} />
          </span>
        ) : (
          <span className="size-[18px] rounded-md border border-dashed border-black/20 dark:border-white/25" />
        )}
        <span className="hidden text-[13px] text-ink-2 tabular-nums sm:inline">{active.length}</span>
        <IconChevronDown size={13} className="hidden text-ink-3 sm:block" />
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="bottom-end"
          className="as-account-picker">
          <div className="px-2.5 pt-1 pb-1.5 text-[12px] text-ink-3">{t('wb.participantsTitle')}</div>
          {accounts.map((p) => {
            const signedIn = isSignedIn(p)
            const on = participants.includes(p.id)
            const isDriver = p.id === driverId
            return (
              <button
                key={p.id}
                disabled={!signedIn || isDriver}
                onClick={() => onChange(on ? participants.filter((x) => x !== p.id) : [...participants, p.id])}
                className={menuItemCls() + (simple ? ' h-auto min-h-[40px] py-1' : '')}
                aria-pressed={on}
                title={simple ? p.name : isDriver ? t('wb.driverAlways') : undefined}
              >
                <span className={`flex h-[18px] w-[18px] items-center justify-center rounded-[5px] ${on && signedIn ? 'bg-accent-solid text-white' : 'bg-surface shadow-[inset_0_0_0_1.5px_var(--ring)]'} ${!signedIn ? 'opacity-40' : ''}`}>
                  {on && signedIn && <IconCheck size={12} strokeWidth={3} />}
                </span>
                <ProfileAvatar profile={p} size={22} />
                <span className={`min-w-0 flex-1 truncate ${signedIn ? 'text-ink' : 'text-ink-3'}`}>
                  <span className="block truncate">{simple ? t(getSimpleEngineNameKey(p.kind)) : p.name}</span>
                  {simple && <span className="block truncate text-[11px] text-ink-3">{p.name}</span>}
                </span>
                {isDriver ? (
                  <span className="text-[11px] text-ink-3">{t(simple ? 'mode.leadAssistant' : 'wb.driver')}</span>
                ) : (
                  !isReady(p) && <span className={`text-[11px] ${p.status === 'rate_limited' ? 'text-danger' : 'text-ink-3'}`}>{accountBadge(p).label}</span>
                )}
              </button>
            )
          })}
          <div role="separator" className={menuSepCls} />
          <button className={menuItemCls()} onClick={() => { setOpen(false); navigate('engines') }}>
            <IconPlus size={15} /> {t('wb.addOrLogin')}
          </button>
        </AnchoredPopover>
      )}
    </div>
  )
}

// ---- empty state -------------------------------------------------------------------------

// ---- messages ------------------------------------------------------------------------------

function MentionChip({ a }: { a: AgentRef }) {
  return (
    <span className="mx-0.5 inline-flex max-w-full flex-wrap items-center gap-1 rounded-md bg-(--as-hover-bg) px-1.5 align-baseline font-medium break-all text-accent">
      @{a.name}
      {a.model && <span className="text-ink-2">· {modelLabel(a.model, a.profileId)}</span>}
    </span>
  )
}

/** Diff comments that went out with a message: folded to one line, expand to read them. */
function SentReviewNotes({ notes }: { notes: ReviewNote[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mx-4 mt-2.5 min-w-0 border-l-2 border-(--as-border-strong) pl-2.5 text-[12px] leading-[1.5] text-ink-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="inline-flex max-w-full items-center gap-1 font-medium text-ink tabular-nums hover:text-accent">
        <IconChat size={12} className="shrink-0" aria-hidden="true" />
        <span className="truncate">{t('review.sentWith', { n: notes.length })}</span>
        <IconChevronDown size={11} className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
      </button>
      {open && (
        <ul className="mt-1 space-y-1.5">
          {notes.map((n) => (
            <li key={n.id} className="min-w-0">
              <div className="truncate font-mono text-[11px] text-ink-3 tabular-nums" title={n.path}>{n.ci?.name ?? n.path} {n.ci ? null : noteRangeLabel(n.startLine, n.endLine)}</div>
              <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] select-text">{n.body}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Long user messages start folded (≈6 lines); short ones never show the toggle. */
const FOLD_PX = 140

const UserText = memo(function UserText({ msg, onOpen }: { msg: UserMessage; onOpen: (a: Attachment) => void }) {
  const prepared = prepareUserMarkdown(msg)
  return (
    <div className="min-w-0 max-w-[76%] rounded-[16px] rounded-tr-sm bg-(--chat-user-bubble) text-[15px] leading-[1.7] text-ink">
      {msg.quote?.excerpt && (
        <div className="mx-4 mt-2.5 min-w-0 border-l-2 border-(--as-border-strong) pl-2.5 text-[12px] leading-[1.5] break-words text-ink-2">
          <div className="font-medium text-ink">{t('quote.from', { name: msg.quote.author })}</div>
          <div className="mt-0.5 line-clamp-3 whitespace-pre-wrap">{msg.quote.excerpt}</div>
        </div>
      )}
      {!!msg.reviewNotes?.length && <SentReviewNotes notes={msg.reviewNotes} />}
      <CollapsibleBody threshold={FOLD_PX + 40} collapsedHeight={FOLD_PX} tone="bubble" className="min-w-0 overflow-clip rounded-[inherit]">
        <div className="min-w-0 px-4 py-2.5">
          <Markdown variant="user" text={prepared.text} userTokens={{
            sentinel: prepared.sentinel,
            raw: prepared.tokens.map((token) => token.raw),
            render: (index) => {
              const token = prepared.tokens[index]
              if (token.kind === 'mention') return <MentionChip a={token.agent} />
              const attachment = msg.attachments[token.index]
              return (
                <button type="button" spellCheck={false} title={attachmentTitle(attachment)} onClick={() => onOpen(attachment)}
                  className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded bg-(--as-hover-bg) px-1.5 py-0.5 align-baseline leading-tight text-ink hover:bg-(--as-active-bg)">
                  <IconFile size={12} className="shrink-0" aria-hidden="true" />
                  <span className="truncate tabular-nums">{(attachment.refLabel || attachment.name) + formatLineRangeSuffix(token.lineRange)}</span>
                </button>
              )
            }
          }} />
        </div>
      </CollapsibleBody>
    </div>
  )
})

/** Copy for a sent message: the full original text, even while the bubble is folded. */
function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      data-copied={copied}
      onClick={() => {
        void window.agentswitch.sys.copy(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      }}
      className="-my-0.5 flex h-5 items-center gap-1 rounded-md px-1.5 text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]"
    >
      {copied ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={12} />}
      {copied ? t('common.copied') : t('common.copy')}
    </button>
  )
}

const SystemDivider = memo(function SystemDivider({ msg }: { msg: SystemMessage }) {
  if (msg.kind === 'pr-checks') {
    const ci = msg.ci
    return ci ? <div className="flex flex-wrap items-center justify-center gap-x-2 py-1 text-[12px] text-ink-2 tabular-nums" role="status">
      <span>{t('ci.notification', { n: ci.number })} · {ci.failures.length ? t('ci.failures', { n: ci.failures.length }) : t('ci.complete')}</span>
      {ci.failures.map((check, index) => check.link
        ? <button key={index} type="button" className="max-w-[180px] truncate text-accent hover:underline" title={check.name}
            onClick={() => void window.agentswitch.sys.openExternal(check.link)}>{check.name}</button>
        : <span key={index} className="max-w-[180px] truncate" title={check.name}>{check.name}</span>)}
    </div> : null
  }
  if (msg.kind === 'pull-request') {
    const pr = msg.pullRequest
    return pr ? (
      <div className="flex items-center justify-center gap-2 py-1 text-[12px] tabular-nums" role="status">
        <button type="button" className="max-w-full truncate rounded px-2 py-1 text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
          title={pr.url} onClick={() => void window.agentswitch.sys.openExternal(pr.url)}>
          {t('pr.created', { n: pr.number })}
        </button>
      </div>
    ) : null
  }
  return (
    <div className="flex items-center gap-3 py-1 select-none" role="status">
      <div className="h-px flex-1 bg-hairline" />
      <span
        className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.035] px-3 py-1 text-[11.5px] text-ink-3 shadow-[inset_0_0_0_1px_var(--ring)]"
        title={fullTime(msg.createdAt)}
      >
        <IconCompact size={12} className="shrink-0 text-accent" />
        <span>{t('wb.ctxCompactDivider')}</span>
      </span>
      <div className="h-px flex-1 bg-hairline" />
    </div>
  )
})

const UserBubble = memo(function UserBubble({
  msg,
  fileExists,
  onQuote,
  onRewind,
  rewindDisabled
}: {
  msg: UserMessage
  fileExists: PathExistence
  onQuote?: (msg: UserMessage) => void
  onRewind?: (msg: UserMessage) => void
  rewindDisabled?: boolean
}) {
  const [viewingId, setViewing] = useState<string | null>(null)
  const viewing = msg.attachments.find((a) => a.id === viewingId)
  const { projectDir, onRebindProject, onOpenEditorFile, onOpenMedia, revision } = useContext(MarkdownBase)
  const rebindFor = (a: Attachment) => (a.source === 'workspace-file' || !!a.relativePath) ? onRebindProject : undefined
  const openAttachmentRef = useRef<(a: Attachment) => void>(() => {})
  useLayoutEffect(() => {
    openAttachmentRef.current = (a: Attachment) => {
      const isMedia = isAttachmentMedia(a)
      if (isMedia && onOpenMedia) {
        const candidates = attachmentPaths(a, projectDir)
        const target = candidates.find((p) => fileExists[p] !== false) ?? candidates[0] ?? a.path ?? a.fallbackPath ?? null
        const src = target ? fileUrl(target) : a.thumb ?? null
        if (src) {
          onOpenMedia({
            src,
            path: target,
            name: a.name,
            kind: isAttachmentVideo(a) ? 'video' : 'image',
            mimeType: a.mimeType ?? null
          })
          return
        }
      }
      if (!isMedia && onOpenEditorFile) {
        const candidates = attachmentPaths(a, projectDir)
        const target = candidates.find((p) => fileExists[p] !== false) ?? candidates[0]
        if (target) {
          onOpenEditorFile(target)
          return
        }
      }
      setViewing(a.id)
    }
  }, [fileExists, onOpenEditorFile, onOpenMedia, projectDir])
  const openAttachment = useCallback((a: Attachment) => openAttachmentRef.current(a), [])
  return (
    <div className="flex min-w-0 flex-col items-end gap-1.5 pl-6 @min-[640px]/chat-pane:pl-14 @min-[1040px]/chat-pane:pl-24">
      {viewing && <AttachmentViewer a={viewing} projectDir={projectDir} onRebindProject={rebindFor(viewing)} revision={revision} onClose={() => setViewing(null)} />}
      <AttachmentBar items={msg.attachments} projectDir={projectDir} revision={revision} fileExists={fileExists}
        alignEnd onRebindProject={onRebindProject} onOpen={openAttachment} />
      {msg.text && msg.kind === 'handoff' ? (
        <div className="flex items-center gap-1.5 rounded-full bg-black/[0.05] px-3 py-1 text-[12.5px] text-ink-2">
          <IconArrowRight size={13} className="text-accent" />
          {msg.text}
        </div>
      ) : (
        (msg.text || msg.quote) && <UserText msg={msg} onOpen={openAttachment} />
      )}
      {msg.note && (
        <div className="flex items-center gap-1 text-[11px] text-info">
          <IconCheck size={11} /> {msg.note}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1 text-[11px] text-ink-3 opacity-100 tabular-nums">
        {!msg.mentions.length && (
          <>
            {tNode('wb.sentTo', {
              who: (
                <>
                  <RefAvatar r={msg.driver} size={13} /> {msg.driver.name}
                </>
              )
            })}
          </>
        )}
        {msg.text && <CopyText text={msg.text} />}
        {onQuote && (
          <button
            onClick={() => onQuote(msg)}
            className="-my-0.5 flex h-5 items-center gap-1 rounded-md px-1.5 text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]"
          >
            <IconQuote size={12} /> {t('quote.action')}
          </button>
        )}
        {onRewind && (
          <button
            onClick={() => void onRewind(msg)}
            disabled={rewindDisabled}
            title={rewindDisabled ? t('rewind.busy') : t('rewind.btnHint')}
            className="-my-0.5 flex h-5 items-center gap-1 rounded-md px-1.5 text-ink-3 transition-colors enabled:hover:bg-black/[0.05] enabled:hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 dark:enabled:hover:bg-white/[0.07]"
          >
            <IconEdit size={11.5} /> {t('rewind.btn')}
          </button>
        )}
        <span title={fullTime(msg.createdAt)}>{msgTime(msg.createdAt)}</span>
      </div>
    </div>
  )
})

function useTicker(active: boolean) {
  const [, setN] = useState(0)
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setN((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [active])
}

export interface ParallelFoldState {
  foldedBatches: Record<string, boolean>
  stepFoldOverrides: Record<string, boolean>
}

export function isParallelStepFolded(
  state: ParallelFoldState,
  msg: Pick<AssistantMessage, 'id' | 'batchId' | 'batchMode'>
): boolean {
  if (!msg.batchId || msg.batchMode !== 'parallel') return false
  if (msg.id in state.stepFoldOverrides) return !!state.stepFoldOverrides[msg.id]
  return !!state.foldedBatches[msg.batchId]
}

export function isParallelBatchAllFolded(
  state: ParallelFoldState,
  batchId: string,
  steps: Pick<AssistantMessage, 'id' | 'batchId' | 'batchMode'>[]
): boolean {
  if (!steps.length) return !!state.foldedBatches[batchId]
  return steps.every((step) => isParallelStepFolded(state, step))
}

export function toggleParallelBatchFold(
  state: ParallelFoldState,
  batchId: string,
  steps: Pick<AssistantMessage, 'id' | 'batchId' | 'batchMode'>[]
): ParallelFoldState {
  const nextFolded = !isParallelBatchAllFolded(state, batchId, steps)
  const nextOverrides = { ...state.stepFoldOverrides }
  for (const step of steps) {
    delete nextOverrides[step.id]
  }
  return {
    foldedBatches: { ...state.foldedBatches, [batchId]: nextFolded },
    stepFoldOverrides: nextOverrides
  }
}

export function setParallelStepFolded(
  state: ParallelFoldState,
  stepId: string,
  folded: boolean
): ParallelFoldState {
  return {
    ...state,
    stepFoldOverrides: { ...state.stepFoldOverrides, [stepId]: folded }
  }
}

export const ParallelBatchStrip = memo(function ParallelBatchStrip({
  steps,
  folded,
  onToggleFold,
  onJumpToStep,
  threadId,
  scrollerRef
}: {
  steps: AssistantMessage[]
  folded: boolean
  onToggleFold: () => void
  onJumpToStep?: (stepId: string) => void
  threadId: string | null
  scrollerRef: React.RefObject<HTMLDivElement | null>
}) {
  const simple = useSettings().uiMode === 'simple'
  const anyStreaming = steps.some((s) => s.status === 'streaming')
  useTicker(anyStreaming)
  const total = steps.length
  const done = steps.filter((s) => s.status === 'done' || s.status === 'error' || s.status === 'stopped').length
  const running = steps.filter((s) => s.status === 'streaming').length
  const queued = steps.filter((s) => s.status === 'queued').length
  const interrupted = steps.filter((s) => s.status === 'interrupted').length
  const mergeReport = steps.find((s) => s.batchMerge)?.batchMerge ?? null
  const jumpToStep = (stepId: string) => {
    if (onJumpToStep) {
      onJumpToStep(stepId)
      return
    }
    const el = scrollerRef.current
    if (!el) return
    const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(stepId)}"]`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  return (
    <div
      data-parallel-batch-strip
      className="mb-3 rounded-xl border border-editor-hairline bg-surface-2 px-3.5 py-2.5 text-[12px] text-ink"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-ink">{t('wb.parallelBatchTitle')}</span>
        <span className="text-ink-2 tabular-nums">{t('wb.parallelProgress', { done, total })}</span>
        {running > 0 && (
          <span className="inline-flex items-center gap-1 rounded-md bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent tabular-nums">
            <Spinner size={10} />
            {t('wb.parallelRunningCount', { n: running })}
          </span>
        )}
        {queued > 0 && (
          <span className="rounded-md bg-black/[0.045] px-2 py-0.5 text-[11px] text-ink-3 tabular-nums dark:bg-white/[0.06]">
            {t('wb.parallelQueuedCount', { n: queued })}
          </span>
        )}
        {interrupted > 0 && (
          <span className="inline-flex items-center gap-1 rounded-md bg-warn-soft px-2 py-0.5 text-[11px] font-medium text-warn tabular-nums">
            <IconAlert size={10} />
            {t('wb.parallelInterruptedCount', { n: interrupted })}
          </span>
        )}
        {mergeReport && mergeReport.appliedFiles.length > 0 && (
          <span className="inline-flex items-center gap-1 rounded-md bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok tabular-nums">
            <IconCheck size={11} />
            {t('wb.parallelMergedFiles', { n: mergeReport.appliedFiles.length })}
          </span>
        )}
        <button
          type="button"
          onClick={onToggleFold}
          className="ml-auto rounded-md px-2 py-0.5 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]"
        >
          {t(folded ? 'wb.parallelExpandAll' : 'wb.parallelFoldAll')}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {steps.map((step) => {
          const tone = ENGINE_TONE[step.agent.kind]
          const stepStreaming = step.status === 'streaming'
          const stepQueued = step.status === 'queued'
          const canStop = (stepStreaming || stepQueued) && !!threadId
          const displayName = simple ? t(getSimpleEngineNameKey(step.agent.kind)) : step.agent.name
          const durText = step.startedAt ? fmtDur((step.endedAt ?? Date.now()) - step.startedAt) : ''
          return (
            <div
              key={step.id}
              className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-editor-hairline bg-elevated px-2 py-1 text-[11.5px]"
            >
              <button
                type="button"
                onClick={() => jumpToStep(step.id)}
                title={t('wb.parallelJumpStep', { name: displayName })}
                className="inline-flex min-w-0 items-center gap-1.5 text-left hover:opacity-85"
              >
                <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone.text} bg-current`} />
                <span className="max-w-[130px] truncate font-medium text-ink">{displayName}</span>
                {step.access && (
                  <span className="rounded bg-black/[0.045] px-1.5 py-px text-[10.5px] text-ink-2 dark:bg-white/[0.07]">
                    {t(step.access === 'read' ? 'wb.parallelAccessRead' : 'wb.parallelAccessWrite')}
                  </span>
                )}
                {stepStreaming ? (
                  <span className="inline-flex items-center gap-1 text-accent tabular-nums">
                    <Spinner size={10} />
                    {durText}
                  </span>
                ) : stepQueued ? (
                  <span className="text-ink-3">{t('wb.queued')}</span>
                ) : step.status === 'error' ? (
                  <span className="text-danger tabular-nums">{durText || t('proc.error')}</span>
                ) : step.status === 'interrupted' ? (
                  <span className="inline-flex items-center gap-1 text-warn tabular-nums">
                    <IconAlert size={10} />
                    {t('wb.interrupted')}{durText ? ` · ${durText}` : ''}
                  </span>
                ) : step.status === 'stopped' ? (
                  <span className="text-ink-3 tabular-nums">{t('wb.stopped')}{durText}</span>
                ) : (
                  <span className="inline-flex items-center gap-0.5 text-ok tabular-nums">
                    <IconCheck size={11} />
                    {durText}
                  </span>
                )}
              </button>
              {canStop && (
                <button
                  type="button"
                  onClick={() => stopStep(threadId!, step.id)}
                  title={t('wb.parallelStopStep')}
                  aria-label={t('wb.parallelStopStep')}
                  className="ml-0.5 flex size-4 shrink-0 items-center justify-center rounded text-ink-3 transition-colors hover:bg-danger-soft hover:text-danger"
                >
                  <IconStop size={10} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      {mergeReport && mergeReport.conflicts.length > 0 && (
        <div className="mt-2.5 rounded-lg border border-editor-hairline bg-warn-soft px-3 py-2 text-[12px] text-warn">
          <div className="flex items-center gap-1.5 font-medium">
            <IconAlert size={14} className="shrink-0" />
            <span>{t('wb.parallelConflictBanner', { n: mergeReport.conflicts.length })}</span>
          </div>
          <ul className="mt-1.5 space-y-1 text-[11.5px] text-ink">
            {mergeReport.conflicts.map((conflict) => (
              <li key={conflict.path} className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-medium">{conflict.path}</span>
                <span className="rounded bg-black/[0.06] px-1.5 py-px text-[10.5px] text-ink-2 dark:bg-white/[0.08]">
                  {t(conflict.reason === 'external' ? 'wb.parallelConflictReasonExternal' : 'wb.parallelConflictReasonOverlap')}
                </span>
                {conflict.savedCopies.map((copy) => (
                  <button
                    key={`${conflict.path}-${copy.stepId}`}
                    type="button"
                    onClick={() => void window.agentswitch.sys.showInFolder(copy.copyPath ?? copy.diffPath)}
                    title={copy.copyPath ?? copy.diffPath}
                    className="inline-flex items-center gap-1 rounded bg-surface px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-surface-2"
                  >
                    <IconFolder size={11} />
                    <span>{copy.accountName}</span>
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
})

export function SpeakerLine({
  msg,
  threadId,
  stepFolded = false,
  onToggleStepFold
}: {
  msg: AssistantMessage
  threadId?: string | null
  stepFolded?: boolean
  onToggleStepFold?: () => void
}) {
  const streaming = msg.status === 'streaming'
  const queued = msg.status === 'queued'
  const simple = useSettings().uiMode === 'simple'
  const tone = ENGINE_TONE[msg.agent.kind]
  const model = msg.actualModel || msg.agent.model
  const canStopStep = (streaming || queued) && !!msg.dispatchedBy && !!threadId
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span title={[msg.agent.name, model].filter(Boolean).join(' · ')}
        className={`inline-flex min-w-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-[12px] font-medium ${tone.soft} ${tone.text}`}>
        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
        <span className="truncate">{simple ? t(getSimpleEngineNameKey(msg.agent.kind)) : msg.agent.name}</span>
      </span>
      {simple && msg.autoRouted && model && (
        <span className="min-w-0 truncate text-[11.5px] text-ink-3">{modelLabel(model, msg.agent.profileId)}</span>
      )}
      {!simple && <span className="min-w-0 break-all text-[12px] text-ink-3 tabular-nums">{model || t('wb.defaultModel')}</span>}
      {!simple && msg.autoRouted && (
        <span
          className="rounded-md border border-editor-hairline bg-surface-2 px-1.5 py-px text-[10.5px] font-medium text-ink-2"
          title={t('model.autoTooltip', {
            tier: t(`model.autoTier.${msg.autoRouted.tier}`),
            reason: t(`model.autoReason.${msg.autoRouted.reason}`)
          })}
        >
          {t('model.auto')}
        </span>
      )}
      {msg.dispatchedBy && <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[11px] text-ink-2">{t('wb.dispatchedBy', { name: msg.dispatchedBy.name })}</span>}
      {msg.access && (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[11px] text-ink-2 dark:bg-white/[0.07]">
          {t(msg.access === 'read' ? 'wb.parallelAccessRead' : 'wb.parallelAccessWrite')}
        </span>
      )}
      {!simple && msg.worktreeIsolated && (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[11px] text-ink-2 dark:bg-white/[0.07]">
          {t('wb.parallelWorktree')}
        </span>
      )}
      {msg.retry > 0 && !msg.review && <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[11px] text-warn">{t('wb.retryN', { n: msg.retry })}</span>}
      {msg.verdict && (
        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${msg.verdict.status === 'PASS' ? 'bg-ok-soft text-ok' : 'bg-warn-soft text-warn'}`}
          title={msg.verdict.reason}
        >
          {msg.verdict.status === 'PASS' ? t('wb.pass') : t('wb.reject')}
        </span>
      )}
      {streaming ? (
        <span className="flex items-center gap-1.5 text-[12px] text-accent tabular-nums">
          <Spinner size={11} /> {t('wb.replying', { dur: msg.startedAt ? fmtDur(Date.now() - msg.startedAt) : '' })}
          {msg.permissions?.some(isPendingPermission) && <span className="rounded-full bg-warn-soft px-2 py-0.5 font-medium text-warn">{t('permission.waiting')}</span>}
        </span>
      ) : msg.status === 'queued' ? (
        <span className="text-[12px] text-ink-3">{t('wb.queued')}</span>
      ) : msg.status === 'error' ? (
        <span className="text-[12px] text-ink-3 tabular-nums" title={msg.startedAt ? t('wb.started', { time: fullTime(msg.startedAt) }) + (msg.endedAt ? '\n' + t('wb.ended', { time: fullTime(msg.endedAt) }) : '') : undefined}>
          {msg.startedAt ? `${msgTime(msg.startedAt)} · ` : ''}
          <span className="font-medium text-danger">{t('proc.error')}</span>
          {msg.startedAt ? ` · ${fmtDur((msg.endedAt ?? Date.now()) - msg.startedAt)}` : ''}
        </span>
      ) : msg.status === 'interrupted' ? (
        msg.startedAt ? (
          <span className="text-[12px] text-ink-3 tabular-nums" title={t('wb.started', { time: fullTime(msg.startedAt) }) + (msg.endedAt ? '\n' + t('wb.ended', { time: fullTime(msg.endedAt) }) : '')}>
            {msgTime(msg.startedAt)} ·{' '}
            <span className="font-medium text-warn">{t('wb.interrupted')}</span>
            {' · '}{fmtDur((msg.endedAt ?? Date.now()) - msg.startedAt)}
          </span>
        ) : (
          <span className="text-[12px] font-medium text-warn">{t('wb.interrupted')}</span>
        )
      ) : (
        msg.startedAt && (
          <span className="text-[12px] text-ink-3 tabular-nums" title={t('wb.started', { time: fullTime(msg.startedAt) }) + (msg.endedAt ? '\n' + t('wb.ended', { time: fullTime(msg.endedAt) }) : '')}>
            {msgTime(msg.startedAt)} ·{' '}
            {msg.status === 'stopped' ? t('wb.stopped') : ''}
            {fmtDur((msg.endedAt ?? Date.now()) - msg.startedAt)}
          </span>
        )
      )}
      {canStopStep && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            stopStep(threadId!, msg.id)
          }}
          title={t('wb.parallelStopStep')}
          aria-label={t('wb.parallelStopStep')}
          className="inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11px] text-ink-3 transition-colors hover:bg-danger-soft hover:text-danger"
        >
          <IconStop size={10} />
          <span>{t('common.stop')}</span>
        </button>
      )}
      {onToggleStepFold && (
        <button
          type="button"
          data-step-fold-toggle
          aria-expanded={!stepFolded}
          onClick={(e) => {
            e.stopPropagation()
            onToggleStepFold()
          }}
          className="ml-auto inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]"
        >
          <IconChevronDown size={11} className={`transition-transform ${stepFolded ? '-rotate-90' : ''}`} />
          <span>{t(stepFolded ? 'wb.expandAll' : 'wb.collapse')}</span>
        </button>
      )}
    </div>
  )
}

/** Finished replies taller than this fold to REPLY_FOLD_PX (never while streaming). */
const REPLY_FOLD_AT = 360
const REPLY_FOLD_PX = 300

function AssistantUsageLine({ msg }: { msg: AssistantMessage }) {
  const usageSnap = useUsage()
  return (
    <UsageLine
      usage={msg.usage}
      reasonix={getProviderCapabilities(msg.agent.kind).showsFineGrainedCost}
      costUsd={estimateMessageCost(msg.usage, msg.actualModel || msg.agent.model, usageSnap)}      ms={msg.startedAt && msg.endedAt ? msg.endedAt - msg.startedAt : null}
    />
  )
}

export const AssistantBlock = memo(function AssistantBlock({
  msg,
  fileExists,
  latest = false,
  batchFolded = false,
  stepFolded,
  onToggleStepFold,
  onQuote,
  flagshipModel,
  onRetryWithFlagship,
  checkpoint,
  threadId,
  threadBusy = false,
  onCheckpointChange
}: {
  msg: AssistantMessage
  fileExists: PathExistence
  latest?: boolean
  batchFolded?: boolean
  stepFolded?: boolean
  onToggleStepFold?: () => void
  onQuote?: (msg: AssistantMessage) => void
  flagshipModel?: string | null
  onRetryWithFlagship?: (msg: AssistantMessage) => void
  checkpoint?: CheckpointStatus
  threadId?: string | null
  threadBusy?: boolean
  onCheckpointChange?: () => void
}) {
  const { uiMode } = useSettings()
  const plainLanguage = uiMode === 'simple'
  const base = useContext(MarkdownBase)
  const { projectDir, sourceProjectDir } = base
  const outputFiles = useMemo(() => outputRefsForMessage(msg, projectDir ?? null, sourceProjectDir),
    [msg.outputs, msg.outputFiles, projectDir, sourceProjectDir])
  const preview = useMemo(() => ({ ...base, outputFiles }), [base, outputFiles])
  const streaming = msg.status === 'streaming'
  useTicker(streaming)
  const rootRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  const [detailsSeq, setDetailsSeq] = useState(0)
  const detailsRef = useRef<HTMLDivElement>(null)
  const showDetails = () => {
    setDetailsSeq((n) => n + 1)
    scrollListTo(detailsRef.current)
  }
  const isStepFolded = stepFolded ?? batchFolded
  const busy = msg.content || msg.activity.length > 0 || msg.thinking || msg.phase
  const awaitingPermission = msg.permissions?.some(isPendingPermission)
  const inlinePermissions = msg.permissions?.filter((p) => p.activityId && msg.activity.some((a) => a.id === p.activityId))
  const standalonePermissions = msg.permissions?.filter((p) => !inlinePermissions?.includes(p))
  const copy = async () => {
    await window.agentswitch.sys.copy(stripMarks(msg.content))
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  if (isStepFolded) {
    return (
      <div
        ref={rootRef}
        data-step-folded="true"
        onClick={onToggleStepFold}
        className={`flex min-w-0 items-center gap-2.5 rounded-xl border border-editor-hairline bg-surface-2 px-3 py-2 ${onToggleStepFold ? 'cursor-pointer transition-colors hover:bg-surface' : ''}`}
      >
        <RefAvatar r={msg.agent} size={24} />
        <div className="min-w-0 flex-1">
          <SpeakerLine
            msg={msg}
            threadId={threadId}
            stepFolded
            onToggleStepFold={onToggleStepFold}
          />
        </div>
      </div>
    )
  }

  if (msg.status === 'queued' || ((msg.status === 'stopped' || msg.status === 'interrupted') && !msg.startedAt))
    return (
      <div data-step-folded="false" className="flex items-center gap-2.5 opacity-55">
        <RefAvatar r={msg.agent} size={28} />
        <SpeakerLine msg={msg} threadId={threadId} stepFolded={false} onToggleStepFold={onToggleStepFold} />
      </div>
    )

  const body = (
    <div ref={rootRef} data-step-folded="false" className="flex min-w-0 gap-3 pr-1 @min-[640px]/chat-pane:pr-5 @min-[1040px]/chat-pane:pr-10">
      <div className="pt-0.5">
        <RefAvatar r={msg.agent} size={28} />
      </div>
      <div className="min-w-0 flex-1">
        <SpeakerLine
          msg={msg}
          threadId={threadId}
          stepFolded={false}
          onToggleStepFold={onToggleStepFold}
        />
        <div className="mt-2">
          {msg.thinking && <ThinkingCard t={msg.thinking} live={streaming} />}
          <div ref={detailsRef}>
            {(msg.activity.length > 0 || (msg.others?.length ?? 0) > 0) && (
              <ActivityBar threadId={threadId} messageId={msg.id} uiMode={uiMode} items={msg.activity} others={msg.others ?? []} permissions={inlinePermissions} live={streaming && (!plainLanguage ? !msg.content : msg.activity.some((activity) => activity.status === 'running'))} openSeq={detailsSeq} />
            )}
          </div>
          {standalonePermissions?.map((permission) => <PermissionCard key={permission.requestId} permission={permission} uiMode={uiMode} />)}
          {msg.content ? (
            <CollapsibleBody threshold={REPLY_FOLD_AT} collapsedHeight={REPLY_FOLD_PX} defaultOpen={latest || streaming} disabled={streaming} anchor={rootRef}>
              <Markdown text={msg.content} />
            </CollapsibleBody>
          ) : streaming ? (
            msg.activity.length === 0 && !standalonePermissions?.length && !(msg.thinking && !msg.thinking.endedAt) && (
              <div className="flex h-6 items-center gap-1">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-3 motion-reduce:animate-none" style={{ animationDelay: `${i * 160}ms` }} />
                ))}
              </div>
            )
          ) : (
            !msg.error && !outputFiles.length && !msg.notices?.length && (
              <div className="text-[14px] text-ink-3">
                {msg.status === 'interrupted' ? t('wb.interruptedEmpty') : t('wb.noText')}
              </div>
            )
          )}
          {streaming && busy && !awaitingPermission && (!plainLanguage || !msg.activity.length) && (
            <LiveProgress
              activity={msg.activity}
              phase={msg.phase}
              thinking={!!msg.thinking && !msg.thinking.endedAt}
              tail={msg.tail}
              startedAt={msg.startedAt}
              onDetails={msg.activity.length > 0 ? showDetails : undefined}
            />
          )}
          <Outputs msg={msg} fileExists={fileExists} />
          {(msg.notices ?? []).map((n, i) => (
            <div key={i} className="mt-2 flex items-start gap-2 rounded-xl bg-warn-soft px-3 py-2 text-[12px] leading-relaxed text-warn">
              <IconAlert size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0">{n}</span>
            </div>
          ))}
          {msg.error && (
            <div className="mt-2 flex items-start gap-2 rounded-xl bg-danger-soft px-3 py-2 text-[13px] leading-relaxed text-danger">
              <IconAlert size={15} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words whitespace-pre-wrap select-text">{msg.error}</span>
            </div>
          )}
        </div>
        {!streaming && (msg.content || msg.usage || msg.verification) && (
          <div className="mt-1 -ml-2 flex flex-wrap items-center gap-2 opacity-100">
            {msg.content && (
              <button data-copied={copied} onClick={() => void copy()} className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]">
                {copied ? <IconCheck size={14} className="text-ok" /> : <IconCopy size={14} />}
                {copied ? t('common.copied') : t('common.copy')}
              </button>
            )}
            {onQuote && msg.content && (
              <button onClick={() => onQuote(msg)} className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]">
                <IconQuote size={14} />
                {t('quote.action')}
              </button>
            )}
            {latest && !threadBusy && onRetryWithFlagship && flagshipModel && msg.autoRouted && (msg.autoRouted.tier === 'fast' || msg.autoRouted.tier === 'balanced') && flagshipModel !== (msg.actualModel || msg.agent.model) && (
              <button
                onClick={() => onRetryWithFlagship(msg)}
                title={t('wb.retryWithFlagshipHint', { model: modelLabel(flagshipModel, msg.agent.profileId) })}
                className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-ink-3 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07]"
              >
                <IconSparkle size={13} />
                {t('wb.retryWithFlagship')}
              </button>
            )}
            <AssistantUsageLine msg={msg} />
            {msg.verification && <SentinelVerification value={msg.verification} simple={plainLanguage} />}
          </div>
        )}
        {checkpoint && threadId && onCheckpointChange && (
          <CheckpointUndo threadId={threadId} turnId={msg.turnId} status={checkpoint} busy={threadBusy} onChange={onCheckpointChange} />
        )}
      </div>
    </div>
  )
  return <MarkdownBase.Provider value={preview}>{body}</MarkdownBase.Provider>
})

const isOutputImage = (file: OutputFileRef): boolean => isPreviewableImagePath(file.path) || isPreviewableImagePath(file.name)
const isOutputVideo = (file: OutputFileRef): boolean => isVideoPath(file.path) || isVideoPath(file.name)

/** Files the step produced that are not already rendered inline. */
function Outputs({ msg, fileExists }: { msg: AssistantMessage; fileExists: PathExistence }) {
  const { baseDir, home, projectDir = baseDir, sourceProjectDir, outputFiles = [], onRebindProject, onOpenEditorFile, revision } = useContext(MarkdownBase)
  const previewOutput = useSettings().uiMode === 'simple' ? onOpenEditorFile : undefined
  if (!outputFiles.length) return null
  const inline = new Set(extractMarkdownImageTargets(msg.content).map((src) =>
    findMatchingOutputFile(src, baseDir, home, outputFiles, sourceProjectDir)))
  const images = outputFiles.filter((file) => !file.inlineOnly && isOutputImage(file) && !inline.has(file))
  const videos = outputFiles.filter((file) => !file.inlineOnly && isOutputVideo(file))
  const rawFiles = outputFiles.filter((file) => !file.inlineOnly && !isOutputImage(file) && !isOutputVideo(file))
  const pills = prepareOutputFilePills(rawFiles, projectDir)
  if (!images.length && !videos.length && !pills.length) return null
  return (
    <div className="mt-3.5">
      {images.length > 0 && (
        <div className="md">
          {images.map((file) => (
            <OutputImage key={file.path} file={file} projectDir={projectDir} onRebindProject={onRebindProject} revision={revision} />
          ))}
        </div>
      )}
      {videos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {videos.map((file) => (
            <OutputVideo key={file.path} file={file} projectDir={projectDir} />
          ))}
        </div>
      )}
      {pills.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {pills.slice(0, 12).map((pill) => {
            const { file } = pill
            const paths = resolveOutputFileCandidates(file, projectDir)
            if (paths.every((path) => fileExists[path] === false)) {
              return <MissingFile key={pill.key} name={pill.label} relativePath={file.relativePath} path={file.path || file.sourcePath}
                skippedReason={file.skippedReason} onRebindProject={file.source === 'workspace-file' ? onRebindProject : undefined} />
            }
            const existing = paths.find((path) => fileExists[path] === true)
            return (
              <button
                key={pill.key}
                type="button"
                disabled={!existing}
                onClick={() => {
                  if (!existing) return
                  if (previewOutput) previewOutput(existing)
                  else void window.agentswitch.sys.showInFolder(existing)
                }}
                className="flex h-7 max-w-[280px] items-center gap-1.5 rounded-lg bg-black/[0.04] px-2.5 text-[12px] text-ink-2 enabled:hover:bg-black/[0.07] enabled:hover:text-ink"
                title={previewOutput ? pill.label : existing ? pill.tooltipPath + '\n' + t('common.showInFinder') : pill.tooltipPath}
              >
                <IconFile size={13} className="shrink-0" />
                <span className="truncate">{pill.label}</span>
              </button>
            )
          })}
          {pills.length > 12 && <span className="px-1 text-[12px] leading-7 text-ink-3 tabular-nums">{t('wb.moreFiles', { n: pills.length })}</span>}
        </div>
      )}
    </div>
  )
}

// ---- composer --------------------------------------------------------------------------------

function AccountRow({ p, active, selected, trailing, onClick }: { p: ProfileState; active?: boolean; selected?: boolean; trailing?: ReactNode; onClick: () => void }) {
  return (
    <div
      role={trailing ? undefined : 'button'}
      tabIndex={trailing ? undefined : 0}
      onKeyDown={(event) => {
        if (!trailing && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onClick() }
      }}
      onMouseDown={(e) => e.preventDefault() /* keep textarea focus */}
      onClick={onClick}
      className={`flex h-10 w-full cursor-default items-center gap-2.5 rounded-[10px] px-2.5 transition-colors ${active ? 'bg-accent/10' : 'hover:bg-black/[0.04]'}`}
    >
      <ProfileAvatar profile={p} size={24} />
      <span className={`min-w-0 flex-1 truncate text-[14px] ${isSignedIn(p) ? 'text-ink' : 'text-ink-3'}`}>
        {p.name}
      </span>
      {trailing}
      {!isReady(p) && <span className={`shrink-0 whitespace-nowrap text-[11px] ${p.status === 'rate_limited' ? 'text-danger' : 'text-ink-3'}`}>{accountBadge(p).label}</span>}
      {isSignedIn(p) && selected && <IconCheck size={15} className="shrink-0 text-accent" />}
    </div>
  )
}

function DriverPicker({ driver, onPick }: { driver: ProfileState | null; onPick: (id: ProfileId) => void }) {
  const { navigate } = useAppActions()
  const accounts = useSortedAccounts()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <div className="relative min-w-0 shrink">
      <button ref={trigger}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md pr-1.5 pl-1 text-[12.5px] font-medium whitespace-nowrap transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] ${open ? 'bg-black/[0.05] text-ink dark:bg-white/[0.07]' : 'text-ink-2'}`}
        title={driver ? [driver.name, t('wb.driverHint')].filter(Boolean).join(' · ') : t('wb.driverHint')}
        aria-expanded={open}
      >
        <span className="shrink-0">
          {driver ? <ProfileAvatar profile={driver} size={18} /> : <span className="block h-[18px] w-[18px] rounded-[5px] border border-dashed border-black/20 dark:border-white/25" />}
        </span>
        <span className="min-w-0 max-w-[78px] truncate @min-[560px]/chat-pane:max-w-[120px] @min-[720px]/chat-pane:max-w-[150px]">{driver ? driver.name : t('wb.pickModel')}</span>
        <IconChevronDown size={12} className="shrink-0 text-ink-3" />
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="top-start"
          className="as-account-picker">
          <div className="px-2.5 pt-1 pb-1.5 text-[12px] text-ink-3">{t('wb.driverAccount')}</div>
          {accounts.map((p) => (
            <AccountRow
              key={p.id}
              p={p}
              selected={p.id === driver?.id}
              active={p.id === driver?.id}
              onClick={() => {
                onPick(p.id)
                setOpen(false)
              }}
            />
          ))}
          <div role="separator" className={menuSepCls} />
          <button className={menuItemCls()} onClick={() => { setOpen(false); navigate('engines') }}>
            <IconPlus size={15} /> {t('wb.manageAccounts')}
          </button>
        </AnchoredPopover>
      )}
    </div>
  )
}

/** Two-line model row: full display name, raw id underneath in faint mono. */
function ModelRow({ m, active, hot, onClick, onHover }: { m: { id: string; label: string }; active: boolean; hot?: boolean; onClick: () => void; onHover?: () => void }) {
  return (
    <button
      onMouseEnter={onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={m.id}
      className={`flex w-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left transition-colors ${active || hot ? 'bg-accent/10' : 'hover:bg-black/[0.04]'}`}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] leading-5 break-words [overflow-wrap:anywhere] text-ink">{m.label}</span>
        {m.label !== m.id && <span className="block truncate font-mono text-[10.5px] leading-4 text-ink-3">{m.id}</span>}
      </span>
      {active && <IconCheck size={15} className="shrink-0 text-accent" />}
    </button>
  )
}

/** Sub-model capsule: 默认 / account's live model list (+ effort) / custom name. */
function ModelCapsule({ account, model, lockedModel, onPick }: { account: ProfileState; model: string | null; lockedModel?: string | null; onPick: (m: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState('')
  const [more, setMore] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const { list, loading, refresh } = useModels(account.id)
  const eff = effectiveModel(model, account)
  const defaultModel = account.defaultModel || list?.defaultModel
  const cur = resolveSpec(eff, account.id)
  const picked = resolveSpec(model, account.id).model
  const all = list?.models ?? []
  const canAuto = supportsAutoRouting(account.kind, all)
  const autoActive = isAutoModel(eff)
  const known = new Set(all.map((m) => m.id))
  const extra = [...new Set([account.defaultModel, model].map((m) => resolveSpec(m, account.id).model).filter((m): m is string => !!m && !isAutoModel(m) && !known.has(m)))].map((id) => ({
    id,
    label: id,
    group: 'main' as const
  }))
  const main = [...all.filter((m) => m.group === 'main'), ...extra]
  const rest = all.filter((m) => m.group === 'more')
  const pick = (m: string | null) => {
    onPick(m)
    setOpen(false)
    setCustom('')
  }
  const row = (m: ModelOption | { id: string; label: string }) => (
    // switching model keeps the chosen effort when the new model supports it
    <ModelRow key={m.id} m={m} active={picked === m.id} onClick={() => pick(withEffort('efforts' in m ? m : null, m.id, cur.effort))} />
  )
  const SOURCE = { catalog: t('wb.srcCatalog'), command: t('wb.srcCommand'), cache: t('wb.srcCache'), static: t('wb.srcStatic') }
  const triggerLabel = autoActive
    ? (lockedModel ? `${t('model.auto')} · ${modelLabel(lockedModel, account.id)}` : t('model.auto'))
    : model
      ? modelLabel(model, account.id)
      : defaultModel
        ? t('wb.defaultResolved', { model: modelLabel(defaultModel, account.id) })
        : t('common.default')
  return (
    <div className="relative min-w-0 shrink">
      <button ref={trigger} aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium whitespace-nowrap transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] ${open ? 'bg-black/[0.05] text-ink dark:bg-white/[0.07]' : 'text-ink-2'}`}
        title={autoActive && lockedModel ? t('model.autoLocked', { model: lockedModel }) : (model || defaultModel || t('wb.subModelHint'))}
      >
        <span className="min-w-0 max-w-[84px] truncate @min-[560px]/chat-pane:max-w-[160px] @min-[720px]/chat-pane:max-w-[260px]">{triggerLabel}</span>
        <IconChevronDown size={12} className="shrink-0 text-ink-3" />
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)} placement="top-start"
          className="as-account-picker">
          <div className="flex items-center gap-2 px-2.5 pt-1 pb-1.5 text-[12px] text-ink-3">
            <span className="min-w-0 flex-1 truncate">{t('wb.subModelOf', { name: account.name })}</span>
            <button onClick={refresh} disabled={loading} className="flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-black/[0.05] hover:text-ink disabled:opacity-60" title={t('wb.refetchModels')}>
              {loading ? <Spinner size={11} /> : <IconRefresh size={12} />} {t('common.refresh')}
            </button>
          </div>
          <EffortBar reasonix={getProviderCapabilities(account.kind).supportsDisabledEffort} opt={cur.opt} effort={cur.effort} onChange={(e) => cur.model && onPick(withEffort(cur.opt, cur.model, e))} />
          <div className="max-h-[min(330px,46dvh)] overflow-y-auto">
            {canAuto && (
              <button onClick={() => pick(AUTO_MODEL_ID)} className={`flex w-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left transition-colors ${isAutoModel(model) ? 'bg-accent/10' : 'hover:bg-black/[0.04]'}`}>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] leading-5 text-ink">{t('model.auto')}</span>
                  <span className="block truncate text-[10.5px] leading-4 text-ink-3" title={lockedModel ? t('model.autoLocked', { model: lockedModel }) : t('model.autoDesc')}>
                    {autoActive && lockedModel ? t('model.autoLocked', { model: modelLabel(lockedModel, account.id) }) : t('model.autoDesc')}
                  </span>
                </span>
                {isAutoModel(model) && <IconCheck size={15} className="text-accent" />}
              </button>
            )}
            <button onClick={() => pick(null)} className={`flex w-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left transition-colors ${!model ? 'bg-accent/10' : 'hover:bg-black/[0.04]'}`}>
              <span className="min-w-0 flex-1">
                <span className="block text-[14px] leading-5 text-ink">{t('common.default')}</span>
                <span className="block truncate text-[10.5px] leading-4 text-ink-3" title={defaultModel}>{account.defaultModel ? t('wb.accountDefault', { model: modelLabel(account.defaultModel, account.id) }) : defaultHint(account.kind, list?.defaultModel)}</span>
              </span>
              {!model && <IconCheck size={15} className="text-accent" />}
            </button>
            {main.map(row)}
            {rest.length > 0 && (
              <button onClick={() => setMore((x) => !x)} className="flex h-8 w-full items-center gap-1 rounded-[10px] px-2.5 text-[12px] text-ink-3 hover:bg-black/[0.04] hover:text-ink-2">
                {more ? t('common.collapse') : t('wb.moreModels', { n: rest.length })}
                <IconChevronDown size={12} className={more ? 'rotate-180' : ''} />
              </button>
            )}
            {more && rest.map(row)}
          </div>
          {list && (
            <div className="px-2.5 pt-1 text-[11px] text-ink-3" title={list.error}>
              {t('wb.source', { src: SOURCE[list.source] })}
              {list.error ? t('wb.refreshFailed') : ''}
            </div>
          )}
          <div role="separator" className={menuSepCls} />
          <div className="px-1 pb-0.5">
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && custom.trim()) {
                  e.preventDefault()
                  pick(custom.trim())
                }
              }}
              placeholder={t('wb.customModel')}
              className={inputCls + ' font-mono placeholder:font-sans'}
            />
          </div>
        </AnchoredPopover>
      )}
    </div>
  )
}

/** Polls whether the running turn takes extra input (Codex app-server / Claude stream-json). */
function useCanSteer(threadId: string, active: boolean): boolean {
  const [can, setCan] = useState(false)
  useEffect(() => {
    if (!active) { setCan(false); return }
    let live = true
    const check = () => void window.agentswitch.chat.canSteer(threadId).then((v) => { if (live) setCan(v) }, () => { if (live) setCan(false) })
    check()
    const timer = setInterval(check, 1500)
    return () => { live = false; clearInterval(timer) }
  }, [threadId, active])
  return can
}

function QueuedMessages({ thread, confirmBusy }: { thread: Thread; confirmBusy: () => Promise<boolean> }) {
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null)
  const [steering, setSteering] = useState<string | null>(null)
  const { toast } = useAppActions()
  const canSteer = useCanSteer(thread.id, !!thread.activeTurn && !thread.pause)
  const steer = async (id: string, text: string) => {
    setSteering(id)
    try {
      if (await window.agentswitch.chat.steer(thread.id, text)) removeQueuedMessage(thread.id, id)
      else toast({ kind: 'warn', title: t('wb.queueSteerFailed') })
    } catch {
      toast({ kind: 'warn', title: t('wb.queueSteerFailed') })
    } finally {
      setSteering(null)
    }
  }
  const action = 'rounded-md px-2 py-1 text-ink-2 hover:bg-fill hover:text-ink disabled:opacity-50'
  return (
    <section aria-label={t('wb.queueHeading')} className="mb-2 rounded-xl bg-surface px-3 py-2 text-[13px] text-ink ring-1 ring-[var(--ring)]">
      <div className="flex flex-wrap items-center gap-1">
        <span className="mr-auto flex items-center gap-2 px-1 font-medium">
          <IconClock size={14} /> {t('wb.queueHeading')}
        </span>
        {(thread.queueHold || !thread.activeTurn) && (
          <button
            className={action + ' font-medium text-accent'}
            disabled={!!thread.activeTurn || !!thread.pause}
            onClick={() => void continueQueuedMessages(thread.id, confirmBusy)}
          >
            {t('wb.queueContinue')}
          </button>
        )}
        <button className={action} onClick={() => {
          setEdit(null)
          clearQueuedMessages(thread.id)
        }}>{t('wb.queueClear')}</button>
      </div>
      {(thread.queueHold === 'external' || thread.pause) && (
        <p role="status" className="px-1 py-1 text-ink-2">{t(thread.pause ? 'wb.queueReview' : 'wb.queueExternal')}</p>
      )}
      <ul className="max-h-40 overflow-y-auto overscroll-contain">
        {thread.queuedMessages?.map((message) => {
          const summary = message.text || message.attachments.map((file) => file.name).join(t('common.listSep'))
          return (
            <li key={message.id} className="border-t border-[var(--ring)]">
              {edit?.id === message.id ? (
                <form className="flex items-start gap-1 py-1" onSubmit={(e) => {
                  e.preventDefault()
                  if (!edit.text.trim() && !message.attachments.length) return
                  editQueuedMessage(thread.id, message.id, edit.text)
                  setEdit(null)
                }}>
                  <textarea
                    autoFocus
                    aria-label={t('wb.queueEdit')}
                    value={edit.text}
                    rows={2}
                    className="min-w-0 flex-1 resize-y rounded-md bg-fill px-2 py-1 text-ink outline-accent"
                    onChange={(e) => setEdit({ ...edit, text: e.target.value })}
                    onKeyDown={(e) => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) setEdit(null) }}
                  />
                  <button className={action} type="submit" disabled={!edit.text.trim() && !message.attachments.length}>{t('common.save')}</button>
                  <button className={action} type="button" onClick={() => setEdit(null)}>{t('common.cancel')}</button>
                </form>
              ) : (
                <div className="flex min-w-0 items-center gap-1 py-0.5">
                  <span className="flex-1 truncate px-1" title={summary}>{summary}</span>
                  {message.planFirst && <span className="shrink-0 px-1 text-ink-2">{t('permission.planFirst')}</span>}
                  {canSteer && !message.planFirst && !message.attachments.length && message.text.trim() && (
                    <button className={action + ' text-accent'} title={t('wb.queueSteerHint')} disabled={steering !== null}
                      onClick={() => void steer(message.id, message.text)}>{t('wb.queueSteer')}</button>
                  )}
                  <button className={action} onClick={() => setEdit({ id: message.id, text: message.text })}>{t('wb.queueEdit')}</button>
                  <button className={action} onClick={() => removeQueuedMessage(thread.id, message.id)}>{t('common.remove')}</button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function TaskSummaryBar({ thread }: { thread: Thread | null }) {
  const threadId = thread?.id
  const summary = thread?.taskSummary
  const summaryText = typeof summary?.text === 'string' ? summary.text : ''
  const idleSince = thread?.updatedAt ?? 0
  const paused = !!thread?.pause
  const busy = isThreadBusy(thread) || (!!summaryText && !!thread?.messages.some(
    (m) => m.role === 'assistant' && (m.status === 'queued' || m.status === 'streaming')
  ))
  const previousThread = useRef(threadId)
  const [dismissed, setDismissed] = useState<Map<string, number>>(() => new Map())
  const [revealed, setRevealed] = useState<{ threadId: string; idleSince: number } | null>(null)
  const dismissedThreadId = threadId && summary && dismissed.get(threadId) === summary.updatedAt ? threadId : null

  useEffect(() => {
    const switchedThread = previousThread.current !== threadId
    previousThread.current = threadId
    if (!threadId || !summaryText || busy || paused || dismissedThreadId) return

    const reveal = (trigger: 'idle' | 'focus' | 'switch') => {
      if (shouldShowTaskSummaryBar({
        threadId, summary: summaryText, busy, paused, idleSince, now: Date.now(), dismissedThreadId,
        refocused: trigger === 'focus', switchedThread: trigger === 'switch'
      })) setRevealed({ threadId, idleSince })
    }
    const remaining = idleSince + TASK_SUMMARY_IDLE_MS - Date.now()
    if (switchedThread || remaining <= 0) {
      reveal(switchedThread ? 'switch' : 'idle')
      return
    }

    let blurred = !document.hasFocus()
    const onBlur = () => { blurred = true }
    const onFocus = () => {
      if (blurred) reveal('focus')
      blurred = false
    }
    const timer = window.setTimeout(() => reveal('idle'), remaining)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [threadId, summaryText, busy, paused, idleSince, dismissedThreadId])

  if (!threadId || !summary || !summaryText || busy || paused || dismissedThreadId || revealed?.threadId !== threadId || revealed.idleSince !== idleSince) return null
  return (
    <div className="mb-2 flex items-center gap-2.5 rounded-xl bg-surface px-4 py-2 text-[13px] text-ink shadow-[0_0_0_1px_var(--ring),0_8px_24px_rgba(0,0,0,0.08)]">
      <div className="min-w-0 flex-1" role="status">
        <span className="font-semibold">{t('wb.taskSummaryTitle')}</span>
        <span className="block wrap-break-word text-ink-2">{summaryText}</span>
      </div>
      <button
        type="button"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
        onClick={() => setDismissed((current) => new Map(current).set(threadId, summary.updatedAt))}
        title={t('wb.taskSummaryDismiss')}
        aria-label={t('wb.taskSummaryDismiss')}
      >
        <IconX size={14} />
      </button>
    </div>
  )
}

interface FileRefSeed {
  seq: number
  path: string
  realPath: string | null
  lineRange: FileLineRange | null
}

function Composer({
  driver,
  driverModel,
  lockedAutoModel,
  onDriver,
  participants,
  busy,
  threadId,
  projectDir,
  previewRevision,
  onRebindProject,
  onOpenEditorFile,
  onHeight,
  onSend,
  onStop,
  canCompact,
  compacting,
  contextTokens,
  contextWindow,
  onCompact,
  doctor,
  doctorBusy,
  onDoctorAction,
  notice,
  queue,
  suggestion,
  history,
  seed,
  fileRefSeed,
  quoteSeed,
  gitMenuAvailable,
  footer
}: {
  driver: ProfileState | null
  driverModel: string | null
  lockedAutoModel?: string | null
  onDriver: (id: ProfileId, model: string | null) => void
  participants: ProfileId[]
  busy: boolean
  threadId: string | null
  /** Project folder: decides which project-level skills / MCP servers apply. */
  projectDir: string | null
  previewRevision: number
  onRebindProject?: () => void
  onOpenEditorFile?: (path: string) => void
  onHeight: (h: number) => void
  /** Resolves false when the user declined to send (the draft comes back). */
  onSend: (text: string, attachments: Attachment[], quote: MessageQuote | null, planFirst?: boolean) => Promise<boolean> | void
  onStop: () => void
  canCompact: boolean
  compacting: boolean
  contextTokens: number
  contextWindow: number
  onCompact: () => Promise<void> | void
  doctor: ReturnType<typeof useContextDiagnosis> | null
  doctorBusy: boolean
  onDoctorAction: (action: DoctorAction) => Promise<void>
  notice?: ReactNode
  queue?: ReactNode
  /** Next input the model suggested (ghost text; Tab takes it). */
  suggestion?: string | null
  /** Text-only sent history (oldest -> newest) for ↑/↓ recall. */
  history: string[]
  /** Populates composer after a P1-1 rewind / re-edit. */
  seed?: { seq: number; text: string; atts: Attachment[]; quote: MessageQuote | null; append?: boolean } | null
  fileRefSeed?: FileRefSeed | null
  /** Attaches a quoted message snippet to the composer. */
  quoteSeed?: { seq: number; quote: MessageQuote } | null
  gitMenuAvailable: boolean
  /** Context line under the input card (project folder). */
  footer?: (gitMenu: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode
}) {
  const { byId } = useAppData()
  const { toast, navigate, openSettings } = useAppActions()
  const settings = useSettings()
  const { sendKey, uiMode } = settings
  const { composerAdvanced: developer, quickSkillsSimple } = getUiModeVisibility(uiMode, settings)
  useModelsVersion()
  const accounts = useSortedAccounts()
  const draftKey = threadId ?? NEW_DRAFT
  const planKey = driver?.kind === 'claude' && driver.claudeTransport === 'stream' ? `${draftKey}:${driver.id}` : null
  const [planFor, setPlanFor] = useState<string | null>(null)
  const planFirst = planKey !== null && planFor === planKey
  const [text, setText] = useState(() => composerDraft(draftKey)?.text ?? '')
  const [atts, setAtts] = useState<Attachment[]>(() => composerDraft(draftKey)?.atts ?? [])
  const [viewingId, setViewing] = useState<string | null>(null)
  const viewing = atts.find((a) => a.id === viewingId)
  const [quote, setQuote] = useState<MessageQuote | null>(() => composerDraft(draftKey)?.quote ?? null)
  const [expanded, changeExpansion] = useReducer(nextComposerExpanded, false)
  const [compactMetrics, setCompactMetrics] = useState({ scrollHeight: 46, padding: 24, lineHeight: 22 })
  const [drag, setDrag] = useState(false)
  /** @ menu: `sub` = index of the account whose sub-model list is open. */
  const [mention, setMention] = useState<{ start: number; query: string; index: number; sub: number | null; subIndex: number } | null>(null)
  const [{ slash, gitOpen, addMenuOpen }, dispatchPopover] = useReducer(updateComposerPopovers, closedComposerPopovers)
  const setSlash = useCallback((next: SetStateAction<typeof slash>) => dispatchPopover({ kind: 'slash', next }), [])
  const setAddMenuOpen = (open: boolean) => dispatchPopover({ kind: 'add', open })
  const [file, setFile] = useState<{ trigger: FileTrigger; index: number } | null>(null)
  const setGitOpen = (open: boolean) => {
    dispatchPopover({ kind: 'git', open })
    if (open) {
      setMention(null)
      setFile(null)
    }
  }
  useLayoutEffect(() => {
    dispatchPopover({ kind: 'git', open: false })
  }, [projectDir, gitMenuAvailable])
  const fileMenuId = useId()
  const [capabilityReferences, setCapabilityReferences] = useState<ReadonlyMap<string, QuickCapabilityItem['type']>>(() => new Map())
  // Skills, agents and MCP come from the global capability library: the same set for every
  // CLI and account (see src/main/capabilities). Nothing here depends on the active driver.
  const capabilities = useCapabilities(projectDir, true)
  const pendingCapabilityAuthCount = countEnabledNeedsAuth(capabilities.data)
  const overviewData = useMemo(() => catalogToOverview(capabilities.data), [capabilities.data])
  const overview = { data: overviewData, loading: capabilities.loading }
  const [advancedSkills, setAdvancedSkills] = useState(false)
  const toggleAdvancedSkills = () => {
    setAdvancedSkills(!advancedSkills)
    setSlash((current) => current && { ...current, index: 0, activePinKey: undefined })
  }
  useEffect(() => {
    if (!slash) setAdvancedSkills(false)
  }, [slash])
  const compactDesc = t(developer ? 'wb.compactSlashDesc' : 'mode.compact')
  const builtinSlash = useMemo(() => [makeCompactSlashItem(compactDesc)], [compactDesc])
  const pins = useMemo(() => catalogPins(capabilities.data), [capabilities.data])
  const recentIds = useGlobalRecent()
  const setGlobalPin = (pinKey: string, pinned: boolean) => {
    const id = pinKeyToId(pinKey)
    if (id) void setCapabilityPinned(id, pinned).catch(() => toast({ kind: 'error', title: t('cap.saveFailed') }))
  }
  const { locale: skillLocale } = useI18n()
  const slashQuery = slash?.query
  const slashCategory = slash?.mode === 'picker' ? slash.category : undefined
  const slashMenu = useMemo(
    () => {
      // The `+ → Skills` picker builds its own view (ComposerSkillsPanel).
      if (slashQuery === undefined || slashCategory === 'skills') return null
      const view = buildCommandMenuView(overview.data, builtinSlash, {
        query: slashQuery, pinned: pins, recentIds, locale: skillLocale, category: slashCategory
      })
      if (!quickSkillsSimple) return view
      const basic = view.flat.filter(isEverydayCapability).sort((a, b) => Number(hasFriendlyDescription(b)) - Number(hasFriendlyDescription(a)))
      const advanced = view.flat.filter((entry) => !isEverydayCapability(entry))
      return { ...view, flat: advancedSkills ? [...basic, ...advanced] : basic, advancedCount: advanced.length }
    },
    [overviewData, builtinSlash, slashQuery, slashCategory, pins, recentIds, skillLocale, quickSkillsSimple, advancedSkills]
  )
  const slashIndex = Math.min(slash?.index ?? 0, Math.max(0, (slashMenu?.flat.length ?? 0) - 1))
  const entryAtIndex = slashMenu?.flat[slashIndex]
  const activeKey = slash?.activePinKey
  const movedIndex = activeKey && entryAtIndex && extensionPinKey(entryAtIndex) !== activeKey
    ? slashMenu?.flat.findIndex((entry) => extensionPinKey(entry) === activeKey) ?? -1 : -1
  const slashActive = movedIndex >= 0 ? movedIndex : slashIndex
  const highlightCapability = (index: number) => {
    const entry = slashMenu?.flat[index]
    if (!entry) return
    setSlash((current) => current && { ...current, index, activePinKey: extensionPinKey(entry) })
  }
  const fileOpen = !mention && !slash && !!file
  const fileSearch = useFileSearch(projectDir, fileOpen ? file.trigger : null, atts)
  const fileActive = Math.min(file?.index ?? 0, Math.max(0, fileSearch.items.length - 1))
  const ta = useRef<HTMLTextAreaElement>(null)
  const composerComposite = useRef<HTMLDivElement>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLDivElement>(null)
  const composingRef = useRef(false)
  const dismissed = useRef<{ value: string; caret: number } | null>(null)
  const pendingReferenceFocus = useRef<{ value: string; caret: number } | null>(null)
  const appliedFileRefSeq = useRef(0)
  /** Active ↑/↓ history cursor (`idx` into `history`, plus the unsent draft to restore on ↓). */
  const histRef = useRef<HistoryCursor | null>(null)
  // per-conversation drafts: park the leaving chat's input, bring back the target's
  const live = useRef({ key: draftKey, text, atts, quote })
  const priorProject = useRef({ key: draftKey, dir: projectDir })
  live.current.text = text
  live.current.atts = atts
  live.current.quote = quote
  useLayoutEffect(() => {
    const cur = live.current
    if (cur.key === draftKey) return
    saveComposerDraft(cur.key, cur.text, cur.atts, cur.quote)
    const d = composerDraft(draftKey)
    cur.key = draftKey
    histRef.current = null
    setText(d?.text ?? '')
    setAtts(d?.atts ?? [])
    setQuote(d?.quote ?? null)
    dispatchPopover({ kind: 'reset' })
    setMention(null)
    setFile(null)
    setViewing(null)
    dismissed.current = null
    pendingReferenceFocus.current = null
    changeExpansion('thread')
  }, [draftKey])
  useLayoutEffect(() => {
    const prior = priorProject.current
    priorProject.current = { key: draftKey, dir: projectDir }
    if (prior.key !== draftKey || prior.dir === projectDir) return
    setAtts((items) => items.map((a) => {
      if (!a.path) return a
      const relativePath = deriveRelativePath(a.path, projectDir) ?? undefined
      if (a.relativePath === relativePath) return a
      return { ...a, relativePath, source: relativePath ? 'workspace-file' : 'chat-attachment', refLabel: attachmentRefLabel(a) }
    }))
  }, [draftKey, projectDir])
  useEffect(() => () => saveComposerDraft(live.current.key, live.current.text, live.current.atts, live.current.quote), [])
  useEffect(() => {
    if (!seed) return
    histRef.current = null
    const nextText = seed.append ? fillStarterPrompt(live.current.text, seed.text) : seed.text
    setText(nextText)
    if (!seed.append) {
      setAtts(seed.atts)
      setQuote(seed.quote)
    }
    setMention(null)
    setSlash(null)
    setFile(null)
    setViewing(null)
    requestAnimationFrame(() => {
      const el = ta.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextText.length, nextText.length)
    })
  }, [seed])
  useEffect(() => {
    if (!quoteSeed) return
    setQuote(quoteSeed.quote)
    requestAnimationFrame(() => ta.current?.focus())
  }, [quoteSeed])
  const fileSpans = useMemo(() => scanFileReferences(text, atts), [text, atts])
  // Reference capsules drawn in a mirror under the transparent textarea.
  const mentionSpans = useMemo(() => [
    ...parseMentions(text, accounts, fileSpans),
    ...fileSpans.map(({ start, end }) => ({ index: start, length: end - start })),
    ...scanCapabilityReferences(text, capabilityReferences).filter(({ index, length }) =>
      !fileSpans.some(({ start, end }) => index < end && index + length > start))
  ].sort((a, b) => a.index - b.index), [text, accounts, fileSpans, capabilityReferences])
  const syncMirror = useCallback(() => {
    const el = ta.current
    const m = mirror.current
    if (!el || !m) return
    m.style.width = el.clientWidth + 'px'
    m.scrollTop = el.scrollTop
  }, [])
  const ghost = !!suggestion && !text && !atts.length && !mention && !slash && !file
  const compactHeight = Math.min(compactMetrics.scrollHeight, COMPOSER_MAX_HEIGHT)
  const showExpand = showComposerExpand({ ...compactMetrics, expanded, hasText: !!text, clientHeight: compactHeight })
  const editorPadding = ghost ? (showExpand ? 'pr-24' : 'pr-16') : showExpand ? 'pr-14' : 'pr-5'
  const editorText = `pt-4 pb-3 pl-5 text-[15px] leading-[22px] break-words whitespace-pre-wrap ${editorPadding}`
  useEffect(() => {
    if (!ghost) return
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return
      const active = document.activeElement as HTMLElement | null
      if (active?.closest('[data-editor-panel]')) return
      if (active === ta.current) return // handled by textarea onKeyDown
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable || active.closest('.xterm'))) return
      e.preventDefault()
      const v = suggestion!
      setText(v)
      requestAnimationFrame(() => {
        const el = ta.current
        if (!el) return
        el.focus()
        el.setSelectionRange(v.length, v.length)
      })
    }
    window.addEventListener('keydown', onWinKey)
    return () => window.removeEventListener('keydown', onWinKey)
  }, [ghost, suggestion])
  const fileInput = useRef<HTMLInputElement>(null)
  const wrap = useRef<HTMLDivElement>(null)

  const measureCompact = useCallback(() => {
    const el = ta.current
    if (!el || expanded) return
    const scroll = el.scrollTop
    // Read the natural height at the full text width before any scrollbar takes space.
    el.style.height = '0px'
    el.style.overflowY = 'hidden'
    const scrollHeight = el.scrollHeight
    const style = getComputedStyle(el)
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    const lineHeight = parseFloat(style.lineHeight)
    el.style.height = ''
    el.style.overflowY = ''
    el.scrollTop = scroll
    setCompactMetrics({ scrollHeight, padding, lineHeight })
    syncMirror()
  }, [expanded, syncMirror])

  useLayoutEffect(() => {
    measureCompact()
  }, [text, suggestion, editorPadding, measureCompact])

  useLayoutEffect(() => {
    const el = ta.current
    if (!el) return
    let width = el.offsetWidth
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth !== width) {
        width = el.offsetWidth
        measureCompact()
      }
      syncMirror()
    })
    ro.observe(el)
    syncMirror()
    return () => ro.disconnect()
  }, [measureCompact, syncMirror])

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    // Keep the latest message in view when the composer or an inline notice resizes.
    const report = () => onHeight(el.offsetHeight)
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [onHeight])

  useEffect(() => {
    ta.current?.focus()
  }, [threadId])

  // @ candidates: ready accounts; others first (participants before the rest), the current driver
  // last. Display name wins; the underlying CLI name ("Claude Code") is only a fallback when
  // nothing matches by name, so `@cod` → Codex only.
  const matches = useMemo(() => {
    if (!mention) return []
    const q = mention.query.toLowerCase()
    const score = (p: ProfileState) => {
      const name = p.name.toLowerCase()
      const kind = KIND_META[p.kind].name.toLowerCase()
      if (!q || name.startsWith(q)) return 0
      if (kind.startsWith(q)) return 1
      if (name.includes(q) || kind.includes(q)) return 2
      if (KIND_META[p.kind].cli.toLowerCase().includes(q)) return 9
      return -1
    }
    const scored = accounts
      .filter(isSignedIn)
      .map((p, i) => ({ p, s: score(p), i: i - (participants.includes(p.id) ? 1000 : 0) + (p.id === driver?.id ? 100000 : 0) }))
      .filter((x) => x.s >= 0)
    const byName = scored.filter((x) => x.s < 9)
    const isDriver = (x: { p: ProfileState }) => Number(x.p.id === driver?.id)
    return (byName.length ? byName : scored).sort((a, b) => isDriver(a) - isDriver(b) || a.s - b.s || a.i - b.i).map((x) => x.p)
  }, [mention, accounts, participants, driver])

  // preload model lists for the @ menu's sub-model column
  useEffect(() => {
    for (const p of accounts) if (isSignedIn(p) && !getModelList(p.id)) void loadModels(p.id)
  }, [accounts])
  const subOptions = (p: ProfileState): (string | null)[] => {
    const main = (getModelList(p.id)?.models ?? []).filter((m) => m.group === 'main').map((m) => m.id)
    const def = resolveSpec(p.defaultModel, p.id).model
    return [null, ...new Set([...(def ? [def] : []), ...main])].slice(0, 12)
  }
  // effort chosen in the @ sub-model column (applies to the inserted model if it supports it)
  const [subEffort, setSubEffort] = useState<string | null>(null)

  /**
   * Updates completion from the text before the caret. `@` (or full-width `＠`)
   * triggers anywhere except right after a letter or digit (e-mail addresses): line start, after a
   * space and right after Chinese text (`让@`). Same `@` and query -> the menu keeps its selection.
   */
  const syncCompletion = (value: string, caret: number | null) => {
    if (slash?.mode === 'picker') return
    if (caret === null) {
      setFile(null)
      setMention(null)
      setSlash(null)
      return
    }
    // Ignore transient selection events while applying an insertion to the controlled textarea.
    if (pendingReferenceFocus.current?.value === value) return
    const d = dismissed.current
    if (d && d.value === value && d.caret === caret) {
      setSlash(null)
      setMention(null)
      setFile(null)
      return
    }
    dismissed.current = null
    const fileTrigger = matchFileTrigger(value, caret)
    if (fileTrigger) {
      setMention(null)
      setSlash(null)
      setFile((cur) => cur?.trigger.start === fileTrigger.start && cur.trigger.query === fileTrigger.query ? cur : { trigger: fileTrigger, index: 0 })
      return
    }
    setFile(null)
    const before = value.slice(0, caret)
    const m = /(?:^|[^A-Za-z0-9_.+\-])[@＠]([^\s@＠]{0,24})$/.exec(before)
    if (!m) {
      setMention(null)
      const isSkillName = (name: string) => [...(overview.data?.skills ?? []), ...builtinSlash]
        .some((item) => item.name.toLowerCase() === name.toLowerCase())
      let trigger = matchSlashTrigger(value, caret)
      if (!trigger) {
        const phrase = matchSlashTrigger(value, caret, true)
        if (phrase) {
          const firstWord = phrase.query.split(/\s+/u)[0]
          // A completed command followed by prompt text still dismisses the inline menu.
          if (!isSkillName(firstWord)) {
            const { flat } = buildCommandMenuView(overview.data, builtinSlash, {
              query: phrase.query, pinned: [], locale: skillLocale
            })
            if (flat.length) trigger = phrase
          }
        }
      }
      return setSlash((current) => {
        if (!trigger) return null
        if (current?.mode === 'inline' && current.start === trigger.start) {
          return current.query === trigger.query ? current : { ...current, ...trigger, index: 0, activePinKey: undefined }
        }
        return { mode: 'inline', ...trigger, index: 0 }
      })
    }
    setSlash(null)
    const start = caret - m[1].length - 1
    setMention((cur) => (cur && cur.start === start && cur.query === m[1] ? cur : { start, query: m[1], index: 0, sub: null, subIndex: 0 }))
  }
  useEffect(() => {
    if (!expanded && !mention && !slash && !fileOpen && !ghost) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const el = ta.current
      if (!el || (!expanded && event.target !== el)) return
      if (event.target instanceof Element && event.target.closest('.xterm, [data-editor-panel]')) return
      const action = composerEscapeAction({
        expanded, composing: composingRef.current || event.isComposing || event.keyCode === 229,
        higherLayer: escLayers() > 0, extensionsOpen: slash?.mode === 'picker', mention: !!mention, slash: !!slash, file: fileOpen, ghost
      })
      if (!action) return
      event.preventDefault()
      if (action === 'mention' || action === 'slash' || action === 'file') {
        dismissed.current = { value: el.value, caret: el.selectionStart }
        if (action === 'mention') setMention(null)
        else if (action === 'slash') setSlash(null)
        else setFile(null)
      } else if (action === 'ghost') {
        if (threadId) clearSuggestion(threadId)
      } else {
        changeExpansion('escape')
        el.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [expanded, fileOpen, ghost, mention, slash, threadId])

  const doctorTrigger = useRef<HTMLButtonElement>(null)
  const [doctorOpenFor, setDoctorOpenFor] = useState<string | null>(null)
  const doctorOpen = !!threadId && doctorOpenFor === threadId
  useEffect(() => { setDoctorOpenFor(null) }, [threadId, developer])
  const runCompact = () => {
    changeExpansion('send')
    void onCompact()
  }

  /** Replaces `@query` with `@Name` or `@Name(model)` followed by a space. */
  const insertMention = (p: ProfileState, picked: string | null) => {
    if (!mention) return
    const r = resolveSpec(picked, p.id)
    const model = r.model ? withEffort(r.opt, r.model, subEffort) : null
    setSubEffort(null)
    const caret = ta.current?.selectionStart ?? text.length
    const token = `@${p.name}${model ? `(${model})` : ''} `
    const next = text.slice(0, mention.start) + token + text.slice(caret)
    setText(next)
    setMention(null)
    requestAnimationFrame(() => {
      const el = ta.current
      if (!el) return
      const pos = mention.start + token.length
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  const dismissQuickSkills = useCallback(() => {
    const el = ta.current
    if (el) dismissed.current = { value: el.value, caret: el.selectionStart }
    setSlash(null)
  }, [])

  /** Inserts a CLI token or localized reference, or runs standalone /compact. */
  const insertCapability = (entry: QuickCapabilityItem) => {
    const el = ta.current
    if (!slash || !el) return
    recordGlobalRecent(extensionPinKey(entry))
    const picker = slash.mode === 'picker'
    const start = picker ? el.selectionStart : slash.start
    const end = picker ? el.selectionEnd : el.selectionStart
    const standalone = picker ? !el.value.trim() : !el.value.slice(0, start).trim() && !el.value.slice(end).trim()
    const insert = buildCapabilityInsert(entry, driver?.kind, skillLocale)

    if (insert.isCompact && standalone) {
      setSlash(null)
      setText('')
      if (!atts.length && !quote) clearComposerDraft(draftKey)
      if (picker) el.focus({ preventScroll: true })
      runCompact()
      return
    }

    setCapabilityReferences((previous) => new Map(previous).set(insert.text.trimEnd(), entry.type))
    applyReferenceEdit(el, applyCapabilityInsert(el.value, start, end, insert, picker))
  }

  const focusReference = useCallback((el: HTMLTextAreaElement, next: { value: string; caret: number }) => {
    dismissed.current = next
    el.focus({ preventScroll: true })
    el.setSelectionRange(next.caret, next.caret)
  }, [])

  useLayoutEffect(() => {
    const next = pendingReferenceFocus.current
    const el = ta.current
    if (!next || !el) return
    pendingReferenceFocus.current = null
    if (el.value === next.value) focusReference(el, next)
  }, [text, focusReference])

  const applyReferenceEdit = useCallback((el: HTMLTextAreaElement, next: { value: string; caret: number }) => {
    histRef.current = null
    setFile(null)
    setMention(null)
    setSlash(null)
    if (el.value === next.value) {
      focusReference(el, next)
    } else {
      pendingReferenceFocus.current = next
      setText(next.value)
    }
  }, [focusReference])

  useEffect(() => {
    const el = ta.current
    if (!el || !fileRefSeed || appliedFileRefSeq.current === fileRefSeed.seq) return
    appliedFileRefSeq.current = fileRefSeed.seq
    let path = fileRefSeed.path
    let relativePath = deriveRelativePath(path, projectDir)
    if (!relativePath && fileRefSeed.realPath) {
      relativePath = deriveRelativePath(fileRefSeed.realPath, projectDir)
      if (relativePath) path = fileRefSeed.realPath
    }
    const name = path.split(path.startsWith('/') ? '/' : /[/\\]/).at(-1) || path
    const merged = mergeAttachments(live.current.atts, [{
      id: fileMenuId + ':' + path,
      path,
      name,
      source: relativePath ? 'workspace-file' : 'chat-attachment',
      relativePath: relativePath ?? undefined,
      isImage: false,
      size: 0,
      thumb: null
    }], projectDir)
    const attachment = merged.resolved[0]
    if (!attachment) {
      toast({ kind: 'warn', title: t('att.limit', { n: COMPOSER_ATTACHMENT_LIMIT }) })
      return
    }
    setAtts(merged.next)
    const next = insertFileReferenceAtCaret(el.value, el.selectionStart, el.selectionEnd, attachmentRefLabel(attachment), fileRefSeed.lineRange)
    if (/[^\S\r\n]/.test(next.value[next.caret] ?? '')) next.caret++
    applyReferenceEdit(el, next)
  }, [fileRefSeed, projectDir, fileMenuId, toast, applyReferenceEdit])

  const insertFile = (item: ComposerFileCandidate) => {
    const el = ta.current
    if (!el || !file || !fileOpen || el.selectionStart !== el.selectionEnd) return
    const match = matchFileTrigger(el.value, el.selectionStart)
    if (!match || match.start !== file.trigger.start || match.query !== file.trigger.query) return
    let attachment: Attachment
    if (item.kind === 'added') attachment = item.attachment
    else {
      const path = projectDir && joinPosixRelative(projectDir, item.relPath, { literalPosix: true })
      if (!path) return
      const merged = mergeAttachments(atts, [{
        id: fileMenuId + ':' + path, path, name: item.name, source: 'workspace-file', relativePath: item.relPath,
        isImage: isPreviewableImagePath(item.relPath), size: 0, thumb: null
      }], projectDir)
      if (!merged.resolved.length) return toast({ kind: 'warn', title: t('att.limit', { n: COMPOSER_ATTACHMENT_LIMIT }) })
      attachment = merged.resolved[0]
      setAtts(merged.next)
    }
    applyReferenceEdit(el, applyFileReference(el.value, match.start, el.selectionStart, attachmentRefLabel(attachment)))
  }


  const removeAttachment = (a: Attachment) => {
    setAtts((items) => items.filter((item) => item.id !== a.id))
    setText((value) => removeFileReferences(value, a, atts))
    setFile(null)
    histRef.current = null
  }

  const addFolders = async () => {
    const paths = await window.agentswitch.sys.pickFolders()
    if (!paths || !paths.length) return
    const ready = await Promise.all(paths.map(path => toAttachment({ isDirectory: true, path }, projectDir)))
    if (!ready.length) return
    if (live.current.key !== draftKey) {
      const draft = composerDraft(draftKey)
      saveComposerDraft(draftKey, draft?.text ?? "", mergeAttachments(draft?.atts ?? [], ready, projectDir).next, draft?.quote ?? null)
      return
    }
    setAtts((items) => mergeAttachments(items, ready, projectDir).next)
  }

  const addFiles = async (files: File[]) => {
    if (!files.length) return
    const added = await Promise.allSettled(files.slice(0, COMPOSER_ATTACHMENT_LIMIT).map((f) => toAttachment(f, projectDir)))
    const ready = added.flatMap((result) => result.status === 'fulfilled' && result.value.path ? [result.value] : [])
    if (ready.length !== added.length) toast({ kind: 'warn', title: t('att.addFailed') })
    if (!ready.length) return
    if (live.current.key !== draftKey) {
      const draft = composerDraft(draftKey)
      saveComposerDraft(draftKey, draft?.text ?? '', mergeAttachments(draft?.atts ?? [], ready, projectDir).next, draft?.quote ?? null)
      return
    }
    setAtts((items) => mergeAttachments(items, ready, projectDir).next)
  }

  const pasteClipboardImage = async () => {
    try {
      const read = navigator.clipboard?.read
      if (!read) {
        toast({ kind: 'info', title: t('wb.addMenu.clipboardEmpty') })
        return
      }
      const items = await read.call(navigator.clipboard)
      const files: File[] = []
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith('image/'))
        if (!imageType) continue
        const blob = await item.getType(imageType)
        const ext = imageType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png'
        files.push(new File([blob], `clipboard-${Date.now()}-${files.length + 1}.${ext}`, { type: imageType }))
      }
      if (!files.length) {
        toast({ kind: 'info', title: t('wb.addMenu.clipboardEmpty') })
        return
      }
      await addFiles(files)
      ta.current?.focus({ preventScroll: true })
    } catch {
      toast({ kind: 'info', title: t('wb.addMenu.clipboardEmpty') })
    }
  }

  const insertTriggerFromAddMenu = (trigger: '#' | '@') => {
    const el = ta.current
    const currentText = el?.value ?? live.current.text
    const start = el ? el.selectionStart : currentText.length
    const end = el ? el.selectionEnd : currentText.length
    const next = insertComposerTrigger(currentText, start, end, trigger)
    histRef.current = null
    dismissed.current = null
    pendingReferenceFocus.current = null
    setSlash(null)
    setText(next.value)
    requestAnimationFrame(() => {
      const box = ta.current
      if (!box) return
      box.focus({ preventScroll: true })
      box.setSelectionRange(next.caret, next.caret)
      syncCompletion(next.value, next.caret)
    })
  }

  const reviewNotes = useReviewNotes(threadId)
  const notesAttached = reviewNotes.attached && reviewNotes.notes.length > 0
  const wasAttached = useRef(notesAttached)
  useEffect(() => {
    // "Attach to message" in the Changes panel: bring the composer forward
    if (notesAttached && !wasAttached.current) ta.current?.focus({ preventScroll: true })
    wasAttached.current = notesAttached
  }, [notesAttached])
  const canSend = !!driver && (text.trim().length > 0 || atts.length > 0 || notesAttached)
  const doSend = () => {
    if (isCompactCommand(text)) {
      setSlash(null)
      setText('')
      if (!atts.length && !quote) clearComposerDraft(draftKey)
      runCompact()
      return
    }
    if (!driver) return toast({ kind: 'warn', title: t('wb.noModel'), action: { label: t('wb.addAccount'), run: () => navigate('engines') } })
    if (!text.trim() && !atts.length && !notesAttached) return
    if (!isSignedIn(driver))
      return toast({
        kind: 'warn',
        title: t('wb.notUsable', { name: driver.name }),
        desc: accountBadge(driver).label,
        action: { label: driver.status === 'uninstalled' ? t('wb.goInstall') : t('wb.goLogin'), run: () => navigate('engines', driver.id) }
      })
    const sentText = text
    const sentAtts = atts
    const sentQuote = quote
    const trimmed = text.trim()
    if (trimmed) pushInputHistory(trimmed)
    histRef.current = null
    const r = onSend(trimmed, atts, quote, planFirst)
    setPlanFor(null)
    clearComposerDraft(draftKey)
    setText('')
    setFile(null)
    setAtts([])
    setQuote(null)
    if (!r) changeExpansion('send')
    // cancelled (e.g. the session is being written elsewhere): give the draft back if still empty
    void r?.then((ok) => {
      if (ok) {
        if (live.current.key === draftKey) changeExpansion('send')
        return
      }
      if (planFirst && live.current.key === draftKey) setPlanFor((current) => current ?? planKey)
      if (live.current.key !== draftKey) {
        const draft = composerDraft(draftKey)
        saveComposerDraft(draftKey, draft?.text || sentText, draft?.atts.length ? draft.atts : sentAtts, draft?.quote ?? sentQuote)
        return
      }
      setText((cur) => cur || sentText)
      setAtts((cur) => (cur.length ? cur : sentAtts))
      setQuote((cur) => cur ?? sentQuote)
    })
  }

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229
    if (mention && !composing && matches.length) {
      const inSub = mention.sub !== null
      const p = matches[Math.min(inSub ? mention.sub! : mention.index, matches.length - 1)]
      const opts = subOptions(p)
      const move = (d: number) =>
        setMention((m) => m && (inSub ? { ...m, subIndex: (m.subIndex + d + opts.length) % opts.length } : { ...m, index: (m.index + d + matches.length) % matches.length }))
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        return move(e.key === 'ArrowDown' ? 1 : -1)
      }
      if (e.key === 'ArrowRight' && !inSub) {
        e.preventDefault()
        return setMention((m) => m && { ...m, sub: m.index, subIndex: 0 })
      }
      if (e.key === 'ArrowLeft' && inSub) {
        e.preventDefault()
        return setMention((m) => m && { ...m, sub: null })
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return insertMention(p, inSub ? opts[mention.subIndex] : null)
      }
    }
    if (slash?.mode === 'inline' && slashMenu && !composing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const n = slashMenu.flat.length
      if (n && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        return highlightCapability((slashActive + d + n) % n)
      }
      if (n && (e.key === 'Enter' || e.key === 'Tab')) {
        e.preventDefault()
        return insertCapability(slashMenu.flat[slashActive])
      }
    }
    if (fileOpen && !composing && fileSearch.items.length && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const n = fileSearch.items.length
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        return setFile((x) => x && { ...x, index: (fileActive + d + n) % n })
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return insertFile(fileSearch.items[fileActive])
      }
    }
    // suggested next input: Tab takes it as editable text
    if (ghost && !composing && !mention && !slash) {
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault()
        const v = suggestion!
        setText(v)
        requestAnimationFrame(() => {
          const el = ta.current
          if (!el) return
          el.focus()
          el.setSelectionRange(v.length, v.length)
        })
        return
      }
    }
    // ↑/↓ input history recall (text only; preserves multiline caret movement & never conflicts with @, / or IME)
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !composing && !mention && !slash && !fileOpen && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && history.length > 0) {
      const el = e.currentTarget
      const step = stepInputHistory({
        key: e.key,
        value: text,
        selectionStart: el.selectionStart,
        selectionEnd: el.selectionEnd,
        history,
        cursor: histRef.current
      })
      if (step.handled) {
        e.preventDefault()
        histRef.current = step.cursor
        if (step.text !== undefined) {
          const val = step.text
          setText(val)
          requestAnimationFrame(() => {
            const box = ta.current
            if (!box) return
            box.focus()
            box.setSelectionRange(val.length, val.length)
          })
        }
        return
      }
    }
    if (e.key !== 'Enter' || composing) return
    const mod = e.metaKey || e.ctrlKey
    // enter: Enter sends, Shift+Enter newline. mod-enter: ⌘+Enter sends, Enter newline.
    if (sendKey === 'enter' ? !e.shiftKey && !mod : mod) {
      e.preventDefault()
      doSend()
    }
  }

  const completionSize = expanded ? 'as-composer-completion' : ''
  return (
    <div ref={wrap} className={`pointer-events-none relative z-20 flex shrink-0 flex-col px-3.5 pt-2 pb-4 [interpolate-size:allow-keywords] transition-[height] duration-[var(--motion-base)] ease-[var(--ease-out-quint)] motion-reduce:transition-none @min-[640px]/chat-pane:px-5 @min-[1040px]/chat-pane:px-6 ${
      expanded ? 'as-composer-expanded' : 'h-auto'
    }`}>
      <div className="@container pointer-events-auto relative mx-auto flex min-h-0 w-full max-w-[var(--chat-content-max-width)] flex-1 flex-col">
        {notice}
        {queue}
        {slash?.mode === 'picker' && slash.category === 'mcp' ? (
          <AnchoredPopover anchor={composerComposite} {...composerPopoverPosition} onClose={dismissQuickSkills} bare keepFocus manageDismissal={false}
            className={'as-composer-skills ' + completionSize}>
            <ComposerMcpPanel
              projectDir={projectDir}
              activeDriverKind={driver?.kind}
              onInsert={(item) => insertCapability({
                type: 'mcp',
                item: { name: item.name, source: 'global', transport: item.mcp?.transport ?? 'stdio', state: item.enabled ? 'on' : 'off', command: item.mcp?.command, url: item.mcp?.url }
              })}
              onAuthorize={(item) => {
                dismissQuickSkills()
                void window.agentswitch.store.openWindow({ tab: 'installed', category: 'mcp', capabilityId: item.id, drawerTab: 'auth', cwd: projectDir ?? undefined })
              }}
              onDismiss={dismissQuickSkills}
              onCancel={() => {
                dismissQuickSkills()
                ta.current?.focus({ preventScroll: true })
              }}
              onManage={() => {
                dismissQuickSkills()
                void window.agentswitch.store.openWindow({ tab: 'installed', category: 'mcp', cwd: projectDir ?? undefined })
              }}
              onAdd={() => {
                dismissQuickSkills()
                void window.agentswitch.store.openWindow({ tab: 'installed', category: 'mcp', cwd: projectDir ?? undefined })
              }}
            />
          </AnchoredPopover>
        ) : slash?.mode === 'picker' && slash.category === 'skills' ? (
          <AnchoredPopover anchor={composerComposite} {...composerPopoverPosition} onClose={dismissQuickSkills} bare keepFocus manageDismissal={false}
            className={'as-composer-skills ' + completionSize}>
            <ComposerSkillsPanel
              overview={overview.data}
              loading={overview.loading}
              pins={pins}
              recentIds={recentIds}
              simple={quickSkillsSimple}
              enabledCount={countEnabledKind(capabilities.data, 'skill')}
              onPick={insertCapability}
              onSetPin={setGlobalPin}
              onDismiss={dismissQuickSkills}
              onCancel={() => {
                dismissQuickSkills()
                ta.current?.focus({ preventScroll: true })
              }}
              onManage={() => {
                dismissQuickSkills()
                void window.agentswitch.store.openWindow({ tab: 'installed', category: 'skills', cwd: projectDir ?? undefined })
              }}
            />
          </AnchoredPopover>
        ) : slash && slashMenu && (
          <AnchoredPopover anchor={composerComposite} {...composerPopoverPosition} onClose={dismissQuickSkills} bare keepFocus manageDismissal={false}
            className={'as-composer-skills ' + completionSize}>
            <QuickSkillsPopover
              uiMode={uiMode}
              advancedOpen={advancedSkills}
              advancedCount={slashMenu && 'advancedCount' in slashMenu ? slashMenu.advancedCount : 0}
              onToggleAdvanced={toggleAdvancedSkills}
              mode={slash.mode}
              query={slash.query}
              menu={slashMenu}
              kind={undefined}
              onSetPin={setGlobalPin}
              pins={pins}
              loading={overview.loading}
              active={slashActive}
              onQuery={(query) => setSlash((current) => current?.mode === 'picker' ? { ...current, query, index: 0, activePinKey: undefined } : current)}
              onPick={insertCapability}
              onHover={highlightCapability}
              onDismiss={dismissQuickSkills}
              onCancel={() => {
                dismissQuickSkills()
                ta.current?.focus({ preventScroll: true })
              }}
              onManage={() => {
                dismissQuickSkills()
                void window.agentswitch.store.openWindow({ tab: 'installed', category: 'all', cwd: projectDir ?? undefined })
              }}
            />
          </AnchoredPopover>
        )}
        {fileOpen && (
          <AnchoredPopover anchor={composerComposite} onClose={() => setFile(null)} bare keepFocus manageDismissal={false} constrainToAnchorWidth
            className={completionSize}>
            <FileSearchMenu
              id={fileMenuId}
              {...fileSearch}
              active={fileActive}
              projectDir={projectDir}
              hasAttachments={!!atts.length}
              onPick={insertFile}
              onHover={(index) => setFile((x) => x && { ...x, index })}
            />
          </AnchoredPopover>
        )}
        {mention && (
          <AnchoredPopover anchor={composerComposite} onClose={() => setMention(null)} bare keepFocus manageDismissal={false} constrainToAnchorWidth
            className={'flex flex-nowrap items-end gap-2 ' + completionSize}>
            <div className={popover + ` as-mention-results w-fit ${mention.sub !== null && matches[mention.sub] ? 'as-mention-picker-split' : 'as-mention-picker'} overflow-y-auto overscroll-contain`}>
              <div className="flex items-center gap-1.5 px-2.5 pt-1 pb-1.5 text-[12px] whitespace-nowrap text-ink-3">
                <IconAt size={13} className="shrink-0" /> <span className="truncate">{t('wb.inviteModels')}</span> <span className="ml-auto shrink-0">{t('wb.pickSubHint')}</span>
              </div>
              {matches.length ? (
                matches.map((p, i) => (
                  <AccountRow
                    key={p.id}
                    p={p}
                    active={i === (mention.sub ?? mention.index)}
                    onClick={() => insertMention(p, null)}
                    trailing={
                      <>
                      {p.id === driver?.id && <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-3">{t('wb.current')}</span>}
                      <span
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation()
                          setMention((m) => m && { ...m, index: i, sub: m.sub === i ? null : i, subIndex: 0 })
                        }}
                        className="max-w-[160px] shrink-0 truncate rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] whitespace-nowrap text-ink-2 hover:bg-black/[0.09]"
                        title={t('wb.pickSub')}
                      >
                        {p.defaultModel || getProviderCapabilities(p.kind).hasExplicitDefaultModel ? modelLabel(p.defaultModel, p.id) : t('common.default')} ›
                      </span>
                      </>
                    }
                  />
                ))
              ) : (
                <div className="px-2.5 py-2 text-[13px] text-ink-3">{t('wb.noMatchReady')}</div>
              )}
            </div>
            {mention.sub !== null && matches[mention.sub] && (() => {
              const p = matches[mention.sub]
              const opts = subOptions(p)
              const hot = opts[mention.subIndex]
              const hotOpt = hot ? (findModel(hot, p.id)?.opt ?? null) : null
              return (
                <div className={popover + ' flex max-h-[400px] w-fit as-mention-sub-picker flex-col'}>
                  <div className="truncate px-2.5 pt-1 pb-1.5 text-[12px] text-ink-3">{t('wb.subModelsOf', { name: p.name })}</div>
                  <EffortBar reasonix={getProviderCapabilities(p.kind).supportsDisabledEffort} opt={hotOpt} effort={subEffort} onChange={setSubEffort} />
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    {opts.map((m, j) => {
                      const o = m ? findModel(m, p.id)?.opt : null
                      return (
                        <ModelRow
                          key={m ?? '_'}
                          m={m ? { id: m, label: o ? stripLatest(o.label) : m } : { id: t('common.default'), label: t('common.default') }}
                          active={false}
                          hot={j === mention.subIndex}
                          onClick={() => insertMention(p, m)}
                          onHover={() => setMention((x) => x && { ...x, subIndex: j })}
                        />
                      )
                    })}
                  </div>
                </div>
              )
            })()}
          </AnchoredPopover>
        )}

        <div ref={composerComposite}
          className={`relative flex min-h-0 flex-1 flex-col rounded-[16px] border border-(--as-border-strong) bg-elevated transition-shadow duration-[var(--motion-base)] ease-[var(--ease-desktop)] ${
            drag ? 'ring-2 ring-accent shadow-[var(--as-composer-shadow)]' : 'shadow-[var(--as-composer-shadow)]'
          }`}
          onDragOver={(e) => {
            e.preventDefault()
            setDrag(true)
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDrag(false)
            void addFiles([...e.dataTransfer.files])
          }}
        >
          {quote && (
            <div className="mx-3.5 mt-3 flex shrink-0 items-start gap-2.5 border-b border-hairline px-2 py-2 text-[12px] text-ink-2">
              <IconQuote size={13} className="mt-0.5 shrink-0 text-accent" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-ink">{t('quote.replyingTo', { name: quote.author })}</div>
                <div className="mt-0.5 line-clamp-2 text-ink-3 whitespace-pre-wrap">{quote.excerpt}</div>
              </div>
              <button
                type="button"
                onClick={() => setQuote(null)}
                className="shrink-0 rounded-full p-1 text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                title={t('quote.remove')}
                aria-label={t('quote.remove')}
              >
                <IconX size={12} />
              </button>
            </div>
          )}
          {notesAttached && threadId && (
            <div className="mx-3.5 mt-3 flex shrink-0 items-start gap-2.5 rounded-xl border border-hairline bg-fill/75 px-3 py-2 text-[12px] text-ink-2">
              <IconChat size={13} className="mt-0.5 shrink-0 text-accent" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-ink tabular-nums">{t('review.chipTitle', { n: reviewNotes.notes.length })}</div>
                <div className="mt-0.5 truncate text-ink-3 tabular-nums">
                  {reviewNotes.notes.slice(0, 3).map((n) => n.ci?.name ?? `${n.path.slice(n.path.lastIndexOf('/') + 1)} ${noteRangeLabel(n.startLine, n.endLine)}`).join(' · ')}
                  {reviewNotes.notes.length > 3 ? ' …' : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReviewNotesAttached(threadId, false)}
                className="shrink-0 rounded-full p-1 text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
                title={t('review.detach')}
                aria-label={t('review.detach')}
              >
                <IconX size={12} />
              </button>
            </div>
          )}
          {viewing && (
            <AttachmentViewer a={viewing} projectDir={projectDir} revision={previewRevision}
              onRebindProject={viewing.source === 'workspace-file' ? onRebindProject : undefined} onClose={() => setViewing(null)} />
          )}
          {atts.length > 0 && (
            <div className="shrink-0 px-4 pt-3">
              <AttachmentBar variant="cards" items={atts} projectDir={projectDir} revision={previewRevision}
                onOpen={(a) => {
                  if (!a.isImage && onOpenEditorFile) {
                    const target = attachmentPaths(a, projectDir)[0]
                    if (target) {
                      onOpenEditorFile(target)
                      return
                    }
                  }
                  setViewing(a.id)
                }} onRemove={removeAttachment} />
            </div>
          )}

          <div ref={editor} className={`relative flex-auto ${expanded ? 'min-h-[96px]' : 'min-h-0'}`} style={expanded ? undefined : { height: compactHeight }}>
            {ghost && (
              <span className={`pointer-events-none absolute top-[17px] z-10 rounded-[5px] px-1.5 py-px font-mono text-[10.5px] leading-4 text-ink-3 shadow-[inset_0_0_0_1px_var(--ring),0_1px_0_var(--ring)] ${showExpand ? 'right-14' : 'right-4'}`} title={t('wb.tabAccept')}>
                Tab
              </span>
            )}
            {showExpand && (
              <button type="button" aria-expanded={expanded}
                aria-label={t(expanded ? 'wb.collapseComposer' : 'wb.expandComposer')}
                title={t(expanded ? 'wb.collapseComposer' : 'wb.expandComposer')}
                className="absolute top-2.5 right-4 z-10 grid size-8 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-fill hover:text-ink focus-visible:text-ink motion-safe:animate-[composer-control-in_140ms_ease-out]"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  changeExpansion('toggle')
                  ta.current?.focus({ preventScroll: true })
                }}>
                {expanded ? <IconMinimize size={15} aria-hidden="true" /> : <IconMaximize size={15} aria-hidden="true" />}
              </button>
            )}
            <div
              ref={mirror}
              aria-hidden
              spellCheck={false}
              className={`pointer-events-none absolute inset-y-0 left-0 overflow-hidden text-ink ${editorText}`}
            >
              {mirrorSegments(text, mentionSpans)}
            </div>
            <textarea
              ref={ta}
              rows={1}
              spellCheck={false}
              onScroll={syncMirror}
              value={text}
              aria-autocomplete={fileOpen ? 'list' : undefined}
              aria-controls={fileOpen ? fileMenuId : undefined}
              aria-activedescendant={fileOpen && fileSearch.items.length ? `${fileMenuId}-${fileActive}` : undefined}
              onChange={(e) => {
                histRef.current = null
                // the suggestion only hides while there is text (ghost needs an empty box): typing,
                // pinyin or a thread switch never throws it away — sending or Esc does
                setText(e.target.value)
                // mid-composition text is pinyin, not the query: wait for compositionend
                if (!composingRef.current && !(e.nativeEvent as InputEvent).isComposing) syncCompletion(e.target.value, e.target.selectionStart)
              }}
              onCompositionStart={() => {
                composingRef.current = true
                setFile(null)
                setSlash(null)
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false
                syncCompletion(e.currentTarget.value, e.currentTarget.selectionStart)
              }}
              // caret moved (click, ←/→, Home/End) without typing: reopen / close for that position
              onSelect={(e) => {
                const el = e.currentTarget
                if (!composingRef.current) syncCompletion(el.value, el.selectionStart === el.selectionEnd ? el.selectionStart : null)
              }}
              onBlur={(event) => {
                setMention(null)
                if (!event.relatedTarget?.closest('[data-quick-skills-popover]')) {
                  setSlash((current) => current?.mode === 'inline' ? null : current)
                }
                setFile(null)
              }}
              onKeyDown={onKey}
              onPaste={(e) => {
                const files = [...e.clipboardData.files]
                if (files.length) {
                  e.preventDefault()
                  void addFiles(files)
                }
              }}
              placeholder={ghost ? suggestion! : !developer ? t('mode.composerPlaceholder') : driver ? t('wb.placeholder', { name: driver.name }) : t('wb.placeholderNone')}
              className={`absolute inset-0 block h-full w-full resize-none overflow-y-auto overscroll-contain bg-transparent scroll-py-3 text-transparent caret-ink outline-none selection:bg-accent/25 ${editorText} placeholder:text-ink-3`}
            />
          </div>

          {planKey && (
            <label className="mb-1 inline-flex items-center gap-1.5 px-2 text-[12px] text-ink-2" title={t('permission.planFirstHint')}>
              <input type="checkbox" className="accent-accent" checked={planFirst} onChange={(e) => setPlanFor(e.target.checked ? planKey : null)} />
              {t('permission.planFirst')}
            </label>
          )}

          <ComposerToolbar
            driverPicker={<DriverPicker driver={driver} onPick={(id) => onDriver(id, null)} />}
            quotaDot={<QuotaDot driver={driver} model={driverModel} onSwitch={(id) => onDriver(id, null)} />}
            modelCapsule={driver && <ModelCapsule account={driver} model={driverModel} lockedModel={lockedAutoModel} onPick={(m) => onDriver(driver.id, m)} />}
            quickSkills={
              <QuickSkillsButton
                uiMode="developer"
                open={!!slash}
                onToggle={() => {
                  setAddMenuOpen(false)
                  if (slash?.mode === 'picker') {
                    dismissQuickSkills()
                    ta.current?.focus({ preventScroll: true })
                    return
                  }
                  setMention(null)
                  setFile(null)
                  // Same card panel as `+ → Skills`; typing `/` keeps the lightweight inline menu.
                  setSlash({ mode: 'picker', query: '', index: 0, category: 'skills' })
                }}
              />
            }
            capabilityStore={
              <CapabilityStoreButton
                pendingAuthCount={pendingCapabilityAuthCount}
                onOpen={() => {
                  setAddMenuOpen(false)
                  dismissQuickSkills()
                  setMention(null)
                  setFile(null)
                  void window.agentswitch.store?.openWindow?.({ cwd: projectDir ?? undefined })
                }}
              />
            }
            addMenu={
              <ComposerAddMenu
                uiMode={uiMode}
                hasProject={!!projectDir}
                showSkills
                showMcp={developer}
                open={addMenuOpen}
                onOpenChange={(nextOpen) => {
                  setAddMenuOpen(nextOpen)
                  if (nextOpen) {
                    setMention(null)
                    setFile(null)
                    setSlash(null)
                  }
                }}
                onPickFiles={() => fileInput.current?.click()}
                onPickFolders={() => void addFolders()}
                onPasteClipboardImage={() => void pasteClipboardImage()}
                onReferenceFile={() => insertTriggerFromAddMenu('#')}
                onMentionModel={() => insertTriggerFromAddMenu('@')}
                onOpenSkills={() => {
                  setMention(null)
                  setFile(null)
                  setSlash({ mode: 'picker', query: '', index: 0, category: 'skills' })
                }}
                onOpenMcp={() => {
                  setMention(null)
                  setFile(null)
                  setSlash({ mode: 'picker', query: '', index: 0, category: 'mcp' })
                }}
                onRestoreFocus={() => ta.current?.focus({ preventScroll: true })}
              />
            }
          >
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void addFiles([...(e.target.files ?? [])])
                e.target.value = ''
              }}
            />
            <div className="min-w-0 flex-1" />
            {developer && (() => {
              const pct = contextTokens > 0 && contextWindow > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : 0
              const circumference = 2 * Math.PI * 5.5
              const dashOffset = circumference * (1 - pct / 100)
              const health = doctor?.diagnosis?.health
              const doctorColor = health === 'critical' ? 'text-danger' : health === 'warn' ? 'text-warn' : 'text-ink-2'
              const ringColor = health && health !== 'healthy' ? doctorColor
                : pct >= 85 ? 'text-danger' : pct >= 65 ? 'text-warn' : 'text-ink-2'
              const shownContext = doctor?.diagnosis?.step.context ?? contextTokens
              const tooltip = busy
                ? t('wb.compactBusy')
                : canCompact
                  ? contextTokens > 0 && contextWindow > 0
                    ? t('wb.compactRingTip', { tokens: fmtTokens(contextTokens), window: fmtTokens(contextWindow), pct })
                    : `${t('wb.compactBtn')} · ${t('wb.ctxCompactHint')}`
                  : `${t('wb.compactBtn')} · ${t('wb.compactBtnEmpty')}`
              return (
                <>
                <button
                  ref={doctorTrigger}
                  type="button"
                  onClick={() => {
                    if (!doctor) { runCompact(); return }
                    setDoctorOpenFor(doctorOpen ? null : threadId)
                    if (!doctorOpen) void doctor.refresh()
                  }}
                  disabled={!doctor && (!canCompact || compacting)}
                  aria-expanded={doctor ? doctorOpen : undefined}
                  aria-label={health ? `${t('doctor.title')} · ${t(`doctor.${health}`)}` : t(doctor ? 'doctor.title' : 'wb.compactBtn')}
                  className={`flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md px-1.5 text-[12px] font-medium whitespace-nowrap ${doctorColor} transition-colors enabled:hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-45 dark:enabled:hover:bg-white/[0.07]`}
                  title={doctor ? t('doctor.title') : tooltip}
                >
                  <svg width={14} height={14} viewBox="0 0 14 14" className="shrink-0 -rotate-90" aria-hidden="true">
                    <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-black/[0.12] dark:text-white/[0.16]" />
                    {pct > 0 && (
                      <circle
                        cx="7"
                        cy="7"
                        r="5.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeDasharray={circumference}
                        strokeDashoffset={dashOffset}
                        className={ringColor}
                      />
                    )}
                  </svg>
                  {shownContext > 0 && <span className="tabular-nums">{fmtTokens(shownContext)}</span>}
                  {health && health !== 'healthy' && (
                    <span aria-hidden="true" className="hidden size-1 shrink-0 rounded-full bg-current @min-[540px]:block" />
                  )}
                </button>
                {doctorOpen && doctor && (
                  <ContextDoctorPopover anchor={doctorTrigger} diagnosis={doctor.diagnosis} resolved={doctor.resolved}
                    disabled={busy || compacting || doctorBusy} canCompact={canCompact}
                    accountName={(id) => { const p = byId(id); return p?.status === 'idle' && isReady(p) ? p.name : undefined }}
                    onClose={() => setDoctorOpenFor(null)}
                    onAction={(action) => { setDoctorOpenFor(null); void onDoctorAction(action) }}
                    onCompact={() => { setDoctorOpenFor(null); runCompact() }} />
                )}
                </>
              )
            })()}
            {busy && (
              <button type="button" onClick={onStop} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full whitespace-nowrap bg-(--as-primary-btn-bg) text-(--as-primary-btn-fg) transition-transform motion-safe:active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" title={t('common.stop')} aria-label={t('common.stop')}>
                <IconStop size={14} />
              </button>
            )}
            <button
              type="button"
              onClick={doSend}
              disabled={!canSend}
              className={`flex h-8 shrink-0 items-center justify-center rounded-full whitespace-nowrap bg-(--as-primary-btn-bg) text-(--as-primary-btn-fg) transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-desktop)] enabled:hover:opacity-85 motion-safe:enabled:active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-45 ${busy && developer ? 'gap-1.5 px-3 text-[13px] font-medium' : 'w-8'}`}
              title={t(busy ? 'wb.queueHint' : 'wb.sendHint', { key: sendKeys(sendKey).send })}
              aria-label={t(busy ? 'wb.queueHint' : 'wb.sendHint', { key: sendKeys(sendKey).send })}
            >
              {busy ? <><IconClock size={15} className="shrink-0" /> {developer && t('wb.queueSend')}</> : <IconArrowUp size={17} strokeWidth={2.2} />}
            </button>
          </ComposerToolbar>
        </div>
        <ComposerPopoverAnchorContext.Provider value={composerComposite}>
          {footer?.({ open: gitMenuAvailable && gitOpen, onOpenChange: setGitOpen })}
        </ComposerPopoverAnchorContext.Provider>
      </div>
    </div>
  )
}

/** Avatar for a message's agent/driver ref, using the live account when it still exists. */
const RefAvatar = memo(function RefAvatar({ r, size }: { r: { profileId: string | null; kind: ProfileState['kind'] }; size: number }) {
  const { profiles } = useAppData()
  const p = profiles.find((x) => x.id === r.profileId)
  return <ProfileAvatar profile={p ?? { kind: r.kind }} size={size} />
})
