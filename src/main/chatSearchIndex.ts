import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatSearchBestMatch, ChatSearchHit, ChatSearchRequest, Message, StoredThread, Thread } from '@shared/chat'
import { stripMarks } from '@shared/markers'
import { limitConcurrency } from './ioLimit'

const INDEX_FILE = 'index.json'
const BACKUP_FILE = 'legacy-localstorage-backup.json'
const BASE64_URI_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/gi
const LONG_BASE64_RE = /[A-Za-z0-9+/]{120,}={0,2}/g

export const isSearchableChatFile = (name: string): boolean =>
  /^(?:[a-z0-9_-]{1,160}|~[a-f0-9]{64})\.json$/.test(name) && name !== INDEX_FILE && name !== BACKUP_FILE

export interface IndexedMessageEntry {
  id: string
  role: 'user' | 'assistant'
  timestamp: number
  text: string
  lowerText: string
}

export interface IndexedChatEntry {
  chatId: string
  file: string
  title: string
  lowerTitle: string
  projectDir: string | null
  lowerProjectDir: string
  updatedAt: number
  mtimeMs: number
  bytes: number
  messages: IndexedMessageEntry[]
}

/**
 * Cleans a plain-text message body for full-text search indexing:
 * - strips hidden reply markers (`<!-- agentswitch:... -->`)
 * - strips embedded base64 data URIs or long base64 blobs
 * - collapses consecutive whitespace into single spaces
 */
export function cleanSearchableText(raw: string): string {
  if (!raw || typeof raw !== 'string') return ''
  const withoutMarks = stripMarks(raw).replace(/<!--\s*agentswitch:[\s\S]*?-->/gi, '')
  return withoutMarks
    .replace(BASE64_URI_RE, '[data]')
    .replace(LONG_BASE64_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extracts only lightweight plain-text message entries from a thread or raw parsed JSON object.
 * Strictly ignores `.activity.detail`, `.others.payload`, `.thinking`, `.permissions`, and `.outputFiles`.
 */
export function extractIndexableMessages(messages: readonly unknown[]): IndexedMessageEntry[] {
  if (!Array.isArray(messages)) return []
  const result: IndexedMessageEntry[] = []
  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i] as Partial<Message> | null
    if (!raw || typeof raw !== 'object') continue
    if (raw.role === 'user') {
      if (raw.kind === 'handoff') continue
      const rawText = typeof raw.text === 'string' ? raw.text : ''
      const quoteExcerpt = raw.quote && typeof raw.quote.excerpt === 'string' ? raw.quote.excerpt : ''
      const combined = quoteExcerpt ? `${rawText} ${quoteExcerpt}` : rawText
      const text = cleanSearchableText(combined)
      if (!text) continue
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `u-${i}`
      const timestamp = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
      result.push({ id, role: 'user', timestamp, text, lowerText: text.toLowerCase() })
    } else if (raw.role === 'assistant') {
      const rawContent = typeof raw.content === 'string' ? raw.content : ''
      const text = cleanSearchableText(rawContent)
      if (!text) continue
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `a-${i}`
      const ts = typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt)
        ? raw.endedAt
        : typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
          ? raw.startedAt
          : 0
      result.push({ id, role: 'assistant', timestamp: ts, text, lowerText: text.toLowerCase() })
    }
  }
  return result
}

export function tokenizeSearchQuery(query: string): string[] {
  if (typeof query !== 'string') return []
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of query.toLowerCase().trim().split(/\s+/)) {
    if (!part || seen.has(part)) continue
    seen.add(part)
    tokens.push(part)
  }
  return tokens
}

/**
 * Extracts a compact ~30-50 char window around the best matched term in `text`
 * and returns exact `[matchStart, matchEnd]` character indices within `snippet`.
 */
