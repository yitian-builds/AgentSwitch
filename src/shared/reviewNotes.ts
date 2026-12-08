/**
 * Line comments the user writes on a chat's diff (Changes panel) and sends to the agent with the
 * next message. Pure helpers shared by the renderer (display, anchoring) and the main process
 * (storage, re-reading the code from disk, prompt section).
 */

export interface ReviewNote {
  id: string
  /** Relative to the chat's working folder (forward slashes), as shown in the Changes panel. */
  path: string
  /** New-side line numbers, 1-based, inclusive. */
  startLine: number
  endLine: number
  /** The commented lines as they were when written: used to find them again after edits. */
  lineText: string[]
  /** At least one line exceeded the storage limit and cannot be matched exactly. */
  lineTextTruncated?: true
  body: string
  createdAt: number
  source: 'local'
}

/** Pending notes of one chat; `attached` = they go out with the next message. */
export interface ReviewNotesState {
  attached: boolean
  notes: ReviewNote[]
}

export const REVIEW_NOTE_LIMITS = {
  /** Notes kept per chat. */
  maxNotes: 50,
  /** Lines one note may cover. */
  maxLines: 40,
  maxBody: 4000,
  maxLineChars: 1000,
  maxPath: 1024,
  /** Lines searched above and below the original position when the file changed. */
  searchWindow: 50,
  /** Whole prompt section. */
  maxPromptBytes: 16_000
} as const

const EMPTY_STATE: ReviewNotesState = { attached: false, notes: [] }

export function emptyReviewNotes(): ReviewNotesState {
  return { ...EMPTY_STATE, notes: [] }
}

/** A repo-relative path that stays inside the working folder. */
export function isSafeNotePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > REVIEW_NOTE_LIMITS.maxPath) return false
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[a-z]:/i.test(path)) return false
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function sanitizeNote(value: unknown): ReviewNote | null {
  const n = value as Partial<ReviewNote> | null
  if (!n || typeof n !== 'object') return null
  if (typeof n.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(n.id)) return null
  if (!isSafeNotePath(n.path)) return null
  const start = n.startLine
  const end = n.endLine
  if (typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null
  if (end - start + 1 > REVIEW_NOTE_LIMITS.maxLines) return null
  if (!Array.isArray(n.lineText) || n.lineText.length !== end - start + 1 ||
      !n.lineText.every((l) => typeof l === 'string' && !/[\r\n\0]/.test(l))) return null
  if (typeof n.body !== 'string' || !n.body.trim()) return null
  return {
    id: n.id,
    path: n.path,
    startLine: start,
    endLine: end,
    lineText: n.lineText.map((l) => l.slice(0, REVIEW_NOTE_LIMITS.maxLineChars)),
    ...(n.lineTextTruncated === true || n.lineText.some((l) => l.length > REVIEW_NOTE_LIMITS.maxLineChars)
      ? { lineTextTruncated: true as const } : {}),
    body: n.body.trim().slice(0, REVIEW_NOTE_LIMITS.maxBody),
    createdAt: Number.isFinite(n.createdAt) ? n.createdAt! : 0,
    source: 'local'
  }
}

/** Drops anything malformed (renderer, disk or chat file input). */
export function sanitizeReviewNotes(value: unknown): ReviewNote[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: ReviewNote[] = []
  for (const raw of value) {
    const note = sanitizeNote(raw)
    if (!note || seen.has(note.id)) continue
    seen.add(note.id)
    out.push(note)
    if (out.length >= REVIEW_NOTE_LIMITS.maxNotes) break
  }
  return out
}

export function sanitizeReviewNotesState(value: unknown): ReviewNotesState {
  const v = value as Partial<ReviewNotesState> | null
  if (!v || typeof v !== 'object') return emptyReviewNotes()
  const notes = sanitizeReviewNotes(v.notes)
  return { attached: v.attached === true && notes.length > 0, notes }
}

/**
 * Where the note's lines are now. Tries the recorded position, then the nearest exact match of
 * all its lines within the search window; null when the code changed (the note is outdated).
 */
export function relocateNote(
  note: Pick<ReviewNote, 'startLine' | 'endLine' | 'lineText' | 'lineTextTruncated'>,
  lineAt: (line: number) => string | undefined
): { startLine: number; endLine: number } | null {
  const span = note.lineText.length
  if (!span || note.lineTextTruncated) return null
  const matches = (start: number) => {
    if (start < 1) return false
    for (let i = 0; i < span; i++) if (lineAt(start + i) !== note.lineText[i]) return false
    return true
  }
  if (matches(note.startLine)) return { startLine: note.startLine, endLine: note.startLine + span - 1 }
  for (let d = 1; d <= REVIEW_NOTE_LIMITS.searchWindow; d++) {
    for (const start of [note.startLine - d, note.startLine + d]) {
      if (matches(start)) return { startLine: start, endLine: start + span - 1 }
    }
  }
  return null
}

export type DiffRowKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx' | 'other'

export interface DiffRow {
  kind: DiffRowKind
  text: string
  /** New-side line number (add / ctx rows). */
  newLine?: number
  /** Index of the hunk this row belongs to (-1 before the first hunk). */
  hunk: number
}

/** Unified diff → rows with new-side line numbers. */
export function parseUnifiedDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = []
  let next = 0
  let oldRemaining = 0
  let newRemaining = 0
  let hunk = -1
  if (!diff) return rows
  for (const text of diff.replace(/\n$/, '').split('\n')) {
    const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (header) {
      hunk++
      oldRemaining = Number(header[1] ?? 1)
      next = Number(header[2])
      newRemaining = Number(header[3] ?? 1)
      rows.push({ kind: 'hunk', text, hunk })
    } else if (hunk < 0 && (text.startsWith('---') || text.startsWith('+++') || text.startsWith('diff ') || text.startsWith('index '))) {
      rows.push({ kind: 'meta', text, hunk })
    } else if (newRemaining > 0 && text.startsWith('+')) {
      rows.push({ kind: 'add', text, newLine: next++, hunk })
      newRemaining--
    } else if (oldRemaining > 0 && text.startsWith('-')) {
      rows.push({ kind: 'del', text, hunk })
      oldRemaining--
    } else if (newRemaining > 0 && oldRemaining > 0 && (text.startsWith(' ') || text === '')) {
      rows.push({ kind: 'ctx', text, newLine: next++, hunk })
      newRemaining--
      oldRemaining--
    } else {
      rows.push({ kind: 'other', text, hunk })
    }
  }
  return rows
}

