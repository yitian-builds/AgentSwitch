import { useEffect, useSyncExternalStore } from 'react'
import type { PrReviews } from '@shared/reviewNotes'

/**
 * Unresolved GitHub review threads of a chat's PR, read when the Changes panel opens and on
 * manual refresh (no polling). Memory only: GitHub is the source of truth.
 */
export interface PrReviewsState {
  loading: boolean
  data: PrReviews | null
  error: string | null
}

const IDLE: PrReviewsState = { loading: false, data: null, error: null }
const states = new Map<string, PrReviewsState>()
const listeners = new Set<() => void>()
const requests = new Map<string, number>()
let seq = 0

const emit = () => { for (const l of listeners) l() }
const set = (threadId: string, state: PrReviewsState) => { states.set(threadId, state); emit() }

export function getPrReviews(threadId: string | null): PrReviewsState {
  return (threadId && states.get(threadId)) || IDLE
}

export async function loadPrReviews(threadId: string): Promise<void> {
  const call = window.agentswitch?.chat?.prReviews
  if (!call) return
  const id = ++seq
  requests.set(threadId, id)
  set(threadId, { ...getPrReviews(threadId), loading: true, error: null })
  try {
    const result = await call(threadId)
    if (requests.get(threadId) !== id) return
    set(threadId, result.ok ? { loading: false, data: result.value, error: null }
      : { loading: false, data: getPrReviews(threadId).data, error: result.code })
  } catch (error) {
    if (requests.get(threadId) !== id) return
    set(threadId, { loading: false, data: getPrReviews(threadId).data, error: String(error) })
  }
}

/** Forget a chat's threads (PR unlinked or URL changed). */
export function resetPrReviews(threadId: string): void {
  requests.delete(threadId)
  if (states.delete(threadId)) emit()
}

/** Reads once per (chat, PR url) while mounted; `null` url = the chat has no PR. */
export function usePrReviews(threadId: string | null, prUrl: string | null): PrReviewsState {
  const state = useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    () => getPrReviews(prUrl ? threadId : null)
  )
  useEffect(() => {
    if (!threadId || !prUrl) return
    const current = getPrReviews(threadId)
    if (current.data && current.data.url !== prUrl) resetPrReviews(threadId)
    if (!getPrReviews(threadId).data && !getPrReviews(threadId).loading) void loadPrReviews(threadId)
  }, [threadId, prUrl])
  return state
}
