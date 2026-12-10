import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { translate, type Locale } from '@shared/i18n'
import type { AssistantMessage, StoredThread, UserMessage } from '@shared/chat'
import { stripMarks } from '@shared/markers'
import { relayRiskKey, RELAY_REF_MAX_BYTES, type RelayDocument, type RelayPacket, type RelayRef, type RelayReason,
  type ThreadRelayResult } from '@shared/relay'
import type { ExecutionVerification } from '@shared/sentinel'
import { KINDS, type DispatchBatchMergeReport, type HistoryThread } from '@shared/types'
import { atomicWriteAsync } from './chatStore'
import { gitChanges } from './gitChanges'

type Files = RelayPacket['changes']['files']
type Destination = Omit<RelayPacket['to'], 'reason'>
type ThreadRelaySource = Pick<StoredThread, 'driver' | 'taskSummary'> & {
  messages: Array<Pick<UserMessage, 'role' | 'kind' | 'text' | 'driver'> |
    Pick<AssistantMessage, 'role' | 'agent' | 'actualModel' | 'content' | 'outputs' | 'turnId' |
      'startedAt' | 'verification' | 'verdict' | 'status' | 'error'> | { role: 'system' }>
}
const MAX_PROMPT = 2500
const PACKET_NAME = /^relay-[\w-]+\.json$/
const REASONS: RelayReason[] = ['cross-model', 'worktree', 'cache-reset', 'manual', 'context-doctor']
const MODEL_KINDS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', kiro: 'Kiro', reasonix: 'DeepSeek' }
const tidy = (value: string, max: number) => value.trim().slice(0, max).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
const oneLine = (value: string) => value.trim().replace(/\s+/g, ' ')
const unique = <T,>(values: Iterable<T>): T[] => [...new Set(values)]
const inside = (root: string, path: string) => path.startsWith(root + sep)
const slash = (path: string) => path.split(sep).join('/')
const validRelative = (path: string): boolean =>
  !!path && !isAbsolute(path) && !/[\\\u0000-\u001F]/.test(path) &&
  path.length <= 1024 && path.split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes(':'))

export function relayReason(from: { profileId: string; model: string | null; worktreeIsolated?: boolean }, to: {
  profileId: string; model: string | null
}, text: string, threshold: number): RelayReason | null {
  if (from.worktreeIsolated) return 'worktree'
  if (from.profileId !== to.profileId || from.model !== to.model) return 'cross-model'
  return text.length > threshold ? 'manual' : null
}

export interface StepRelayInput {
  goal: string
  from: RelayPacket['from']
  to: Destination
  reason: RelayReason
  outputs: Files
  diffStats?: ReadonlyMap<string, string>
  verification?: ExecutionVerification
  verdict?: { status: 'PASS' | 'REJECT'; reason: string } | null
  error?: string | null
  mergeReports?: readonly DispatchBatchMergeReport[]
  stepId: string
  createdAt: number
  nextTask?: string
  sourceOutput?: string
  risks?: readonly string[]
  locale?: Locale
}