/** New-side line content keyed by line number (only the lines the diff shows). */
export function diffNewLines(rows: DiffRow[]): Map<number, string> {
  const lines = new Map<number, string>()
  for (const row of rows) if (row.newLine !== undefined) lines.set(row.newLine, row.text.slice(1).replace(/\r$/, ''))
  return lines
}

/** Markdown code fence longer than any backtick run inside (so the code can't close it). */
export function codeFence(language: string, contents: string): string {
  const fence = backtickDelimiter(contents, 3)
  return [`${fence}${language}`, contents, fence].join('\n')
}

function backtickDelimiter(text: string, minLength: number): string {
  let length = minLength
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1)
  return '`'.repeat(length)
}

export function fenceLanguage(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) return name.slice(dot + 1).replace(/[^a-z0-9+#-]/g, '') || 'text'
  return 'text'
}

export const noteRangeLabel = (startLine: number, endLine: number) =>
  startLine === endLine ? `L${startLine}` : `L${startLine}–${endLine}`

/** A note with the code as it is on disk now (main process). */
export interface ResolvedReviewNote {
  path: string
  startLine: number
  endLine: number
  code: string[]
  body: string
  /** The commented lines are no longer in the file: `code` is what they were. */
  outdated: boolean
}

/** The prompt section (Chinese, like the rest of the orchestrator prompt). */
export function formatReviewNotesPrompt(notes: ResolvedReviewNote[]): string {
  if (!notes.length) return ''
  const head = '## 代码批注（用户在改动的 Diff 上对具体代码行写的意见，请逐条处理）'
  const encoder = new TextEncoder()
  const bytes = (value: string) => encoder.encode(value).length
  const omitted = (n: number) => n ? `\n\n（另有 ${n} 条批注因长度限制未列出）` : ''
  let result = head
  for (const [index, note] of notes.entries()) {
    const where = note.startLine === note.endLine ? `第 ${note.startLine} 行` : `第 ${note.startLine}–${note.endLine} 行`
    const path = note.path.replace(/[\r\n\t]/g, (char) => JSON.stringify(char).slice(1, -1))
    const fence = backtickDelimiter(path, 1)
    const label = fence.length === 1 ? `\`${path}\`` : `${fence} ${path} ${fence}`
    const heading = `\n\n### ${index + 1}. ${label} ${where}${note.outdated ? '（写批注之后这段代码已变动或无法读取，下面是当时的内容）' : ''}`
    const makeBlock = (count: number) => {
      const code = count ? '\n' + codeFence(fenceLanguage(note.path), note.code.slice(0, count).join('\n')) : ''
      const truncated = count < note.code.length ? '\n（代码片段因长度限制已截断）' : ''
      return `${heading}${code}${truncated}\n意见：${note.body}`
    }
    const available = REVIEW_NOTE_LIMITS.maxPromptBytes - bytes(result) - bytes(omitted(notes.length - index - 1))
    let block = makeBlock(note.code.length)
    if (index === 0 && bytes(block) > available) {
      for (let lines = note.code.length - 1; lines >= 0 && bytes(block) > available; lines--) block = makeBlock(lines)
    }
    if (bytes(block) > available) return result + omitted(notes.length - index)
    result += block
  }
  return result
}
