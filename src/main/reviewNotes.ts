import { constants } from 'node:fs'
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { formatCiNotes } from './ciLog'
import {
  REVIEW_NOTE_LIMITS,
  formatGithubNotesPrompt,
  formatReviewNotesPrompt,
  isSafeNotePath,
  relocateNote,
  sanitizeReviewNotes,
  sanitizeReviewNotesState,
  type ResolvedReviewNote,
  type ReviewNote,
  type ReviewNotesState
} from '@shared/reviewNotes'

/**
 * Pending diff line comments, one small file per chat under `<userData>/review-notes/`.
 * They never go into the chat file until sent (then they are part of the user message).
 */

const THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/
const MAX_FILE_BYTES = 2 * 1024 * 1024
/** Per code line in the prompt (keeps 40 lines + the comment under the section limit). */
const MAX_PROMPT_LINE = 300
const pending = new Map<string, Promise<unknown>>()

function mutate<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const next = (pending.get(file) ?? Promise.resolve()).then(operation, operation)
  pending.set(file, next)
  const finish = () => { if (pending.get(file) === next) pending.delete(file) }
  void next.then(finish, finish)
  return next
}

export const reviewNotesFile = (root: string, threadId: string): string | null =>
  THREAD_ID.test(threadId) ? join(root, `${threadId}.json`) : null

export async function readReviewNotes(root: string, threadId: unknown): Promise<ReviewNotesState> {
  const file = typeof threadId === 'string' ? reviewNotesFile(root, threadId) : null
  if (!file) return sanitizeReviewNotesState(null)
  try {
    await pending.get(file)?.catch(() => {})
    return sanitizeReviewNotesState(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return sanitizeReviewNotesState(null)
  }
}

export async function writeReviewNotes(root: string, threadId: unknown, value: unknown): Promise<ReviewNotesState> {
  const file = typeof threadId === 'string' ? reviewNotesFile(root, threadId) : null
  if (!file) throw new Error('bad chat id')
  const state = sanitizeReviewNotesState(value)
  return mutate(file, async () => {
    if (!state.notes.length) {
      await rm(file, { force: true })
      return state
    }
    await mkdir(root, { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(state), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
    return state
  })
}

export async function removeReviewNotes(root: string, threadId: string): Promise<void> {
  const file = reviewNotesFile(root, threadId)
  if (file) await mutate(file, () => rm(file, { force: true }))
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** The file's current lines, or null when it can't be read safely (gone, outside the folder, too big). */
async function readLines(cwd: string, path: string): Promise<string[] | null> {
  if (!isSafeNotePath(path)) return null
  try {
    const root = await realpath(cwd)
    const real = await realpath(join(root, path))
    if (!inside(root, real) || real === root) return null
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return null
      const checked = await realpath(join(root, path))
      if (checked !== real) return null
      const current = await stat(checked)
      if (info.dev !== current.dev || info.ino !== current.ino) return null
      const buffer = Buffer.alloc(info.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const data = buffer.subarray(0, offset)
      if (offset > info.size || data.includes(0)) return null
      return data.toString('utf8').split(/\r\n|\n/)
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/**
 * Re-reads every note's code from the chat's working folder (never trusts the renderer's copy
 * of the code), following lines that moved; notes whose code changed are marked outdated and
 * carry the text they were written against.
 */
export async function resolveReviewNotes(cwd: string | null, notes: ReviewNote[]): Promise<ResolvedReviewNote[]> {
  const cache = new Map<string, Promise<string[] | null>>()
  const out: ResolvedReviewNote[] = []
  for (const note of sanitizeReviewNotes(notes)) {
    let lines = cache.get(note.path)
    if (!lines) cache.set(note.path, (lines = cwd ? readLines(cwd, note.path) : Promise.resolve(null)))
    const current = await lines
    const at = current ? relocateNote(note, (n) => current[n - 1]) : null
    const code = at && current ? current.slice(at.startLine - 1, at.endLine) : note.lineText
    out.push({
      path: note.path,
      startLine: at?.startLine ?? note.startLine,
      endLine: at?.endLine ?? note.endLine,
      code: code.slice(0, REVIEW_NOTE_LIMITS.maxLines).map((l) => (l.length > MAX_PROMPT_LINE ? l.slice(0, MAX_PROMPT_LINE) + '…' : l)),
      body: note.body,
      outdated: !at
    })
  }
  return out
}

export async function reviewNotesPrompt(cwd: string | null, notes: unknown, staging?: string, threadId?: string): Promise<string> {
  const clean = sanitizeReviewNotes(notes)
  if (!clean.length) return ''
  const code = formatReviewNotesPrompt(await resolveReviewNotes(cwd, clean.filter((note) => note.source === 'local')))
  const github = formatGithubNotesPrompt(clean, REVIEW_NOTE_LIMITS.maxPromptBytes - Buffer.byteLength(code))
  const ci = await formatCiNotes(cwd, staging, threadId, clean,
    REVIEW_NOTE_LIMITS.maxPromptBytes - Buffer.byteLength(code) - Buffer.byteLength(github))
  return [code, github, ci].filter(Boolean).join('\n\n')
}
