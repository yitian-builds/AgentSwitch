import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ExtDescription, ExtOverview, ExtTranslateProgressEvent, ProfileId, ProfileKind, SkillList } from '@shared/types'
import type { Locale } from '@shared/i18n'
import { useI18n } from './i18n'

/**
 * Skills and MCP servers an account would load in a project, read by the main process from the
 * CLIs' local config files (no CLI run, no model call). Results are kept per account + folder
 * so menus open instantly; each open re-reads in the background (the main process caches 15 s).
 */

type Key = string
const cacheSubs = new Set<() => void>()
const subscribeCache = (cb: () => void) => (cacheSubs.add(cb), () => void cacheSubs.delete(cb))
let cacheRevision = 0

export function invalidateExtCache(): void {
  skillStore.clear()
  overviewStore.clear()
  cacheRevision++
  for (const cb of cacheSubs) cb()
}

function useLocalConfig<T>(
  fetcher: (id: ProfileId, cwd: string | null, refresh: boolean, locale: Locale) => Promise<T>,
  store: Map<Key, T>,
  id: ProfileId | null,
  cwd: string | null,
  active: boolean
) {
  const { locale } = useI18n()
  const key = id ? JSON.stringify([id, cwd, locale]) : null
  const revision = useSyncExternalStore(subscribeCache, () => cacheRevision)
  const [result, setResult] = useState<{ key: Key; data: T | null } | null>(null)
  const [loadingKey, setLoadingKey] = useState<Key | null>(null)
  const latest = useRef(key)
  latest.current = key
  const request = useRef(0)

  const load = useCallback(async (refresh = false, background = false) => {
    if (!id || !key) return
    const startedAt = cacheRevision
    const requestId = ++request.current
    const isCurrent = () => request.current === requestId && latest.current === key && cacheRevision === startedAt
    if (!background) setLoadingKey(key)
    try {
      const data = await fetcher(id, cwd, refresh, locale)
      if (!isCurrent()) return
      store.set(key, data)
      setResult({ key, data })
    } catch {
      if (isCurrent()) setResult({ key, data: store.get(key) ?? null })
    } finally {
      if (isCurrent()) setLoadingKey(null)
    }
  }, [id, cwd, key, locale, fetcher, store])

  useEffect(() => {
    if (!key || !active) return
    void load(false, true)
    const timer = window.setInterval(() => { if (!document.hidden) void load(false, true) }, 60_000)
    return () => window.clearInterval(timer)
  }, [key, active, load, revision])

  const data = result?.key === key ? result.data : key ? (store.get(key) ?? null) : null
  return { data, loading: !!key && (loadingKey === key || (active && !data && result?.key !== key)), reload: () => load(true) }
}

const skillStore = new Map<Key, SkillList>()
const fetchSkills = (id: ProfileId, cwd: string | null, refresh: boolean, locale: Locale) => window.agentswitch.ext.skills(id, cwd, refresh, locale)

/** `active`: fetch now (e.g. when the / menu opens); otherwise only cached data is returned. */
export const useSkills = (id: ProfileId | null, cwd: string | null, active: boolean) => useLocalConfig(fetchSkills, skillStore, id, cwd, active)

const overviewStore = new Map<Key, ExtOverview>()
const fetchOverview = (id: ProfileId, cwd: string | null, refresh: boolean, locale: Locale) => window.agentswitch.ext.overview(id, cwd, refresh, locale)
/** Skills, agents, plugins, MCP, rules and hooks for the extensions settings page. */
export const useOverview = (id: ProfileId | null, cwd: string | null, active = true) => useLocalConfig(fetchOverview, overviewStore, id, cwd, active)

const ORIGINAL_KEY = 'agentswitch.extensions.showOriginal'
let showOriginal = window.localStorage.getItem(ORIGINAL_KEY) === 'true'
const descriptionSubs = new Set<() => void>()
const subscribeDescription = (cb: () => void) => (descriptionSubs.add(cb), () => void descriptionSubs.delete(cb))

export const useShowOriginalDesc = () => useSyncExternalStore(subscribeDescription, () => showOriginal)