export function buildSearchSnippet(
  text: string,
  lowerText: string,
  terms: readonly string[],
  beforeChars = 34,
  afterChars = 44
): { snippet: string; matchStart: number; matchEnd: number } {
  let firstIdx = -1
  let matchedTerm = ''
  for (const term of terms) {
    const idx = lowerText.indexOf(term)
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx || (idx === firstIdx && term.length > matchedTerm.length))) {
      firstIdx = idx
      matchedTerm = term
    }
  }
  if (firstIdx < 0 || !matchedTerm) {
    const fallback = text.length > beforeChars + afterChars ? text.slice(0, beforeChars + afterChars) + '…' : text
    return { snippet: fallback, matchStart: 0, matchEnd: 0 }
  }

  const rawStart = Math.max(0, firstIdx - beforeChars)
  const rawEnd = Math.min(text.length, firstIdx + matchedTerm.length + afterChars)
  const hasPrefixEllipsis = rawStart > 0
  const hasSuffixEllipsis = rawEnd < text.length
  const core = text.slice(rawStart, rawEnd)
  const prefix = hasPrefixEllipsis ? '…' : ''
  const suffix = hasSuffixEllipsis ? '…' : ''
  const snippet = `${prefix}${core}${suffix}`
  const matchStart = prefix.length + (firstIdx - rawStart)
  const matchEnd = matchStart + matchedTerm.length
  return { snippet, matchStart, matchEnd }
}

const searchIoGate = limitConcurrency(4)

export class ChatSearchIndex {
  private entries = new Map<string, IndexedChatEntry>()
  private fileToChatId = new Map<string, string>()

  clear(): void {
    this.entries.clear()
    this.fileToChatId.clear()
  }

  size(): number {
    return this.entries.size
  }

  getEntry(chatId: string): IndexedChatEntry | undefined {
    return this.entries.get(chatId)
  }

  /**
   * Synchronously updates or inserts a lightweight index entry from an in-memory thread.
   */
  indexThread(thread: Pick<StoredThread, 'id' | 'title' | 'projectDir' | 'updatedAt' | 'messages' | 'preview'>, file: string, mtimeMs = Date.now(), bytes = 0): void {
    if (thread.preview) {
      this.removeThread(thread.id)
      return
    }
    const title = typeof thread.title === 'string' ? thread.title : ''
    const projectDir = typeof thread.projectDir === 'string' ? thread.projectDir : null
    const updatedAt = typeof thread.updatedAt === 'number' && Number.isFinite(thread.updatedAt) ? thread.updatedAt : 0
    const entry: IndexedChatEntry = {
      chatId: thread.id,
      file,
      title,
      lowerTitle: title.toLowerCase(),
      projectDir,
      lowerProjectDir: (projectDir ?? '').toLowerCase(),
      updatedAt,
      mtimeMs,
      bytes,
      messages: extractIndexableMessages(thread.messages)
    }
    const prev = this.entries.get(thread.id)
    if (prev && prev.file !== file) this.fileToChatId.delete(prev.file)
    this.entries.set(thread.id, entry)
    this.fileToChatId.set(file, thread.id)
  }

  /**
   * Synchronously sets an indexed entry from pre-built `IndexedMessageEntry[]`.
   */
  setIndexedEntry(params: {
    chatId: string
    file: string
    title: string
    projectDir: string | null
    updatedAt: number
    mtimeMs: number
    bytes: number
    messages: IndexedMessageEntry[]
  }): void {
    const prev = this.entries.get(params.chatId)
    if (prev && prev.file !== params.file) this.fileToChatId.delete(prev.file)
    this.entries.set(params.chatId, {
      chatId: params.chatId,
      file: params.file,
      title: params.title,
      lowerTitle: params.title.toLowerCase(),
      projectDir: params.projectDir,
      lowerProjectDir: (params.projectDir ?? '').toLowerCase(),
      updatedAt: params.updatedAt,
      mtimeMs: params.mtimeMs,
      bytes: params.bytes,
      messages: params.messages
    })
    this.fileToChatId.set(params.file, params.chatId)
  }

  /**
   * Updates only metadata (e.g. title, projectDir, updatedAt, mtimeMs, bytes) if messages are already indexed.
   */
  updateMetadata(summary: Pick<Thread, 'id' | 'title' | 'projectDir' | 'updatedAt'>, file: string, mtimeMs?: number, bytes?: number): boolean {
    const existing = this.entries.get(summary.id)
    if (!existing) return false
    existing.file = file
    existing.title = summary.title
    existing.lowerTitle = summary.title.toLowerCase()
    existing.projectDir = summary.projectDir ?? null
    existing.lowerProjectDir = (summary.projectDir ?? '').toLowerCase()
    existing.updatedAt = summary.updatedAt
    if (mtimeMs !== undefined) existing.mtimeMs = mtimeMs
    if (bytes !== undefined) existing.bytes = bytes
    this.fileToChatId.set(file, summary.id)
    return true
  }

