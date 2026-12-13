import { buildStepRelay, formatRelayForPrompt, readRelayPacket, relayDiffStats, relayDirectory, relayFiles, relayReason, toRelayRef,
  writeRelayPacket, type StepRelayInput } from './relayPacket'
import type { RelayDocument, RelayRef } from '@shared/relay'
import { redactCommand } from './extensions'
import { collectRunActivity, verifyExecution } from '@shared/executionVerify'
import { DISPATCH_LIMITS, DispatchGuard, dispatchCapText, type DispatchCap } from './dispatchGuard'
import { readSettings } from './appSettings'
import type { ExecutionVerification } from '@shared/sentinel'
import { atomicWrite } from './chatStore'
import { activeProcessRegistry } from './processRegistry'
import type { StallWatchdog } from './routineSentinel'
import { resolveRateLimitUntil, type RateLimitState } from '@shared/rateLimit'
import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { limitConcurrency } from './ioLimit'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { LEGACY_USER_DATA } from './legacy'
import type {
  AgentEvent,
  ChatEvent,
  DispatchAccess,
  DispatchBatchMergeReport,
  DispatchMode,
  Usage,
  ProfileConfig,
  ProfileId,
  ResolvedRunAttachment,
  RunAgentRef,
  RunRequest,
  StepStatus,
  WorktreeSetupResult
} from '@shared/types'
import { runAgent, type RunHandle } from './agentRunner'
import { resolveAutoApprove } from './autoApprove'
import { agyAcpPool } from './acp/pool'
import { codexAppServerPool } from './provider/codexAppServer/pool'
import { claudeStreamPool } from './provider/claudeStream/pool'
import { FileBaseline } from './fileBaseline'
import { resolveRunModel } from './models'
import { isAutoModel, type AutoRouteMeta } from '@shared/modelRouter'
import { routeModel } from './modelRouter'
import { clearAccountRateLimitState, recordLimited, recordQuota, recordRun, refreshPostRunQuota } from './usage'
import { mapStatusCode, recordRequestLog, resolveProviderLabel } from './requestLog'
import { allowRoot, isAllowedEditorWorkspace } from './fileProtocol'
import { reviewNotesPrompt } from './reviewNotes'
import { KIND_LABEL, getConfig, hasProfile } from './profiles'
import { i18nState, t } from './i18n'
import { readMarks, splitReplyText, stripMarks } from '@shared/markers'
import { kiroMentions, maskCode } from '@shared/mentions'
import { attachmentRefLabel, serializePromptWithAttachments } from '@shared/fileReferences'
import { historyModel, numberTranscript, reportedContextWindow, unseenTranscript } from '@shared/transcript'
import { budgetedHandoff, contextBudgetFor } from '@shared/contextBudget'
import {
  defaultContextWindowFor,
  getProviderCapabilities,
  shouldUnbindSessionsOnRewind,
  supportsThreadHistory,
  usesInlineSystemPrompt
} from '@shared/providerCapabilities'
import { bindNativeSession, canResume, clearActiveSessions, recordUnconfirmedSession, type NativeSessions } from './historyResume'
import { createThreadHistory, upsertPersistentThreadHistory, type ThreadHistoryConfig } from './threadHistoryConfig'
import { Checkpoints } from './checkpoints'
import { SNAPSHOT_MAX_FILES } from './checkpointFiles'
import { isInside } from './gitOps'
import { invalidateFileIndex } from './fileSearch'
import { createOutputFilter } from './outputFilter'
import { normalizeCapabilityName } from '@shared/capabilities'
import { buildCapabilityContext, ensureAuthProxyReady, planRunCapabilities, type RunCapabilityPlan } from './capabilities/runtime'
import {
  DispatchConcurrencyPool,
  DispatchWorktreeBatch,
  normalizeTaskFiles,
  pathsOverlap,
  type StepWorktreeChanges
} from './dispatchWorktree'
import { readThreadWorktree, resolveThreadWorktree } from './threadWorktree'

/**
 * One user message = one turn. A turn supports both serial step chains and true parallel
 * dispatch batches (`mode: "parallel"`), throttled by a read/write concurrency pool and
 * protected against file write conflicts via read-only privilege reduction, Git worktree
 * isolation + wave merge gate, and non-Git static path locks.
 *
 * Steps hand over through files in <project>/.agentswitch/runs/<turnId>/
 * (task.json, step-N.md, step-N.files.json, attachments/, conflicts/), never by scraping terminal text.
 */

const MAX_RETRIES = 3
export const MAX_DISPATCH = 10
export const MAX_DISPATCH_ROUNDS = 2
const PREV_STEP_CHARS = 4000
/** Resumed inline-system sessions get the fixed instructions again after this many compact turns. */
const SYSTEM_RESEND_TURNS = 8

interface StepPrompt {
  prompt: string
  /**
   * System text: only what stays the same across turns (identity, project, permissions, dispatch
   * rules). It sits in front of the whole history in every engine's prompt cache (claude
   * --append-system-prompt, agy ACP systemPrompt.append), so any per-turn byte in it would
   * invalidate the cached conversation. Per-turn lines (run / output dirs, reply language) go at
   * the end of the prompt instead.
   */
  system: string
}

/** The prompt with this turn's environment lines appended (`tail`: lines that must stay last). */
function stepPrompt(parts: string[], sys: string[], turnLines: string[], tail: string[] = []): StepPrompt {
  return {
    prompt: [...parts, '', '## 本轮环境', ...turnLines, ...tail].join('\n'),
    system: sys.join('\n')
  }
}
const REVIEW_RE = /验收|审核|审查|复核|评审|检查|review/i

type StepKind = 'own' | 'mention' | 'dispatch' | 'summary'

interface Step {
  id: string
  n: number
  profileId: ProfileId
  model: string | null
  autoRouted?: AutoRouteMeta
  task: string
  kind: StepKind
  dispatchedBy: ProfileId | null
  review: boolean
  /** Re-run number caused by a reviewer's REJECT (0 = first attempt). */
  retry: number
  feedback: string | null
  allowDispatch: boolean
  status: 'queued' | 'running' | StepStatus
  text: string
  outputs: string[]
  error?: string | null
  batchId?: string | null
  batchMode?: DispatchMode | null
  access?: DispatchAccess | null
  files?: string[]
  mcp?: string[]
  worktreeIsolated?: boolean
  /** A dispatched step stopped by its hard ceiling (tool calls / context); handed to the summary as partial. */
  capped?: DispatchCap
  verification?: ExecutionVerification
  relayInput?: StepRelayInput
  relayFile?: string
  relay?: RelayRef
  relayAnnounced?: boolean
  relayPending?: Promise<RelayDocument>
  relayFiles?: StepRelayInput['outputs']
}

interface RunningStepEntry {
  handle: RunHandle | null
  abort: AbortController
  profileId: ProfileId
}

interface Turn {
  reviewNotesPrompt?: string
  taskWrite: Promise<void>
  req: RunRequest
  cwd: string
  runDir: string
  outDir: string
  attachments: ResolvedRunAttachment[]
  serializedText: string
  steps: Step[]
  idx: number
  running: Map<string, RunningStepEntry>
  stoppedSteps: Set<string>
  preparing: boolean
  /** The worktree setup result has been shown (once, on the first step). */
  setupNoticed?: boolean
  parallelBatchRunning: boolean
  stopped: boolean
  abortedProfile?: ProfileId
  paused: { reviewIdx: number; reason: string } | null
  retryBudget: number
  dispatchRound: number
  batchMerges: DispatchBatchMergeReport[]
  counter: number
  /** Accounts the user @-named mid-sentence: the driver plans and dispatches to them (with these models). */
  named: RunAgentRef[]
  checkpoint: Promise<void>
  ending?: Promise<void>
  done: Promise<void>
  resolveDone: () => void
}

const uid = (): string => randomBytes(6).toString('hex')

// ---- per-thread CLI sessions ----------------------------------------------------------------

const sessionsFile = (threadId: string): string => join(app.getPath('userData'), 'threads', `${threadId.replace(/[^\w-]/g, '')}.json`)
function loadSessions(threadId: string): NativeSessions {
  try {
    return JSON.parse(readFileSync(sessionsFile(threadId), 'utf8')) ?? {}
  } catch {
    return {}
  }
}

