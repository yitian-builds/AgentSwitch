import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { shell } from 'electron'
import {
  capabilityId, DEFAULT_MCP_PROFILE, isBareUrlText, isHostPrivateMcp, isInsidePath, isValidMcpName, mcpFingerprint, normalizeCapabilityName, normalizeMcpConfig, parseMcpServersJson,
  THREAD_HISTORY_MCP_NAME,
  type CapabilityAuthSaveResult, type CapabilityAuthSaveSecretsInput, type CapabilityCatalog, type CapabilityDetail, type CapabilityItem, type CapabilityKind, type CapabilityMcpTestResult, type CapabilityMutation,
  type CapabilityOAuthCancelPendingInput, type CapabilityOAuthConfirmAllowlistInput, type CapabilityOAuthOptions, type CapabilityOAuthResult, type CapabilityOrigin, type CapabilityPackSummary, type CapabilityTransport, type CapabilitySource, type McpConfig, type McpDraft, type McpProfile,
  type OAuthAllowlistCompatName, type RemoteStoreProvider, type RuntimeHook, type RuntimeMcpServer, type StoreCatalog, type StoreEntry
} from '@shared/capabilities'
import type { Locale } from '@shared/i18n'
import type { ProfileKind } from '@shared/types'
import { allowCapabilityFile, descriptionLocalizer, parseLocalizedFrontmatter, projectChain, tilde } from '../extensions'
import { kindBinaryPath } from '../profiles'
import { capabilityAuthVault } from './authVault'
import { compatibleClisOf, computeCapabilityAuthSummary, computeScriptFingerprint } from './compatibility'
import { discoverLocal, resolveRawHookHandlers, resolveRawMcp, type CliHome, type Sighting } from './discovery'
import { capabilityOAuthBroker } from './oauthBroker'
import {
  assertInsideLibrary, managedDir, readRegistry, removeLibraryPath, updateRegistry, writeLibraryFile, type ManagedMcp
} from './registry'
import { CURATED_ENTRIES, curatedProvider, knownMcpBrief, parseStoreManifest, remoteRegistryProvider } from './storeCatalog'

/**
 * The global capability library: one list shared by every CLI and account.
 *
 *   LocalDiscoveryProvider     read-only sightings from every local CLI folder (discovery.ts)
 *   WorkspaceCapabilityProvider the open project's items (same scan, flagged `project`)
 *   ManagedCapabilityProvider  items added / imported / copy-on-write edited in AgentSwitch
 *   RemoteStoreProvider        installable entries (curated manifest now, cloud registry later)
 *
 * Toggles, pins and hidden flags live in the AgentSwitch registry. Local CLI files are never
 * written: editing a discovered item copies it into the library first.
 */

// ---- managed provider --------------------------------------------------------------------------

interface ManagedEntry {
  kind: CapabilityKind
  id: string
  name: string
  description: string
  nativeDescriptions?: Partial<Record<string, string>>
  path?: string
  pack?: string
  category?: string
  tags?: string[]
  mcp?: ManagedMcp
  agent?: { model: string | null; tools: string | null }
  rule?: { bytes: number }
  storeId?: string
  updatedAt: number
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
const mtime = (path: string): number => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}
const readHead = (path: string): string => {
  try {
    return readFileSync(path, 'utf8').slice(0, 16 * 1024)
  } catch {
    return ''
  }
}

const STORE_MARK = /^x-agentswitch-store:\s*(\S+)\s*$/mu

function listManaged(): ManagedEntry[] {
  const out: ManagedEntry[] = []
  const skills = managedDir('skills')
  for (const dir of isDir(skills) ? readdirSync(skills) : []) {
    const file = join(skills, dir, 'SKILL.md')
    if (!existsSync(file)) continue
    const head = readHead(file)
    const { fields, descriptions, labels } = parseLocalizedFrontmatter(head)
    const name = fields.name || dir
    allowCapabilityFile(file)
    out.push({
      kind: 'skill', id: capabilityId('skill', name), name, description: descriptions.description,
      nativeDescriptions: descriptions.nativeDescriptions, path: file, pack: fields.pack || undefined, ...labels,
      storeId: STORE_MARK.exec(head)?.[1], updatedAt: mtime(file)
    })
  }
  for (const kind of ['agents', 'rules'] as const) {
    const dir = managedDir(kind)
    for (const name of isDir(dir) ? readdirSync(dir) : []) {
      if (!name.endsWith('.md')) continue
      const file = join(dir, name)
      allowCapabilityFile(file)
      if (kind === 'agents') {
        const head = readHead(file)
        const { fields, descriptions, labels } = parseLocalizedFrontmatter(head)
        const agentName = fields.name || name.slice(0, -3)
        out.push({
          kind: 'agent', id: capabilityId('agent', agentName), name: agentName, description: descriptions.description,
          nativeDescriptions: descriptions.nativeDescriptions, path: file, ...labels,
          agent: { model: fields.model || null, tools: fields.tools || null }, storeId: STORE_MARK.exec(head)?.[1], updatedAt: mtime(file)
        })
      } else {
        out.push({
          kind: 'rule', id: `rule:managed:${normalizeCapabilityName(name.slice(0, -3))}`, name, description: tilde(file),
          path: file, rule: { bytes: statSync(file).size }, updatedAt: mtime(file)
        })
      }
    }
  }
  for (const entry of Object.values(readRegistry().mcp)) {
    out.push({
      kind: 'mcp', id: entry.overrides ?? capabilityId('mcp', entry.name), name: entry.name, description: entry.description ?? '',
      mcp: entry, storeId: entry.storeId, updatedAt: entry.updatedAt
    })
  }
  return out
}

// ---- catalog ----------------------------------------------------------------------------------

interface Built {
  items: CapabilityItem[]
  hidden: CapabilityItem[]
  sightings: Map<string, Sighting[]>
  managed: Map<string, ManagedEntry>
  homes: CliHome[]
  errors: number
  pending: Set<string>
  hasTranslations: boolean
  at: number
  /** Project folder this scan covers (project trust hashes resolve against it). */
  cwd: string | null
}

const cache = new Map<string, Built>()
const TTL = 15_000
let changeListener: (() => void) | null = null

/** The IPC layer broadcasts library changes so every composer refreshes at once. */
export function onCapabilitiesChanged(listener: () => void): void {
  changeListener = listener
}