  removeThread(chatId: string): void {
    const existing = this.entries.get(chatId)
    if (existing) this.fileToChatId.delete(existing.file)
    this.entries.delete(chatId)
  }

  /**
   * Incrementally synchronizes the in-memory index with disk files in `dir`.
   * - Uses async `fs.promises.readFile` with bounded concurrency (`<= 4`).
   * - Only reads files that are new or whose `mtimeMs` / `bytes` changed.
   * - Strictly skips `index.json`, `legacy-localstorage-backup.json`, `*.bak`, `*.tmp`.
   */
  async syncWithDisk(
    dir: string,
    knownSummaries?: ReadonlyMap<string, { file: string; bytes: number; mtime: number; summary: Thread }>,
    onFileRead?: (chatId: string, file: string) => void
  ): Promise<void> {
    if (knownSummaries && knownSummaries.size > 0) {
      const activeIds = new Set<string>()
      const toRead: { chatId: string; file: string; bytes: number; mtime: number; summary: Thread }[] = []
      for (const [chatId, info] of knownSummaries.entries()) {
        if (!isSearchableChatFile(info.file) || info.summary.preview) continue
        activeIds.add(chatId)
        const existing = this.entries.get(chatId)
        if (existing && existing.mtimeMs === info.mtime && existing.bytes === info.bytes) {
          existing.title = info.summary.title
          existing.lowerTitle = info.summary.title.toLowerCase()
          existing.projectDir = info.summary.projectDir ?? null
          existing.lowerProjectDir = (info.summary.projectDir ?? '').toLowerCase()
          existing.updatedAt = info.summary.updatedAt
          continue
        }
        toRead.push({ chatId, ...info })
      }
      for (const id of [...this.entries.keys()]) {
        if (!activeIds.has(id)) this.removeThread(id)
      }
      if (!toRead.length) return
      await Promise.all(
        toRead.map((item) =>
          searchIoGate(async () => {
            const filePath = join(dir, item.file)
            try {
              onFileRead?.(item.chatId, item.file)
              const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<StoredThread> | null
              if (!raw || typeof raw.id !== 'string' || raw.id !== item.chatId || !Array.isArray(raw.messages)) return
              this.indexThread(
                {
                  id: raw.id,
                  title: item.summary.title,
                  projectDir: item.summary.projectDir,
                  updatedAt: item.summary.updatedAt,
                  messages: raw.messages as Message[],
                  preview: raw.preview
                },
                item.file,
                item.mtime,
                item.bytes
              )
            } catch {
              /* Ignore damaged or concurrently removed chat file */
            }
          })
        )
      )
      return
    }

    // Fallback when summaries map isn't populated: scan `dir` directly
    const dirents = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const seenFiles = new Set<string>()
    await Promise.all(
      dirents
        .filter((d) => d.isFile() && isSearchableChatFile(d.name))
        .map((d) =>
          searchIoGate(async () => {
            const filePath = join(dir, d.name)
            try {
              const st = await lstat(filePath)
              if (!st.isFile()) return
              seenFiles.add(d.name)
              const knownId = this.fileToChatId.get(d.name)
              const existing = knownId ? this.entries.get(knownId) : undefined
              if (existing && existing.mtimeMs === st.mtimeMs && existing.bytes === st.size) return
              onFileRead?.(knownId ?? d.name, d.name)
              const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<StoredThread> | null
              if (!raw || typeof raw.id !== 'string' || typeof raw.title !== 'string' || !Array.isArray(raw.messages)) return
              if (raw.preview) return
              this.indexThread(
                {
                  id: raw.id,
                  title: raw.title,
                  projectDir: typeof raw.projectDir === 'string' ? raw.projectDir : null,
                  updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
                  messages: raw.messages as Message[],
                  preview: raw.preview
                },
                d.name,
                st.mtimeMs,
                st.size
              )
            } catch {
              /* Ignore unreadable file */
            }
          })
        )
    )
    for (const [chatId, entry] of [...this.entries.entries()]) {
      if (!seenFiles.has(entry.file)) this.removeThread(chatId)
    }
  }