function saveSession(
  threadId: string, profileId: ProfileId, sid: string,
  binding: Parameters<typeof bindNativeSession>[3] | { unconfirmed: true }
): void {
  const f = sessionsFile(threadId)
  const previous = loadSessions(threadId)
  const state = 'unconfirmed' in binding
    ? recordUnconfirmedSession(previous, profileId, sid)
    : bindNativeSession(previous, profileId, sid, binding)
  mkdirSync(join(f, '..'), { recursive: true })
  const tmp = `${f}.${uid()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, f)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* Preserve the original error. */ }
    throw error
  }
}

/**
 * The user's language, from their message. The prompts AgentSwitch sends are Chinese, so "match the
 * user" alone lets some models (Codex especially) answer an English message in Chinese.
 */
function userLanguage(text: string): 'ja' | 'zh' | 'en' | null {
  const body = text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+|@\S+/g, ' ')
  if (/[\u3040-\u30ff]/.test(body)) return 'ja'
  if (/[\u4e00-\u9fff]/.test(body)) return 'zh'
  if (/[a-z]{2,}/i.test(body)) return 'en'
  return null
}

/** Reply-language rule for the system prompt. */
function replyLanguage(text: string): string {
  const lang = userLanguage(text)
  if (lang === 'en') return 'Reply in Markdown. The user writes in English: write your whole reply in English, including summaries and any review reason.'
  if (lang === 'ja') return '回复使用 Markdown，用日语回复（用户使用日语）。'
  if (lang === 'zh') return '回复使用 Markdown，用中文回复。'
  return '回复使用 Markdown，语言与用户一致。'
}

/** Language rule for the generated chat title. */
function titleLanguage(text: string): string {
  const lang = userLanguage(text)
  if (lang === 'en') return 'the user wrote in English: the title MUST be English, 3–7 words'
  if (lang === 'ja') return '用日语，8–20 个字'
  if (lang === 'zh') return '用中文，6–18 个字'
  return '与用户消息的语言一致，6–18 个字'
}

/** Imported CLI history: the thread continues that native session (--resume / exec resume / --conversation). */
export const importSession = (threadId: string, profileId: ProfileId, sid: string): void =>
  saveSession(threadId, profileId, sid, { importedAt: Date.now() })

/** Managed folder for per-chat worktrees. */
export const threadWorktreesRoot = (): string => join(app.getPath('userData'), 'worktrees')

/** Folder a thread's runs use: its worktree, its project, or AgentSwitch's private workspace when unset/missing. */
export function threadCwd(threadId: string, projectDir: string | null): string {
  // A chat with its own worktree runs there; the path is derived from the ID, never sent by a client.
  const worktree = resolveThreadWorktree(threadWorktreesRoot(), threadId, projectDir)
  if (worktree) return worktree
  if (projectDir && isAbsolute(projectDir) && existsSync(projectDir) && statSync(projectDir).isDirectory()) return projectDir
  const id = threadId.replace(/[^\w-]/g, '')
  // threads from the AgentMux era keep their workspace: CLI sessions are keyed by this path
  const legacy = join(LEGACY_USER_DATA, 'workspaces', id)
  if (id && existsSync(legacy)) return legacy
  const cwd = join(app.getPath('userData'), 'workspaces', id)
  mkdirSync(cwd, { recursive: true })
  return cwd
}

const HANDOFF_DOC_CHARS = 20000
const handoffPrompt = (target: string): string =>
  [
    `用户要把这个对话交给另一个模型（${target}）继续。请根据你在本对话中的全部上下文，写一份交接文档，让对方无需翻看历史就能接手。`,
    '只输出文档本身（Markdown），不要修改任何文件、不要执行命令。不要复述 AgentSwitch 的环境说明（授权方式、交接目录、输出目录、回复格式等，对方会收到自己的版本），只写与任务本身有关的内容。按以下小节组织，没有内容的小节写「无」：',
    '',
    '## 目标',
    '用户最终要达成什么，验收标准是什么。',
    '## 已完成的工作',
    '做了什么；列出修改/新建过的文件路径（相对项目目录）。',
    '## 关键决策与约束',
    '已经定下的方案、用户明确提出的要求和禁忌、踩过的坑。',
    '## 未完成事项与下一步',
    '还没做完的事，按优先级给出具体的下一步。'
  ].join('\n')

// ---- file snapshots (fallback detection of produced files) ------------------------------------

const snapshotIo = limitConcurrency(4)

async function snapshot(root: string, extra: string[], filter: ReturnType<typeof createOutputFilter>): Promise<Map<string, string>> {
  return snapshotIo(async () => {
    const out = new Map<string, string>()
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (out.size >= SNAPSHOT_MAX_FILES || depth > 8) return
      let entries: import('node:fs').Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (out.size >= SNAPSHOT_MAX_FILES) return
        const p = join(dir, e.name)
        if (e.isDirectory()) {
          if (!extra.includes(p) && !filter.shouldSkipDir(p)) await walk(p, depth + 1)
        } else if (e.isFile() && !filter.shouldIgnoreFile(p)) {
          try {
            const st = await stat(p)
            out.set(p, `${st.mtimeMs}:${st.size}`)
          } catch {
            /* vanished */
          }
        }
      }
    }
    await walk(root, 0)
    for (const dir of extra) await walk(dir, 0)
    return out
  })
}

// ---- prompt building & dispatch parsing -----------------------------------------------------

const concreteDefaultModel = (cfg: ProfileConfig): string | null =>
  cfg.defaultModel && !isAutoModel(cfg.defaultModel) ? cfg.defaultModel : null

const modelText = (cfg: ProfileConfig, model: string | null): string =>
  (model && !isAutoModel(model) ? model : concreteDefaultModel(cfg)) ?? '默认模型'

function verdictOf(text: string): { status: 'PASS' | 'REJECT'; reason: string } | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1])
  const bare = [...text.matchAll(/\{[^{}]*"status"\s*:\s*"(?:PASS|REJECT)"[^{}]*\}/g)].map((m) => m[0])
  for (const c of [...blocks, ...bare].reverse()) {
    try {
      const v = JSON.parse(c)
      if (v?.status === 'PASS' || v?.status === 'REJECT') return { status: v.status, reason: String(v.reason ?? '') }
    } catch {
      /* not json */
    }
  }
  return null
}

export interface ParsedDispatchTask {
  account: string
  model?: string
  task: string
  access: DispatchAccess
  files: string[]
  mcp?: string[]
}

export interface ParsedDispatchSpec {
  mode: DispatchMode
  tasks: ParsedDispatchTask[]
}

/**
 * Parses the last ```agentswitch:dispatch``` block in a model reply.
 * Supports both legacy array syntax `[{ account, model?, task }]` (defaults to `serial` unless all items
 * explicitly declare `access: "read"`) and object syntax `{ mode: "parallel" | "serial", tasks: [...] }`.
 * Missing `access` conservatively defaults to `'write'`.
 */
export function parseDispatchSpec(text: string, maxTasks = MAX_DISPATCH): ParsedDispatchSpec {
  const limit = Math.max(2, Math.min(12, Math.floor(maxTasks)))
  const m = [...text.matchAll(/```(?:agentswitch|agentmux):dispatch\s*([\s\S]*?)```/g)].pop()
  if (!m) return { mode: 'serial', tasks: [] }
  try {
    const v = JSON.parse(m[1])
    let rawTasks: unknown[]
    let explicitMode: DispatchMode | null = null
    if (Array.isArray(v)) {
      rawTasks = v
    } else if (v && typeof v === 'object' && Array.isArray((v as Record<string, unknown>).tasks)) {
      const obj = v as Record<string, unknown>
      rawTasks = obj.tasks as unknown[]
      explicitMode = obj.mode === 'parallel' ? 'parallel' : 'serial'
    } else if (v && typeof v === 'object') {
      rawTasks = [v]
      explicitMode = (v as Record<string, unknown>).mode === 'parallel' ? 'parallel' : 'serial'
    } else {
      return { mode: 'serial', tasks: [] }
    }

    let allExplicitRead = rawTasks.length > 0
    const tasks: ParsedDispatchTask[] = []
    for (const item of rawTasks) {
      if (!item || typeof item !== 'object') continue
      const x = item as Record<string, unknown>
      if (typeof x.account !== 'string' || typeof x.task !== 'string' || !x.task.trim()) continue
      const isExplicitRead = x.access === 'read'
      if (!isExplicitRead) allExplicitRead = false
      const mcp = Array.isArray(x.mcp)
        ? x.mcp.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim()).slice(0, 20)
        : typeof x.mcp === 'string' && x.mcp.trim()
          ? [x.mcp.trim()]
          : []
      tasks.push({
        account: x.account.trim(),
        ...(typeof x.model === 'string' && x.model.trim() ? { model: x.model.trim() } : {}),
        task: x.task.trim(),
        access: isExplicitRead ? 'read' : 'write',
        files: normalizeTaskFiles(x.files),
        ...(mcp.length ? { mcp } : {})
      })
      if (tasks.length >= limit) break
    }

    const mode: DispatchMode = explicitMode ?? (tasks.length > 1 && allExplicitRead ? 'parallel' : 'serial')
    return { mode, tasks }
  } catch {
    return { mode: 'serial', tasks: [] }
  }
}

export function dispatchOf(text: string, maxTasks = MAX_DISPATCH): ParsedDispatchTask[] {
  return parseDispatchSpec(text, maxTasks).tasks
}

/** @mentions with their position in the text (outside code), in text order. */
function mentionMarks(req: RunRequest): { ref: RunAgentRef; i: number; end: number }[] {
  const plain = maskCode(req.text)
  return req.mentions
    .filter((r) => hasProfile(r.profileId))
    .map((ref) => {
      const cfg = getConfig(ref.profileId)
      const i = plain.indexOf('@' + cfg.name)
      if (i >= 0) return { ref, i, end: i + cfg.name.length + 1 }
      const alias = cfg.kind === 'kiro' ? kiroMentions(plain).next().value : undefined
      return { ref, i: alias?.index ?? -1, end: alias ? alias.index! + alias[0].length : -1 }
    })
    .filter((m) => m.i >= 0)
    .sort((a, b) => a.i - b.i)
}

/**
 * The message opens with an @mention ("@B 做…", "@A 做步骤 1 @B 做步骤 2"): the user is naming
 * who does what. A mention after real instructions ("写好提示词让 @B 出图，再审核导入") is not.
 */
function startsWithMention(req: RunRequest): boolean {
  const marks = mentionMarks(req)
  return marks.length > 0 && marks[0].i === req.text.search(/\S/)
}

/** Splits "@A 写提示词，然后让 @B 出图" into per-mention tasks, in text order. */
function mentionTasks(req: RunRequest): { ref: RunAgentRef; task: string }[] {
  const marks = mentionMarks(req)
  const PUNCT = /^[\s，,。、；;]+|[\s，,。、；;]+$/g
  return marks.map((m, k) => {
    let seg = req.text.slice(m.end, k + 1 < marks.length ? marks[k + 1].i : undefined).replace(/^\([^)]*\)/, '')
    seg = seg.replace(PUNCT, '').replace(/^(然后|再|并且|最后|接着)?(让|由|请)?/, '').replace(/(然后|再|并且|最后|接着)?(让|由|请)?$/, '').replace(PUNCT, '')
    return { ref: m.ref, task: seg || '协助完成用户的请求' }
  })
}

const copyAttachment = limitConcurrency(4)

async function readHandoffPreview(path: string | null | undefined): Promise<string> {
  if (!path) return ''
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (!(await file.stat()).isFile()) return ''
      const buffer = Buffer.alloc(HANDOFF_DOC_CHARS * 4 + 4)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const text = buffer.toString('utf8', 0, bytesRead)
      return text.length > HANDOFF_DOC_CHARS ? text.slice(0, HANDOFF_DOC_CHARS) + '\n…（已截断，完整内容见文件）' : text
    } finally {
      await file.close()
    }
  } catch {
    return ''
  }
}

export class Orchestrator {
  private turns = new Map<string, Turn>() // by threadId
  private busy = new Map<ProfileId, number>()
  private readonly rateLimited = new Map<ProfileId, RateLimitState>()

  constructor(
    private emit: (e: ChatEvent) => void,
    private log: (profileId: ProfileId, text: string) => void,
    private onState: () => void,
    readonly checkpoints = new Checkpoints(app.getPath('userData')),
    private onRateLimitCleared?: (id: ProfileId) => void,
    readonly stallWatchdog?: StallWatchdog
  ) {}

  markRateLimited(id: ProfileId, resetAt?: number | null, reason?: string | null, now = Date.now()): void {
    const existing = this.getRateLimit(id, now)
    const until = resetAt != null && resetAt > now ? resolveRateLimitUntil(resetAt, now) :
      existing?.until ?? resolveRateLimitUntil(null, now)
    this.rateLimited.set(id, { until, reason: reason ?? existing?.reason ?? null })
  }

  getRateLimit(id: ProfileId, now = Date.now()): RateLimitState | null {
    const entry = this.rateLimited.get(id)
    if (entry && entry.until > now) return entry
    this.clearRateLimit(id)
    return null
  }

  isRateLimited(id: ProfileId, now = Date.now()): boolean {
    return this.getRateLimit(id, now) !== null
  }

  clearRateLimit(id: ProfileId): void {
    this.rateLimited.delete(id)
  }

  pruneExpiredRateLimits(now = Date.now()): void {
    for (const id of this.rateLimited.keys()) this.getRateLimit(id, now)
  }

  nextRateLimitExpiry(now = Date.now()): number | null {
    this.pruneExpiredRateLimits(now)
    let next = Infinity
    for (const entry of this.rateLimited.values()) next = Math.min(next, entry.until)
    return Number.isFinite(next) ? next : null
  }

  isRunning = (id: ProfileId): boolean => (this.busy.get(id) ?? 0) > 0
  hasActiveTurn = (threadId: string): boolean => this.turns.has(threadId)

  /**
   * Unbinds all active native CLI sessions for `threadId` after a conversation rewind so the next
   * turn starts fresh CLI sessions with P0-3 budgeted handoff instead of resuming truncated history.
   */
  clearThreadSessions(threadId: string): boolean {
    return this.unbindSessions(threadId, (profileId) => !hasProfile(profileId) || shouldUnbindSessionsOnRewind(getConfig(profileId).kind))
  }

  /**
   * 「新开会话并交接核心上下文」: unbinds these accounts' native sessions of `threadId` (the chat
   * history stays), so their next turn starts a fresh CLI session with the P0-3 budgeted handoff
   * (16k + read_thread) instead of resuming a long, expensive context.
   */
  compactThreadSessions(threadId: string, profileIds: ProfileId[]): boolean {
    if (this.turns.has(threadId)) return false
    const only = new Set(profileIds)
    return this.unbindSessions(threadId, (profileId) => only.has(profileId))
  }

  private unbindSessions(threadId: string, shouldUnbind: (profileId: ProfileId) => boolean): boolean {
    const f = sessionsFile(threadId)
    const previous = loadSessions(threadId)
    const activeEntries = Object.entries(previous.sessions ?? {}).filter(([id, sid]) => !!sid && shouldUnbind(id))
    const hasModelsToClear = Object.keys(previous.models ?? {}).some(shouldUnbind)
    const prefix = `${threadId}:`
    let clearedLocks = false
    for (const key of [...this.sessionMcp.keys()]) {
      if (key.startsWith(prefix) && shouldUnbind(key.slice(prefix.length))) {
        this.sessionMcp.delete(key)
        clearedLocks = true
      }
    }
    for (const key of [...this.sessionModel.keys()]) {
      if (key.startsWith(prefix) && shouldUnbind(key.slice(prefix.length))) {
        this.sessionModel.delete(key)
        clearedLocks = true
      }
    }
    if (!activeEntries.length && !hasModelsToClear) return clearedLocks
    for (const [id, sid] of activeEntries) {
      this.sentSystem.delete(sid)
      this.sessionMcp.delete(`${threadId}:${id}`)
      this.sessionModel.delete(`${threadId}:${id}`)
    }
    const next = clearActiveSessions(previous, shouldUnbind)
    mkdirSync(join(f, '..'), { recursive: true })
    writeFileSync(f, JSON.stringify(next, null, 2))
    return true
  }

  async start(req: RunRequest): Promise<void> {
    if (this.turns.has(req.threadId)) throw new Error(t('main.busy'))
    if (!hasProfile(req.driver.profileId)) throw new Error(t('main.noDriver'))

    if (req.projectDir && !req.allowMissingProject)
      if (!isAbsolute(req.projectDir) || !existsSync(req.projectDir) || !statSync(req.projectDir).isDirectory()) throw new Error(t('main.noProject', { dir: req.projectDir }))
    const cwd = threadCwd(req.threadId, req.projectDir)
    if (this.checkpoints.isRestoring(cwd)) throw new Error(t('checkpoint.restoring'))
    const canReadReviewCode = !!req.reviewNotes?.length && !!req.projectDir && existsSync(cwd) &&
      isAllowedEditorWorkspace(realpathSync(cwd))
    allowRoot(cwd)
    const base = join(cwd, '.agentswitch')
    mkdirSync(base, { recursive: true })
    // self-ignoring: run artefacts never show up in the project's git status
    if (!existsSync(join(base, '.gitignore'))) writeFileSync(join(base, '.gitignore'), '*\n')
    const runDir = join(base, 'runs', req.turnId.replace(/[^\w-]/g, ''))
    const outDir = join(base, 'outputs', req.turnId.replace(/[^\w-]/g, ''))
    mkdirSync(join(runDir, 'attachments'), { recursive: true })
    mkdirSync(outDir, { recursive: true })

    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const checkpoint = this.checkpoints.begin(req.threadId, req.turnId, cwd).catch(() => {})
    const turn: Turn = {
      req,
      cwd,
      runDir,
      outDir,
      attachments: [],
      serializedText: req.text,
      done,
      resolveDone,
      checkpoint,
      taskWrite: Promise.resolve(),
      steps: [],
      idx: 0,
      running: new Map(),
      stoppedSteps: new Set(),
      preparing: true,
      parallelBatchRunning: false,
      stopped: false,
      paused: null,
      retryBudget: MAX_RETRIES,
      dispatchRound: 0,
      batchMerges: [],
      counter: 0,
      named: []
    }
    this.turns.set(req.threadId, turn)
    let resolved: Awaited<ReturnType<Orchestrator['resolveAttachments']>>
    try {
      resolved = await this.resolveAttachments(req, cwd, runDir)
      if (!turn.stopped && req.reviewNotes?.length) {
        turn.reviewNotesPrompt = await reviewNotesPrompt(canReadReviewCode ? cwd : null, req.reviewNotes, app.getPath('userData'), req.threadId)
      }
    } catch (error) {
      this.end(turn, turn.stopped ? 'stopped' : 'error')
      if (!turn.stopped) throw error
      return
    } finally {
      turn.preparing = false
    }
    if (turn.stopped) return this.end(turn, 'stopped')
    if (!hasProfile(req.driver.profileId)) {
      this.end(turn, 'error')
      throw new Error(t('main.noDriver'))
    }
    const { attachments, archivedAttachments, serializedText, body } = resolved
    turn.attachments = attachments
    turn.serializedText = serializedText
    const worktree = readThreadWorktree(threadWorktreesRoot(), req.threadId, req.projectDir)
    this.emit({ kind: 'turn-start', threadId: req.threadId, turnId: req.turnId, cwd,
      ...(archivedAttachments.length && { archivedAttachments }),
      ...(worktree && worktree.cwd === cwd && { worktree: worktree.meta }) })

    const driver = req.driver
    if (req.mode === 'handoff') {
      this.add(turn, { profileId: driver.profileId, model: driver.model, task: '生成交接文档', kind: 'own', dispatchedBy: null, allowDispatch: false })
      this.writeTask(turn)
      void checkpoint.then(() => this.next(turn))
      return
    }
    const driverConfig = getConfig(driver.profileId)
    if (req.planFirst === true && driverConfig.kind === 'claude' && driverConfig.claudeTransport === 'stream') {
      // A planning turn cannot dispatch other accounts ahead of the plan approval.
      this.add(turn, { profileId: driver.profileId, model: driver.model, task: serializedText, kind: 'own', dispatchedBy: null, allowDispatch: false })
      this.writeTask(turn)
      void checkpoint.then(() => this.next(turn))
      return
    }
    const routed = { ...req, text: body }
    const tasks = mentionTasks(routed)
    const others = tasks.filter((t) => t.ref.profileId !== driver.profileId)
    if (!others.length || !startsWithMention(routed)) {
      // the driver goes first; accounts named mid-sentence are its collaborators for this turn
      turn.named = others.map((t) => t.ref).filter((r, i, a) => a.findIndex((x) => x.profileId === r.profileId) === i)
      const multi = turn.named.length > 0 || req.participants.filter((p) => p !== driver.profileId && hasProfile(p)).length > 0
      this.add(turn, { profileId: driver.profileId, model: driver.model, task: serializedText, kind: 'own', dispatchedBy: null, allowDispatch: multi })
    } else {
      // the user named who does what, in order: nobody "dispatched" these steps
      for (const t of tasks)
        this.add(turn, {
          profileId: t.ref.profileId,
          model: t.ref.model ?? (t.ref.profileId === driver.profileId ? driver.model : null),
          task: t.task,
          kind: 'mention',
          dispatchedBy: null,
          allowDispatch: false
        })
      this.add(turn, { profileId: driver.profileId, model: driver.model, task: '', kind: 'summary', dispatchedBy: null, allowDispatch: false })
    }
    this.writeTask(turn)
    void checkpoint.then(() => this.next(turn))
  }

  private async resolveAttachments(req: RunRequest, cwd: string, runDir: string) {
    const archivedAttachments: { from: string; to: string }[] = []
    const files = new Map<string, ResolvedRunAttachment>()
    const references: ResolvedRunAttachment[] = []
    const realFile = async (path: string | undefined): Promise<string | null> => {
      if (!path || !isAbsolute(path)) return null
      try {
        const real = await realpath(path)
        return (await stat(real)).isFile() ? real : null
      } catch {
        return null
      }
    }
    if (!req.attachments.length) return { attachments: [], archivedAttachments, serializedText: req.text, body: req.text }
    const realCwd = await realpath(cwd)
    const stageDir = join(app.getPath('userData'), 'staging')
    let staging = stageDir
    try { staging = await realpath(stageDir) } catch { /* No in-memory uploads have been staged yet. */ }

    for (const input of req.attachments) {
      if (!isAbsolute(input.path) || input.path.includes('\0')) continue
      const real = await realFile(input.path) ?? await realFile(input.fallbackPath)
      const key = real ?? resolve(input.path)
      const label = attachmentRefLabel(input)
      let attachment = files.get(key)
      if (!attachment) {
        let absPath = key
        const staged = !!real && isInside(staging, real)
        const root = real ? realCwd : cwd
        const localPath = isInside(root, key) ? relative(root, key).split(sep).join('/') : undefined
        // Re-sending a staged upload uses the retained archive as an external attachment.
        const archived = localPath && /^\.agentswitch\/runs\/[^/]+\/attachments\//.test(localPath)
        const relativePath = staged || archived ? undefined : localPath
        if (staged) {
          try {
            let name = basename(input.name || key).replace(/[/\\\x00-\x1f]/g, '_') || 'file'
            if (name === '.' || name === '..') name = 'file'
            let target = join(runDir, 'attachments', name)
            while (existsSync(target)) {
              target = join(runDir, 'attachments', `${basename(name, extname(name))}-${uid().slice(0, 4)}${extname(name)}`)
            }
            await copyAttachment(() => copyFile(key, target, constants.COPYFILE_EXCL))
            absPath = target
          } catch (error) {
            this.log(req.driver.profileId, `[attachments] archive ${input.path}: ${String(error)}\n`)
          }
        }
        attachment = {
          name: input.name, absPath, promptPath: relativePath || absPath, scope: relativePath ? 'workspace' : 'external',
          relativePath, refLabel: label, isImage: !!real && input.isImage
        }
        files.set(key, attachment)
      }
      if (attachment.absPath !== key) archivedAttachments.push({ from: input.path, to: attachment.absPath })
      references.push({ ...attachment, name: input.name, refLabel: label, relativePath: input.relativePath ?? attachment.relativePath })
    }
    const { text: serializedText, body } = serializePromptWithAttachments(req.text, references)
    return { attachments: [...files.values()], archivedAttachments, serializedText, body }
  }

  /** Turns still in flight (a reloaded window re-attaches to them instead of marking them stopped). */
  active(): { threadId: string; turnId: string; running: string[]; pauseReason: string | null }[] {
    return [...this.turns.values()].map((t) => ({
      threadId: t.req.threadId, turnId: t.req.turnId,
      running: t.steps.filter((s) => s.status === 'running').map((s) => s.id),
      pauseReason: t.paused?.reason ?? null
    }))
  }

  activeProjects(): { threadId: string; dir: string }[] {
    return [...this.turns.values()].filter((turn) => turn.req.projectDir).map((turn) => ({ threadId: turn.req.threadId, dir: turn.cwd }))
  }

  isWorkspaceBusy(threadId: string, root: string): boolean {
    return [...this.turns.values()].some((turn) => {
      if (turn.req.threadId === threadId) return true
      try {
        const cwd = realpathSync(turn.cwd)
        return isInside(root, cwd) || isInside(cwd, root)
      } catch {
        return false
      }
    })
  }

  async stopAndWait(threadId: string): Promise<void> {
    const turn = this.turns.get(threadId)
    if (!turn) return
    this.stop(threadId)
    await turn.done
  }

  /**
   * Aborts an individual running or queued subtask without terminating sibling tasks in a parallel batch.
   */
  stopStep(threadId: string, stepId: string, force = false): boolean {
    const turn = this.turns.get(threadId)
    if (!turn || turn.ending) return false
    const step = turn.steps.find((s) => s.id === stepId)
    if (!step || (step.status !== 'running' && step.status !== 'queued')) return false
    turn.stoppedSteps.add(stepId)
    const active = turn.running.get(stepId)
    if (active) {
      active.abort.abort()
      active.handle?.kill(force)
      return true
    }
    if (step.status === 'queued') {
      step.status = 'stopped'
      void this.writeTask(turn)
      this.emit({
        kind: 'step-end',
        threadId: turn.req.threadId,
        turnId: turn.req.turnId,
        stepId: step.id,
        status: 'stopped',
        marks: readMarks(step.text)
      })
      return true
    }
    return false
  }

  restartStalledStep(threadId: string, stepId: string): boolean {
    const turn = this.turns.get(threadId)
    const step = turn?.steps.find((entry) => entry.id === stepId)
    if (!turn || !step || turn.ending || turn.stopped || turn.stoppedSteps.has(stepId) ||
        !hasProfile(step.profileId) || !this.stallWatchdog?.current().some((entry) => entry.threadId === threadId && entry.stepId === stepId)) return false
    if (!this.stopStep(threadId, stepId)) return false
    const { profileId, model, task, kind, dispatchedBy, allowDispatch, review, retry, feedback, access, files } = step
    this.add(turn, { profileId, model, task, kind, dispatchedBy, allowDispatch, review, retry, feedback, access, files,
      ...(step.batchMode === 'parallel' ? { batchMode: 'parallel', batchId: 'batch-retry-' + uid() } : {}) },
    turn.parallelBatchRunning ? turn.idx : turn.idx + 1)
    return true
  }

  /** The running step that can take extra user input right now (only when exactly one step runs). */
  private steerTarget(threadId: string): { turn: Turn; stepId: string; handle: RunHandle } | null {
    const turn = this.turns.get(threadId)
    if (!turn || turn.ending || turn.stopped || turn.running.size !== 1) return null
    const [[stepId, entry]] = [...turn.running]
    if (turn.stoppedSteps.has(stepId) || !entry.handle?.canSteer?.() || !entry.handle.steer) return null
    return { turn, stepId, handle: entry.handle }
  }

  canSteer(threadId: string): boolean {
    return !!this.steerTarget(threadId)
  }

  /** Sends text into the running turn (Codex turn/steer, Claude stream-json). False: not accepted. */
  async steer(threadId: string, text: string): Promise<boolean> {
    const target = this.steerTarget(threadId)
    if (!target || !text.trim()) return false
    if (!await target.handle.steer!(text)) return false
    const { turn, stepId } = target
    this.emit({ kind: 'agent', threadId: turn.req.threadId, turnId: turn.req.turnId, stepId, event: { t: 'notice', message: t('chat.steered', { text: text.length > 500 ? `${text.slice(0, 500)}…` : text }) } })
    return true
  }

  stop(threadId: string, force = false): void {
    const turn = this.turns.get(threadId)
    if (!turn) return
    turn.stopped = true
    if (turn.running.size > 0) {
      for (const [stepId, entry] of turn.running) {
        turn.stoppedSteps.add(stepId)
        entry.abort.abort()
        entry.handle?.kill(force)
      }
    } else if (!turn.preparing && !turn.parallelBatchRunning && !turn.steps.some((s) => s.status === 'running')) {
      this.end(turn, 'stopped')
    }
  }

  abortProfile(id: ProfileId): void {
    for (const [threadId, turn] of this.turns) {
      if (turn.ending) continue
      const runningForProfile = [...turn.running.entries()].filter(([, entry]) => entry.profileId === id)
      const queuedForProfile = turn.steps.slice(turn.idx).some((step) => step.profileId === id && step.status === 'queued')
      if (!runningForProfile.length && !queuedForProfile) continue
      const isParallelBatch = turn.running.size > 1 || runningForProfile.some(([sid]) => {
        const st = turn.steps.find((s) => s.id === sid)
        return st?.batchMode === 'parallel'
      })
      if (isParallelBatch && turn.req.driver.profileId !== id) {
        for (const [stepId] of runningForProfile) {
          this.stopStep(threadId, stepId, true)
        }
      } else {
        turn.abortedProfile = id
        this.stop(threadId, true)
      }
    }
    this.clearRateLimit(id)
    this.busy.delete(id)
  }

  resume(threadId: string, turnId: string, action: 'retry' | 'skip' | 'stop'): void {
    const turn = this.turns.get(threadId)
    if (!turn || turn.req.turnId !== turnId || !turn.paused) return
    const { reviewIdx } = turn.paused
    turn.paused = null
    if (action === 'stop') return this.end(turn, 'stopped')
    if (action === 'retry') {
      turn.retryBudget += MAX_RETRIES
      this.requeueRetry(turn, reviewIdx, turn.steps[reviewIdx].feedback ?? '')
    }
    turn.idx = reviewIdx + 1
    void this.next(turn)
  }

  // ---- internals ---------------------------------------------------------------------------

  private resolveStepAutoModel(
    turn: Turn,
    s: Pick<Step, 'profileId' | 'model' | 'autoRouted' | 'task' | 'kind' | 'access' | 'files'>
  ): { model: string | null; autoRouted?: AutoRouteMeta } {
    const cfg = getConfig(s.profileId)
    if (s.autoRouted && (!s.model || !isAutoModel(s.model))) {
      return { model: s.model, autoRouted: s.autoRouted }
    }
    const isColdDispatch = s.kind === 'dispatch'
    const driverAuto =
      isAutoModel(turn.req.driver.model) ||
      (!turn.req.driver.model && hasProfile(turn.req.driver.profileId) && isAutoModel(getConfig(turn.req.driver.profileId).defaultModel))
    const wantsAuto =
      isAutoModel(s.model) ||
      (!s.model && isAutoModel(cfg.defaultModel)) ||
      (isColdDispatch && !s.model && driverAuto)
    const sessionKey = `${turn.req.threadId}:${cfg.id}`

    if (!wantsAuto) {
      const explicit = s.model && !isAutoModel(s.model) ? s.model : null
      if (!isColdDispatch && explicit) this.sessionModel.delete(sessionKey)
      return { model: explicit }
    }

    if (isColdDispatch) {
      const decision = routeModel({
        cfg,
        text: s.task || turn.req.text,
        stepKind: 'dispatch',
        access: s.access,
        files: s.files,
        hasAttachments: false,
        lockedModel: null,
        resuming: false
      })
      return {
        model: decision.model,
        autoRouted: { tier: decision.tier, reason: decision.reason }
      }
    }

    const sessions = loadSessions(turn.req.threadId)
    const previousDriver = [...turn.req.transcript].reverse().find((entry) => entry.driverId)?.driverId
    const ranThisTurn = turn.steps.some((previous) => previous.profileId === cfg.id && previous.status === 'done')
    const takingOver = cfg.id === turn.req.driver.profileId && !!previousDriver && previousDriver !== cfg.id && !ranThisTurn
    const memLocked = this.sessionModel.get(sessionKey)
    const diskLocked =
      !memLocked &&
      sessions.scope === turn.req.sessionScope &&
      sessions.sessions?.[cfg.id] &&
      sessions.models?.[cfg.id] &&
      !isAutoModel(sessions.models[cfg.id])
        ? sessions.models[cfg.id]!
        : null
    const lockedCandidate = memLocked?.model ?? diskLocked
    const canKeepLock =
      !turn.req.handoffDoc &&
      !!lockedCandidate &&
      (ranThisTurn ||
        (sessions.scope === turn.req.sessionScope &&
          !!canResume(sessions, cfg.id, cfg.kind, lockedCandidate, turn.req.transcript, takingOver)))

    const decision = routeModel({
      cfg,
      text: s.task || turn.req.text,
      stepKind: s.kind,
      access: s.access,
      files: s.files,
      hasAttachments: turn.attachments.length > 0,
      lockedModel: canKeepLock ? lockedCandidate : null,
      resuming: canKeepLock
    })
    const autoRouted: AutoRouteMeta =
      decision.locked && memLocked ? memLocked.autoRouted : { tier: decision.tier, reason: decision.reason }
    if (decision.model && !isAutoModel(decision.model)) {
      this.sessionModel.set(sessionKey, { model: decision.model, autoRouted })
    }
    return { model: decision.model, autoRouted }
  }

  private add(
    turn: Turn,
    s: Omit<Step, 'id' | 'n' | 'review' | 'retry' | 'feedback' | 'status' | 'text' | 'outputs'> & {
      retry?: number
      feedback?: string | null
      review?: boolean
    },
    at?: number
  ): Step {
    const routed = this.resolveStepAutoModel(turn, s)
    const step: Step = {
      id: uid(),
      n: ++turn.counter,
      review: s.review ?? (s.kind !== 'summary' && s.kind !== 'own' && REVIEW_RE.test(s.task)),
      retry: s.retry ?? 0,
      feedback: s.feedback ?? null,
      status: 'queued',
      text: '',
      outputs: [],
      ...s,
      model: routed.model,
      ...(routed.autoRouted ? { autoRouted: routed.autoRouted } : {})
    } as Step
    if (at === undefined) turn.steps.push(step)
    else turn.steps.splice(at, 0, step)
    const cfg = getConfig(step.profileId)
    const by = step.dispatchedBy && hasProfile(step.dispatchedBy) ? getConfig(step.dispatchedBy) : null
    this.emit({
      kind: 'step-add',
      threadId: turn.req.threadId,
      turnId: turn.req.turnId,
      stepId: step.id,
      profileId: step.profileId,
      name: cfg.name,
      profileKind: cfg.kind,
      model: step.model || concreteDefaultModel(cfg),
      ...(step.autoRouted ? { autoRouted: step.autoRouted } : {}),
      dispatchedBy: by ? { profileId: by.id, name: by.name, profileKind: by.kind } : null,
      retry: step.retry,
      review: step.review,
      after: at === undefined ? null : (turn.steps[at - 1]?.id ?? null),
      ...(step.batchId ? { batchId: step.batchId } : {}),
      ...(step.batchMode ? { batchMode: step.batchMode } : {}),
      ...(step.access ? { access: step.access } : {}),
      ...(step.files?.length ? { files: step.files } : {}),
      ...(step.worktreeIsolated !== undefined ? { worktreeIsolated: step.worktreeIsolated } : {})
    })
    return step
  }

  private writeTask(turn: Turn): Promise<void> {
    const task = {
      turnId: turn.req.turnId,
      threadId: turn.req.threadId,
      cwd: turn.cwd,
      userText: turn.serializedText,
      attachments: turn.attachments.map((a) => a.absPath),
      outputsDir: turn.outDir,
      steps: turn.steps.map((s) => ({
        n: s.n,
        account: hasProfile(s.profileId) ? getConfig(s.profileId).name : s.profileId,
        profileId: s.profileId,
        model: s.model,
        kind: s.kind,
        task: s.task,
        review: s.review,
        retry: s.retry,
        status: s.status,
        ...(s.batchId ? { batchId: s.batchId, batchMode: s.batchMode, access: s.access, files: s.files, worktreeIsolated: s.worktreeIsolated } : {}),
        ...(s.error ? { error: s.error } : {}),
        output: s.status === 'done' ? `step-${s.n}.md` : null,
        files: s.outputs
      })),
      ...(turn.batchMerges.length ? { batchMerges: turn.batchMerges } : {})
    }
    const contents = JSON.stringify(task, null, 2)
    turn.taskWrite = turn.taskWrite.then(() => writeFile(join(turn.runDir, 'task.json'), contents)).catch(() => {
      /* project dir may have become read-only */
    })
    return turn.taskWrite
  }

  private end(turn: Turn, status: 'done' | 'stopped' | 'error'): void {
    if (turn.ending || this.turns.get(turn.req.threadId) !== turn) return
    turn.ending = Promise.all([turn.checkpoint, this.writeTask(turn)])
      .then(() => this.checkpoints.finish(turn.req.threadId, turn.req.turnId))
      .catch(() => {})
      .then(() => {
        invalidateFileIndex(turn.cwd)
        this.turns.delete(turn.req.threadId)
        turn.resolveDone()
        this.emit({ kind: 'turn-end', threadId: turn.req.threadId, turnId: turn.req.turnId, status })
      })
  }

  private requeueRetry(turn: Turn, reviewIdx: number, reason: string): void {
    const review = turn.steps[reviewIdx]
    // the step being reviewed: nearest earlier non-review, non-summary step
    let prevIdx = reviewIdx - 1
    while (prevIdx >= 0 && (turn.steps[prevIdx].review || turn.steps[prevIdx].kind === 'summary')) prevIdx--
    if (prevIdx < 0) return
    const prev = turn.steps[prevIdx]
    const retry = review.retry + 1
    this.add(turn, { profileId: prev.profileId, model: prev.model, task: prev.task, kind: prev.kind === 'own' ? 'mention' : prev.kind, dispatchedBy: prev.dispatchedBy, allowDispatch: false, retry, feedback: reason, review: false }, reviewIdx + 1)
    this.add(turn, { profileId: review.profileId, model: review.model, task: review.task, kind: review.kind, dispatchedBy: review.dispatchedBy, allowDispatch: false, retry, review: true }, reviewIdx + 2)
  }

  /**
   * Engines that get the system text inlined into the user message (codex, reasonix, agy -p) keep it
   * in their session history. Per resumed session: the fixed part it already holds, and how many
   * turns ago it was sent (resent now and then: context compaction may have dropped it).
   */
  private sentSystem = new Map<string, { fixed: string; turns: number }>()
  /** MCP allowlist locked at session creation (`${threadId}:${profileId}`) to protect prompt prefix cache. */
  private sessionMcp = new Map<string, string[]>()
  /** Auto-routed sub-model locked at session creation (`${threadId}:${profileId}`) to protect prompt cache. */
  private sessionModel = new Map<string, { model: string; autoRouted: AutoRouteMeta }>()

  private prompt(turn: Turn, step: Step, recap: string, resuming: boolean, handoffPreview: string, effectiveCwd: string, cfg: ProfileConfig, readOnly: boolean, relays?: ReadonlyMap<string, RelayDocument>): StepPrompt {
    const caps = getProviderCapabilities(cfg.kind)
    const useAbsoluteSharedDirs = effectiveCwd !== turn.cwd
    const rel = (p: string): string => (useAbsoluteSharedDirs ? p : (relative(turn.cwd, p) || '.'))
    const permStyle = caps.permissionPromptStyle
    const interactiveAcp = caps.supportsInteractiveTransport && cfg.agyTransport === 'acp'
    const sys: string[] = [
      `你在 AgentSwitch 中工作：一个把多个 AI 模型放进同一对话协作的桌面应用。你的身份：${cfg.name}（${KIND_LABEL[cfg.kind]} · ${modelText(cfg, step.model)}）。`,
      `项目目录（当前工作目录）：${turn.cwd}`,
      '每轮的交接目录、产出目录和回复语言见用户消息末尾的「本轮环境」。',
      readOnly
        ? '当前授权：只读。只可查看项目，不得修改文件或执行会改变状态的命令。'
        : cfg.autoApprove === 'full'
        ? (permStyle === 'reasonix'
          ? '当前授权：Reasonix 跳过权限审批，命令仍遵循 Reasonix 自身的沙箱设置。'
          : '当前授权：完全放行，可以执行命令。')
        : cfg.autoApprove === 'cli'
          ? (permStyle === 'reasonix'
            ? '当前授权：沿用 Reasonix 自身的权限设置。无交互模式下遇到权限拒绝时，请说明原因。'
            : '当前授权：沿用 CLI 自身的权限设置（与用户在终端中使用时相同），可以按需执行命令；被拒绝的操作说明原因，让用户决定。')
          : permStyle === 'reasonix'
          ? '当前授权：Reasonix acceptEdits 模式会自动允许文件编辑，其他操作仍受 Reasonix 权限规则约束。无交互模式下遇到权限拒绝时，请说明原因。'
          : permStyle === 'workspace-sandbox'
          ? (cfg.kind === 'codex' && cfg.codexTransport === 'app-server'
            ? '当前授权：沙箱模式（workspace-write）。可以正常执行命令和读写项目内文件；需要联网或写项目以外的位置时，可以申请提升权限，用户会在对话里允许或拒绝；被拒绝时说明原因，不要反复重试。'
            : '当前授权：沙箱模式（workspace-write）。可以正常执行命令和读写项目内文件；沙箱内不能写项目以外的位置，也不能联网。')
          : interactiveAcp
          ? '当前授权：项目内的文件读写会自动允许；执行 shell 命令或修改项目以外的文件时，会在对话里请求用户确认。需要时可以直接调用命令工具，用户会在界面上允许或拒绝；被拒绝时说明原因，不要反复重试。'
          : '当前授权：只能读写项目内的文件，执行 shell 命令会被自动拒绝。请直接用文件读取 / 查看 / 编辑工具完成任务（图片可以直接用读取工具查看）；确实需要执行命令时，说明需要执行什么，让用户决定。'
    ]
    if (step.allowDispatch) {
      // the thread's participants with their defaults only: accounts and models @-named this turn
      // are listed in the prompt (「用户点名的协作者」), keeping this part the same every turn
      const others = turn.req.participants.filter((p) => p !== step.profileId && hasProfile(p)).map((p) => getConfig(p))
      sys.push(
        '',
        '## 可调度的其他参与模型',
        ...others.map((o) => `- account: "${o.id}" · ${o.name}（${KIND_LABEL[o.kind]}，默认子模型 ${o.defaultModel || 'CLI 默认'}）`),
        '仅当用户明确要求多模型协作、或任务明显需要其他参与模型配合时才调度；普通单轮问答直接回复即可。',
        '调度规则：',
        '1. 当多个子任务互不依赖或用户要求同时执行时，必须在同一个 agentswitch:dispatch 代码块中以 `"mode": "parallel"` 一次性派发，禁止拆成多轮逐个调用；',
        '2. 纯调研/代码审查/分析类子任务标注 `"access": "read"`；需要修改代码的子任务标注 `"access": "write"`，并通过 `"files"` 尽量划清互不重叠的文件或目录范围；',
        '3. 存在严格前后依赖的子任务使用 `"mode": "serial"`。',
        '4. `task` 写明目标与精确文件路径/行号，勿把无关大模块或全量审查打包进一次派发；',
        '5. 子任务改后先跑相关文件的定向测试/类型检查，勿反复全量构建或全量测试；',
        '6. 翻译、简单局部修改、信息检索等轻任务用 `model` 指定轻量子模型（如 Sonnet/Flash/Mini）。',
        '调度方法：先简要说明你的安排，然后在回复最后输出一个代码块（系统执行完毕后会把所有子任务结果交回给你汇总）：',
        '```agentswitch:dispatch',
        '{"mode": "parallel", "tasks": [{"account": "<account>", "model": "<可选子模型>", "task": "<交给它的具体任务>", "access": "write", "files": ["src/..."]}, {"account": "<account>", "task": "<只读调研或审查任务>", "access": "read"}]}',
        '```'
      )
    }

    const turnLines = [
      `本轮交接目录：${rel(turn.runDir)}/（task.json、用户附件、前序步骤的完整输出都在这里，可按需读取）。`,
      `如果你生成了新文件（尤其是图片等素材），请保存到 ${rel(turn.outDir)}/ 下，并在回复中用相对路径引用，图片用 Markdown 图片语法，例如 ![说明](${relative(turn.cwd, turn.outDir) || '.'}/name.png)。`,
      replyLanguage(turn.req.text)
    ]
    const parts: string[] = []
    if (recap) parts.push(resuming ? '## 你上次回复之后的对话（节选）' : '## 之前的对话（节选）', recap, '')
    if (turn.req.mode === 'handoff') {
      const to = turn.req.handoffTo && hasProfile(turn.req.handoffTo) ? getConfig(turn.req.handoffTo).name : '另一个模型'
      parts.push('## 用户消息', turn.serializedText, '', '## 你的任务', handoffPrompt(to))
      return stepPrompt(parts, sys, turnLines)
    }
    if (turn.req.handoffDoc) {
      parts.push(`## 交接文档（前一个模型写给你的，文件：${turn.req.handoffDoc}）`, handoffPreview || '（文件读取失败，请自行打开上面的路径）', '', '请先阅读交接文档，在此基础上继续。', '')
    }
    const prev = this.previousSteps(turn, step)
    if (prev.length) {
      parts.push('## 本轮前序步骤的结果')
      for (const s of prev) {
        const c = hasProfile(s.profileId) ? getConfig(s.profileId) : null
        const accountName = c ? `${c.name}（${modelText(c, s.model)}）` : s.profileId
        const statusTag = s.capped
          ? ` [状态：触顶中止 · ${dispatchCapText(s.capped)} · 未完成，改动未经验证${s.worktreeIsolated ? '（worktree 隔离，改动未自动合并，diff 与副本已保存在交接目录）' : ''}]`
          : s.status === 'error'
          ? ` [状态：失败${s.error ? ` · ${s.error}` : ''}]`
          : s.status === 'stopped'
            ? ' [状态：已单独中止]'
            : ''
        const txt = stripMarks(s.text)
        const packet = relays?.get(s.id)
        const body = packet
          ? [formatRelayForPrompt(packet, i18nState().locale), txt.slice(0, 1500)].filter(Boolean).join('\n\n')
          : txt.length > PREV_STEP_CHARS ? txt.slice(0, PREV_STEP_CHARS) + `\n…（已截断，完整内容见 ${rel(join(turn.runDir, `step-${s.n}.md`))}）` : txt
        parts.push(
          `### 第 ${s.n} 步 · ${accountName}${statusTag}${s.task && s.kind !== 'own' ? `：${s.task}` : ''}`,
          body || (s.status === 'error' ? `（执行出错：${s.error || '未知错误'}）` : s.status === 'stopped' ? '（该子任务已被用户中止）' : '（无文字输出）')
        )
        const cappedFiles = s.capped
          ? (s.outputs.length ? s.outputs.map((p) => relative(turn.cwd, p) || p) : (s.relayFiles ?? []).map((f) => `${f.path} (${f.status})`))
          : []
        if (s.capped) {
          parts.push(cappedFiles.length ? '触顶前已改文件：' : '触顶前已改文件：无', ...cappedFiles.map((p) => `- ${p}`))
        } else if (!packet && s.outputs.length) {
          parts.push('产出与改动文件：', ...s.outputs.map((p) => `- ${relative(turn.cwd, p) || p}`))
        }
        parts.push('')
      }
      if (turn.batchMerges.length) {
        for (const report of turn.batchMerges) {
          if (!report.appliedFiles.length && !report.conflicts.length) continue
          parts.push(`### 并行批次合并状态（${report.batchId}）`)
          if (report.appliedFiles.length) {
            parts.push(`已无冲突落盘文件（${report.appliedFiles.length} 个）：${report.appliedFiles.join(', ')}`)
          }
          if (report.conflicts.length) {
            parts.push('检测到写冲突或未验证改动（未覆盖主工作区文件，各子任务副本与 diff 已保存在交接目录）：')
            for (const c of report.conflicts) {
              const reasonText = c.reason === 'overlap' ? '多个并行写任务修改了同一文件' : c.reason === 'capped' ? '子任务触顶中止，改动未经验证，未自动合并' : '执行期间主工作区该文件被外部修改'
              const copies = c.savedCopies
                .map((sc) => `${sc.accountName}: diff=${rel(sc.diffPath)}${sc.copyPath ? `, copy=${rel(sc.copyPath)}` : ''}`)
                .join('；')
              parts.push(`- \`${c.path}\`（${reasonText}）：${copies}`)
            }
          }
          parts.push('')
        }
      }
    }
    if (turn.req.quote?.excerpt) {
      const quoted = turn.req.quote.excerpt
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\n')
      parts.push(`## 引用的消息（来自 ${turn.req.quote.author}）`, quoted, '')
    }
    if (turn.reviewNotesPrompt) parts.push(turn.reviewNotesPrompt, '')
    if (step.kind === 'own') {
      parts.push('## 用户消息', turn.serializedText)
      if (step.allowDispatch && turn.named.length)
        parts.push(
          '',
          '## 用户点名的协作者',
          ...turn.named.map((r) => {
            const c = getConfig(r.profileId)
            return `- account: "${c.id}" · ${c.name}${r.model ? `（指定子模型：${r.model}，调度时请在 model 字段填写它）` : ''}`
          }),
          '用户在消息中指定了上述协作者。请按用户描述推进：若各协作者任务互不依赖或用户要求并行执行，请在同一个 agentswitch:dispatch 代码块中以 `"mode": "parallel"` 一次性派发；若存在先后依赖，先完成由你负责的前置部分，再用 agentswitch:dispatch 派发（任务写清楚、可直接执行，带上你准备好的内容或文件路径）；用户要求的后续收尾步骤（例如审核、合并冲突处理、导入项目）不要派给对方——对方完成后，系统会把结果交回给你，由你继续完成。'
        )
    } else if (step.kind === 'summary')
      parts.push(
        '## 用户原始消息',
        turn.serializedText,
        '',
        '## 你的任务',
        step.allowDispatch
          ? '以上是本轮其他模型的结果，现在轮到你审核与收尾。如果存在未决写冲突（见「并行批次合并状态」），请读取交接目录中的冲突副本/diff 并融合落盘；如果某个子任务失败或产出明显不合格确需对方返工，你可以再次输出一个 agentswitch:dispatch 代码块打回修改；如果所有结果合格或只需你自行修正收尾，请直接完成操作并向用户简短汇总结论与最终文件位置，不要重复全文，不要再输出调度代码块。'
          : '以上是本轮其他模型的结果，现在轮到你收尾。如果用户的要求里还有由你负责的后续步骤（例如审核产出、解决合并冲突、修改文件、导入或落盘到项目中），请先实际完成这些操作（可以读写文件、按授权执行命令）；产出不合格时可以自己修正。完成后用简短几行向用户汇总结论和最终文件位置；不要重复全文，不要再调度。'
      )
    else {
      parts.push('## 用户原始消息', turn.serializedText, '', '## 你的任务', step.task)
      if (step.access === 'read') {
        parts.push('', '注意：当前子任务为只读模式（`access: "read"`），请仅执行代码阅读、搜索与分析，不要尝试修改或创建任何文件。')
      } else if (step.files?.length) {
        parts.push('', `注意：当前子任务声明的负责文件/目录范围为：${step.files.map((f) => `\`${f}\``).join(', ')}。请尽量仅在该范围内修改文件，避免跨范围修改引发冲突。`)
      }
    }
    if (step.feedback) parts.push('', `## 验收打回意见（第 ${step.retry} 次重做）`, step.feedback, '请据此修改你的产出。')
    const setup = turn.req.worktreeSetup
    if (setup && !setup.ok && step.kind === 'own' && !step.dispatchedBy)
      parts.push('', `注意：本对话的独立工作树刚刚建好，项目设置的初始化命令 \`${setup.command}\` 没有成功，依赖可能没装好。需要时先处理依赖；完整输出在 ${setup.logPath}。`)
    // Replies the user reads as the answer can also carry hidden title, suggestion and progress.
    if (step.kind === 'own' || step.kind === 'summary')
      parts.push(
        '',
        '## 回复末尾的隐藏标记（界面会自动隐藏，正文中不要提及）',
        '在回复末尾分别另起一行输出（如果本条回复输出了 agentswitch:dispatch 调度代码块，则省略这些标记）：',
        ...(turn.req.wantTitle ? [`<!-- agentswitch:title:对话标题 -->（概括本次对话主题，不加引号；${titleLanguage(turn.req.text)}）`] : []),
        '<!-- agentswitch:next:建议用户下一步发送的一句话 -->（可选：站在用户角度，结合任务完成情况给出自然、简洁、可直接发送的下一步指令或追问；没有合适建议就省略这一行）',
        '<!-- agentswitch:task:当前任务进度总结 -->（用用户的语言简要概括已完成事项和下一步，约 20–40 字）'
      )
    if (step.review)
      parts.push(
        '',
        '## 验收输出格式',
        '完成检查后，在回复最后单独输出一个 json 代码块：',
        '```json',
        '{"status": "PASS 或 REJECT", "reason": "简短理由"}',
        '```'
      )
    // the prompt above is Chinese: restate the language last, where models weigh it most
    const tail = userLanguage(turn.req.text) === 'en' ? ['', 'Language: the user writes in English. Reply in English.'] : []
    return stepPrompt(parts, sys, turnLines, tail)
  }

  private async next(turn: Turn): Promise<void> {
    if (turn.ending) return
    if (turn.stopped) return this.end(turn, 'stopped')
    while (turn.idx < turn.steps.length && turn.steps[turn.idx].status === 'stopped') {
      turn.idx++
    }
    const step = turn.steps[turn.idx]
    if (!step) return this.end(turn, 'done')

    // Parallel batch execution branch
    if (step.batchId && step.batchMode === 'parallel') {
      const batchId = step.batchId
      const batchSteps: Step[] = []
      let cursor = turn.idx
      while (cursor < turn.steps.length && turn.steps[cursor].batchId === batchId) {
        batchSteps.push(turn.steps[cursor])
        cursor++
      }
      turn.idx = cursor
      turn.parallelBatchRunning = true
      try {
        await this.runParallelBatch(turn, batchId, batchSteps)
      } catch (error) {
        this.log(turn.req.driver.profileId, `[parallel batch] ${String(error)}\n`)
        return this.end(turn, turn.stopped ? 'stopped' : 'error')
      } finally {
        turn.parallelBatchRunning = false
      }
      if (turn.ending) return
      if (turn.stopped) return this.end(turn, 'stopped')
      void this.next(turn)
      return
    }

    try {
      await this.runSerialStep(turn, step)
    } catch (error) {
      this.log(step.profileId, `[step] ${String(error)}\n`)
      this.end(turn, turn.stopped ? 'stopped' : 'error')
    }
  }

  private enqueueDispatchedSteps(turn: Turn, parentStep: Step, reply: string, afterIdx: number): void {
    if (!parentStep.allowDispatch || turn.dispatchRound >= MAX_DISPATCH_ROUNDS) return
    const parsed = parseDispatchSpec(reply, MAX_DISPATCH)
    const dispatchableIds = this.dispatchable(turn, parentStep.profileId)
    const items = parsed.tasks
      .map((d) => {
        const id = dispatchableIds.find((p) => p === d.account || getConfig(p).name === d.account)
        return id
          ? {
              id,
              model: d.model?.trim() || turn.named.find((r) => r.profileId === id)?.model || null,
              task: d.task.trim(),
              access: d.access,
              files: d.files,
              ...(d.mcp?.length ? { mcp: d.mcp } : {})
            }
          : null
      })
      .filter((x): x is { id: string; model: string | null; task: string; access: DispatchAccess; files: string[]; mcp?: string[] } => !!x)
      .slice(0, MAX_DISPATCH)

    if (!items.length) return
    turn.dispatchRound++
    const batchMode: DispatchMode = parsed.mode === 'parallel' && items.length > 1 ? 'parallel' : 'serial'
    const batchId = `batch-${turn.dispatchRound}-${uid().slice(0, 4)}`
    let at = afterIdx + 1
    for (const d of items) {
      this.add(
        turn,
        {
          profileId: d.id,
          model: d.model,
          task: d.task,
          kind: 'dispatch',
          dispatchedBy: parentStep.profileId,
          allowDispatch: false,
          batchId,
          batchMode,
          access: d.access,
          files: d.files,
          ...(d.mcp?.length ? { mcp: d.mcp } : {})
        },
        at++
      )
    }
    this.add(
      turn,
      {
        profileId: parentStep.profileId,
        model: parentStep.model,
        ...(parentStep.autoRouted ? { autoRouted: parentStep.autoRouted } : {}),
        task: '',
        kind: 'summary',
        dispatchedBy: null,
        allowDispatch: turn.dispatchRound < MAX_DISPATCH_ROUNDS
      },
      at
    )
  }

  private async runParallelBatch(turn: Turn, batchId: string, batchSteps: Step[]): Promise<void> {
    const writeSteps = batchSteps.filter((s) => (s.access ?? 'write') === 'write')
    let worktreeBatch: DispatchWorktreeBatch | null = null
    if (writeSteps.length >= 2) {
      worktreeBatch = await DispatchWorktreeBatch.create(turn.req.turnId, turn.cwd)
      if (worktreeBatch) {
        for (const ws of writeSteps) ws.worktreeIsolated = true
      } else {
        // Non-Git fallback: check if any write tasks have overlapping or unspecified file scopes
        let hasOverlap = false
        for (let i = 0; i < writeSteps.length && !hasOverlap; i++) {
          for (let j = i + 1; j < writeSteps.length; j++) {
            if (pathsOverlap(writeSteps[i].files, writeSteps[j].files)) {
              hasOverlap = true
              break
            }
          }
        }
        if (hasOverlap && writeSteps[0]) {
          this.emit({
            kind: 'agent',
            threadId: turn.req.threadId,
            turnId: turn.req.turnId,
            stepId: writeSteps[0].id,
            event: {
              t: 'notice',
              message: t('wb.parallelNonGitFallbackNotice')
            }
          })
        }
      }
    }

    const pool = new DispatchConcurrencyPool({ cwd: turn.cwd })
    const collectedChanges: StepWorktreeChanges[] = []

    // Register abort controllers up front so queued steps can be cancelled before acquiring a slot
    for (const step of batchSteps) {
      if (step.status === 'stopped' || turn.stoppedSteps.has(step.id)) continue
      turn.running.set(step.id, {
        handle: null,
        abort: new AbortController(),
        profileId: step.profileId
      })
    }

    try {
      await Promise.allSettled(
        batchSteps.map(async (step) => {
          if (step.status === 'stopped' || turn.stoppedSteps.has(step.id) || turn.stopped) {
            turn.running.delete(step.id)
            if (step.status !== 'stopped') {
              step.status = 'stopped'
              this.emit({
                kind: 'step-end',
                threadId: turn.req.threadId,
                turnId: turn.req.turnId,
                stepId: step.id,
                status: 'stopped',
                marks: readMarks(step.text)
              })
            }
            return
          }

          if (!hasProfile(step.profileId)) {
            turn.running.delete(step.id)
            step.status = 'error'
            step.error = 'Unknown account'
            this.emit({
              kind: 'step-end',
              threadId: turn.req.threadId,
              turnId: turn.req.turnId,
              stepId: step.id,
              status: 'error'
            })
            return
          }

          const runningEntry = turn.running.get(step.id)
          const access: DispatchAccess = step.access ?? 'write'
          let releaseSlot: (() => void) | undefined
          try {
            releaseSlot = await pool.acquire(access, {
              files: step.files,
              enforcePathLock: !worktreeBatch && access === 'write',
              signal: runningEntry?.abort.signal
            })
          } catch {
            turn.running.delete(step.id)
            step.status = 'stopped'
            void this.writeTask(turn)
            this.emit({
              kind: 'step-end',
              threadId: turn.req.threadId,
              turnId: turn.req.turnId,
              stepId: step.id,
              status: 'stopped',
              marks: readMarks(step.text)
            })
            return
          }

          try {
            if (turn.stopped || turn.stoppedSteps.has(step.id)) {
              step.status = 'stopped'
              void this.writeTask(turn)
              this.emit({
                kind: 'step-end',
                threadId: turn.req.threadId,
                turnId: turn.req.turnId,
                stepId: step.id,
                status: 'stopped',
                marks: readMarks(step.text)
              })
              return
            }

            let stepCwd = turn.cwd
            let isolated = false
            if (worktreeBatch && access === 'write') {
              try {
                const prep = await worktreeBatch.prepareStepWorktree(step.id)
                stepCwd = prep.stepCwd
                isolated = true
                step.worktreeIsolated = true
              } catch (err) {
                this.log(step.profileId, `[worktree] fallback to main cwd: ${String(err)}\n`)
              }
            }

            const outcome = await this.executeStepProcess(turn, step, {
              stepCwd,
              isolateSession: true,
              readOnly: access === 'read',
              worktreeIsolated: isolated,
              collectChanges: isolated && worktreeBatch ? async () => {
                const changes = await worktreeBatch.collectStepChanges(step.id, getConfig(step.profileId).name)
                if (step.capped) changes.unverified = true
                collectedChanges.push(changes)
                step.relayFiles = changes.changes.slice(0, 30).map(({ path, status }) => ({ path, status }))
                return new Set(changes.changes.map((change) => change.path)).size
              } : undefined
            })

            step.status = outcome.status
            step.error = outcome.error
            void this.writeTask(turn)
            this.emit({
              kind: 'step-end',
              threadId: turn.req.threadId,
              turnId: turn.req.turnId,
              stepId: step.id,
              status: outcome.status,
              marks: outcome.marks,
              verification: step.verification,
              verdict: outcome.verdict ?? undefined
            })
          } finally {
            turn.running.delete(step.id)
            releaseSlot?.()
          }
        })
      )

      if (worktreeBatch && !turn.stopped) {
        const { report, stepModifiedFiles } = await worktreeBatch.mergeWave(
          batchId,
          'parallel',
          collectedChanges,
          turn.runDir
        )
        for (const [stepId, relFiles] of stepModifiedFiles) {
          const step = batchSteps.find((s) => s.id === stepId)
          if (!step) continue
          for (const relPath of relFiles) {
            const absPath = isAbsolute(relPath) ? relPath : join(turn.cwd, relPath)
            if (!step.outputs.includes(absPath)) {
              step.outputs.push(absPath)
              this.emit({
                kind: 'agent',
                threadId: turn.req.threadId,
                turnId: turn.req.turnId,
                stepId: step.id,
                event: { t: 'output', path: absPath }
              })
            }
          }
          await writeFile(join(turn.runDir, `step-${step.n}.files.json`), JSON.stringify(step.outputs, null, 2)).catch(() => {})
        }
        turn.batchMerges.push(report)
        await this.writeTask(turn)
        this.emit({
          kind: 'batch-merge',
          threadId: turn.req.threadId,
          turnId: turn.req.turnId,
          report
        })
      } else {
        const report: DispatchBatchMergeReport = {
          batchId,
          mode: 'parallel',
          isolated: false,
          appliedFiles: [],
          conflicts: []
        }
        turn.batchMerges.push(report)
        await this.writeTask(turn)
      }
    } finally {
      await worktreeBatch?.cleanup().catch(() => {})
    }
  }

  private async runSerialStep(turn: Turn, step: Step): Promise<void> {
    if (!hasProfile(step.profileId)) {
      step.status = 'error'
      this.emit({ kind: 'step-end', threadId: turn.req.threadId, turnId: turn.req.turnId, stepId: step.id, status: 'error' })
      return this.end(turn, 'error')
    }

    turn.running.set(step.id, {
      handle: null,
      abort: new AbortController(),
      profileId: step.profileId
    })

    const outcome = await this.executeStepProcess(turn, step, {
      stepCwd: turn.cwd,
      isolateSession: false,
      readOnly: step.access === 'read',
      worktreeIsolated: false
    }).finally(() => {
      turn.running.delete(step.id)
    })

    if (turn.abortedProfile === step.profileId || outcome.status === 'stopped' || turn.stopped) {
      step.status = 'stopped'
      this.emit({
        kind: 'step-end',
        threadId: turn.req.threadId,
        turnId: turn.req.turnId,
        stepId: step.id,
        status: 'stopped',
        marks: outcome.marks,
        verification: step.verification
      })
      if (turn.stopped || turn.abortedProfile === step.profileId) {
        return this.end(turn, 'stopped')
      }
      this.writeTask(turn)
      turn.idx++
      void this.next(turn)
      return
    }

    if (outcome.status === 'error') {
      step.status = 'error'
      step.error = outcome.error
      this.emit({
        kind: 'step-end',
        threadId: turn.req.threadId,
        turnId: turn.req.turnId,
        stepId: step.id,
        status: 'error',
        marks: outcome.marks,
        verification: step.verification
      })
      if (turn.req.mode === 'handoff') {
        this.emit({
          kind: 'handoff',
          threadId: turn.req.threadId,
          turnId: turn.req.turnId,
          path: '',
          to: turn.req.handoffTo ?? step.profileId,
          ok: false,
          error: outcome.rateLimited ? 'rate_limited' : (outcome.error ?? t('chat.genFailed'))
        })
      }
      return this.end(turn, 'error')
    }

    step.status = 'done'
    if (turn.req.mode === 'handoff') {
      const to = turn.req.handoffTo ?? step.profileId
      try {
        const dir = join(turn.cwd, '.agentswitch', 'handoffs')
        mkdirSync(dir, { recursive: true })
        const file = join(dir, `${turn.req.turnId.replace(/[^\w-]/g, '')}.md`)
        await writeFile(file, outcome.reply.trim() + '\n')
        this.emit({ kind: 'handoff', threadId: turn.req.threadId, turnId: turn.req.turnId, path: file, to, ok: true })
      } catch (e) {
        this.emit({ kind: 'handoff', threadId: turn.req.threadId, turnId: turn.req.turnId, path: '', to, ok: false, error: String(e) })
      }
    }
    this.emit({
      kind: 'step-end',
      threadId: turn.req.threadId,
      turnId: turn.req.turnId,
      stepId: step.id,
      status: 'done',
      marks: outcome.marks,
      verification: step.verification,
      verdict: outcome.verdict ?? undefined
    })

    if (outcome.verdict?.status === 'REJECT') {
      step.feedback = outcome.verdict.reason
      const used = step.retry
      if (used < turn.retryBudget) this.requeueRetry(turn, turn.idx, outcome.verdict.reason)
      else {
        const reason = t('main.rejectedN', { n: used + 1, reason: outcome.verdict.reason })
        turn.paused = { reviewIdx: turn.idx, reason }
        this.writeTask(turn)
        this.emit({ kind: 'paused', threadId: turn.req.threadId, turnId: turn.req.turnId, reason })
        return
      }
    }

    if (step.allowDispatch) {
      this.enqueueDispatchedSteps(turn, step, outcome.reply, turn.idx)
    }

    this.writeTask(turn)
    turn.idx++
    void this.next(turn)
  }

  private previousSteps(turn: Turn, step: Step): Step[] {
    const index = turn.steps.indexOf(step)
    return turn.steps.slice(0, index >= 0 ? index : turn.steps.length)
      .filter((prior) => prior.status === 'done' || (prior.kind === 'dispatch' && (prior.status === 'error' || prior.status === 'stopped')))
  }

  private async finishStepRelay(turn: Turn, step: Step, info: {
    profile: ProfileConfig
    model: string | null
    stepCwd: string
    before: ReadonlyMap<string, string>
    after?: ReadonlyMap<string, string>
    error?: string | null
    verdict: ReturnType<typeof verdictOf>
  }): Promise<void> {
    const { profile, model, stepCwd, before, after, error, verdict } = info
    const stats = step.outputs.length || step.relayFiles?.length ? await relayDiffStats(stepCwd) : new Map<string, string>()
    const outputs = relayFiles(turn.cwd, step.outputs, stats).map((file) => {
      const path = join(turn.cwd, file.path)
      const status = before.has(path) ? after && !after.has(path) && !existsSync(path) ? 'D' : 'M' : after?.has(path) ? 'A' : 'M'
      return { ...file, status } as typeof file
    })
    const deleted = after
      ? [...before.keys()].filter((path) => !after.has(path) && !existsSync(path)).slice(0, 30)
      : []
    const emittedFiles = [...(step.relayFiles ?? []).map((file) => {
      const diffStat = stats.get(join(stepCwd, file.path))
      return diffStat ? { ...file, diffStat } : file
    }), ...outputs, ...relayFiles(turn.cwd, deleted, stats).map((file) => ({ ...file, status: 'D' as const }))]
    const nextStep = turn.steps[turn.steps.indexOf(step) + 1]
    const next = nextStep && hasProfile(nextStep.profileId) ? getConfig(nextStep.profileId) : profile
    const locale = i18nState().locale
    step.relayInput = {
      goal: step.task || turn.serializedText,
      from: { profileId: step.profileId, kind: profile.kind, actualModel: model },
      to: { profileId: next.id, kind: next.kind },
      reason: next.id !== step.profileId ? 'cross-model' : step.worktreeIsolated ? 'worktree' : 'manual',
      outputs: emittedFiles, verification: step.verification, verdict, error, stepId: step.id,
      createdAt: Date.now(), nextTask: nextStep?.task || turn.req.text,
      sourceOutput: relative(turn.cwd, join(turn.runDir, `step-${step.n}.md`)), locale
    }
    try {
      const directory = await relayDirectory(turn.cwd, ['.agentswitch', 'runs', basename(turn.runDir)])
      const path = join(directory, `relay-${step.id}.json`)
      await writeRelayPacket(path, buildStepRelay(step.relayInput))
      step.relayFile = path
    } catch (error) {
      this.log(step.profileId, `[relay] ${String(error)}\n`)
    }
  }

  private async preparePreviousRelays(turn: Turn, step: Step, profile: ProfileConfig): Promise<Map<string, RelayDocument>> {
    const packets = new Map<string, RelayDocument>()
    if (turn.req.mode === 'handoff') return packets
    const locale = i18nState().locale
    for (const prior of this.previousSteps(turn, step)) {
      if (!prior.relayInput && !hasProfile(prior.profileId)) continue
      const sourceProfile = hasProfile(prior.profileId) ? getConfig(prior.profileId) : null
      const sourceModel = sourceProfile?.defaultModel
      const reason = relayReason({ ...prior, model: prior.model || sourceModel || null },
        { profileId: step.profileId, model: step.model || profile.defaultModel || null },
        stripMarks(prior.text), PREV_STEP_CHARS)
      if (!reason) continue
      const to = { profileId: step.profileId, kind: profile.kind }
      const input: StepRelayInput = {
        ...(prior.relayInput ?? {
          goal: prior.task || turn.serializedText,
          from: { profileId: prior.profileId, kind: sourceProfile!.kind, actualModel: prior.model || sourceModel || null },
          outputs: [], error: prior.error, stepId: prior.id, createdAt: Date.now()
        }),
        to, reason, nextTask: step.task || turn.req.text, mergeReports: turn.batchMerges, locale
      }
      const prepare = async (): Promise<RelayDocument> => {
        let packet = buildStepRelay(input)
        if (!prior.relayFile) return packet
        try {
          const stored = await readRelayPacket(prior.relayFile)
          if (stored.id !== packet.id) throw new Error('Relay identity changed')
          if (stored.edited) packet = { ...stored, to: { ...to, reason } }
          if (!prior.relay) {
            const ref = toRelayRef(packet, prior.relayFile, await realpath(turn.cwd), locale)
            await writeRelayPacket(prior.relayFile, packet)
            prior.relay = ref
          }
        } catch (error) {
          this.log(step.profileId, `[relay] ${String(error)}\n`)
        }
        return packet
      }
      prior.relayPending = prior.relayPending ? prior.relayPending.then(prepare, prepare) : prepare()
      packets.set(prior.id, await prior.relayPending)
    }
    return packets
  }

  private async executeStepProcess(
    turn: Turn,
    step: Step,
    options: {
      stepCwd: string
      isolateSession: boolean
      readOnly: boolean
      worktreeIsolated: boolean
      collectChanges?: () => Promise<number>
    }
  ): Promise<{
    status: StepStatus
    reply: string
    marks: ReturnType<typeof readMarks>
    verdict: ReturnType<typeof verdictOf>
    error: string | null
    rateLimited: boolean
  }> {
    const { stepCwd, isolateSession, readOnly, worktreeIsolated } = options
    const profile = getConfig(step.profileId)
    const cfg = { ...profile, autoApprove: resolveAutoApprove(turn.req, profile, { readOnly }) }
    const ids = { threadId: turn.req.threadId, turnId: turn.req.turnId, stepId: step.id }
    const allowDirs = [turn.outDir]
    let outputFilter = createOutputFilter(stepCwd, { allowDirs })
    const baseline = new FileBaseline(stepCwd)
    const [handoffPreview, before] = await Promise.all([
      readHandoffPreview(turn.req.handoffDoc),
      snapshot(stepCwd, allowDirs, outputFilter),
      baseline.capture()
    ])
    if (turn.stopped || turn.ending || turn.stoppedSteps.has(step.id)) {
      return { status: 'stopped', reply: '', marks: readMarks(step.text), verdict: null, error: null, rateLimited: false }
    }

    const reported = new Set<string>()
    const written = new Set<string>()
    const { transcript, threadId, sessionScope } = turn.req
    const rawStepModel = step.model || cfg.defaultModel || null
    const model = rawStepModel && !isAutoModel(rawStepModel) ? rawStepModel : null
    const sessions = loadSessions(threadId)
    const previousDriver = [...transcript].reverse().find((entry) => entry.driverId)?.driverId
    const stepIndex = turn.steps.indexOf(step)
    const ranThisTurn = turn.steps.slice(0, stepIndex >= 0 ? stepIndex : 0).some((previous) => previous.profileId === cfg.id && previous.status === 'done')
    const takingOver = cfg.id === turn.req.driver.profileId && !!previousDriver && previousDriver !== cfg.id && !ranThisTurn
    const resume = !isolateSession && !worktreeIsolated && sessions.scope === sessionScope
      ? canResume(sessions, cfg.id, cfg.kind, model, transcript, takingOver)
      : null
    const numberedTranscript = numberTranscript(transcript)
    const entries = unseenTranscript(numberedTranscript, cfg.id, !!resume)
    const caps = getProviderCapabilities(cfg.kind)
    const acp = caps.supportsInteractiveTransport && cfg.agyTransport === 'acp' && !agyAcpPool.disabled(cfg.id)
    const historySupported = supportsThreadHistory(cfg.kind, acp ? 'acp' : undefined)
    const budget = contextBudgetFor(reportedContextWindow(transcript, cfg.id, model, cfg.kind) ?? defaultContextWindowFor(cfg.kind, model))
    // P0-2: Independent-session dispatch sub-tasks run in slim mode (no external MCPs unless
    // mentioned/declared, no threadHistory MCP, no cross-CLI global rules; native tools + project rules stay).
    const slimDispatch = step.kind === 'dispatch' && (isolateSession || worktreeIsolated || !resume)
    // A warm app-server keeps the thread (and its history MCP server) loaded across turns, so the
    // history file must live at a stable path instead of a per-turn temp dir.
    const codexWarm = (cfg.kind === 'codex' && cfg.codexTransport === 'app-server' && !codexAppServerPool.disabled(cfg.id))
      || (cfg.kind === 'claude' && cfg.claudeTransport === 'stream' && !claudeStreamPool.disabled(cfg.id))
    let threadHistory: ThreadHistoryConfig | undefined
    if (!slimDispatch && (acp || codexWarm) && historySupported) {
      try {
        threadHistory = await upsertPersistentThreadHistory(cfg.id, threadId, transcript)
      } catch (error) {
        this.log(cfg.id, `[thread history] ${String(error)}\n`)
      }
    }
    let recap = budgetedHandoff(entries, budget, !resume, !slimDispatch && (acp ? !!threadHistory : historySupported))
    let history: Awaited<ReturnType<typeof createThreadHistory>> | undefined
    if (!slimDispatch && !acp && !threadHistory && recap.readable) {
      try {
        history = await createThreadHistory(threadId, transcript)
        threadHistory = history.config
      } catch (error) {
        this.log(cfg.id, `[thread history] ${String(error)}\n`)
        recap = budgetedHandoff(entries, budget, !resume, false)
      }
    }
    if (turn.stopped || turn.ending || turn.stoppedSteps.has(step.id)) {
      await history?.dispose().catch(() => {})
      return { status: 'stopped', reply: '', marks: readMarks(step.text), verdict: null, error: null, rateLimited: false }
    }
    await this.writeTask(turn)
    if (turn.stopped || turn.ending || turn.stoppedSteps.has(step.id)) {
      await history?.dispose().catch(() => {})
      return { status: 'stopped', reply: '', marks: readMarks(step.text), verdict: null, error: null, rateLimited: false }
    }

    const relays = await this.preparePreviousRelays(turn, step, cfg)
    if (turn.stopped || turn.ending || turn.stoppedSteps.has(step.id)) {
      await history?.dispose().catch(() => {})
      return { status: 'stopped', reply: '', marks: readMarks(step.text), verdict: null, error: null, rateLimited: false }
    }

    // Dispatch targets and parallel merge reports can be determined only after the source step ends.
    for (const prior of this.previousSteps(turn, step)) {
      if (!relays.has(prior.id) || !prior.relay || prior.relayAnnounced) continue
      prior.relayAnnounced = true
      this.emit({ kind: 'relay-consumed', threadId, turnId: turn.req.turnId, stepId: prior.id, relay: prior.relay })
    }
    step.status = 'running'
    void this.writeTask(turn)
    this.emit({ kind: 'step-start', ...ids, ...(worktreeIsolated ? { worktreeIsolated: true } : {}) })
    // Chat notices render as warnings, so only a failed setup is worth one; success stays in the log.
    if (turn.req.worktreeSetup && !turn.req.worktreeSetup.ok && !turn.setupNoticed) {
      turn.setupNoticed = true
      this.emit({ kind: 'agent', ...ids, event: { t: 'notice', message: worktreeSetupNotice(turn.req.worktreeSetup) } })
    }
    this.busy.set(cfg.id, (this.busy.get(cfg.id) ?? 0) + 1)
    this.onState()
    const { prompt, system: baseFixed } = this.prompt(turn, step, recap.text, !!resume, handoffPreview, stepCwd, cfg, readOnly, relays)
    // Global capability library: tiered MCP loading locked at session creation + slim dispatch workers.
    let baseFixedExtra = ''
    let capabilityPlan: RunCapabilityPlan | undefined
    let invokedContext = ''
    try {
      const sessionMcpKey = `${threadId}:${cfg.id}`
      const lockedMcpNames = !slimDispatch && resume ? this.sessionMcp.get(sessionMcpKey) : undefined
      const turnPromptText = `${turn.req.text}\n${step.task ?? ''}`
      await ensureAuthProxyReady(stepCwd)
      capabilityPlan = planRunCapabilities(cfg, stepCwd, {
        acp: acp || cfg.kind === 'kiro',
        mode: slimDispatch ? 'slim' : 'default',
        prompt: slimDispatch ? step.task : turnPromptText,
        explicitMcp: step.mcp,
        lockedMcpNames
      })
      if (!slimDispatch && !isolateSession && !worktreeIsolated && !resume) {
        this.sessionMcp.set(sessionMcpKey, capabilityPlan.mcp.map((s) => normalizeCapabilityName(s.name)))
      }
      const rulesContext = buildCapabilityContext(capabilityPlan, '', { includeRules: !slimDispatch })
      invokedContext = buildCapabilityContext(capabilityPlan, turnPromptText, { includeRules: false })
      if (capabilityPlan.skipped.length) this.log(cfg.id, `[capabilities] skipped MCP: ${capabilityPlan.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}\n`)
      if (rulesContext) baseFixedExtra = rulesContext
    } catch (error) {
      this.log(cfg.id, `[capabilities] ${String(error)}\n`)
    }
    const fixed = baseFixedExtra ? [baseFixed, baseFixedExtra].filter(Boolean).join('\n\n') : baseFixed
    const inline = usesInlineSystemPrompt(cfg.kind, cfg.agyTransport)
    const sent = inline && resume ? this.sentSystem.get(resume) : undefined
    const compact = !!sent && sent.fixed === fixed && sent.turns < SYSTEM_RESEND_TURNS
    const system = [compact ? null : fixed, invokedContext].filter(Boolean).join('\n\n') || null
    let stepUsage: Usage | null = null
    let pendingText = ''
    const stepStartedAt = Date.now()
    let stepFirstTokenAt: number | null = null
    let recordedRequests = 0
    const stepStreaming = cfg.kind !== 'codex'
    const providerLabel = resolveProviderLabel(cfg)
    const allowNativeTitle = turn.req.wantTitle === true && (step.kind === 'own' || step.kind === 'summary')
    let fileUpdates = Promise.resolve()

    const toMainWorkspacePath = (filePath: string): string => {
      const absInStep = isAbsolute(filePath) ? filePath : join(stepCwd, filePath)
      if (worktreeIsolated && isInside(stepCwd, absInStep)) {
        return join(turn.cwd, relative(stepCwd, absInStep))
      }
      return isAbsolute(filePath) ? filePath : join(turn.cwd, filePath)
    }

    const runs: Parameters<typeof collectRunActivity>[0] = new Map()
    // Hard ceiling only for dispatched workers: never the driver's own step or the summary.
    const guard = step.kind === 'dispatch' && readSettings().dispatchGuard !== false
      ? new DispatchGuard(DISPATCH_LIMITS[readOnly ? 'read' : 'write'])
      : null
    let guardHandle: RunHandle | null = null
    const emit = (event: AgentEvent): void => {
      if (turn.abortedProfile === cfg.id) return
      const cap = guard?.observe(event)
      if (cap) {
        step.capped = cap
        this.log(cfg.id, `[dispatch guard] ${dispatchCapText(cap)}, stopping the sub-step\n`)
        this.emit({ kind: 'agent', ...ids, event: { t: 'notice', message: cap.reason === 'tools'
          ? t('main.dispatchCappedTools', { count: cap.tools, limit: cap.limit })
          : t('main.dispatchCappedContext', { context: `${Math.round(cap.context / 1000)}k`, limit: `${Math.round(cap.limit / 1000)}k` }) } })
        guardHandle?.kill()
      }
      this.stallWatchdog?.touch(step.id, event)
      collectRunActivity(runs, event)
      if (event.t === 'session' && caps.supportsResume && !isolateSession && !worktreeIsolated &&
          !turn.stopped && !turn.stoppedSteps.has(step.id) && /^[^\s\x00-\x1f\x7f]+$/.test(event.id)) {
        try {
          saveSession(threadId, cfg.id, event.id, { scope: sessionScope, model: historyModel(model, cfg.kind) })
        } catch (error) {
          this.log(cfg.id, `[native session] ${String(error)}\n`)
        }
      }
      if (event.t === 'quota') return recordQuota(cfg.id, event.quota, 'claude-stream')
      if (event.t === 'request_usage') {
        recordedRequests++
        try {
          recordRequestLog({
            accountId: cfg.id,
            accountName: cfg.name,
            engineKind: cfg.kind,
            provider: providerLabel,
            model: resolveRunModel(cfg, event.model, step.model),
            projectDir: turn.req.projectDir ?? turn.cwd,
            threadId: turn.req.threadId,
            runId: turn.req.turnId,
            turnIndex: event.turnIndex ?? recordedRequests,
            uncachedInputTokens: event.usage.input,
            outputTokens: event.usage.output,
            cacheReadTokens: event.usage.cacheRead,
            cacheWriteTokens: event.usage.cacheWrite,
            cacheWrite1hTokens: event.usage.cacheWrite1h,
            costUsd: event.usage.costUsd ?? null,
            startedAt: event.startedAt ?? stepStartedAt,
            firstTokenAt: event.firstTokenAt ?? null,
            endedAt: event.endedAt ?? Date.now(),
            streaming: event.streaming ?? stepStreaming,
            statusCode: 200,
            rawUsage: event.rawUsage
          })
        } catch (e) {
          this.log(cfg.id, `[request-log] ${String(e)}\n`)
        }
        return
      }
      if (event.t === 'title' && !allowNativeTitle) return
      if (event.t === 'usage') stepUsage = { ...(stepUsage ?? {}), ...event.usage }
      if ((event.t === 'text' && event.delta) || (event.t === 'thinking' && event.delta)) {
        if (stepFirstTokenAt === null) stepFirstTokenAt = Date.now()
      }
      if (event.t === 'text') {
        step.text += event.delta
        const { body, pending } = splitReplyText(pendingText + event.delta)
        pendingText = pending
        if (body) this.emit({ kind: 'agent', ...ids, event: { t: 'text', delta: body } })
        return
      }
      if (event.t === 'output' || (event.t === 'activity' && event.type === 'write')) {
        const p = event.t === 'output' ? event.path : event.target
        const absInStep = isAbsolute(p) ? p : join(stepCwd, p)
        const absMain = toMainWorkspacePath(p)
        if (event.t === 'activity') {
          written.add(absInStep)
          if (event.status !== 'running') {
            const activity = event
            fileUpdates = fileUpdates.then(async () => {
              let diff: string | null = null
              if (activity.detail?.diff) await baseline.touch(absInStep)
              else diff = await baseline.diff(absInStep)
              if (turn.abortedProfile !== cfg.id) {
                this.emit({
                  kind: 'agent', ...ids,
                  event: diff ? { ...activity, detail: { ...activity.detail, diff } } : activity
                })
              }
            }).catch((error) => this.log(cfg.id, `[file changes] ${String(error)}\n`))
            return
          }
        }
        if (event.t === 'output') {
          if (reported.has(absMain) || outputFilter.shouldIgnoreFile(absInStep)) return
          // In worktree-isolated mode, only emit output immediately for shared outDir files;
          // worktree project files are emitted after the wave merge gate succeeds.
          if (worktreeIsolated && !isInside(turn.outDir, absMain)) return
          reported.add(absMain)
          step.outputs.push(absMain)
          return this.emit({ kind: 'agent', ...ids, event: { t: 'output', path: absMain } })
        }
      }
      if (event.t === 'rate_limited') {
        recordLimited(cfg.id)
        this.markRateLimited(cfg.id, event.resetAt, event.reason)
        this.onState()
      }
      this.emit({ kind: 'agent', ...ids, event })
    }

    const registry = activeProcessRegistry()
    registry?.beginStep({ ...ids, cwd: stepCwd, startedAt: Date.now() })
    this.stallWatchdog?.start(ids)
    const finishWatch = () => {
      this.stallWatchdog?.finish(step.id, turn.stopped || turn.stoppedSteps.has(step.id) || turn.abortedProfile === cfg.id)
      registry?.endStep(step.id)
    }
    let handle: RunHandle
    try {
      handle = runAgent(
        {
          ref: ids,
          cfg,
          model,
          prompt,
          promptWithoutThreadHistory: acp && recap.readable ? () => {
            const fallback = budgetedHandoff(entries, budget, !resume, false)
            return this.prompt(turn, step, fallback.text, !!resume, handoffPreview, stepCwd, cfg, readOnly, relays).prompt
          } : undefined,
          freshPrompt: resume && (acp || cfg.kind === 'kiro') ? (hasHistory = !!threadHistory) => {
            const freshEntries = unseenTranscript(numberedTranscript, cfg.id, false)
            const freshRecap = budgetedHandoff(freshEntries, budget, true, hasHistory && !!threadHistory)
            return this.prompt(turn, step, freshRecap.text, false, handoffPreview, stepCwd, cfg, readOnly, relays).prompt
          } : undefined,
          system,
          freshSystem: cfg.kind === 'kiro' ? fixed ?? undefined : undefined,
          cwd: stepCwd,
          attachments: turn.attachments,
          images: caps.supportsImageInput ? turn.attachments.filter((a) => a.isImage && /\.(png|jpe?g|gif|webp)$/i.test(a.absPath)).map((a) => a.absPath) : [],
          resume,
          outDir: turn.outDir,
          threadHistory,
          capabilities: capabilityPlan,
          planFirst: turn.req.planFirst === true && turn.req.mode !== 'handoff' && step.kind === 'own' && step.profileId === turn.req.driver.profileId,
          readOnly
        },
        emit,
        (text) => { if (turn.abortedProfile !== cfg.id) this.log(cfg.id, text) },
        cfg.autoApprove
      )
    } catch (error) {
      finishWatch()
      throw error
    }

    const runningEntry = turn.running.get(step.id)
    if (runningEntry) {
      runningEntry.handle = handle
    }
    guardHandle = handle
    if (turn.stopped || turn.stoppedSteps.has(step.id) || step.capped) {
      handle.kill()
    }

    const r = await handle.done.finally(async () => {
      finishWatch()
      try {
        await history?.dispose()
      } catch (error) {
        this.log(cfg.id, `[thread history] ${String(error)}\n`)
      }
    })
    await fileUpdates

    const capped = !!step.capped
    const userStopped = turn.stopped || turn.stoppedSteps.has(step.id) || turn.abortedProfile === cfg.id
    // A guard-capped step was killed by us, not the user: it still reports its partial work to the summary.
    const wasStepStopped = userStopped || (r.stopped && !capped)
    this.busy.set(cfg.id, Math.max(0, (this.busy.get(cfg.id) ?? 1) - 1))
    if (r.ok && !wasStepStopped) {
      this.clearRateLimit(cfg.id)
      clearAccountRateLimitState(cfg.id)
      this.onRateLimitCleared?.(cfg.id)
    }
    this.onState()

    try {
      const resolvedModel = resolveRunModel(cfg, r.model, step.model)
      if (stepUsage || r.ok) recordRun(cfg.id, resolvedModel, stepUsage)
      const statusCode = mapStatusCode({
        ok: r.ok,
        stopped: wasStepStopped,
        rateLimited: r.rateLimited,
        error: r.error
      })
      const finalUsage = stepUsage as Usage | null
      if (recordedRequests === 0) {
        recordRequestLog({
          accountId: cfg.id,
          accountName: cfg.name,
          engineKind: cfg.kind,
          provider: providerLabel,
          model: resolvedModel,
          projectDir: turn.req.projectDir ?? turn.cwd,
          threadId: turn.req.threadId,
          runId: turn.req.turnId,
          turnIndex: 1,
          uncachedInputTokens: finalUsage?.input,
          outputTokens: finalUsage?.output,
          cacheReadTokens: finalUsage?.cacheRead,
          cacheWriteTokens: finalUsage?.cacheWrite,
          cacheWrite1hTokens: finalUsage?.cacheWrite1h,
          costUsd: finalUsage?.costUsd ?? null,
          startedAt: stepStartedAt,
          firstTokenAt: stepFirstTokenAt,
          endedAt: Date.now(),
          streaming: stepStreaming,
          statusCode,
          errorSummary: r.error,
          rawUsage: finalUsage ?? undefined
        })
      } else if (statusCode !== 200) {
        recordRequestLog({
          accountId: cfg.id,
          accountName: cfg.name,
          engineKind: cfg.kind,
          provider: providerLabel,
          model: resolvedModel,
          projectDir: turn.req.projectDir ?? turn.cwd,
          threadId: turn.req.threadId,
          runId: turn.req.turnId,
          turnIndex: recordedRequests + 1,
          startedAt: null,
          firstTokenAt: null,
          endedAt: Date.now(),
          streaming: false,
          statusCode,
          errorSummary: r.error
        })
      }
      if (caps.supportsUsageQuota) refreshPostRunQuota(cfg, r.ok)
    } catch (e) {
      this.log(cfg.id, `[usage] ${String(e)}\n`)
    }

    // Never overwrite the main thread's saved session from a parallel or worktree-isolated worker
    if (!isolateSession && !worktreeIsolated && r.sessionId) {
      try {
        saveSession(threadId, cfg.id, r.sessionId, r.ok && !wasStepStopped
          ? { scope: sessionScope, model: historyModel(model, cfg.kind) }
          : { unconfirmed: true })
      } catch (error) {
        this.log(cfg.id, `[native session] ${String(error)}\n`)
      }
      if (inline && r.ok && !wasStepStopped) {
        this.sentSystem.set(r.sessionId, compact && sent ? { fixed, turns: sent.turns + 1 } : { fixed, turns: 0 })
      }
    }

    let relayAfter: Map<string, string> | undefined
    // Fallback disk snapshot for files changed on disk but not reported by CLI events
    if (!worktreeIsolated) {
      outputFilter = createOutputFilter(stepCwd, { allowDirs })
      const after = await snapshot(stepCwd, allowDirs, outputFilter)
      relayAfter = after
      let extra = 0
      for (const [p, sig] of after) {
        if (before.get(p) === sig || reported.has(p) || extra >= 30) continue
        extra++
        if (!written.has(p)) emit({ t: 'activity', type: 'write', target: relative(stepCwd, p), status: 'done', detail: { tool: t('main.diskDetect') } })
        emit({ t: 'output', path: p })
      }
    } else {
      // Still check shared outDir in worktreeIsolated mode
      outputFilter = createOutputFilter(turn.outDir, { allowDirs })
      const afterOut = await snapshot(turn.outDir, [], outputFilter)
      let extra = 0
      for (const [p, sig] of afterOut) {
        if (before.get(p) === sig || reported.has(p) || extra >= 30) continue
        extra++
        emit({ t: 'output', path: p })
      }
    }

    await fileUpdates
    if (pendingText === '<') this.emit({ kind: 'agent', ...ids, event: { t: 'text', delta: pendingText } })
    const marks = readMarks(step.text)
    const reply = stripMarks(step.text)
    let changesCount = 0
    if ((r.ok || capped) && !wasStepStopped && options.collectChanges) {
      try { changesCount = await options.collectChanges() }
      catch (error) {
        // As before this refactor: a failed collection must fail the step, never drop its changes silently.
        this.log(cfg.id, `[worktree] ${String(error)}\n`)
        throw error
      }
    }
    step.verification = verifyExecution({ stepId: step.id, reply, activities: runs.values(),
      outputsCount: step.outputs.length + changesCount, redact: redactCommand }) ?? undefined
    if (step.verification) {
      try { atomicWrite(join(turn.runDir, `step-${step.n}.verify.json`), JSON.stringify(step.verification, null, 2)) }
      catch (error) { this.log(cfg.id, `[sentinel] ${String(error)}\n`) }
    }
    try {
      await writeFile(join(turn.runDir, `step-${step.n}.md`), reply)
      await writeFile(join(turn.runDir, `step-${step.n}.files.json`), JSON.stringify(step.outputs, null, 2))
    } catch {
      /* ignore */
    }

    const verdict = r.ok && !wasStepStopped && !capped && step.review ? verdictOf(reply) : null
    await this.finishStepRelay(turn, step, { profile: cfg, model: resolveRunModel(cfg, r.model, step.model) || model,
      before, after: relayAfter, stepCwd, error: r.error, verdict })

    if (wasStepStopped) {
      return { status: 'stopped', reply, marks, verdict: null, error: null, rateLimited: r.rateLimited }
    }
    // Capped: 'done' so the batch and the summary go on, with the cap tag in the summary prompt.
    if (capped) return { status: 'done', reply, marks, verdict: null, error: null, rateLimited: false }
    if (!r.ok) {
      if (r.error) this.emit({ kind: 'agent', ...ids, event: { t: 'error', message: r.error } })
      return { status: 'error', reply, marks, verdict: null, error: r.error, rateLimited: r.rateLimited }
    }

    if (step.review && !verdict) this.emit({ kind: 'agent', ...ids, event: { t: 'notice', message: t('main.noVerdict') } })
    return { status: 'done', reply, marks, verdict, error: null, rateLimited: false }
  }

  /** Who a step may dispatch to: this turn's participants plus anyone the user @-named. */
  private dispatchable(turn: Turn, self: ProfileId): ProfileId[] {
    return [...new Set([...turn.req.participants, ...turn.named.map((r) => r.profileId)])].filter((p) => p !== self && hasProfile(p))
  }

  async stopAllAndWait(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.stopAndWait(id)))
  }

  stopAll(): void {
    for (const id of [...this.turns.keys()]) this.stop(id)
  }
}

/** One-line notice for the first step of a turn whose worktree setup command just ran. */
export function worktreeSetupNotice(r: WorktreeSetupResult): string {
  const command = r.command.length > 120 ? `${r.command.slice(0, 120)}…` : r.command
  if (r.ok) return t('wt.setupOk', { command, seconds: Math.max(1, Math.round(r.ms / 1000)) })
  const reason = r.timedOut ? t('wt.setupTimeout') : t('wt.setupExit', { code: r.exitCode ?? '?' })
  const tail = r.tail ? `\n${r.tail}` : ''
  return t('wt.setupFailed', { command, reason, log: r.logPath }) + tail
}
