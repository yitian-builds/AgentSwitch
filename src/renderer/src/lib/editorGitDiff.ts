import { diffLines } from 'diff'
import type { GitFileBaselineStatus } from '@shared/types'

export type GitDiffHunkType = 'added' | 'modified' | 'deleted'

export interface GitDiffHunk {
  id: string
  type: GitDiffHunkType
  /** 1-based inclusive start line in the current document (for deleted hunks, the anchor line). */
  startLine: number
  /** 1-based inclusive end line in the current document (equals startLine for deleted hunks). */
  endLine: number
  /** True when a pure deletion happened before line 1 (top of file). */
  deletedAtTop?: boolean
  /** Original lines from HEAD (empty for pure added hunks). */
  oldLines: string[]
  /** Working lines in the current document (empty for pure deleted hunks). */
  newLines: string[]
}

export interface GitDiffSummary {
  hunks: GitDiffHunk[]
  addedCount: number
  deletedCount: number
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function splitDiffChunkLines(value: string): string[] {
  if (!value) return []
  const trimmed = value.endsWith('\n') ? value.slice(0, -1) : value
  return trimmed.split('\n')
}

function countDocLines(text: string): number {
  if (!text) return 1
  return text.split('\n').length
}

/**
 * Computes VS Code-style line-level Git hunks between a HEAD baseline and the current editor buffer.
 * Returns an empty summary for non-repo, binary, or oversized files.
 */
export function computeGitDiff(
  baseline: string | null,
  current: string,
  status: GitFileBaselineStatus
): GitDiffSummary {
  if (status === 'not-a-repo' || status === 'binary-or-too-large' || baseline === null) {
    return { hunks: [], addedCount: 0, deletedCount: 0 }
  }

  const normCurrent = normalizeLineEndings(current)
  if (status === 'untracked') {
    if (!normCurrent) return { hunks: [], addedCount: 0, deletedCount: 0 }
    const lines = normCurrent.split('\n')
    return {
      hunks: [{
        id: 'added:1:' + lines.length,
        type: 'added',
        startLine: 1,
        endLine: lines.length,
        oldLines: [],
        newLines: lines
      }],
      addedCount: lines.length,
      deletedCount: 0
    }
  }

  const normBaseline = normalizeLineEndings(baseline)
  if (normBaseline === normCurrent) {
    return { hunks: [], addedCount: 0, deletedCount: 0 }
  }

  const changes = diffLines(normBaseline, normCurrent)
  const totalCurrLines = countDocLines(normCurrent)
  const hunks: GitDiffHunk[] = []
  let addedCount = 0
  let deletedCount = 0
  let currLine = 1

  for (let i = 0; i < changes.length; i++) {
    const part = changes[i]
    if (!part.added && !part.removed) {
      currLine += part.count ?? splitDiffChunkLines(part.value).length
      continue
    }

    if (part.removed && changes[i + 1]?.added) {
      const next = changes[++i]
      const oldLines = splitDiffChunkLines(part.value)
      const newLines = splitDiffChunkLines(next.value)
      const startLine = currLine
      const endLine = Math.max(startLine, currLine + newLines.length - 1)
      hunks.push({
        id: `modified:${startLine}:${endLine}`,
        type: 'modified',
        startLine,
        endLine,
        oldLines,
        newLines
      })
      addedCount += newLines.length
      deletedCount += oldLines.length
      currLine += newLines.length
      continue
    }

    if (part.added) {
      const newLines = splitDiffChunkLines(part.value)
      const startLine = currLine
      const endLine = Math.max(startLine, currLine + newLines.length - 1)
      hunks.push({
        id: `added:${startLine}:${endLine}`,
        type: 'added',
        startLine,
        endLine,
        oldLines: [],
        newLines
      })
      addedCount += newLines.length
      currLine += newLines.length
      continue
    }

    if (part.removed) {
      const oldLines = splitDiffChunkLines(part.value)
      const deletedAtTop = currLine === 1
      const anchorLine = deletedAtTop ? 1 : Math.min(currLine - 1, totalCurrLines)
      hunks.push({
        id: `deleted:${anchorLine}:${deletedAtTop ? 'top' : 'after'}`,
        type: 'deleted',
        startLine: anchorLine,
        endLine: anchorLine,
        deletedAtTop,
        oldLines,
        newLines: []
      })
      deletedCount += oldLines.length
    }
  }

  return { hunks, addedCount, deletedCount }
}

/** Finds the next or previous hunk relative to `currentLine` with circular wrap-around. */
export function findAdjacentHunk(
  hunks: readonly GitDiffHunk[],
  currentLine: number,
  direction: 'prev' | 'next'
): GitDiffHunk | null {
  if (!hunks.length) return null
  if (direction === 'next') {
    const next = hunks.find((h) => h.startLine > currentLine)
    return next ?? hunks[0]
  }
  for (let i = hunks.length - 1; i >= 0; i--) {
    if (hunks[i].startLine < currentLine) return hunks[i]
  }
  return hunks[hunks.length - 1]
}

function lineOffsets(docText: string): { from: number; to: number }[] {
  const lines: { from: number; to: number }[] = []
  let start = 0
  for (let i = 0; i < docText.length; i++) {
    if (docText.charCodeAt(i) === 10) {
      lines.push({ from: start, to: i })
      start = i + 1
    }
  }
  lines.push({ from: start, to: docText.length })
  return lines
}

/**
 * Computes the exact CodeMirror document change `{ from, to, insert }` needed to revert a single
 * hunk back to its HEAD content (preserving CodeMirror's native undo history).
 */
export function computeRevertHunkChange(
  docText: string,
  hunk: GitDiffHunk
): { from: number; to: number; insert: string } | null {
  const offsets = lineOffsets(docText)
  const lineCount = offsets.length

  if (hunk.type === 'modified') {
    const startIdx = Math.max(0, Math.min(hunk.startLine - 1, lineCount - 1))
    const endIdx = Math.max(startIdx, Math.min(hunk.endLine - 1, lineCount - 1))
    return {
      from: offsets[startIdx].from,
      to: offsets[endIdx].to,
      insert: hunk.oldLines.join('\n')
    }
  }

  if (hunk.type === 'added') {
    const startIdx = Math.max(0, Math.min(hunk.startLine - 1, lineCount - 1))
    const endIdx = Math.max(startIdx, Math.min(hunk.endLine - 1, lineCount - 1))
    if (startIdx === 0 && endIdx === lineCount - 1) {
      return { from: 0, to: docText.length, insert: '' }
    }
    if (endIdx < lineCount - 1) {
      // Remove the added lines along with the newline terminating the last added line.
      return { from: offsets[startIdx].from, to: offsets[endIdx].to + 1, insert: '' }
    }
    // Added at the very end of the file: remove the preceding newline as well.
    return { from: Math.max(0, offsets[startIdx].from - 1), to: offsets[endIdx].to, insert: '' }
  }

  // hunk.type === 'deleted'
  const restored = hunk.oldLines.join('\n')
  if (!restored && hunk.oldLines.length === 0) return null
  if (hunk.deletedAtTop) {
    if (!docText) return { from: 0, to: 0, insert: restored }
    return { from: 0, to: 0, insert: restored + '\n' }
  }
  const anchorIdx = Math.max(0, Math.min(hunk.startLine - 1, lineCount - 1))
  const anchorEnd = offsets[anchorIdx].to
  return {
    from: anchorEnd,
    to: anchorEnd,
    insert: '\n' + restored
  }
}

export function applyRevertHunkToText(docText: string, hunk: GitDiffHunk): string {
  const change = computeRevertHunkChange(docText, hunk)
  if (!change) return docText
  return docText.slice(0, change.from) + change.insert + docText.slice(change.to)
}