  /**
   * Executes a multi-keyword AND search across indexed conversations and returns compact `ChatSearchHit[]`.
   */
  search(request: ChatSearchRequest | string, isCurrent: () => boolean = () => true): ChatSearchHit[] {
    const req: ChatSearchRequest = typeof request === 'string' ? { query: request } : request
    const terms = tokenizeSearchQuery(req?.query ?? '')
    if (!terms.length) return []
    const limit = typeof req.limit === 'number' && Number.isFinite(req.limit) && req.limit > 0
      ? Math.min(200, Math.floor(req.limit))
      : 50
    const filterProject = (req.projectDir ?? req.projectId ?? '').trim().toLowerCase()

    const scoredHits: {
      hit: ChatSearchHit
      allTermsInTitle: boolean
      allTermsInSingleMsg: boolean
      updatedAt: number
    }[] = []

    for (const entry of this.entries.values()) {
      if (!isCurrent()) return []
      if (filterProject && entry.lowerProjectDir !== filterProject) continue

      const titleMatchedTerms = terms.filter((term) => entry.lowerTitle.includes(term))
      const projectMatchedTerms = terms.filter((term) => entry.lowerProjectDir.includes(term))
      const titleMatch = titleMatchedTerms.length > 0
      const allTermsInTitle = titleMatchedTerms.length === terms.length

      const coveredTerms = new Set<string>([...titleMatchedTerms, ...projectMatchedTerms])
      let matchCount = 0
      let bestMsg: IndexedMessageEntry | null = null
      let bestMsgTermCount = 0
      let bestMsgTerms: string[] = []

      for (const msg of entry.messages) {
        const msgTerms: string[] = []
        for (const term of terms) {
          if (msg.lowerText.includes(term)) {
            msgTerms.push(term)
            coveredTerms.add(term)
          }
        }
        if (msgTerms.length > 0) {
          matchCount++
          const isBetter =
            msgTerms.length > bestMsgTermCount ||
            (msgTerms.length === bestMsgTermCount && bestMsg !== null && msg.timestamp >= bestMsg.timestamp) ||
            bestMsg === null
          if (isBetter) {
            bestMsg = msg
            bestMsgTermCount = msgTerms.length
            bestMsgTerms = msgTerms
          }
        }
      }

      // Multi-keyword AND requirement: every search term must appear in title, project path, or at least one message
      if (coveredTerms.size < terms.length) continue

      let bestMatch: ChatSearchBestMatch | undefined
      if (bestMsg) {
        const { snippet, matchStart, matchEnd } = buildSearchSnippet(
          bestMsg.text,
          bestMsg.lowerText,
          bestMsgTerms.length ? bestMsgTerms : terms
        )
        bestMatch = {
          messageId: bestMsg.id,
          role: bestMsg.role,
          snippet,
          matchStart,
          matchEnd,
          timestamp: bestMsg.timestamp
        }
      }

      scoredHits.push({
        hit: {
          chatId: entry.chatId,
          title: entry.title,
          titleMatch,
          matchCount,
          ...(bestMatch ? { bestMatch } : {})
        },
        allTermsInTitle,
        allTermsInSingleMsg: bestMsgTermCount === terms.length,
        updatedAt: entry.updatedAt
      })
    }

    scoredHits.sort((a, b) => {
      if (a.allTermsInTitle !== b.allTermsInTitle) return a.allTermsInTitle ? -1 : 1
      if (a.hit.titleMatch !== b.hit.titleMatch) return a.hit.titleMatch ? -1 : 1
      if (a.allTermsInSingleMsg !== b.allTermsInSingleMsg) return a.allTermsInSingleMsg ? -1 : 1
      if (a.hit.matchCount !== b.hit.matchCount) return b.hit.matchCount - a.hit.matchCount
      return b.updatedAt - a.updatedAt
    })

    return scoredHits.slice(0, limit).map((item) => item.hit)
  }
}