export function buildStepRelay(input: StepRelayInput): RelayDocument {
  const { locale = 'zh-CN', verdict, error, verification, stepId, createdAt } = input
  const goal = tidy(input.goal.trim().split(/\r?\n\s*\r?\n/, 1)[0] ?? '', 300)
  const conflicts = (input.mergeReports ?? []).flatMap((report) => report.conflicts.filter((conflict) => conflict.stepIds.includes(stepId)))
  const openRisks = unique([
    ...(verdict?.status === 'REJECT' ? [verdict.reason] : []),
    ...(error ? [error] : []),
    ...conflicts.map(({ path }) => translate(locale, 'relay.conflict', { path })),
    ...(verification?.mismatchReasons ?? []),
    ...(input.risks ?? [])
  ].map((risk) => tidy(risk, 200)).filter(Boolean)).slice(0, 6)
  const nextInstruction = verdict?.status === 'REJECT'
    ? translate(locale, 'relay.next.reject', { reason: tidy(verdict.reason, 200) })
    : openRisks.length
      ? translate(locale, 'relay.next.risks')
      : translate(locale, 'relay.next.continue', { goal: tidy(input.nextTask || goal, 300) })
  const files = new Map<string, Files[number]>()
  for (const file of input.outputs) {
    if (!validRelative(file.path) || file.path.length > 500 || files.has(file.path)) continue
    const diffStat = input.diffStats?.get(file.path) ?? file.diffStat
    files.set(file.path, { path: file.path, status: file.status, ...(diffStat ? { diffStat } : {}) })
    if (files.size >= 30) break
  }
  return {
    version: 1, id: createHash('sha256').update(stepId).digest('hex').slice(0, 16),
    from: input.from, to: { ...input.to, reason: input.reason }, generatedBy: 'deterministic',
    goal, changes: { files: [...files.values()], ...(conflicts.length ? { conflictDir: (input.sourceOutput ? posix.dirname(input.sourceOutput) + '/' : '') + 'conflicts/' } : {}) },
    verification: {
      status: verification?.status === 'verified' ? 'passed' : verification?.status === 'contradicted' ? 'failed' : 'untested',
      ...(verification && { sentinelStatus: verification.status }),
      commands: (verification?.evidence.commands ?? []).slice(0, 8).map(({ cmd, exitCode }) => ({ cmd: tidy(cmd, 200), exitCode }))
    },
    openRisks, nextInstruction, createdAt, ...(input.sourceOutput && { sourceOutput: input.sourceOutput })
  }
}

export function formatRelayForPrompt(packet: RelayDocument, locale: Locale = 'zh-CN'): string {
  const tr = (key: 'goal' | 'changes' | 'verification' | 'risks' | 'next') => '### ' + translate(locale, `relay.${key}`)
  const none = translate(locale, 'relay.none')
  const lines = (rows: string[]) => rows.length ? rows.join('\n') : none
  const list = (rows: string[], max: number) => tidy(lines(rows), max)
  const source = packet.sourceOutput
    ? '\n\n' + translate(locale, 'relay.fullOutput', { path: tidy(packet.sourceOutput, 300) }) : ''
  const sections = [
    [tr('goal'), tidy(packet.goal, 300) || none],
    [tr('changes'), list([
      ...packet.changes.files.map(({ path, status, diffStat }) => `- ${status} ${path}${diffStat ? ' ' + diffStat : ''}`),
      ...(packet.changes.conflictDir ? ['- ' + translate(locale, 'relay.conflictDir', { path: packet.changes.conflictDir })] : [])
    ], 600)],
    [tr('verification'), translate(locale, `relay.status.${packet.verification.status}`), list(
      packet.verification.commands.map(({ cmd, exitCode }) => `- ${cmd} (${exitCode ?? '—'})`), 380)],
    [tr('risks'), list(packet.openRisks.map((risk) => '- ' + (relayRiskKey(risk) ? translate(locale, risk) : risk)), 430)],
    [tr('next'), tidy(packet.nextInstruction, 380) || none]
  ]
  const content = sections.map((section) => section.join('\n')).join('\n\n')
  return content.slice(0, MAX_PROMPT - source.length) + source
}

export function toRelayRef(packet: RelayDocument, packetPath: string, cwd: string, locale: Locale = 'zh-CN'): RelayRef {
  const relativePath = slash(relative(cwd, packetPath))
  if (!validRelative(relativePath) || !PACKET_NAME.test(basename(relativePath))) throw new Error('Invalid relay reference')
  const full = translate(locale, 'relay.summary', {
    count: packet.changes.files.length, status: translate(locale, `relay.status.${packet.verification.status}`), to: MODEL_KINDS[packet.to.kind]
  })
  const summary = Array.from(oneLine(full)).slice(0, 80)
  const ref: RelayRef = { packetPath: relativePath, summary: '', ...(packet.edited ? { edited: true } : {}) }
  const bytes = () => Buffer.byteLength(JSON.stringify(ref))
  ref.summary = summary.join('')
  while (summary.length && bytes() >= RELAY_REF_MAX_BYTES) {
    summary.pop()
    ref.summary = summary.join('')
  }
  if (bytes() >= RELAY_REF_MAX_BYTES) throw new Error('Relay reference exceeds its storage budget')
  return ref
}

