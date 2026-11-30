export interface ParsedDiffLine {
  kind: 'context' | 'add' | 'del' | 'meta'
  oldLine: number | null
  newLine: number | null
  /** Raw unified diff line including leading prefix (` `, `+`, `-`, or `\`). */
  raw: string
  /** Display text without the leading diff prefix. */
  text: string
}

export interface ParsedDiffHunk {
  index: number
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: ParsedDiffLine[]
}

export interface ParsedDiffFile {
  headerLines: string[]
  hunks: ParsedDiffHunk[]
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Parses a unified diff string into its file header lines and structured hunks with dual line numbers. */
export function parseUnifiedDiffHunks(diff: string): ParsedDiffFile {
  if (!diff) return { headerLines: [], hunks: [] }
  const normalized = diff.replace(/\r\n/g, '\n')
  const rawLines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')

  const headerLines: string[] = []
  const hunks: ParsedDiffHunk[] = []
  let current: ParsedDiffHunk | null = null
  let oldCursor = 0
  let newCursor = 0

  for (const raw of rawLines) {
    const match = HUNK_HEADER_RE.exec(raw)
    if (match) {
      const oldStart = Number(match[1])
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1
      const newStart = Number(match[3])
      const newCount = match[4] !== undefined ? Number(match[4]) : 1
      oldCursor = oldStart
      newCursor = newStart
      current = {
        index: hunks.length,
        header: raw,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: []
      }
      hunks.push(current)
      continue
    }

    if (!current) {
      headerLines.push(raw)
      continue
    }

    if (raw.startsWith('+')) {
      current.lines.push({ kind: 'add', oldLine: null, newLine: newCursor++, raw, text: raw.slice(1) })
    } else if (raw.startsWith('-')) {
      current.lines.push({ kind: 'del', oldLine: oldCursor++, newLine: null, raw, text: raw.slice(1) })
    } else if (raw.startsWith('\\')) {
      current.lines.push({ kind: 'meta', oldLine: null, newLine: null, raw, text: raw })
    } else {
      const text = raw.startsWith(' ') ? raw.slice(1) : raw
      current.lines.push({ kind: 'context', oldLine: oldCursor++, newLine: newCursor++, raw: raw.startsWith(' ') ? raw : ' ' + raw, text })
    }
  }

  return { headerLines, hunks }
}

/** Builds a standalone unified diff patch containing only a single hunk for `git apply`. */
export function buildSingleHunkPatch(fileHeader: readonly string[], hunk: ParsedDiffHunk): string {
  const header = fileHeader.filter((line) => line.length > 0)
  if (!header.some((l) => l.startsWith('--- ')) || !header.some((l) => l.startsWith('+++ '))) {
    return ''
  }
  const lines = [...header, hunk.header, ...hunk.lines.map((l) => l.raw)]
  return lines.join('\n') + '\n'
}
