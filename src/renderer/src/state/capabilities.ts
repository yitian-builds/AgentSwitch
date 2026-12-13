import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { capabilityId, type CapabilityAuthSaveSecretsInput, type CapabilityCatalog, type CapabilityItem, type CapabilityOAuthCancelPendingInput, type CapabilityOAuthConfirmAllowlistInput, type CapabilityOAuthOptions, type CapabilityOAuthProgress, type McpProfile, type StoreCategory } from '@shared/capabilities'
import type { AgentItem, ExtOverview, McpServer, ProfileKind, SkillItem } from '@shared/types'
import { useI18n } from './i18n'

/**
 * Renderer view of the global capability library. One catalog per project folder + locale,
 * shared by the store, the composer `+` menu and the `/` panel. Every CLI and account reads
 * the same data; nothing here depends on the active account.
 */

const store = new Map<string, CapabilityCatalog>()
/** Keys whose cached catalog is outdated: still shown, reloaded in the background. */
const stale = new Set<string>()
const subs = new Set<() => void>()
let revision = 0
const subscribe = (cb: () => void) => (subs.add(cb), () => void subs.delete(cb))
const notify = () => {
  revision++
  for (const cb of subs) cb()
}

let changeTimer: number | undefined
if (typeof window !== 'undefined') {
  window.agentswitch?.cap?.onChanged?.(() => {
    // Coalesce bursts (translation batches, bulk imports).
    window.clearTimeout(changeTimer)
    changeTimer = window.setTimeout(() => {
      for (const key of store.keys()) stale.add(key)
      notify()
    }, 120)
  })
}

export function invalidateCapabilities(): void {
  for (const key of store.keys()) stale.add(key)
  notify()
}

/** Local optimistic patch so toggles respond instantly; the main process broadcast reconciles. */
function patchItem(id: string, patch: Partial<CapabilityItem>): void {
  for (const [key, catalog] of store) {
    if (!catalog.items.some((item) => item.id === id)) continue
    store.set(key, { ...catalog, items: catalog.items.map((item) => (item.id === id ? { ...item, ...patch } : item)) })
  }
  notify()
}

export async function setCapabilityEnabled(id: string, enabled: boolean): Promise<void> {
  patchItem(id, { enabled })
  await window.agentswitch.cap.mutate({ op: 'enable', id, enabled }).catch((error) => {
    patchItem(id, { enabled: !enabled })
    throw error
  })
}

export async function setCapabilityPinned(id: string, pinned: boolean): Promise<void> {
  patchItem(id, { pinned })
  await window.agentswitch.cap.mutate({ op: 'pin', id, pinned }).catch((error) => {
    patchItem(id, { pinned: !pinned })
    throw error
  })
}

function patchCatalog(patch: Partial<Pick<CapabilityCatalog, 'mcpProfile' | 'syncCrossCliRules'>>): void {
  for (const [key, catalog] of store) store.set(key, { ...catalog, ...patch })
  notify()
}

export async function setMcpProfile(profile: McpProfile): Promise<void> {
  const prev = [...store.values()][0]?.mcpProfile
  patchCatalog({ mcpProfile: profile })
  await window.agentswitch.cap.mutate({ op: 'set-mcp-profile', profile }).catch((error) => {
    if (prev) patchCatalog({ mcpProfile: prev })
    throw error
  })
}

export async function setRuleSync(enabled: boolean, id?: string): Promise<void> {
  if (id) {
    patchItem(id, { syncCrossCli: enabled || undefined })
    await window.agentswitch.cap.mutate({ op: 'set-rule-sync', enabled, id }).catch((error) => {
      patchItem(id, { syncCrossCli: !enabled || undefined })
      throw error
    })
    return
  }
  const prev = [...store.values()][0]?.syncCrossCliRules
  patchCatalog({ syncCrossCliRules: enabled })
  await window.agentswitch.cap.mutate({ op: 'set-rule-sync', enabled }).catch((error) => {
    if (prev !== undefined) patchCatalog({ syncCrossCliRules: prev })
    throw error
  })
}