export async function relayDiffStats(cwd: string): Promise<Map<string, string>> {
  const changes = await gitChanges(cwd).catch(() => null)
  return new Map((changes?.files ?? []).filter((entry) => !entry.binary).map(({ abs, added, removed }) => [abs, `+${added}/-${removed}`]))
}

export function relayFiles(cwd: string, outputs: readonly string[], stats: ReadonlyMap<string, string>): Files {
  return unique(outputs).flatMap((output) => {
    const file = isAbsolute(output) ? output : join(cwd, output)
    const path = slash(relative(cwd, file))
    const diffStat = stats.get(file)
    return validRelative(path) ? [{ path, status: 'M' as const, ...(diffStat && { diffStat }) }] : []
  })
}

export async function writeRelayPacket(path: string, packet: RelayDocument): Promise<void> {
  await atomicWriteAsync(path, JSON.stringify(packet, null, 2))
}

export async function relayDirectory(root: string, segments: readonly string[]): Promise<string> {
  let current = await realpath(root)
  for (const segment of segments) {
    if (!validRelative(segment) || segment.includes('/')) throw new Error('Invalid relay directory')
    const target = join(current, segment)
    await mkdir(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(target)
    if (!info.isDirectory() || await realpath(target) !== target) throw new Error('Invalid relay directory')
    current = target
  }
  return current
}

/** Reject traversal before joining, then verify the canonical path against the authorized base. */
export async function resolveRelayPath(cwd: string | null, packetPath: string, userData: string): Promise<{ path: string; root: string }> {
  if (!validRelative(packetPath) || !PACKET_NAME.test(basename(packetPath))) throw new Error('Invalid relay path')
  const candidates = cwd && /^\.agentswitch\/(?:runs|handoffs)\//.test(packetPath) ? [cwd, userData] : [userData]
  for (const candidate of candidates) {
    const root = await realpath(candidate).catch(() => null)
    if (!root) continue
    const expected = join(root, packetPath)
    const canonical = await realpath(expected).catch(() => null)
    // Equality rejects symlink aliases as well as escapes, including nested symlink parents.
    if (canonical === expected && inside(root, canonical)) return { path: canonical, root }
  }
  throw new Error('Relay is outside the allowed directories or is unavailable')
}

export async function readRelayPacket(path: string): Promise<RelayDocument> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65_536) throw new Error('Invalid relay file')
    const buffer = Buffer.alloc(65_537)
    const { bytesRead } = await file.read(buffer)
    if (bytesRead > 65_536) throw new Error('Relay file exceeds size limit')
    const packet = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as RelayDocument
    if (packet?.version !== 1 || typeof packet.id !== 'string' || !KINDS.includes(packet.from?.kind) ||
        !KINDS.includes(packet.to?.kind) || !REASONS.includes(packet.to.reason) ||
        typeof packet.from.profileId !== 'string' || typeof packet.to.profileId !== 'string' ||
        typeof packet.goal !== 'string' || typeof packet.nextInstruction !== 'string' || !Number.isFinite(packet.createdAt) ||
        (packet.from.actualModel !== null && typeof packet.from.actualModel !== 'string') ||
        !['deterministic', 'ai-assisted'].includes(packet.generatedBy) ||
        !Array.isArray(packet.openRisks) || packet.openRisks.some((risk) => typeof risk !== 'string') ||
        !Array.isArray(packet.changes?.files) || packet.changes.files.some((entry) =>
          typeof entry?.path !== 'string' || !validRelative(entry.path) || !['A', 'M', 'D'].includes(entry.status) ||
          (entry.diffStat !== undefined && typeof entry.diffStat !== 'string')) ||
        (packet.changes.conflictDir !== undefined && typeof packet.changes.conflictDir !== 'string') ||
        !['passed', 'failed', 'untested'].includes(packet.verification?.status) ||
        !Array.isArray(packet.verification.commands) || packet.verification.commands.some((entry) => typeof entry?.cmd !== 'string' ||
          (entry.exitCode !== null && !Number.isInteger(entry.exitCode))) ||
        (packet.sourceOutput !== undefined && (typeof packet.sourceOutput !== 'string' || !validRelative(packet.sourceOutput) || packet.sourceOutput.length > 300)) ||
        (packet.excerpts !== undefined && (!Array.isArray(packet.excerpts) || packet.excerpts.some((entry) =>
          !entry || !['user', 'assistant'].includes(entry.role) || typeof entry.text !== 'string')))) throw new Error('Invalid relay packet')
    return packet
  } finally { await file.close() }
}