export function setShowOriginalDesc(value: boolean): void {
  showOriginal = value
  window.localStorage.setItem(ORIGINAL_KEY, String(value))
  for (const cb of descriptionSubs) cb()
}

export function displayExtDescription(item: ExtDescription, original: boolean): string {
  return original ? item.description : item.translatedDescription ?? item.description
}

let translateProgress: ExtTranslateProgressEvent | null = null
const progressSubs = new Set<() => void>()
const subscribeProgress = (cb: () => void) => (progressSubs.add(cb), () => void progressSubs.delete(cb))
export const useTranslateProgress = () => useSyncExternalStore(subscribeProgress, () => translateProgress)

window.agentswitch.ext.onTranslateProgress((event) => {
  const previous = translateProgress
  translateProgress = event
  if (event.status !== 'running' || event.translated > (previous?.runId === event.runId ? previous.translated : 0)) {
    invalidateExtCache()
  }
  for (const cb of progressSubs) cb()
})

// ---- pinned capabilities (per CLI kind, stored in userData) ------------------------------------------

let pins: Partial<Record<ProfileKind, string[]>> = {}
const pinSubs = new Set<() => void>()
void window.agentswitch.ext
  .pins()
  .then((p) => {
    pins = p ?? {}
    for (const cb of pinSubs) cb()
  })
  .catch(() => {})

const subscribePins = (cb: () => void) => (pinSubs.add(cb), () => void pinSubs.delete(cb))
const EMPTY: string[] = []

/** Pinned capability keys for a CLI kind (pinned ones lead the / menu). */
export const usePins = (kind: ProfileKind | null | undefined): string[] => useSyncExternalStore(subscribePins, () => (kind ? (pins[kind] ?? EMPTY) : EMPTY))

export function togglePin(kind: ProfileKind, key: string): void {
  const cur = pins[kind] ?? []
  const next = cur.includes(key) ? cur.filter((entry) => entry !== key) : [key, ...cur].filter((entry) => entry.length < 240).slice(0, 400)
  pins = { ...pins, [kind]: next }
  for (const cb of pinSubs) cb()
  void window.agentswitch.ext.setPins(kind, next)
}

/** Pinned first (in pin order), the rest unchanged. */
export function pinnedFirst<T>(items: T[], pinned: string[], key: (item: T) => string): T[] {
  if (!pinned.length) return items
  const rank = new Map(pinned.map((n, i) => [n, i]))
  return [...items].sort((a, b) => (rank.get(key(a)) ?? 1e9) - (rank.get(key(b)) ?? 1e9))
}

// ---- recently used capabilities (per CLI kind, stored in localStorage) -------------------------------

const RECENT_KEY = 'agentswitch.extensions.recentIds'
const RECENT_LIMIT = 5

export function pushRecentCapability(list: readonly string[], key: string, limit = RECENT_LIMIT): string[] {
  if (!key || key.length >= 240) return [...list].slice(0, limit)
  return [key, ...list.filter((item) => item !== key)].slice(0, limit)
}

function readRecentMap(): Partial<Record<ProfileKind, string[]>> {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Partial<Record<ProfileKind, string[]>> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k as ProfileKind] = v.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, RECENT_LIMIT)
      }
    }
    return out
  } catch {
    return {}
  }
}

let recentMap: Partial<Record<ProfileKind, string[]>> = readRecentMap()
const recentSubs = new Set<() => void>()
const subscribeRecent = (cb: () => void) => (recentSubs.add(cb), () => void recentSubs.delete(cb))

export const useRecentCapabilities = (kind: ProfileKind | null | undefined): string[] =>
  useSyncExternalStore(subscribeRecent, () => (kind ? (recentMap[kind] ?? EMPTY) : EMPTY))

export function recordRecentCapability(kind: ProfileKind | null | undefined, key: string): void {
  if (!kind || !key) return
  const next = pushRecentCapability(recentMap[kind] ?? EMPTY, key)
  recentMap = { ...recentMap, [kind]: next }
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(recentMap))
  } catch {
    // Ignore storage quota errors.
  }
  for (const cb of recentSubs) cb()
}