export function useCapabilities(cwd: string | null, active = true) {
  const { locale } = useI18n()
  const key = JSON.stringify([cwd, locale])
  const rev = useSyncExternalStore(subscribe, () => revision)
  const [loading, setLoading] = useState(false)
  const [, force] = useState(0)
  const request = useRef(0)
  const load = useCallback(async (refresh = false) => {
    const id = ++request.current
    setLoading(true)
    try {
      const data = await window.agentswitch.cap.catalog(cwd, refresh, locale)
      if (id !== request.current) return
      store.set(key, data)
      stale.delete(key)
      force((n) => n + 1)
    } catch {
      // keep the cached copy
    } finally {
      if (id === request.current) setLoading(false)
    }
  }, [cwd, locale, key])
  useEffect(() => {
    if (!active) return
    if (!store.has(key) || stale.has(key)) void load(false)
  }, [active, key, load, rev])
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => { if (!document.hidden) void load(false) }, 60_000)
    return () => window.clearInterval(timer)
  }, [active, load])
  const data = store.get(key) ?? null
  return { data, loading: loading || (active && !data), reload: () => load(true) }
}

// ---- adapters for the composer -----------------------------------------------------------------

export const skillPinKey = (name: string): string => name
export const agentPinKey = (name: string): string => `agent:${name}`

/** Composer pin key (`extensionPinKey`) → global capability id. */
export function pinKeyToId(key: string): string | null {
  if (key.startsWith('agent:')) return capabilityId('agent', key.slice(6))
  if (key.startsWith('mcp:')) return capabilityId('mcp', key.slice(4))
  if (key.includes(':') && /^(plugin|rule|hook):/u.test(key)) return null
  return capabilityId('skill', key)
}

/**
 * The `/` panel and the Skills picker list only *enabled* skills and agents of the global
 * library (plus AgentSwitch built-ins), identical for every account and CLI.
 */
export function catalogToOverview(catalog: CapabilityCatalog | null): ExtOverview | null {
  if (!catalog) return null
  const skills: SkillItem[] = []
  const agents: AgentItem[] = []
  const mcp: McpServer[] = []
  for (const item of catalog.items) {
    const project = item.sources.some((source) => source.scope === 'project') && item.origin === 'project'
    const meta = {
      description: item.description,
      ...(item.translatedDescription ? { translatedDescription: item.translatedDescription, translationSource: item.translationSource } : {}),
      ...(item.pack ? { packName: item.pack, packId: `pack:${item.pack.toLowerCase()}`, packKind: 'global' as const } : { packId: 'global:personal', packKind: 'global' as const }),
      ...(project ? { packKind: 'project' as const, packId: 'project' } : {}),
      ...(item.category ? { category: item.category } : {}),
      ...(item.tags ? { tags: item.tags } : {})
    }
    if (item.kind === 'skill' && item.enabled) {
      skills.push({ ...meta, name: item.name, source: project ? 'project' : 'global', kind: 'skill', insert: `/${item.name}`, ...(item.sourcePath ? { path: item.sourcePath } : {}) })
    } else if (item.kind === 'agent' && item.enabled) {
      agents.push({ ...meta, name: item.name, source: project ? 'project' : 'global', model: item.agent?.model ?? null, tools: item.agent?.tools ?? null, path: item.sourcePath ?? '' })
    } else if (item.kind === 'mcp') {
      mcp.push({ name: item.name, source: project ? 'project' : 'global', transport: item.mcp?.transport ?? 'stdio', state: item.enabled ? 'on' : 'off', command: item.mcp?.command, url: item.mcp?.url })
    }
  }
  return {
    skills, agents, plugins: [], mcp: [], rules: [], hooks: [],
    configDir: catalog.libraryDir, project: catalog.project, errors: catalog.errors, remoteNote: false, agentsDynamic: false,
    untranslatedCount: catalog.untranslatedCount, hasTranslations: catalog.hasTranslations
  }
}

/** Pin keys of pinned items, newest pin first is not tracked here: library order. */
export function catalogPins(catalog: CapabilityCatalog | null): string[] {
  if (!catalog) return []
  return catalog.items.filter((item) => item.pinned && (item.kind === 'skill' || item.kind === 'agent'))
    .map((item) => (item.kind === 'agent' ? agentPinKey(item.name) : skillPinKey(item.name)))
}

export const countEnabledKind = (catalog: CapabilityCatalog | null, kind: CapabilityItem['kind']): number =>
  catalog ? catalog.items.reduce((n, item) => n + Number(item.kind === kind && item.enabled), 0) : 0

// ---- store navigation (composer → store) ----------------------------------------------------------

export interface StoreNavRequest {
  category: StoreCategory
  addMcp?: boolean
  authCapabilityId?: string
  seq: number
}