export function formatRelayDocument(packet: RelayDocument, locale: Locale): string {
  if (!packet.excerpts?.length) return formatRelayForPrompt(packet, locale)
  return [formatRelayForPrompt(packet, locale), '### ' + translate(locale, 'relay.excerpts'),
    ...packet.excerpts.map(({ role, text }) => `**${translate(locale, `relay.role.${role}`)}**\n${text}`)].join('\n\n')
}

async function writeRelayMarkdown(path: string, content: string): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  try {
    const file = await open(temp, 'wx', 0o600)
    try { await file.writeFile(content, 'utf8'); await file.sync() }
    finally { await file.close() }
    await rename(temp, path)
  } finally { await rm(temp, { force: true }).catch(() => {}) }
}

export async function updateRelayPacket(cwd: string | null, packetPath: string, patch: unknown, userData: string, locale: Locale): Promise<RelayRef> {
  const target = await resolveRelayPath(cwd, packetPath, userData)
  const current = await readRelayPacket(target.path)
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new Error('Invalid relay edit')
  const edit = patch as Record<string, unknown>
  if (Object.keys(edit).some((key) => !['goal', 'nextInstruction', 'openRisks', 'changes'].includes(key))) throw new Error('Invalid relay edit field')
  const textEdit = (value: unknown, prior: string, max: number) => {
    if (value === undefined) return prior
    if (typeof value !== 'string' || value.length > max) throw new Error('Invalid relay text')
    return tidy(value, max)
  }
  let files = current.changes.files
  let openRisks = current.openRisks
  if (edit.openRisks !== undefined) {
    if (!Array.isArray(edit.openRisks) || edit.openRisks.length > 6) throw new Error('Invalid relay risks')
    openRisks = edit.openRisks.map((risk) => textEdit(risk, '', 200)).filter(Boolean)
  }
  if (edit.changes !== undefined) {
    const changes = edit.changes as { files?: unknown } | null
    if (!changes || Object.keys(changes).some((key) => key !== 'files') ||
        !Array.isArray(changes.files) || changes.files.length !== files.length) throw new Error('Invalid relay files')
    files = files.map((file, index) => {
      const item = (changes.files as unknown[])[index] as { path?: unknown } | null
      const path = item?.path
      if (typeof path !== 'string' || path.length > 500 || !validRelative(path) || Object.keys(item!).length !== 1) throw new Error('Invalid relay file path')
      return { ...file, path }
    })
  }
  const next: RelayDocument = { ...current, goal: textEdit(edit.goal, current.goal, 300), edited: true,
    nextInstruction: textEdit(edit.nextInstruction, current.nextInstruction, 380), openRisks, changes: { ...current.changes, files } }
  const ref = toRelayRef(next, target.path, target.root, locale)
  const markdown = target.path.replace(/\.json$/, '.md')
  const info = await lstat(markdown).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (info && !info.isFile()) throw new Error('Invalid relay Markdown path')
  await writeRelayMarkdown(markdown, formatRelayDocument(next, locale))
  await writeRelayPacket(target.path, next)
  return ref
}

