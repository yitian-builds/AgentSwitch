import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { isMcpProfile, isValidMcpName, normalizeCapabilityName, normalizeMcpConfig, type McpConfig, type McpProfile } from '@shared/capabilities'

/**
 * Persistent state of the AgentSwitch global capability library.
 *
 *   <userData>/capabilities/registry.json   toggles, pins, hidden flags, managed MCP servers
 *   <userData>/capabilities/skills/<name>/  managed (imported / copy-on-write) skills
 *   <userData>/capabilities/agents/<name>.md
 *   <userData>/capabilities/rules/<name>.md
 *   <userData>/capabilities/runtime/        per-run generated MCP / hook files
 *
 * Nothing is keyed by account or CLI: every account shares this one state. This module is the
 * only writer of the library and it never writes outside of its root.
 */

export interface ItemState {
  enabled?: boolean
  pinned?: boolean
  /** Pin order (newer first). */
  pinnedAt?: number
  hidden?: boolean
  /** Rule only: explicitly opt in to injecting this CLI's global rule into other engines. */
  syncCrossCli?: boolean
  /**
   * Project-only MCP servers / hooks: sha256 of the exact config the user approved by enabling
   * it. A changed project file no longer matches, so it stays off until approved again.
   */
  trusted?: string
  /** Non-secret OAuth registration overrides remembered per capability. */
  oauthClientName?: string
  oauthRedirectUri?: string
  /** Last confirmed allowlist compatibility identity (used only as default pre-selection). */
  oauthCompatClientName?: 'Claude Code' | 'Codex'
}

export interface ManagedMcp {
  name: string
  description?: string
  config: McpConfig
  /** Id of the discovered item this copy overrides (copy-on-write edit). */
  overrides?: string
  storeId?: string
  updatedAt: number
}

export interface RegistryState {
  version: 1
  items: Record<string, ItemState>
  mcp: Record<string, ManagedMcp>
  mcpProfile?: McpProfile
  syncCrossCliRules?: boolean
}

let rootOverride: string | null = null

/** Tests point the library at a temp folder. */
export function setCapabilityRoot(dir: string | null): void {
  rootOverride = dir
  cached = null
}

export function capabilityRoot(): string {
  return rootOverride ?? join(app.getPath('userData'), 'capabilities')
}

export const managedDir = (kind: 'skills' | 'agents' | 'rules' | 'runtime'): string => join(capabilityRoot(), kind)

/** Guards every write: the path must sit inside the AgentSwitch capability root. */
export function assertInsideLibrary(path: string): string {
  const root = resolve(capabilityRoot())
  const target = resolve(path)
  if (target !== root && !target.startsWith(root + sep)) throw new Error('outside capability library')
  return target
}

const registryPath = (): string => join(capabilityRoot(), 'registry.json')
const empty = (): RegistryState => ({ version: 1, items: {}, mcp: {} })
let cached: RegistryState | null = null

function sanitize(raw: unknown): RegistryState {
  const state = empty()
  if (!raw || typeof raw !== 'object') return state
  const value = raw as Record<string, unknown>
  if (isMcpProfile(value.mcpProfile)) state.mcpProfile = value.mcpProfile
  if (typeof value.syncCrossCliRules === 'boolean') state.syncCrossCliRules = value.syncCrossCliRules
  if (value.items && typeof value.items === 'object') {
    for (const [id, entry] of Object.entries(value.items as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || id.length > 400) continue
      const e = entry as Record<string, unknown>
      const item: ItemState = {}
      if (typeof e.enabled === 'boolean') item.enabled = e.enabled
      if (typeof e.pinned === 'boolean') item.pinned = e.pinned
      if (typeof e.pinnedAt === 'number') item.pinnedAt = e.pinnedAt
      if (typeof e.hidden === 'boolean') item.hidden = e.hidden
      if (typeof e.syncCrossCli === 'boolean') item.syncCrossCli = e.syncCrossCli
      if (typeof e.trusted === 'string' && e.trusted) item.trusted = e.trusted
      if (typeof e.oauthClientName === 'string' && e.oauthClientName.trim()) item.oauthClientName = e.oauthClientName.trim().slice(0, 128)
      if (typeof e.oauthRedirectUri === 'string' && e.oauthRedirectUri.trim()) item.oauthRedirectUri = e.oauthRedirectUri.trim().slice(0, 512)
      if (e.oauthCompatClientName === 'Claude Code' || e.oauthCompatClientName === 'Codex') item.oauthCompatClientName = e.oauthCompatClientName
      if (Object.keys(item).length) state.items[id] = item
    }
  }
  if (value.mcp && typeof value.mcp === 'object') {
    for (const [key, entry] of Object.entries(value.mcp as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      const name = typeof e.name === 'string' ? e.name : key
      const config = normalizeMcpConfig(e.config)
      if (!config || !isValidMcpName(name)) continue
      state.mcp[normalizeCapabilityName(name)] = {
        name,
        config,
        updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : Date.now(),
        ...(typeof e.description === 'string' ? { description: e.description } : {}),
        ...(typeof e.overrides === 'string' ? { overrides: e.overrides } : {}),
        ...(typeof e.storeId === 'string' ? { storeId: e.storeId } : {})
      }
    }
  }
  return state
}

export function readRegistry(): RegistryState {
  if (cached) return cached
  const path = registryPath()
  try {
    cached = existsSync(path) ? sanitize(JSON.parse(readFileSync(path, 'utf8'))) : empty()
  } catch (error) {
    console.warn('[capabilities] registry unreadable, starting empty', error)
    cached = empty()
  }
  return cached
}

/** Atomic write (temp + rename), owner-only: managed MCP env values may hold secrets. */
export function writeRegistry(next: RegistryState): void {
  const path = assertInsideLibrary(registryPath())
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 })
  renameSync(temp, path)
  cached = next
}

export function updateRegistry(mutate: (state: RegistryState) => void): RegistryState {
  const draft: RegistryState = structuredClone(readRegistry())
  mutate(draft)
  // Drop empty item entries so the file stays small.
  for (const [id, item] of Object.entries(draft.items)) if (!Object.keys(item).length) delete draft.items[id]
  writeRegistry(draft)
  return draft
}

/** Writes one file inside the library (never outside it). */
export function writeLibraryFile(path: string, content: string): void {
  const target = assertInsideLibrary(path)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(target, content, { mode: 0o600 })
}

export function removeLibraryPath(path: string): void {
  const target = assertInsideLibrary(path)
  if (target === resolve(capabilityRoot())) throw new Error('refusing to remove the library root')
  rmSync(target, { recursive: true, force: true })
}