let navRequest: StoreNavRequest | null = null
const navSubs = new Set<() => void>()
let navSeq = 0

/** Asks the store to open on a category (or directly on a capability's auth drawer). */
export function requestStoreView(category: StoreCategory, opts: { addMcp?: boolean; authCapabilityId?: string } = {}): void {
  navRequest = { category, seq: ++navSeq, ...opts }
  for (const cb of navSubs) cb()
}

// ---- unified GUI authorization actions --------------------------------------------------------

const oauthProgressMap = new Map<string, CapabilityOAuthProgress>()
const oauthSubs = new Set<() => void>()
let oauthRev = 0
if (typeof window !== 'undefined') {
  window.agentswitch?.cap?.onOAuthProgress?.((progress) => {
    oauthProgressMap.set(progress.capabilityId, progress)
    oauthRev++
    for (const cb of oauthSubs) cb()
  })
}

export function useCapabilityOAuthProgress(capabilityId: string | null): CapabilityOAuthProgress | null {
  useSyncExternalStore((cb) => (oauthSubs.add(cb), () => void oauthSubs.delete(cb)), () => oauthRev, () => oauthRev)
  return capabilityId ? oauthProgressMap.get(capabilityId) ?? null : null
}

export const startCapabilityOAuth = (id: string, cwd: string | null, options?: CapabilityOAuthOptions) =>
  window.agentswitch.cap.startOAuth(id, cwd, options)
export const confirmCapabilityOAuthAllowlist = (input: CapabilityOAuthConfirmAllowlistInput) =>
  window.agentswitch.cap.confirmOAuthAllowlist(input)
export const cancelPendingCapabilityOAuth = (input: CapabilityOAuthCancelPendingInput) =>
  window.agentswitch.cap.cancelPendingOAuth(input)
export const cancelCapabilityOAuth = (id: string) => window.agentswitch.cap.cancelOAuth(id)
export const saveCapabilityAuthSecrets = (id: string, input: CapabilityAuthSaveSecretsInput, cwd: string | null) =>
  window.agentswitch.cap.saveAuthSecrets(id, input, cwd)
export const trustCapabilityScript = (id: string, cwd: string | null) => window.agentswitch.cap.trustScript(id, cwd)
export const checkCapabilityPermission = (id: string, cwd: string | null) => window.agentswitch.cap.checkPermission(id, cwd)
export const openCapabilityPermissionSettings = (target: 'automation' | 'accessibility' | 'xcode') =>
  window.agentswitch.cap.openPermissionSettings(target)
export const setCapabilitySharedClis = (id: string, clis: ProfileKind[], cwd: string | null) =>
  window.agentswitch.cap.setSharedClis(id, clis, cwd)
export const revokeCapabilityAuth = (id: string) => window.agentswitch.cap.revokeAuth(id)

export const useStoreNavRequest = () => useSyncExternalStore((cb) => (navSubs.add(cb), () => void navSubs.delete(cb)), () => navRequest)

export function consumeStoreNavRequest(seq: number): void {
  if (navRequest?.seq === seq) navRequest = null
}

// ---- recently used (global, not per CLI) ---------------------------------------------------------------

const RECENT_KEY = 'agentswitch.capabilities.recent'
let recent: string[] = (() => {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 5) : []
  } catch {
    return []
  }
})()
const recentSubs = new Set<() => void>()

export const useGlobalRecent = () => useSyncExternalStore((cb) => (recentSubs.add(cb), () => void recentSubs.delete(cb)), () => recent)

export function recordGlobalRecent(key: string): void {
  if (!key || key.length >= 240) return
  recent = [key, ...recent.filter((item) => item !== key)].slice(0, 5)
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(recent))
  } catch {
    // quota
  }
  for (const cb of recentSubs) cb()
}

// ---- store → composer ------------------------------------------------------------------------------

export const COMPOSER_INSERT_EVENT = 'as:composer-insert'

export function insertIntoComposer(text: string): void {
  window.dispatchEvent(new CustomEvent(COMPOSER_INSERT_EVENT, { detail: text }))
}

/** Prompt token for a capability: `/skill`, `@agent-name`. */
export function capabilityToken(item: Pick<CapabilityItem, 'kind' | 'name'>): string {
  return item.kind === 'agent' ? `@agent-${item.name}` : item.kind === 'skill' ? `/${item.name}` : item.name
}
