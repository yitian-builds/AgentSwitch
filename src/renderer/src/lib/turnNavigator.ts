import type { AssistantMessage, Message, UserMessage } from '@shared/chat'
import { stripMarks } from '@shared/markers'

export interface ConversationTurn {
  /** Stable turn identifier used for bookmarking */
  turnId: string
  /** Unique DOM anchor identifier matching the user message wrapper */
  anchorId: string
  /** 1-based turn index */
  index: number
  /** Single-line user prompt title (or localized fallback for attachment-only messages) */
  userTitle: string
  /** Clean plain-text assistant reply excerpt (or localized streaming/empty fallback) */
  assistantExcerpt: string
  /** Whether any assistant reply in this turn is currently streaming or queued */
  isStreaming: boolean
  /** Whether this turn is bookmarked in the current thread */
  isBookmarked: boolean
}

export interface TurnExtractLabels {
  imageFallback: string
  attachmentFallback: string
  streamingFallback: string
  emptyReplyFallback: string
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const TURN_BOOKMARKS_STORAGE_KEY = 'agentswitch.turnBookmarks'

const DEFAULT_EXCERPT_MAX_LEN = 140
const MAX_USER_TITLE_LEN = 120
const EXCERPT_CACHE_LIMIT = 600
const excerptCache = new Map<string, string>()

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * Strips Markdown syntax, hidden AgentSwitch markers, HTML tags, code fences, links,
 * and table dividers into a clean, readable plain-text excerpt.
 */
export function cleanMarkdownExcerpt(raw: string, maxLen = DEFAULT_EXCERPT_MAX_LEN): string {
  const stripped = stripMarks(raw ?? '')
  if (!stripped.trim()) return ''

  const normalize = (input: string): string =>
    input
      // Remove HTML <br> and other tags
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/?[^>]+>/g, ' ')
      // Markdown images ![alt](url) -> alt
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Markdown links [label](url) -> label
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      // Reference-style links [label][ref] -> label
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      // Table separator rows | --- | :---: |
      .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
      // Horizontal rules
      .replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ')
      // Headings, blockquotes, list markers
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+\.\s+/gm, '')
      // Table cell pipes
      .replace(/\|/g, ' ')
      // Inline code backticks
      .replace(/`([^`]+)`/g, '$1')
      // Bold / italic / strikethrough markers
      .replace(/(\*\*\*|___)(.*?)\1/g, '$2')
      .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
      .replace(/(^|[\s(])([*_])([^\s*_](?:.*?[^\s*_])?)\2(?=[\s).,!?;:]|$)/g, '$1$3')
      // Collapse whitespace
      .replace(/\s+/g, ' ')
      .trim()

  // First try removing fenced code blocks so prose explanations take priority in the preview.
  const withoutFences = stripped.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ')
  let cleaned = normalize(withoutFences)

  // If the entire reply was a code block, fall back to stripping only the fence delimiters.
  if (!cleaned) {
    const unfenced = stripped.replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, ' ')
    cleaned = normalize(unfenced)
  }

  if (!cleaned) return ''
  if (cleaned.length <= maxLen) return cleaned
  return cleaned.slice(0, maxLen).trimEnd() + '…'
}

function cachedAssistantExcerpt(msg: AssistantMessage): string {
  if (!msg.content) return ''
  // Avoid polluting cache with rapidly changing partial chunks while streaming
  if (msg.status === 'streaming') return cleanMarkdownExcerpt(msg.content)
  const key = `${msg.id}:${msg.content.length}:${msg.content.slice(-16)}`
  const hit = excerptCache.get(key)
  if (hit !== undefined) return hit
  const computed = cleanMarkdownExcerpt(msg.content)
  if (excerptCache.size >= EXCERPT_CACHE_LIMIT) {
    const firstKey = excerptCache.keys().next().value
    if (firstKey !== undefined) excerptCache.delete(firstKey)
  }
  excerptCache.set(key, computed)
  return computed
}

function extractUserTitle(msg: UserMessage, labels: TurnExtractLabels): string {
  const lines = (msg.text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const normalized = line.replace(/\s+/g, ' ').trim()
    if (normalized) {
      return normalized.length > MAX_USER_TITLE_LEN
        ? normalized.slice(0, MAX_USER_TITLE_LEN).trimEnd() + '…'
        : normalized
    }
  }
  if (msg.attachments?.length) {
    const hasImage = msg.attachments.some((a) => a.isImage)
    return hasImage ? labels.imageFallback : labels.attachmentFallback
  }
  if (msg.quote?.excerpt) {
    const firstQuoteLine = msg.quote.excerpt.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean)
    if (firstQuoteLine) {
      return firstQuoteLine.length > MAX_USER_TITLE_LEN
        ? firstQuoteLine.slice(0, MAX_USER_TITLE_LEN).trimEnd() + '…'
        : firstQuoteLine
    }
  }
  return labels.attachmentFallback
}

/**
 * Groups flat conversation messages into ordered user+assistant turns for the floor navigator.
 */
export function extractConversationTurns(
  messages: readonly Message[],
  bookmarkedIds: ReadonlySet<string>,
  labels: TurnExtractLabels
): ConversationTurn[] {
  const grouped: { user: UserMessage; replies: AssistantMessage[] }[] = []
  let current: { user: UserMessage; replies: AssistantMessage[] } | null = null

  for (const msg of messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'user') {
      if (msg.kind === 'handoff') {
        current = null
        continue
      }
      current = { user: msg, replies: [] }
      grouped.push(current)
      continue
    }
    if (msg.role === 'assistant' && current) {
      current.replies.push(msg)
    }
  }

  return grouped.map((entry, idx) => {
    const turnId = entry.user.turnId || entry.user.id
    const isStreaming = entry.replies.some((r) => r.status === 'streaming' || r.status === 'queued')

    let assistantExcerpt = ''
    for (let i = entry.replies.length - 1; i >= 0; i--) {
      const excerpt = cachedAssistantExcerpt(entry.replies[i])
      if (excerpt) {
        assistantExcerpt = excerpt
        break
      }
    }

    if (!assistantExcerpt) {
      assistantExcerpt = isStreaming ? labels.streamingFallback : labels.emptyReplyFallback
    }

    return {
      turnId,
      anchorId: entry.user.id,
      index: idx + 1,
      userTitle: extractUserTitle(entry.user, labels),
      assistantExcerpt,
      isStreaming,
      isBookmarked: bookmarkedIds.has(turnId)
    }
  })
}

/**
 * Computes stepped fisheye bar width (px) for tick `index` given `hoveredIndex`.
 */
export function computeTickWidth(index: number, hoveredIndex: number | null): number {
  if (hoveredIndex === null) return 8
  const distance = Math.abs(index - hoveredIndex)
  if (distance === 0) return 24
  if (distance === 1) return 18
  if (distance === 2) return 13
  if (distance === 3) return 9
  return 6
}

function readBookmarkMap(storage: StorageLike | null): Record<string, string[]> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(TURN_BOOKMARKS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        const clean = [...new Set(v.filter((item): item is string => typeof item === 'string' && item.length > 0))]
        if (clean.length > 0) result[k] = clean
      }
    }
    return result
  } catch {
    return {}
  }
}

function writeBookmarkMap(map: Record<string, string[]>, storage: StorageLike | null): void {
  if (!storage) return
  try {
    storage.setItem(TURN_BOOKMARKS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore quota or storage unavailability errors.
  }
}

export function loadTurnBookmarks(threadId: string | null | undefined, storage: StorageLike | null = getDefaultStorage()): Set<string> {
  if (!threadId) return new Set()
  const map = readBookmarkMap(storage)
  return new Set(map[threadId] ?? [])
}

export function toggleTurnBookmark(
  threadId: string,
  turnId: string,
  storage: StorageLike | null = getDefaultStorage()
): Set<string> {
  if (!threadId || !turnId) return new Set()
  const map = readBookmarkMap(storage)
  const next = new Set(map[threadId] ?? [])
  if (next.has(turnId)) next.delete(turnId)
  else next.add(turnId)

  if (next.size > 0) map[threadId] = [...next]
  else delete map[threadId]

  writeBookmarkMap(map, storage)
  return next
}

export function clearThreadTurnBookmarks(threadId: string, storage: StorageLike | null = getDefaultStorage()): void {
  if (!threadId) return
  const map = readBookmarkMap(storage)
  if (!(threadId in map)) return
  delete map[threadId]
  writeBookmarkMap(map, storage)
}
