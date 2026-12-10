import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { stripMarks } from '@shared/markers'
import type { AgentRef, Message, StoredThread } from '@shared/chat'
import type { HistoryMessage, ProfileKind } from '@shared/types'
import type { VaultReconcileDiff, VaultReconcileSource, VaultRecoveryNotice, VaultRecoveryPlan, VaultSnapshotMeta, VaultThreadStats } from '@shared/vault'
import { atomicWrite, parseThread, threadFile } from './chatStore'
import { nativeSessionEntries, type NativeSessions } from './historyResume'
import { blobDirectory, vaultStem } from './vaultBlobs'
import { createZipBuffer, extractZipEntry, readZipEntries } from './zipArchive'

const MAX_BYTES = 200 * 1024 * 1024
const SNAPSHOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const ZIP_LIMITS = { maxFileBytes: MAX_BYTES, maxTotalBytes: MAX_BYTES + 1024 * 1024 }
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const messageTime = (message: Message) => (message.role === 'assistant' ? message.startedAt ?? message.endedAt : message.createdAt) ?? 0
const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').slice(0, 200)
const engineText = (message: HistoryMessage) => message.role === 'assistant' ? stripMarks(message.text) :
  (message.text.match(/^## 用户消息[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? message.text)
    .replace(/<(system-reminder|task-notification)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim()

export function diffEngineTurns(
  uiMessages: Message[], engineMessages: HistoryMessage[], profileId: string, sessionId: string, importedAt = 0
): VaultReconcileSource['missingTurns'] {
  const times = uiMessages.filter((m) => m.role === 'assistant' && m.agent.profileId === profileId &&
    !m.recovered && messageTime(m) > 0).map(messageTime)
  if (!times.length) return []
  const cutoff = Math.max(times.reduce((first, time) => Math.min(first, time)), importedAt)
  const fingerprints = new Set(uiMessages.flatMap((m) => m.role === 'system' ? [] :
    [m.role + ':' + normalize(m.role === 'user' ? m.text : stripMarks(m.content))]))
  return engineMessages.flatMap((m) => {
    const text = engineText(m)
    return m.at >= cutoff && m.at <= 8.64e15 && normalize(text) && !fingerprints.has(m.role + ':' + normalize(text))
      ? [{ role: m.role, timestamp: new Date(m.at).toISOString(), text, engineSessionId: sessionId }] : []
  })
}

function validMeta(value: unknown): value is VaultSnapshotMeta {
  const m = value as VaultSnapshotMeta | null
  return !!m && typeof m.id === 'string' && SNAPSHOT_ID.test(m.id) && typeof m.threadId === 'string' &&
    !!m.threadId && m.threadId.length <= 1024 && Number.isSafeInteger(m.createdAt) && m.createdAt > 0 &&
    Number.isSafeInteger(m.messageCount) && m.messageCount >= 0 && /^[a-f0-9]{64}$/.test(m.sha256) &&
    Number.isSafeInteger(m.bytes) && m.bytes > 0 && ['auto-turn', 'pre-recovery', 'manual'].includes(m.reason)
}

/** Retain deleted vault files outside the active store. The hot file must already be gone. */
export function archiveVaultDirectories(userData: string, id: string): void {
  const chats = join(userData, 'chats')
  const stem = vaultStem(id)
  const dir = join(userData, 'vault', 'deleted', stem + '.' + randomUUID())
  try {
    if (lstatSync(join(chats, threadFile(id)), { throwIfNoEntry: false })) return
    const sources = [[join(userData, 'vault', 'snapshots', stem), 'snapshots'], [blobDirectory(chats, id), 'blobs']]
    for (const [source, name] of sources) {
      if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) continue
      mkdirSync(dir, { recursive: true })
      renameSync(source, join(dir, name))
    }
  } catch { console.warn('[vault] could not archive deleted chat data') }
}

export class SessionVault {
  private readonly root: string
  private readonly chats: string
  private readonly notices = new Map<string, VaultRecoveryNotice>()
  private readonly reconciled = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly userData: string,
    private readonly loadThread: (id: string) => Promise<StoredThread | null>,
    private readonly isActive: (id: string) => boolean = () => false,
    private readonly quota = MAX_BYTES
  ) {
    this.root = join(userData, 'vault', 'snapshots')
    this.chats = join(userData, 'chats')
  }

  private snapshotDir(id: string) { return join(this.root, vaultStem(id)) }

  private listDir(dir: string): VaultSnapshotMeta[] {
    try {
      const values = json(join(dir, 'index.json'))
      return Array.isArray(values) ? values.filter(validMeta).sort((a, b) => b.createdAt - a.createdAt) : []
    } catch { return [] }
  }

  snapshots(id: string): VaultSnapshotMeta[] {
    return this.listDir(this.snapshotDir(id)).filter((m) => m.threadId === id)
  }

  private readSnapshot(meta: VaultSnapshotMeta, bytes: Buffer): StoredThread {
    if (bytes.length !== meta.bytes) throw new Error('Snapshot size mismatch')
    const content = gunzipSync(bytes, { maxOutputLength: MAX_BYTES }).toString('utf8')
    if (sha256(content) !== meta.sha256) throw new Error('Snapshot checksum mismatch')
    const thread = parseThread(JSON.parse(content))
    if (thread.id !== meta.threadId || thread.messages.length !== meta.messageCount || thread.preview) {
      throw new Error('Invalid snapshot thread')
    }
    return thread
  }

  private snapshotPath(meta: VaultSnapshotMeta) {
    return join(this.snapshotDir(meta.threadId), meta.id + '.json.gz')
  }

  private storeSnapshot(meta: VaultSnapshotMeta, bytes: Buffer): void {
    const dir = this.snapshotDir(meta.threadId)
    const prior = this.snapshots(meta.threadId)
    mkdirSync(dir, { recursive: true })
    const path = this.snapshotPath(meta)
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
      this.readSnapshot(meta, readFileSync(temp))
      renameSync(temp, path)
      atomicWrite(join(dir, 'index.json'), JSON.stringify([meta, ...prior.filter((m) => m.id !== meta.id)]))
    } finally {
      rmSync(temp, { force: true })
    }
  }

  private evict(meta: VaultSnapshotMeta): void {
    const dir = this.snapshotDir(meta.threadId)
    atomicWrite(join(dir, 'index.json'), JSON.stringify(this.snapshots(meta.threadId).filter((m) => m.id !== meta.id)))
    rmSync(this.snapshotPath(meta), { force: true })
  }

  private prune(id: string, keep: string): void {
    const entries = this.snapshots(id).sort((a, b) => Number(b.id === keep) - Number(a.id === keep) || b.createdAt - a.createdAt)
    const protectedIds = new Set(entries.filter((m) => m.reason === 'pre-recovery').slice(0, 3).map((m) => m.id))
    for (const meta of entries.filter((m) => !protectedIds.has(m.id)).slice(10)) this.evict(meta)
    const all = readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap(({ name }) =>
      this.listDir(join(this.root, name)).filter((m) => vaultStem(m.threadId) === name))
      .sort((a, b) => a.createdAt - b.createdAt)
    let total = all.reduce((sum, m) => sum + m.bytes, 0)
    for (const meta of all) {
      if (total <= this.quota) break
      if (meta.id === keep && meta.threadId === id) continue
      this.evict(meta)
      total -= meta.bytes
    }
  }

  snapshotThread(thread: StoredThread, reason: VaultSnapshotMeta['reason']): VaultSnapshotMeta {
    const content = JSON.stringify(thread)
    const hash = sha256(content)
    const latest = this.snapshots(thread.id)[0]
    if (latest?.sha256 === hash && (reason !== 'pre-recovery' || latest.reason === reason)) {
      try {
        this.readSnapshot(latest, readFileSync(this.snapshotPath(latest)))
        return latest
      } catch { /* Write a fresh snapshot if the index points to damaged data. */ }
    }
    if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('Snapshot exceeds the size limit')
    const data = gzipSync(content)
    if (data.length > this.quota) throw new Error('Snapshot exceeds the vault quota')
    const meta = {
      threadId: thread.id, id: randomUUID(), reason, sha256: hash, bytes: data.length,
      createdAt: Date.now(), messageCount: thread.messages.length
    }
    this.storeSnapshot(meta, data)
    this.prune(thread.id, meta.id)
    return meta
  }

  async takeSnapshot(id: string, reason: VaultSnapshotMeta['reason']): Promise<VaultSnapshotMeta> {
    const thread = await this.loadThread(id)
    if (!thread || thread.preview) throw new Error('Chat unavailable')
    return this.snapshotThread(thread, reason)
  }

  scheduleSnapshot(id: string): void {
    clearTimeout(this.timers.get(id))
    const timer = setTimeout(() => {
      this.timers.delete(id)
      if (!this.isActive(id)) void this.takeSnapshot(id, 'auto-turn').catch(() => console.warn('[vault] automatic snapshot failed'))
    }, 5_000)
    this.timers.set(id, timer)
    timer.unref()
  }

  quarantine(name: string): { thread: StoredThread; snapshotId: string } | null {
    // Only genuinely unparsable JSON counts as damage. A file that parses but fails validation
    // (e.g. written by a newer version) is left exactly where it is.
    try {
      JSON.parse(readFileSync(join(this.chats, name), 'utf8'))
      return null
    } catch { /* Damaged: continue. */ }
    const stem = name.slice(0, -5)
    let restored: { thread: StoredThread; snapshotId: string } | null = null
    for (const meta of this.listDir(join(this.root, stem))) {
      if (threadFile(meta.threadId) !== name) continue
      try {
        restored = { thread: this.readSnapshot(meta, readFileSync(this.snapshotPath(meta))), snapshotId: meta.id }
        break
      } catch { /* Try an older valid snapshot. */ }
    }
    // Without a valid snapshot the original stays in place (skipped as before), never moved away.
    if (!restored) return null
    const dir = join(this.userData, 'vault', 'corrupted')
    mkdirSync(dir, { recursive: true })
    renameSync(join(this.chats, name), join(dir, name + '.' + Date.now() + '.' + randomUUID()))
    return restored
  }

  recordRestore(threadId: string, snapshotId: string): void {
    this.notices.set(threadId, { threadId, snapshotId })
  }

  recoveryNotices(): VaultRecoveryNotice[] { return [...this.notices.values()] }

  archiveDeletedThread(id: string): void {
    this.reconciled.delete(id)
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    this.notices.delete(id)
    archiveVaultDirectories(this.userData, id)
  }

  stats(id: string): VaultThreadStats {
    let blobCount = 0
    let blobBytes = 0
    const dir = blobDirectory(this.chats, id)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f0-9]{32}\.json$/.test(entry.name)) continue
        blobBytes += lstatSync(join(dir, entry.name)).size
        blobCount++
      }
    } catch (error) { if (!missing(error)) throw error }
    return { mainBytes: lstatSync(join(this.chats, threadFile(id)), { throwIfNoEntry: false })?.size ?? 0,
      blobBytes, blobCount, snapshots: this.snapshots(id) }
  }

  async prepareRestore(id: string, snapshotId: string): Promise<StoredThread> {
    const meta = this.snapshots(id).find((m) => m.id === snapshotId)
    if (!meta || this.isActive(id)) throw new Error('Snapshot unavailable or chat is active')
    const target = this.readSnapshot(meta, readFileSync(this.snapshotPath(meta)))
    const current = await this.loadThread(id)
    if (!current || this.isActive(id)) throw new Error('Chat unavailable or active')
    this.snapshotThread(current, 'pre-recovery')
    return target
  }

  async reconcileThread(id: string, current?: StoredThread): Promise<VaultReconcileDiff> {
    const thread = current ?? await this.loadThread(id)
    let state: NativeSessions = {}
    const nativeId = id.replace(/[^\w-]/g, '')
    if (nativeId === id) {
      try { state = JSON.parse(await readFile(join(this.userData, 'threads', id + '.json'), 'utf8')) ?? {} }
      catch (error) { if (!missing(error)) throw error }
    }
    const sources: VaultReconcileSource[] = []
    const seen = new Set<string>()
    const entries = nativeSessionEntries(state)
    if (thread && entries.length) {
      const { openHistory } = await import('./history')
      const { listConfigs } = await import('./profiles')
      const configs = new Map(listConfigs().map((p) => [p.id, p]))
      for (const [profileId, sessionId] of entries) {
        const key = profileId + ':' + sessionId
        if (seen.has(key)) continue
        seen.add(key)
        const cfg = configs.get(profileId)
        const kind = cfg?.kind ?? (/^(claude|codex|gemini|kiro|reasonix)(?:-|$)/.exec(profileId)?.[1] as ProfileKind | undefined)
        if (!kind) continue
        const source: VaultReconcileSource = {
          profileId, kind, sessionId, status: 'missing', sourcePath: null, engineTurnCount: 0,
          uiTurnCount: thread.messages.filter((m) => m.role === 'assistant' ? m.agent.profileId === profileId :
            m.role === 'user' && m.driver.profileId === profileId).length, missingTurns: []
        }
        sources.push(source)
        if (kind === 'kiro' || kind === 'reasonix') { source.status = 'unsupported'; continue }
        if (!cfg) continue
        try {
          const history = await openHistory(key, { profile: cfg, sessionId })
          source.sourcePath = history.sourcePath ?? null
          source.status = history.notice && !history.messages.length ? 'error' : 'ok'
          source.engineTurnCount = history.messages.length
          const importedAt = state.importedAt?.[sessionId] ?? thread.imported?.importedAt
          const imported = (Array.isArray(state.imported) && state.imported.includes(sessionId)) || !!thread.imported
          if (!imported || (Number.isFinite(importedAt) && importedAt! > 0)) {
            source.missingTurns = diffEngineTurns(thread.messages, history.messages, profileId, sessionId, importedAt)
          }
        } catch (error) {
          source.status = missing(error) ? 'missing' : 'error'
        }
      }
    }
    const diff = { threadId: id, checkedAt: Date.now(), sources, totalMissingTurns: sources.reduce((n, s) => n + s.missingTurns.length, 0) }
    this.reconciled.set(id, diff.totalMissingTurns)
    return diff
  }

  /** Result of the latest reconciliation, if any ran this session. Never scans engine logs itself. */
  knownMissingTurns(id: string): number {
    return this.reconciled.get(id) ?? 0
  }

  async prepareRecovery(id: string): Promise<VaultRecoveryPlan> {
    if (this.isActive(id)) throw new Error('Chat is active')
    const current = await this.loadThread(id)
    if (!current || this.isActive(id)) throw new Error('Chat unavailable or active')
    const snapshot = this.snapshotThread(current, 'pre-recovery')
    const diff = await this.reconcileThread(id, current)
    if (this.isActive(id)) throw new Error('Chat is active')
    const messages = new Map<string, Message>()
    for (const source of diff.sources) {
      const latest = [...current.messages].reverse().find((m) => m.role === 'assistant' && m.agent.profileId === source.profileId)
      const agent: AgentRef = latest?.role === 'assistant' ? latest.agent : { profileId: source.profileId, name: source.profileId, kind: source.kind, model: null }
      let turnId = ''
      for (const item of source.missingTurns) {
        const id = 'vault-' + createHash('sha1').update(`${source.sessionId}|${item.role}|${item.text}`).digest('hex').slice(0, 16)
        if (item.role === 'user' || !turnId) turnId = id
        const time = item.timestamp ? Date.parse(item.timestamp) : snapshot.createdAt
        const recovered = { source: 'vault' as const, engineSessionId: source.sessionId }
        const message: Message = item.role === 'user'
          ? { id, turnId, recovered, role: 'user', text: item.text, createdAt: time, driver: agent, attachments: [], mentions: [] }
          : { id, turnId, recovered, role: 'assistant', content: item.text, agent, actualModel: null, dispatchedBy: null,
              status: 'done', activity: [], thinking: null, usage: null, others: [], outputs: [], error: null,
              notices: [], review: false, retry: 0, verdict: null, startedAt: time, endedAt: time }
        messages.set(id, message)
      }
    }
    // The renderer inserts these turns next; the project overview must not keep flagging them.
    this.reconciled.set(id, 0)
    return { snapshotId: snapshot.id, messages: [...messages.values()] }
  }

  async exportVault(ids: string[], dest: string): Promise<void> {
    const entries = new Map<string, { meta: VaultSnapshotMeta; data: Buffer }>()
    for (const id of new Set(ids)) {
      await this.takeSnapshot(id, 'manual')
      for (const meta of this.snapshots(id)) {
        const data = readFileSync(this.snapshotPath(meta))
        this.readSnapshot(meta, data)
        entries.set(vaultStem(id) + '/' + meta.id, { meta, data })
      }
    }
    const index = [...entries.values()].map(({ meta }) => meta)
    if (index.reduce((bytes, meta) => bytes + meta.bytes, 0) > MAX_BYTES) throw new Error('Backup exceeds the size limit')
    if (extname(dest).toLowerCase() === '.json') {
      atomicWrite(dest, JSON.stringify({ version: 1, snapshots: [...entries.values()].map(({ meta, data }) => ({
        meta, data: data.toString('base64')
      })) }))
      return
    }
    const buffer = createZipBuffer([
      { name: 'vault.json', data: Buffer.from(JSON.stringify({ version: 1, snapshots: index })) },
      ...[...entries].map(([name, { data }]) => ({ name: name + '.json.gz', data, method: 0 as const }))
    ])
    const temp = dest + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, buffer, { flag: 'wx', mode: 0o600, flush: true })
      readZipEntries(readFileSync(temp), ZIP_LIMITS)
      renameSync(temp, dest)
    } finally { rmSync(temp, { force: true }) }
  }

  async importVault(path: string): Promise<number> {
    if (lstatSync(path).size > MAX_BYTES * 1.5) throw new Error('Backup exceeds the size limit')
    const input = await readFile(path)
    const zipped = extname(path).toLowerCase() !== '.json'
    const entries = new Map(zipped ? readZipEntries(input, ZIP_LIMITS).map((entry) => [entry.name, entry]) : [])
    const extract = (name: string) => {
      const entry = entries.get(name)
      if (!entry || entry.isDirectory) throw new Error('Missing backup entry')
      return extractZipEntry(input, entry, ZIP_LIMITS)
    }
    const backup = JSON.parse((zipped ? extract('vault.json') : input).toString('utf8'))
    if (backup?.version !== 1 || !Array.isArray(backup.snapshots)) throw new Error('Invalid vault backup')
    const snapshots = backup.snapshots.map((item: { meta?: unknown; data?: unknown }) => {
      const meta = zipped ? item : item?.meta
      if (!validMeta(meta) || (!zipped && typeof item.data !== 'string')) throw new Error('Invalid backup snapshot')
      const data = zipped ? extract(vaultStem(meta.threadId) + '/' + meta.id + '.json.gz') : Buffer.from(item.data as string, 'base64')
      if (data.length > this.quota) throw new Error('Snapshot exceeds the vault quota')
      this.readSnapshot(meta, data)
      return { meta, data }
    }) as { meta: VaultSnapshotMeta; data: Buffer }[]
    const hashes = new Map<string, string>()
    for (const { meta } of snapshots) {
      const key = vaultStem(meta.threadId) + '/' + meta.id
      const hash = hashes.get(key) ?? this.snapshots(meta.threadId).find((snapshot) => snapshot.id === meta.id)?.sha256
      if (hash && hash !== meta.sha256) throw new Error('Snapshot ID conflict')
      hashes.set(key, meta.sha256)
    }
    let imported = 0
    for (const { meta, data } of snapshots.sort((a, b) => a.meta.createdAt - b.meta.createdAt)) {
      const existing = this.snapshots(meta.threadId).find((m) => m.id === meta.id)
      if (existing) {
        try {
          this.readSnapshot(existing, readFileSync(this.snapshotPath(existing)))
          continue
        } catch { /* A valid archive can replace damaged data with the same verified content. */ }
      }
      this.storeSnapshot(meta, data)
      this.prune(meta.threadId, meta.id)
      imported++
    }
    return imported
  }
}