export function relaySourceFromHistory(history: HistoryThread): ThreadRelaySource {
  const { profileId, kind } = history.entry
  const agent = { profileId, kind, model: null, name: MODEL_KINDS[kind] }
  let turn = 0
  return {
    driver: agent,
    messages: history.messages.map((message) => {
      if (message.role === 'user') {
        turn++
        return { role: 'user', text: message.text, driver: agent }
      }
      return { role: 'assistant', agent, actualModel: message.model, content: message.text, outputs: message.outputs,
        turnId: String(turn), startedAt: message.at, verdict: null, status: 'done', error: null }
    })
  }
}

export async function buildThreadRelay(thread: ThreadRelaySource, to: Destination, reason: RelayReason,
  cwd: string, options: { storageRoot?: string; refRoot?: string; locale?: Locale } = {}): Promise<ThreadRelayResult> {
  const { storageRoot = cwd, refRoot = storageRoot, locale = 'zh-CN' } = options
  const assistants = thread.messages.filter((message) => message.role === 'assistant')
  const sources = assistants.filter((message) => message.startedAt || message.content || message.outputs.length)
  const latest = sources.at(-1)
  const latestUser = [...thread.messages].reverse().find((message): message is Extract<ThreadRelaySource['messages'][number], { role: 'user' }> => message.role === 'user' && message.kind !== 'handoff')
  const agent = latest?.agent ?? latestUser?.driver
  const outputTurns = new Set(unique(sources.map(({ turnId }) => turnId)).slice(-3))
  const outputs = sources.filter(({ turnId }) => outputTurns.has(turnId)).flatMap((message) => message.outputs)
  const evidence = [...sources].reverse().find((message) => message.verification)?.verification
  const recent = sources.slice(-6)
  const id = randomBytes(10).toString('hex')
  const stats = outputs.length ? await relayDiffStats(cwd) : new Map<string, string>()
  const packet: RelayDocument = {
    ...buildStepRelay({
      goal: thread.taskSummary?.text || (latestUser?.role === 'user' ? latestUser.text : ''),
      from: { profileId: agent?.profileId ?? thread.driver.profileId ?? to.profileId, kind: agent?.kind ?? to.kind,
        actualModel: latest?.actualModel ?? agent?.model ?? thread.driver.model },
      to, reason, outputs: relayFiles(cwd, outputs, stats), stepId: id, createdAt: Date.now(), locale,
      verification: evidence, verdict: [...recent].reverse().find((message) => message.verdict?.status === 'REJECT')?.verdict,
      risks: recent.flatMap((message) => message.verification?.status === 'contradicted' ? message.verification.mismatchReasons : []),
      error: recent.filter((message) => message.status === 'error' && message.error).map((message) => message.error).join(' · ') || null
    }),
    id,
    excerpts: thread.messages.filter((message): message is Exclude<ThreadRelaySource['messages'][number], { role: 'system' }> => message.role === 'assistant' || (message.role === 'user' && message.kind !== 'handoff'))
      .slice(-6).map((message) => ({ role: message.role, text: tidy(message.role === 'assistant' ? stripMarks(message.content) : message.text, 600) }))
      .filter(({ text }) => !!text)
  }
  const directory = await relayDirectory(storageRoot, ['.agentswitch', 'handoffs'])
  const packetPath = join(directory, `relay-${id}.json`)
  const path = join(directory, `relay-${id}.md`)
  const ref = toRelayRef(packet, packetPath, await realpath(refRoot), locale)
  await writeRelayMarkdown(path, formatRelayDocument(packet, locale))
  await writeRelayPacket(packetPath, packet)
  return { path, ref }
}
