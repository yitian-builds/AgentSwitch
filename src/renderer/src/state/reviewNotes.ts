import { useEffect, useSyncExternalStore } from 'react'
import { REVIEW_NOTE_LIMITS, emptyReviewNotes, sanitizeReviewNotes, type ReviewNote, type ReviewNotesState } from '@shared/reviewNotes'

/**
 * Pending diff line comments per chat (written in the Changes panel, sent with a message).
 * Kept in memory, loaded from and saved to `<userData>/review-notes/<chat>.json` via IPC.
 */

const states = new Map<string, ReviewNotesState>()
const loading = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
const deleted = new Set<string>()
const EMPTY: ReviewNotesState = emptyReviewNotes()

const emit = () => { for (const l of listeners) l() }

function api() {
  return typeof window !== 'undefined' ? window.agentswitch?.chat : undefined
}

export function loadReviewNotes(threadId: string): Promise<void> {
  if (states.has(threadId) || deleted.has(threadId)) return Promise.resolve()
  let p = loading.get(threadId)
  if (!p) {
    p = (api()?.reviewNotesGet?.(threadId) ?? Promise.resolve(EMPTY))
      .then((state) => {
        if (!states.has(threadId) && !deleted.has(threadId)) states.set(threadId, state)
      })
      .catch(() => { if (!states.has(threadId) && !deleted.has(threadId)) states.set(threadId, emptyReviewNotes()) })
      .finally(() => { loading.delete(threadId); emit() })
    loading.set(threadId, p)
  }
  return p
}

export function getReviewNotes(threadId: string | null): ReviewNotesState {
  return (threadId && states.get(threadId)) || EMPTY
}

function update(threadId: string, fn: (state: ReviewNotesState) => ReviewNotesState) {
  if (deleted.has(threadId)) return
  const next = fn(states.get(threadId) ?? emptyReviewNotes())
  const state = { attached: next.attached && next.notes.length > 0, notes: next.notes }
  states.set(threadId, state)
  const persistence = api()?.reviewNotesSet?.(threadId, state)
  void persistence?.catch((error: unknown) => console.warn('[review-notes] save failed', error))
  emit()
}

const noteId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10)

export async function addReviewNote(threadId: string, note: Omit<ReviewNote, 'id' | 'createdAt' | 'source'>): Promise<boolean> {
  await loadReviewNotes(threadId)
  const [clean] = sanitizeReviewNotes([{ ...note, id: noteId(), createdAt: Date.now() }])
  if (!clean || deleted.has(threadId) || getReviewNotes(threadId).notes.length >= REVIEW_NOTE_LIMITS.maxNotes) return false
  update(threadId, (s) => ({ ...s, notes: [...s.notes, clean] }))
  return true
}

export async function attachReviewEvidence(threadId: string, note: ReviewNote): Promise<boolean> {
  await loadReviewNotes(threadId)
  if (deleted.has(threadId)) return false
  // The same check of the same commit is attached once (its path carries the commit).
  const same = getReviewNotes(threadId).notes.some((n) => n.source === note.source && n.path === note.path &&
    n.ci?.name === note.ci?.name && n.ci?.link === note.ci?.link)
  if (same) {
    update(threadId, (state) => ({ ...state, attached: true }))
    return true
  }
  if (getReviewNotes(threadId).notes.length >= REVIEW_NOTE_LIMITS.maxNotes) return false
  update(threadId, (state) => ({ attached: true, notes: [...state.notes, note] }))
  return true
}

/**
 * Attach GitHub review threads as notes (one note per thread; a thread already pending is not
 * added twice). Returns how many were added, or -1 when the chat's note limit was hit first.
 */
export async function attachGithubNotes(threadId: string, notes: ReviewNote[]): Promise<number> {
  await loadReviewNotes(threadId)
  if (deleted.has(threadId)) return 0
  const current = getReviewNotes(threadId).notes
  const have = new Set(current.map((n) => n.id))
  const fresh = sanitizeReviewNotes(notes).filter((n) => n.source === 'github' && !have.has(n.id))
  const room = REVIEW_NOTE_LIMITS.maxNotes - current.length
  const added = fresh.slice(0, Math.max(0, room))
  if (added.length || notes.length) update(threadId, (s) => ({ attached: true, notes: [...s.notes, ...added] }))
  return added.length < fresh.length ? -1 : added.length
}

export function editReviewNote(threadId: string, id: string, body: string): void {
  update(threadId, (s) => ({ ...s, notes: s.notes.map((n) => (n.id === id ? { ...n, body } : n)) }))
}

export function removeReviewNote(threadId: string, id: string): void {
  update(threadId, (s) => ({ ...s, notes: s.notes.filter((n) => n.id !== id) }))
}

export function clearReviewNotes(threadId: string): void {
  update(threadId, () => emptyReviewNotes())
}

export function setReviewNotesAttached(threadId: string, attached: boolean): void {
  update(threadId, (s) => ({ ...s, attached }))
}

/** The notes to send with a message (attached ones); they leave the pending list. */
export function takeAttachedReviewNotes(threadId: string): ReviewNote[] {
  const state = getReviewNotes(threadId)
  if (!state.attached || !state.notes.length) return []
  const notes = state.notes
  update(threadId, () => emptyReviewNotes())
  return notes
}

/** Puts notes back after a send was declined. */
export function restoreReviewNotes(threadId: string, notes: ReviewNote[]): void {
  if (!notes.length || deleted.has(threadId)) return
  if (!states.has(threadId)) {
    void loadReviewNotes(threadId).then(() => restoreReviewNotes(threadId, notes))
    return
  }
  update(threadId, (s) => {
    const ids = new Set(s.notes.map((n) => n.id))
    return { attached: true, notes: [...notes.filter((n) => !ids.has(n.id)), ...s.notes].slice(0, REVIEW_NOTE_LIMITS.maxNotes) }
  })
}

export function forgetReviewNotes(threadId: string): void {
  deleted.add(threadId)
  states.delete(threadId)
  emit()
}

export function useReviewNotes(threadId: string | null): ReviewNotesState {
  useEffect(() => { if (threadId) void loadReviewNotes(threadId) }, [threadId])
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    () => getReviewNotes(threadId)
  )
}

/** Test hook. */
export function resetReviewNotesForTest(): void {
  states.clear()
  loading.clear()
  deleted.clear()
}