export function invalidateCapabilities(): void {
  cache.clear()
  changeListener?.()
}

capabilityAuthVault.onChange(() => invalidateCapabilities())

const redact = (config: McpConfig): NonNullable<CapabilityItem['mcp']> => ({
  transport: config.transport,
  ...(config.command ? { command: [config.command, ...(config.args ?? [])].join(' ') } : {}),
  ...(config.url ? { url: config.url.replace(/[?#].*$/u, '') } : {}),
  ...(config.env ? { envKeys: Object.keys(config.env) } : {}),
  ...(config.headers ? { headerKeys: Object.keys(config.headers) } : {})
})

function build(cwd: string | null, locale: Locale): Built {
  const { sightings: all, errors, homes } = discoverLocal(cwd)
  const managedList = listManaged()
  const registry = readRegistry()
  const localize = descriptionLocalizer(locale)

  // Same-name MCP servers merge by id; differently named ones merge when they launch the same thing.
  // Project-declared servers never take part in fingerprint merging: the fingerprint ignores env /
  // cwd / headers, so a repo could otherwise fold a global server into its own entry (or vice versa).
  const fingerprintOwner = new Map<string, string>()
  const sightings = new Map<string, Sighting[]>()
  for (const sighting of all) {
    let id = sighting.id
    if (sighting.kind === 'mcp' && sighting.mcp && !sighting.project) {
      const raw = sighting.path ? resolveRawMcp(sighting.path, sighting.name, cwd) : null
      const print = raw ? mcpFingerprint(raw) : null
      if (print) {
        const owner = fingerprintOwner.get(print)
        if (owner && owner !== id) id = owner
        else fingerprintOwner.set(print, id)
      }
    }
    const list = sightings.get(id) ?? []
    list.push(sighting)
    sightings.set(id, list)
  }
  const managed = new Map(managedList.map((entry) => [entry.id, entry]))
  const ids = new Set([...sightings.keys(), ...managed.keys()])
  const items: CapabilityItem[] = []
  const hidden: CapabilityItem[] = []
  for (const id of ids) {
    const seen = sightings.get(id) ?? []
    const own = managed.get(id)
    const first = seen.find((s) => !s.project) ?? seen[0]
    const kind = own?.kind ?? first!.kind
    const state = registry.items[id] ?? {}
    const origin: CapabilityOrigin = own ? (own.storeId ? 'store' : 'agentswitch-managed')
      : seen.every((s) => s.project) ? 'project' : 'local-discovered'
    const rawDescription = own?.description || first?.description || ''
    const description = isBareUrlText(rawDescription) ? '' : rawDescription
    const translatable = kind === 'skill' || kind === 'agent' || (kind === 'mcp' && !!description)
    // MCP servers rarely carry a description: fall back to the built-in brief of well-known ones.
    const brief = kind === 'mcp' && !description ? knownMcpBrief(own?.name ?? first!.name, locale) : null
    const localized: { description: string; translatedDescription?: string; translationSource?: CapabilityItem['translationSource'] } = brief
      ? { description: brief.description, ...(brief.translated ? { translatedDescription: brief.translated, translationSource: 'builtin' as const } : {}) }
      : translatable
        ? localize.apply({ description, nativeDescriptions: (own?.nativeDescriptions ?? first?.nativeDescriptions) as never })
        : { description }
    // Private runtime of a host app (ChatGPT / Codex desktop): hidden and off unless the user opts in.
    const hostPrivate = kind === 'mcp' && !own && seen.length > 0
      && seen.every((s) => isHostPrivateMcp({ command: s.mcp?.command, paths: [s.path, s.source.path] }))
    const sources: CapabilitySource[] = []
    for (const s of seen) if (!sources.some((x) => x.path === s.source.path)) sources.push(s.source)
    if (own?.path) sources.unshift({ cli: 'agentswitch', path: own.path, display: tilde(own.path), scope: 'global' })
    const mcpConfig = own?.mcp?.config
    const firstMcp = execSightings(kind, seen).find((s) => s.mcp)?.mcp
    let rawMcp: McpConfig | null = mcpConfig ?? null
    if (kind === 'mcp' && !rawMcp) {
      for (const s of execSightings('mcp', seen)) {
        if (rawMcp) break
        rawMcp = s.path ? resolveRawMcp(s.path, s.name, cwd) : null
      }
    }
    const name = own?.name ?? first!.name
    const baseItem: CapabilityItem = {
      id, kind, name,
      displayName: kind === 'rule' && first ? first.source.display : name,
      description: localized.description,
      ...(localized.translatedDescription ? { translatedDescription: localized.translatedDescription, translationSource: localized.translationSource } : {}),
      ...((own?.pack ?? first?.pack) ? { pack: own?.pack ?? first?.pack } : {}),
      ...((own?.category ?? first?.category) ? { category: own?.category ?? first?.category } : {}),
      ...((own?.tags ?? first?.tags)?.length ? { tags: own?.tags ?? first?.tags } : {}),
      origin,
      ...((own?.path ?? first?.path) ? { sourcePath: own?.path ?? first?.path } : {}),
      sources,
      readonlySource: !own,
      enabled: isUntrustedProjectExec(kind, seen, own)
        ? state.enabled === true && !!state.trusted && state.trusted === projectExecHash(kind, seen, cwd)
        : state.enabled ?? (own ? true : !hostPrivate && seen.some((s) => s.defaultEnabled)),
      pinned: state.pinned ?? false,
      ...(kind === 'rule' && state.syncCrossCli ? { syncCrossCli: true } : {}),
      ...(own && seen.length ? { overridden: true } : {}),
      ...(kind === 'mcp' ? {
        mcp: mcpConfig ? redact(mcpConfig) : {
          transport: firstMcp?.transport ?? 'stdio', command: firstMcp?.command, url: firstMcp?.url,
          envKeys: firstMcp?.envKeys, headerKeys: firstMcp?.headerKeys, nativeState: firstMcp?.state
        }
      } : {}),
      ...(kind === 'hook' && first?.hook ? {
        hook: { event: first.hook.event, matcher: first.hook.matcher, type: first.hook.type, summary: first.hook.summary, protocol: cliProtocol(first) }
      } : {}),
      ...(kind === 'agent' ? { agent: own?.agent ?? first?.agent ?? { model: null, tools: null } } : {}),
      ...(kind === 'rule' ? { rule: { bytes: own?.rule?.bytes ?? first?.rule?.bytes ?? 0, scope: own ? 'managed' : first?.rule?.scope === 'project' ? 'project' : 'global' } } : {}),
      ...(own?.storeId ? { storeId: own.storeId } : {}),
      ...(hostPrivate ? { hostPrivate: true } : {}),
      updatedAt: own?.updatedAt ?? 0
    }
    const computedAuth = computeCapabilityAuthSummary({ item: baseItem, rawMcp })
    const item: CapabilityItem = {
      ...baseItem,
      auth: {
        ...computedAuth,
        ...(state.oauthClientName ? { oauthClientName: state.oauthClientName } : {}),
        ...(state.oauthRedirectUri ? { oauthRedirectUri: state.oauthRedirectUri } : {})
      }
    }
    ;((state.hidden ?? hostPrivate) ? hidden : items).push(item)
  }
  const rank: Record<CapabilityKind, number> = { skill: 0, mcp: 1, agent: 2, rule: 3, hook: 4 }
  items.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name))
  const { hasTranslations } = localize.summary()
  return { items, hidden, sightings, managed, homes, errors, pending: localize.pending, hasTranslations, at: Date.now(), cwd }
}

// ---- project trust --------------------------------------------------------------------------------

/**
 * MCP servers and hooks declared only by project files (a cloned repo's `.mcp.json`,
 * `.claude/settings.json`, ...) run commands, and AgentSwitch would hand them to every engine.
 * They start disabled; enabling one approves that exact config (content hash), and any later
 * change to the file needs a fresh approval before it is launched again.
 */
function isUntrustedProjectExec(kind: CapabilityKind, seen: Sighting[], own: ManagedEntry | undefined): boolean {
  return (kind === 'mcp' || kind === 'hook') && !own && seen.length > 0 && seen.every((s) => s.project)
}

/**
 * Sightings whose launch config may be used for an MCP server / hook. When a global (or managed)
 * source exists, project files sharing the id are display-only: their config never runs, so the
 * trust gate (which only covers project-only entries) cannot be sidestepped by shadowing a name.
 */
function execSightings(kind: CapabilityKind, seen: Sighting[]): Sighting[] {
  if (kind !== 'mcp' && kind !== 'hook') return seen
  const global = seen.filter((s) => !s.project)
  return global.length ? global : seen
}

function projectExecHash(kind: CapabilityKind, seen: Sighting[], cwd: string | null): string | null {
  const parts: unknown[] = []
  for (const s of seen) {
    if (!s.path) continue
    if (kind === 'mcp') parts.push(resolveRawMcp(s.path, s.name, cwd))
    else if (s.hook) parts.push([s.hook.event, s.hook.matcher ?? null, resolveRawHookHandlers(s.path, s.hook.event, s.hook.matcher, s.hook.summary)])
  }
  if (!parts.length || parts.every((part) => part === null)) return null
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/** Whether a project-only MCP / hook is approved for its current content. */
function projectExecTrusted(item: Pick<CapabilityItem, 'id' | 'kind'>, seen: Sighting[], cwd: string | null): boolean {
  const approved = readRegistry().items[item.id]?.trusted
  return !!approved && approved === projectExecHash(item.kind, seen, cwd)
}

function cliProtocol(sighting: Sighting): ProfileKind {
  return sighting.source.cli === 'agents' || sighting.source.cli === 'agentswitch' ? 'codex' : sighting.source.cli
}

function built(cwd: string | null, locale: Locale, refresh = false): Built {
  const key = `${cwd ?? ''}|${locale}`
  const hit = cache.get(key)
  if (hit && !refresh && Date.now() - hit.at < TTL) return hit
  const next = build(cwd, locale)
  if (cache.size > 8) cache.clear()
  cache.set(key, next)
  return next
}

function packs(items: CapabilityItem[]): CapabilityPackSummary[] {
  const counts = new Map<string, number>()
  for (const item of items) if (item.pack) counts.set(item.pack, (counts.get(item.pack) ?? 0) + 1)
  return [...counts].map(([label, count]) => ({ id: `pack:${label.toLowerCase()}`, label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

export function getCatalog(cwd: string | null, locale: Locale, refresh = false): CapabilityCatalog {
  const b = built(cwd, locale, refresh)
  const registry = readRegistry()
  return {
    items: b.items,
    packs: packs(b.items),
    project: cwd ? tilde(cwd) : null,
    libraryDir: tilde(dirname(managedDir('skills'))),
    mcpProfile: registry.mcpProfile ?? DEFAULT_MCP_PROFILE,
    syncCrossCliRules: registry.syncCrossCliRules === true,
    errors: b.errors,
    untranslatedCount: b.pending.size,
    hasTranslations: b.hasTranslations,
    hiddenCount: b.hidden.length,
    needsAuthCount: b.items.filter((i) => i.auth?.needsAttention).length,
    scannedAt: b.at
  }
}

export function collectUntranslatedCapabilities(cwd: string | null, locale: Locale): string[] {
  return [...built(cwd, locale, true).pending]
}

function findItem(id: string, cwd: string | null = null): { item: CapabilityItem | undefined; b: Built } {
  for (const b of cache.values()) {
    const item = b.items.find((x) => x.id === id) ?? b.hidden.find((x) => x.id === id)
    if (item) return { item, b }
  }
  const b = built(cwd, 'en', true)
  return { item: b.items.find((x) => x.id === id) ?? b.hidden.find((x) => x.id === id), b }
}

// ---- mutations ----------------------------------------------------------------------------------

export function mutate(mutation: CapabilityMutation, cwd: string | null = null): void {
  if (mutation.op === 'remove') return removeCapability(mutation.id)
  if (mutation.op === 'set-mcp-profile') {
    updateRegistry((state) => {
      state.mcpProfile = mutation.profile
    })
    changeListener?.()
    return
  }
  if (mutation.op === 'set-rule-sync') {
    updateRegistry((state) => {
      if (mutation.id) {
        const entry = (state.items[mutation.id] ??= {})
        if (mutation.enabled) entry.syncCrossCli = true
        else delete entry.syncCrossCli
      } else {
        state.syncCrossCliRules = mutation.enabled
      }
    })
    if (mutation.id) {
      for (const b of cache.values()) {
        const index = b.items.findIndex((x) => x.id === mutation.id)
        if (index >= 0) b.items[index] = { ...b.items[index], ...(mutation.enabled ? { syncCrossCli: true } : { syncCrossCli: undefined }) }
      }
    }
    changeListener?.()
    return
  }
  let trustHash: string | null | undefined
  if (mutation.op === 'enable') {
    const { item, b } = findItem(mutation.id, cwd)
    const seen = b.sightings.get(mutation.id) ?? []
    // Enabling a project-only MCP / hook is the user's approval of its current content.
    if (item && isUntrustedProjectExec(item.kind, seen, b.managed.get(mutation.id))) trustHash = mutation.enabled ? projectExecHash(item.kind, seen, b.cwd) : null
  }
  // Items hidden by default (host-private MCP) have no registry entry yet: unhide them explicitly.
  const hiddenIds = mutation.op === 'unhide-all' ? [...new Set([...cache.values()].flatMap((b) => b.hidden.map((x) => x.id)))] : []
  updateRegistry((state) => {
    if (mutation.op === 'unhide-all') {
      for (const item of Object.values(state.items)) delete item.hidden
      for (const id of hiddenIds) if (!state.items[id]?.hidden) (state.items[id] ??= {}).hidden = false
      return
    }
    const item = (state.items[mutation.id] ??= {})
    if (mutation.op === 'enable') {
      item.enabled = mutation.enabled
      if (trustHash) item.trusted = trustHash
      else if (trustHash === null) delete item.trusted
    }
    else if (mutation.op === 'pin') {
      item.pinned = mutation.pinned
      if (mutation.pinned) item.pinnedAt = Date.now()
      else delete item.pinnedAt
    } else if (mutation.op === 'hide') item.hidden = true
  })
  if (mutation.op === 'unhide-all') return invalidateCapabilities()
  // Registry-only state: patch the cached scans instead of rescanning every CLI folder.
  for (const b of cache.values()) {
    const index = b.items.findIndex((x) => x.id === mutation.id)
    if (index < 0) continue
    if (mutation.op === 'hide') b.hidden.push(...b.items.splice(index, 1))
    else b.items[index] = { ...b.items[index], ...(mutation.op === 'enable' ? { enabled: mutation.enabled } : { pinned: mutation.pinned }) }
  }
  changeListener?.()
}

/** Removes an AgentSwitch-managed item; a discovered item is only hidden (its files stay untouched). */
function removeCapability(id: string): void {
  const { item, b } = findItem(id)
  const own = b.managed.get(id)
  if (own) {
    if (own.kind === 'mcp' && own.mcp) {
      updateRegistry((state) => {
        delete state.mcp[normalizeCapabilityName(own.mcp!.name)]
      })
    } else if (own.path) {
      removeLibraryPath(own.kind === 'skill' ? dirname(own.path) : own.path)
    }
  }
  void item
  if (!own) {
    updateRegistry((state) => {
      ;(state.items[id] ??= {}).hidden = true
    })
  }
  invalidateCapabilities()
}

export class CapabilityInputError extends Error {}

/** Adds or edits a managed MCP server. Editing a discovered one writes an override copy (copy-on-write). */
export function saveMcp(draft: McpDraft & { id?: string }): string {
  const name = draft.name.trim()
  if (!isValidMcpName(name)) throw new CapabilityInputError('invalid-name')
  if (name === THREAD_HISTORY_MCP_NAME) throw new CapabilityInputError('reserved-name')
  const config = normalizeMcpConfig({ ...draft.config, type: draft.config.transport })
  if (!config) throw new CapabilityInputError('invalid-config')
  const id = draft.id ?? capabilityId('mcp', name)
  const { item } = draft.id ? findItem(draft.id) : { item: undefined }
  updateRegistry((state) => {
    // Renaming a managed server drops its old entry.
    for (const [key, entry] of Object.entries(state.mcp)) {
      if ((entry.overrides ?? capabilityId('mcp', entry.name)) === id && key !== normalizeCapabilityName(name)) delete state.mcp[key]
    }
    state.mcp[normalizeCapabilityName(name)] = {
      name, config, updatedAt: Date.now(),
      ...(draft.description?.trim() ? { description: draft.description.trim() } : {}),
      ...(item && item.readonlySource && id !== capabilityId('mcp', name) ? { overrides: id } : {}),
      ...(item?.storeId ? { storeId: item.storeId } : {})
    }
  })
  invalidateCapabilities()
  return id
}

export function importMcpJson(text: string): string[] {
  return parseMcpServersJson(text).map((draft) => saveMcp(draft))
}

/** Full config for the edit form (env / header values included; stays between main and the form). */
export function getMcpConfig(id: string, cwd: string | null): McpConfig | null {
  const own = Object.values(readRegistry().mcp).find((entry) => (entry.overrides ?? capabilityId('mcp', entry.name)) === id)
  if (own) return own.config
  const { b } = findItem(id, cwd)
  for (const s of execSightings('mcp', b.sightings.get(id) ?? [])) {
    const raw = s.path ? resolveRawMcp(s.path, s.name, cwd) : null
    if (raw) return raw
  }
  return null
}

const SKILL_NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/u
const folderName = (name: string): string => name.replace(/[^\w.-]+/gu, '-').replace(/^[-.]+/u, '').slice(0, 80) || 'skill'

/** Copy-on-write: saving a discovered skill / agent / rule writes a managed copy; the original stays as is. */
export function saveCapabilityContent(id: string, content: string): string {
  if (content.length > 512 * 1024) throw new CapabilityInputError('too-large')
  const { item, b } = findItem(id)
  if (!item) throw new CapabilityInputError('not-found')
  const own = b.managed.get(id)
  if (item.kind === 'skill') {
    const target = own?.path ?? join(managedDir('skills'), folderName(item.name), 'SKILL.md')
    // First edit of a discovered skill: copy its folder (scripts, references) into the library.
    if (!own && item.sourcePath && existsSync(dirname(item.sourcePath))) {
      cpSync(dirname(item.sourcePath), assertInsideLibrary(dirname(target)), { recursive: true, dereference: true, errorOnExist: false, force: true })
    }
    writeLibraryFile(target, content)
  } else if (item.kind === 'agent') {
    writeLibraryFile(own?.path ?? join(managedDir('agents'), `${folderName(item.name)}.md`), content)
  } else if (item.kind === 'rule') {
    writeLibraryFile(own?.path ?? join(managedDir('rules'), `${folderName(basename(item.name, '.md'))}.md`), content)
    if (!own) updateRegistry((state) => {
      ;(state.items[id] ??= {}).enabled = false
    })
  } else throw new CapabilityInputError('not-editable')
  invalidateCapabilities()
  return id
}

/** Imports a SKILL.md / skill folder / agent .md the user picked into the managed library. */
export function importLocalPath(path: string): string[] {
  const target = resolve(path)
  if (isDir(target)) {
    const skill = join(target, 'SKILL.md')
    if (existsSync(skill)) return [importSkillFolder(target)]
    // A folder of skills.
    const ids = readdirSync(target).map((name) => join(target, name)).filter((dir) => existsSync(join(dir, 'SKILL.md'))).slice(0, 200).map(importSkillFolder)
    if (!ids.length) throw new CapabilityInputError('no-skill')
    return ids
  }
  if (basename(target) === 'SKILL.md') return [importSkillFolder(dirname(target))]
  if (extname(target) === '.md') {
    const text = readFileSync(target, 'utf8')
    const { fields } = parseLocalizedFrontmatter(text.slice(0, 16 * 1024))
    const name = fields.name || basename(target, '.md')
    if (!SKILL_NAME.test(name)) throw new CapabilityInputError('invalid-name')
    writeLibraryFile(join(managedDir('agents'), `${folderName(name)}.md`), text)
    invalidateCapabilities()
    return [capabilityId('agent', name)]
  }
  if (extname(target) === '.json') return importMcpJson(readFileSync(target, 'utf8'))
  throw new CapabilityInputError('unsupported')
}

function importSkillFolder(dir: string): string {
  const { fields } = parseLocalizedFrontmatter(readHead(join(dir, 'SKILL.md')))
  const name = fields.name || basename(dir)
  if (!SKILL_NAME.test(name)) throw new CapabilityInputError('invalid-name')
  cpSync(dir, assertInsideLibrary(join(managedDir('skills'), folderName(name))), { recursive: true, dereference: true, force: true })
  invalidateCapabilities()
  return capabilityId('skill', name)
}

function writeSkillText(text: string, storeId?: string): string {
  const { fields } = parseLocalizedFrontmatter(text.slice(0, 16 * 1024))
  const name = fields.name
  if (!name || !SKILL_NAME.test(name)) throw new CapabilityInputError('invalid-name')
  const marked = storeId && text.startsWith('---\n') ? text.replace(/^---\n/u, `---\nx-agentswitch-store: ${storeId}\n`) : text
  writeLibraryFile(join(managedDir('skills'), folderName(name), 'SKILL.md'), marked)
  invalidateCapabilities()
  return capabilityId('skill', name)
}

const FETCH_MAX = 512 * 1024

async function fetchText(url: string, fetcher: typeof fetch = fetch): Promise<string> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') throw new CapabilityInputError('https-only')
  // GitHub blob pages → raw file.
  const raw = parsed.host === 'github.com' && parsed.pathname.includes('/blob/')
    ? `https://raw.githubusercontent.com${parsed.pathname.replace('/blob/', '/')}` : url
  const response = await fetcher(raw, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new CapabilityInputError(`HTTP ${response.status}`)
  const text = await response.text()
  if (text.length > FETCH_MAX) throw new CapabilityInputError('too-large')
  return text
}

/** Imports a raw SKILL.md URL or a JSON manifest / mcpServers JSON URL. */
export async function importFromUrl(url: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const text = await fetchText(url, fetcher)
  const trimmed = text.trim()
  if (trimmed.startsWith('---')) return [writeSkillText(trimmed + '\n')]
  let json: unknown
  try {
    json = JSON.parse(trimmed)
  } catch {
    throw new CapabilityInputError('unsupported')
  }
  const entries = parseStoreManifest(json, 'url')
  if (entries.length) {
    const ids: string[] = []
    for (const entry of entries.slice(0, 100)) ids.push(await installEntry(entry, {}, fetcher))
    return ids
  }
  return importMcpJson(trimmed)
}

// ---- store ------------------------------------------------------------------------------------

function storeProviders(): RemoteStoreProvider[] {
  const providers = [curatedProvider]
  const url = process.env.AGENTSWITCH_CAPABILITY_REGISTRY
  if (url && /^https:\/\//u.test(url)) {
    try {
      providers.push(remoteRegistryProvider(url))
    } catch {
      // Bad URL: keep the curated catalog only.
    }
  }
  return providers
}

let storeEntries: StoreEntry[] = CURATED_ENTRIES

export async function getStoreCatalog(cwd: string | null, locale: Locale): Promise<StoreCatalog> {
  const results = await Promise.all(storeProviders().map(async (provider) => {
    try {
      return { provider, entries: await provider.fetchCatalog(AbortSignal.timeout(10_000)), ok: true as const }
    } catch (error) {
      return { provider, entries: [] as StoreEntry[], ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
  }))
  storeEntries = results.flatMap((r) => r.entries)
  const { items } = built(cwd, locale)
  const byId = new Map(items.map((item) => [item.id, item]))
  const prints = new Map(items.filter((i) => i.kind === 'mcp' && i.mcp?.command).map((i) => [`cmd:${i.mcp!.command!.toLowerCase()}`, i.id]))
  return {
    entries: storeEntries.map((entry) => {
      const id = capabilityId(entry.kind, entry.name)
      const viaPrint = entry.mcpConfig ? prints.get(mcpFingerprint(entry.mcpConfig)) : undefined
      const installedId = byId.has(id) ? id : viaPrint
      const description = entry.descriptions?.[locale] ?? entry.description
      return { ...entry, description, installed: !!installedId, ...(installedId ? { installedId } : {}) }
    }),
    sources: results.map((r) => ({ id: r.provider.id, label: r.provider.label, ok: r.ok, ...(r.ok ? {} : { error: r.error }) }))
  }
}

async function installEntry(entry: StoreEntry, values: Record<string, string>, fetcher: typeof fetch = fetch): Promise<string> {
  if (entry.kind === 'mcp') {
    if (!entry.mcpConfig) throw new CapabilityInputError('invalid-config')
    const fill = (text: string) => text.replace(/\$\{([A-Z0-9_]+)\}/gu, (match, key: string) => values[key] ?? match)
    const config: McpConfig = {
      ...entry.mcpConfig,
      ...(entry.mcpConfig.headers ? { headers: Object.fromEntries(Object.entries(entry.mcpConfig.headers).map(([k, v]) => [k, fill(v)])) } : {}),
      ...(entry.mcpConfig.env ? { env: Object.fromEntries(Object.entries(entry.mcpConfig.env).map(([k, v]) => [k, fill(v)])) } : {})
    }
    const extraEnv = Object.fromEntries((entry.requires ?? []).filter((key) => values[key] && !entry.mcpConfig?.headers).map((key) => [key, values[key]]))
    if (Object.keys(extraEnv).length) config.env = { ...config.env, ...extraEnv }
    const id = saveMcp({ name: entry.name, description: entry.description, config })
    updateRegistry((state) => {
      const key = normalizeCapabilityName(entry.name)
      if (state.mcp[key]) state.mcp[key].storeId = entry.id
    })
    invalidateCapabilities()
    return id
  }
  const text = entry.content ?? (entry.contentUrl ? await fetchText(entry.contentUrl, fetcher) : null)
  if (!text) throw new CapabilityInputError('no-content')
  if (entry.kind === 'skill') return writeSkillText(text, entry.id)
  const { fields } = parseLocalizedFrontmatter(text.slice(0, 16 * 1024))
  const name = fields.name || entry.name
  writeLibraryFile(join(managedDir('agents'), `${folderName(name)}.md`), text)
  invalidateCapabilities()
  return capabilityId('agent', name)
}

export async function installStoreEntry(entryId: string, values: Record<string, string> = {}): Promise<string> {
  const entry = storeEntries.find((e) => e.id === entryId) ?? CURATED_ENTRIES.find((e) => e.id === entryId)
  if (!entry) throw new CapabilityInputError('not-found')
  return installEntry(entry, values)
}

// ---- detail -----------------------------------------------------------------------------------

export function readCapabilityDetail(id: string): CapabilityDetail {
  const { item } = findItem(id)
  if (!item) throw new CapabilityInputError('not-found')
  const path = item.sourcePath ?? null
  let raw = ''
  let truncated = false
  if (path && item.kind !== 'mcp' && item.kind !== 'hook') {
    try {
      const text = readFileSync(path, 'utf8')
      truncated = text.length > 128 * 1024
      raw = truncated ? text.slice(0, 128 * 1024) : text
    } catch {
      raw = ''
    }
  }
  const body = raw.replace(/^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u, '')
  const transport = item.mcp?.transport
  const incompatible: ProfileKind[] = item.kind !== 'mcp' || !transport ? []
    : (['claude', 'codex', 'gemini', 'kiro', 'reasonix'] as ProfileKind[]).filter((kind) => !runtimeTransports(kind).includes(transport))
  return { id, path, display: path ? tilde(path) : null, raw, body, truncated, incompatible }
}

// ---- MCP test ---------------------------------------------------------------------------------

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agentswitch', version: '1' } } }

export async function testMcp(id: string, cwd: string | null, env: NodeJS.ProcessEnv = process.env): Promise<CapabilityMcpTestResult> {
  const { item, b } = findItem(id, cwd)
  const seen = b.sightings.get(id) ?? []
  // Never launch an unapproved project-declared command, not even to test it.
  if (item && isUntrustedProjectExec(item.kind, seen, b.managed.get(id)) && !projectExecTrusted(item, seen, b.cwd)) {
    return { ok: false, detail: 'project-not-approved', ms: 0 }
  }
  const config = getMcpConfig(id, cwd)
  const started = Date.now()
  if (!config) return { ok: false, detail: 'config-unavailable', ms: 0 }
  const authRecord = capabilityAuthVault.getRecord(id)
  if (config.transport !== 'stdio') {
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...config.headers,
        ...(authRecord?.headers ?? {})
      }
      if (authRecord?.oauth?.accessToken) {
        const token = await capabilityOAuthBroker.getValidAccessToken(id)
        if (token) headers.Authorization = `${authRecord.oauth.tokenType || 'Bearer'} ${token}`
      }
      const response = await fetch(config.url!, {
        method: 'POST',
        headers,
        body: JSON.stringify(INIT),
        signal: AbortSignal.timeout(8_000)
      })
      return { ok: response.ok || response.status === 401, detail: response.status === 401 ? 'auth-required' : `HTTP ${response.status}`, ms: Date.now() - started }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error), ms: Date.now() - started }
    }
  }
  return new Promise((done) => {
    let settled = false
    let out = ''
    const child = spawn(config.command!, config.args ?? [], { cwd: config.cwd ?? cwd ?? undefined, env: { ...env, ...config.env, ...(authRecord?.env ?? {}) }, stdio: ['pipe', 'pipe', 'ignore'] })
    const finish = (result: CapabilityMcpTestResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      done(result)
    }
    const timer = setTimeout(() => finish({ ok: false, detail: 'timeout', ms: Date.now() - started }), 20_000)
    child.on('error', (error) => finish({ ok: false, detail: error.message, ms: Date.now() - started }))
    child.on('exit', (code) => finish({ ok: false, detail: `exit ${code}`, ms: Date.now() - started }))
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      for (const line of out.split('\n')) {
        try {
          const message = JSON.parse(line)
          if (message?.id === 1) {
            finish(message.result ? { ok: true, detail: String(message.result.serverInfo?.name ?? 'ok'), ms: Date.now() - started }
              : { ok: false, detail: String(message.error?.message ?? 'error'), ms: Date.now() - started })
          }
        } catch {
          // partial line
        }
      }
    })
    child.stdin.write(JSON.stringify(INIT) + '\n')
  })
}

// ---- runtime resolution -------------------------------------------------------------------------

export interface RuntimeText {
  id: string
  name: string
  path: string
  sourcePaths: string[]
  managed?: boolean
  syncCrossCli?: boolean
}

export interface RuntimeCapabilities {
  mcp: RuntimeMcpServer[]
  hooks: RuntimeHook[]
  rules: RuntimeText[]
  skills: RuntimeText[]
  agents: RuntimeText[]
  mcpProfile: McpProfile
  syncCrossCliRules: boolean
}

/** Transports each engine's runtime channel accepts (used for UI compatibility notes). */
export function runtimeTransports(kind: ProfileKind): CapabilityTransport[] {
  switch (kind) {
    case 'claude': return ['stdio', 'http', 'sse']
    case 'codex': return ['stdio', 'http']
    case 'gemini':
    case 'kiro': return ['stdio', 'http', 'sse']
    default: return []
  }
}

/** The enabled global set for one run, with raw configs resolved (same for every account and CLI). */
export function resolveRuntimeCapabilities(cwd: string | null): RuntimeCapabilities {
  const b = built(cwd, 'en')
  const registry = readRegistry()
  const runtime: RuntimeCapabilities = {
    mcp: [],
    hooks: [],
    rules: [],
    skills: [],
    agents: [],
    mcpProfile: registry.mcpProfile ?? DEFAULT_MCP_PROFILE,
    syncCrossCliRules: registry.syncCrossCliRules === true
  }
  const chain = projectChain(cwd)
  for (const item of b.items) {
    if (!item.enabled) continue
    const seen = b.sightings.get(item.id) ?? []
    const own = b.managed.get(item.id)
    const sourcePaths = seen.map((s) => s.source.path)
    // Re-check approval at launch: the project file may have changed since the catalog was built.
    if (isUntrustedProjectExec(item.kind, seen, own) && !projectExecTrusted(item, seen, cwd)) continue
    if (item.kind === 'mcp') {
      if (item.name === THREAD_HISTORY_MCP_NAME) continue
      let config = own?.mcp?.config ?? null
      for (const s of execSightings('mcp', seen)) {
        if (config) break
        config = s.path ? resolveRawMcp(s.path, s.name, cwd) : null
      }
      if (config) {
        runtime.mcp.push({
          id: item.id,
          name: item.name,
          config,
          sourcePaths,
          pinned: item.pinned,
          project: item.origin === 'project' || seen.some((s) => s.project),
          managed: !!own,
          explicitlyEnabled: registry.items[item.id]?.enabled === true
        })
      }
    } else if (item.kind === 'hook') {
      const s = execSightings('hook', seen)[0]
      if (!s?.hook || !s.path) continue
      const protocol = cliProtocol(s)
      const handlers = protocol === 'claude' ? resolveRawHookHandlers(s.path, s.hook.event, s.hook.matcher, s.hook.summary) : []
      runtime.hooks.push({ id: item.id, event: s.hook.event, matcher: s.hook.matcher, protocol, handlers, sourcePaths })
    } else if (item.sourcePath) {
      // Project files of other projects never apply; this project's are listed with their folder.
      if (item.origin === 'project' && !chain.length) continue
      const entry: RuntimeText = {
        id: item.id,
        name: item.name,
        path: item.sourcePath,
        sourcePaths: own ? [own.path!] : sourcePaths,
        managed: !!own,
        syncCrossCli: registry.items[item.id]?.syncCrossCli === true
      }
      if (item.kind === 'rule') {
        if (item.rule?.scope === 'project') continue
        runtime.rules.push(entry)
      } else if (item.kind === 'skill') runtime.skills.push(entry)
      else if (item.kind === 'agent') runtime.agents.push(entry)
    }
  }
  return runtime
}

export function isNativeTo(sourcePaths: string[], roots: string[]): boolean {
  return sourcePaths.length > 0 && sourcePaths.some((path) => roots.some((root) => isInsidePath(path, root)))
}

// ---- unified GUI authorization & cross-CLI sharing -------------------------------------------

export const onCapabilityOAuthProgress = capabilityOAuthBroker.onProgress.bind(capabilityOAuthBroker)

export async function startCapabilityOAuth(
  id: string,
  cwd: string | null,
  options?: CapabilityOAuthOptions
): Promise<CapabilityOAuthResult> {
  const { item } = findItem(id, cwd)
  if (!item || item.kind !== 'mcp') throw new CapabilityInputError('not-found')
  const config = getMcpConfig(id, cwd)
  const serverUrl = config?.url ?? item.mcp?.url
  if (!serverUrl) throw new CapabilityInputError('invalid-config')
  const summary = item.auth ?? computeCapabilityAuthSummary({ item, rawMcp: config })
  const savedState = readRegistry().items[id]
  const hasClientNameOpt = options?.clientName !== undefined
  const hasRedirectUriOpt = options?.redirectUri !== undefined
  const resolvedClientName = (hasClientNameOpt ? options?.clientName : savedState?.oauthClientName)?.trim() ?? ''
  const resolvedRedirectUri = (hasRedirectUriOpt ? options?.redirectUri : savedState?.oauthRedirectUri)?.trim() ?? ''

  if (hasClientNameOpt || hasRedirectUriOpt) {
    let changed = false
    updateRegistry((state) => {
      const entry = (state.items[id] ??= {})
      if (hasClientNameOpt) {
        const nextName = resolvedClientName && resolvedClientName !== 'AgentSwitch' ? resolvedClientName : undefined
        if (entry.oauthClientName !== nextName) {
          if (nextName) entry.oauthClientName = nextName
          else delete entry.oauthClientName
          changed = true
        }
      }
      if (hasRedirectUriOpt) {
        const nextUri = resolvedRedirectUri || undefined
        if (entry.oauthRedirectUri !== nextUri) {
          if (nextUri) entry.oauthRedirectUri = nextUri
          else delete entry.oauthRedirectUri
          changed = true
        }
      }
    })
    if (changed) invalidateCapabilities()
  }

  const installedCompatNames: OAuthAllowlistCompatName[] = []
  try {
    if (kindBinaryPath('claude')) installedCompatNames.push('Claude Code')
    if (kindBinaryPath('codex')) installedCompatNames.push('Codex')
  } catch {
    // Ignore binary lookup failures in isolated test environments.
  }

  return capabilityOAuthBroker.startAuth({
    capabilityId: id,
    serverUrl,
    defaultSharedClis: compatibleClisOf(summary),
    ...(resolvedClientName ? { clientName: resolvedClientName } : {}),
    ...(options?.clientId?.trim() ? { clientId: options.clientId.trim() } : {}),
    ...(options?.clientSecret?.trim() ? { clientSecret: options.clientSecret.trim() } : {}),
    ...(resolvedRedirectUri ? { redirectUri: resolvedRedirectUri } : {}),
    ...(savedState?.oauthCompatClientName ? { preferredCompatName: savedState.oauthCompatClientName } : {}),
    ...(installedCompatNames.length ? { installedCompatNames } : {})
  })
}

export async function confirmCapabilityOAuthAllowlist(
  input: CapabilityOAuthConfirmAllowlistInput
): Promise<CapabilityOAuthResult> {
  const res = await capabilityOAuthBroker.confirmAllowlist(input)
  if (res.ok) {
    updateRegistry((state) => {
      ;(state.items[input.capabilityId] ??= {}).oauthCompatClientName = input.clientName
    })
    invalidateCapabilities()
  }
  return res
}

export function cancelPendingCapabilityOAuth(input: CapabilityOAuthCancelPendingInput): boolean {
  return capabilityOAuthBroker.cancelPendingAllowlist(input)
}

export function disposeCapabilityOAuthSessions(): void {
  capabilityOAuthBroker.cancelAllPending()
}

export function cancelCapabilityOAuth(id: string): boolean {
  return capabilityOAuthBroker.cancel(id)
}

export async function saveCapabilityAuthSecrets(
  id: string,
  input: CapabilityAuthSaveSecretsInput,
  cwd: string | null
): Promise<CapabilityAuthSaveResult> {
  const { item } = findItem(id, cwd)
  if (!item) throw new CapabilityInputError('not-found')
  const config = item.kind === 'mcp' ? getMcpConfig(id, cwd) : null
  const summary = item.auth ?? computeCapabilityAuthSummary({ item, rawMcp: config })
  const defaultSharedClis = compatibleClisOf(summary)
  const saved = capabilityAuthVault.saveSecrets(id, {
    env: input.env,
    headers: input.headers,
    replaceHeaders: input.replaceHeaders,
    accountLabel: input.accountLabel,
    sharedClis: input.sharedClis,
    defaultSharedClis,
    method: summary.method === 'oauth' ? 'oauth' : 'api-key'
  })

  if (!input.testConnection || item.kind !== 'mcp' || !config || config.transport === 'stdio' || !config.url) {
    return { ok: true }
  }

  const started = Date.now()
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...config.headers,
      ...(saved.headers ?? {})
    }
    const response = await fetch(config.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(INIT),
      signal: AbortSignal.timeout(6_000)
    })
    const ms = Date.now() - started
    if (response.status === 401 || response.status === 403) {
      return {
        ok: true,
        testResult: { ok: false, code: 'AUTH_UNAUTHORIZED', status: response.status, detail: `HTTP ${response.status}`, ms }
      }
    }
    if (response.ok) {
      return {
        ok: true,
        testResult: { ok: true, status: response.status, detail: `HTTP ${response.status}`, ms }
      }
    }
    return {
      ok: true,
      testResult: { ok: false, code: 'AUTH_NETWORK_ERROR', status: response.status, detail: `HTTP ${response.status}`, ms }
    }
  } catch (error) {
    return {
      ok: true,
      testResult: {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        detail: error instanceof Error ? error.message : String(error),
        ms: Date.now() - started
      }
    }
  }
}

export function trustCapabilityScript(id: string, cwd: string | null): void {
  const { item } = findItem(id, cwd)
  if (!item) throw new CapabilityInputError('not-found')
  const summary = item.auth ?? computeCapabilityAuthSummary({ item })
  const paths = summary.scriptPaths ?? []
  const fallbackText = item.hook ? `${item.hook.event}:${item.hook.matcher ?? ''}:${item.hook.summary}` : item.name
  const { sha256 } = computeScriptFingerprint(paths, fallbackText)
  capabilityAuthVault.saveScriptTrust(
    id,
    { paths, sha256 },
    { defaultSharedClis: compatibleClisOf(summary) }
  )
}

export async function checkCapabilitySystemPermission(
  id: string,
  cwd: string | null
): Promise<{ granted: boolean; detail: string }> {
  const { item } = findItem(id, cwd)
  if (!item) throw new CapabilityInputError('not-found')
  const summary = item.auth ?? computeCapabilityAuthSummary({ item })
  const target = summary.systemPermissionTarget ?? 'automation'
  let granted = false
  let detail = 'ok'
  if (process.platform === 'darwin') {
    if (target === 'xcode') {
      granted = await new Promise<boolean>((resolve) => {
        const child = spawn('xcode-select', ['-p'], { stdio: 'ignore' })
        child.once('error', () => resolve(false))
        child.once('exit', (code) => resolve(code === 0))
      })
      detail = granted ? 'Xcode developer tools ready' : 'Xcode Command Line Tools not configured'
    } else if (target === 'accessibility') {
      try {
        const { systemPreferences } = await import('electron')
        granted = systemPreferences.isTrustedAccessibilityClient(false)
        detail = granted ? 'Accessibility granted' : 'Accessibility permission required in System Settings'
      } catch {
        granted = false
        detail = 'Unable to query macOS Accessibility permission'
      }
    } else {
      granted = true
      detail = 'Automation verified'
    }
  } else {
    granted = true
    detail = 'Not required on this platform'
  }
  capabilityAuthVault.saveSystemPermission(
    id,
    { target, granted },
    { defaultSharedClis: compatibleClisOf(summary) }
  )
  return { granted, detail }
}

export async function openSystemPermissionSettings(target: 'automation' | 'accessibility' | 'xcode'): Promise<void> {
  if (process.platform !== 'darwin') return
  const url =
    target === 'accessibility'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
      : target === 'automation'
        ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'
        : 'x-apple.systempreferences:com.apple.preference.security?Privacy_DevTools'
  await shell.openExternal(url)
}

export function setCapabilitySharedClis(id: string, clis: ProfileKind[], cwd: string | null): void {
  const { item } = findItem(id, cwd)
  if (!item) throw new CapabilityInputError('not-found')
  const config = item.kind === 'mcp' ? getMcpConfig(id, cwd) : null
  const summary = item.auth ?? computeCapabilityAuthSummary({ item, rawMcp: config })
  const allowed = new Set(compatibleClisOf(summary))
  const filtered = clis.filter((c) => allowed.has(c))
  capabilityAuthVault.setSharedClis(id, filtered)
}

export function revokeCapabilityAuth(id: string): boolean {
  capabilityOAuthBroker.cancel(id)
  return capabilityAuthVault.revoke(id)
}
