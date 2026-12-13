import type { ProfileKind } from './types'

/**
 * AgentSwitch global capability library (single source of truth).
 *
 * Every CLI and every account inside AgentSwitch shares one capability set. Local CLI folders
 * (`~/.claude*`, `~/.codex*`, `~/.gemini*`, `~/.reasonix*`, `~/.kiro*`, `~/.agents`) are only
 * ever *read* to seed it; toggles, edits, imports and removals live in AgentSwitch's own data
 * folder and take effect only for runs started by AgentSwitch.
 *
 * This module holds the shared contracts plus the pure helpers (dedupe keys, MCP JSON parsing,
 * per-engine compatibility and injection builders) so both processes and the tests can use them.
 */

export type CapabilityKind = 'skill' | 'mcp' | 'agent' | 'rule' | 'hook'
export const CAPABILITY_KINDS: readonly CapabilityKind[] = ['skill', 'mcp', 'agent', 'rule', 'hook']

export type CapabilityOrigin = 'local-discovered' | 'agentswitch-managed' | 'project' | 'store'

export type CapabilityTransport = 'stdio' | 'http' | 'sse'

export type McpProfile = 'minimal' | 'project' | 'all'
export const MCP_PROFILES: readonly McpProfile[] = ['minimal', 'project', 'all']
export const DEFAULT_MCP_PROFILE: McpProfile = 'project'

export function isMcpProfile(value: unknown): value is McpProfile {
  return value === 'minimal' || value === 'project' || value === 'all'
}

/** Full MCP launch config. Env and header values stay in the main process unless explicitly requested for editing. */
export interface McpConfig {
  transport: CapabilityTransport
  command?: string
  args?: string[]
  url?: string
  cwd?: string
  env?: Record<string, string>
  headers?: Record<string, string>
}

/** Where a discovered item was read from (display only). */
export interface CapabilitySource {
  /** CLI family whose folder it came from (`agents` = the shared ~/.agents folder). */
  cli: ProfileKind | 'agents' | 'agentswitch'
  path: string
  /** `~`-relative path for display. */
  display: string
  scope: 'global' | 'project' | 'plugin'
  plugin?: string
}

/** Fixed display & matrix order for the 5 supported CLI engines. */
export const CAPABILITY_CLI_ORDER: readonly ProfileKind[] = ['claude', 'codex', 'gemini', 'reasonix', 'kiro']

export type CapabilityAuthMethod =
  | 'none'
  | 'oauth'
  | 'api-key'
  | 'script-trust'
  | 'system-permission'

export type CapabilityCredentialStatus =
  | 'not-required'
  | 'missing'
  | 'authorized'
  | 'expired'

export type CliCapabilitySupportLevel =
  | 'native'
  | 'proxied'
  | 'injected'
  | 'unsupported'

export type CliShareState =
  | 'not-required'
  | 'shared'
  | 'paused'
  | 'awaiting-auth'
  | 'expired'
  | 'unsupported'

export interface CapabilityAuthFieldSpec {
  key: string
  label: string
  target: 'env' | 'header'
  secret: boolean
  required: boolean
  placeholder?: string
  /** Only boolean presence is exposed to renderer; plaintext secrets never cross IPC. */
  hasValue?: boolean
}

export interface CapabilityCliMatrixEntry {
  kind: ProfileKind
  support: CliCapabilitySupportLevel
  unsupportedReason?: string
  shareState: CliShareState
}

export interface CapabilityAuthSummary {
  required: boolean
  method: CapabilityAuthMethod
  credentialStatus: CapabilityCredentialStatus
  authorizedAt?: number
  expiresAt?: number
  accountLabel?: string
  supportsManualTokenFallback?: boolean
  oauthClientName?: string
  oauthRedirectUri?: string
  fields?: CapabilityAuthFieldSpec[]
  scriptPaths?: string[]
  scriptSha256?: string
  /** Read-only snippet preview for the script-trust drawer. */
  scriptPreview?: string
  systemPermissionTarget?: 'automation' | 'accessibility' | 'xcode'
  /** Always contains all 5 CLIs in CAPABILITY_CLI_ORDER. */
  cliMatrix: CapabilityCliMatrixEntry[]
  supportedCount: number
  sharedCount: number
  needsAttention: boolean
}

export type OAuthAllowlistCompatName = 'Claude Code' | 'Codex'
export const OAUTH_ALLOWLIST_COMPAT_NAMES: readonly OAuthAllowlistCompatName[] = ['Claude Code', 'Codex']

export type CapabilityAuthErrorCode =
  | 'OAUTH_DCR_UNAVAILABLE'
  | 'OAUTH_DCR_CLIENT_REJECTED'
  | 'OAUTH_DCR_INVALID_REDIRECT'
  | 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED'
  | 'OAUTH_DISCOVERY_FAILED'
  | 'OAUTH_CANCELLED'
  | 'OAUTH_TIMEOUT'
  | 'OAUTH_TOKEN_EXCHANGE_FAILED'
  | 'OAUTH_CALLBACK_FAILED'
  | 'AUTH_UNAUTHORIZED'
  | 'AUTH_NOT_REQUIRED'
  | 'AUTH_NETWORK_ERROR'

export interface CapabilityOAuthDiscoveredEndpoints {
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
}

export interface CapabilityOAuthOptions {
  clientName?: string
  clientId?: string
  clientSecret?: string
  redirectUri?: string
}

export interface CapabilityOAuthConfirmAllowlistInput {
  capabilityId: string
  pendingSessionId: string
  clientName: OAuthAllowlistCompatName
}

export interface CapabilityOAuthCancelPendingInput {
  capabilityId: string
  pendingSessionId: string
}

export interface CapabilityOAuthResult {
  ok: boolean
  status?: 'confirm-allowlist'
  code?: CapabilityAuthErrorCode
  error?: string
  detail?: string
  pendingSessionId?: string
  serverHost?: string
  supportedCompatNames?: OAuthAllowlistCompatName[]
  recommendedClientName?: OAuthAllowlistCompatName
  supportsManualTokenFallback?: boolean
  fallbackHint?: 'manual-token' | 'custom-client-id' | 'none'
  discoveredEndpoints?: CapabilityOAuthDiscoveredEndpoints
}

export type CapabilityOAuthStage =
  | 'discovering'
  | 'waiting-browser'
  | 'exchanging'
  | 'authorized'
  | 'failed'
  | 'cancelled'

export interface CapabilityOAuthProgress {
  capabilityId: string
  stage: CapabilityOAuthStage
  code?: CapabilityAuthErrorCode
  message?: string
  detail?: string
  authorizeUrl?: string
  supportsManualTokenFallback?: boolean
  discoveredEndpoints?: CapabilityOAuthDiscoveredEndpoints
}

export interface CapabilityAuthSaveSecretsInput {
  capabilityId: string
  env?: Record<string, string>
  headers?: Record<string, string>
  /** When true, replaces existing stored headers instead of merging. */
  replaceHeaders?: boolean
  accountLabel?: string
  sharedClis?: ProfileKind[]
  /** When true, runs a lightweight connection probe after saving remote MCP headers. */
  testConnection?: boolean
}

export interface CapabilityAuthSaveResult {
  ok: boolean
  testResult?: {
    ok: boolean
    code?: CapabilityAuthErrorCode
    status?: number
    detail: string
    ms: number
  }
}

/** Strips whitespace/newlines and any accidental leading `Bearer ` prefix(es) from a raw token. */
export function normalizeBearerToken(raw: string): string {
  let cleaned = raw.replace(/[\r\n]+/gu, '').trim()
  while (/^bearer\s+/iu.test(cleaned)) {
    cleaned = cleaned.replace(/^bearer\s+/iu, '').trim()
  }
  return cleaned
}

/** Formats a raw token or pasted `Bearer ...` string into a clean `Authorization` header value, preserving explicit non-Bearer schemes (e.g. `Basic ...`). */
export function normalizeAuthorizationHeader(raw: string): string {
  const cleaned = raw.replace(/[\r\n]+/gu, '').trim()
  if (!cleaned) return ''
  if (/^[a-z0-9_-]+\s+\S/iu.test(cleaned) && !/^bearer\s+/iu.test(cleaned)) {
    return cleaned
  }
  const token = normalizeBearerToken(cleaned)
  return token ? `Bearer ${token}` : ''
}

export interface CapabilityItem {
  /** Stable global id: `<kind>:<normalized name>` (rules/hooks: content-addressed). */
  id: string
  kind: CapabilityKind
  /** Machine name (skill / MCP / agent name, rule file name, hook event). */
  name: string
  /** Friendly label. */
  displayName: string
  description: string
  translatedDescription?: string
  translationSource?: 'builtin' | 'frontmatter' | 'cache'
  /** Pack / collection label (e.g. `lenny-skills`, a plugin name). */
  pack?: string
  category?: string
  tags?: string[]
  origin: CapabilityOrigin
  /** Primary readable file (SKILL.md, agent .md, rule file, MCP config file). */
  sourcePath?: string
  /** Every place the item was found (deduped across CLI folders). */
  sources: CapabilitySource[]
  /** Discovered items are never written: edits copy them into the AgentSwitch library. */
  readonlySource: boolean
  enabled: boolean
  pinned: boolean
  /** Rule only: whether this CLI's global rule is opted in for cross-CLI injection. */
  syncCrossCli?: boolean
  /** A managed copy overrides the discovered original (copy-on-write). */
  overridden?: boolean
  /** MCP: redacted launch summary (no env/header values). */
  mcp?: {
    transport: CapabilityTransport
    command?: string
    url?: string
    envKeys?: string[]
    headerKeys?: string[]
    /** Native state where it was discovered (off / pending = disabled by default). */
    nativeState?: 'on' | 'off' | 'pending'
  }
  /** Hook: event + matcher + protocol (the CLI family whose hook format it uses). */
  hook?: { event: string; matcher?: string; type: string; summary: string; protocol: ProfileKind }
  /** Agent: model/tools when declared. */
  agent?: { model: string | null; tools: string | null }
  /** Rule: size of the instruction file. */
  rule?: { bytes: number; scope: 'global' | 'project' | 'managed' | 'plugin' }
  /** Unified one-time GUI auth status, 5-CLI compatibility matrix, and live sharing state. */
  auth?: CapabilityAuthSummary
  /** Store id this item was installed from. */
  storeId?: string
  /** MCP private to a host app (ChatGPT / Codex desktop runtime): hidden and off by default. */
  hostPrivate?: boolean
  updatedAt: number
}

export interface CapabilityPackSummary {
  id: string
  label: string
  count: number
}

export interface CapabilityCatalog {
  items: CapabilityItem[]
  packs: CapabilityPackSummary[]
  /** Folder of the open project (when project items were merged in). */
  project: string | null
  /** AgentSwitch library folder (display). */
  libraryDir: string
  /** Global MCP injection tier: minimal / project (default) / all. */
  mcpProfile: McpProfile
  /** Whether discovered global CLI rules are synced across different engines (default false). */
  syncCrossCliRules: boolean
  errors: number
  untranslatedCount: number
  hasTranslations: boolean
  hiddenCount: number
  /** Number of capabilities requiring user authorization or re-authorization. */
  needsAuthCount?: number
  scannedAt: number
}

/** Curated / remote store entry. */
export interface StoreEntry {
  id: string
  kind: Extract<CapabilityKind, 'skill' | 'mcp' | 'agent'>
  name: string
  displayName: string
  description: string
  /** Localized descriptions shipped with the manifest. */
  descriptions?: Partial<Record<string, string>>
  pack?: string
  tags?: string[]
  homepage?: string
  /** MCP template. */
  mcpConfig?: McpConfig
  /** Values the user still has to fill in before the MCP can work (env/header names). */
  requires?: string[]
  /** Skill / agent body (markdown with frontmatter). */
  content?: string
  /** Raw SKILL.md / agent URL to download on install. */
  contentUrl?: string
}

export interface StoreCatalog {
  entries: (StoreEntry & { installed: boolean; installedId?: string })[]
  /** Providers that contributed entries (curated, remote registries). */
  sources: { id: string; label: string; ok: boolean; error?: string }[]
}

/**
 * Data source abstraction. Local discovery, the AgentSwitch-managed library and the open project
 * contribute `CapabilityItem`s; a remote store provides installable `StoreEntry`s.
 */
export interface CapabilityProvider {
  readonly id: string
  readonly origin: CapabilityOrigin
  list(context: { cwd: string | null }): CapabilityItem[] | Promise<CapabilityItem[]>
}

/** Contract for an online store (curated manifest today, cloud registry later). */
export interface RemoteStoreProvider {
  readonly id: string
  readonly label: string
  /** Full catalog pull. */
  fetchCatalog(signal?: AbortSignal): Promise<StoreEntry[]>
  /** Optional server-side search; falls back to filtering the catalog. */
  search?(query: string, signal?: AbortSignal): Promise<StoreEntry[]>
  /** Lifecycle hooks around installing into / removing from the AgentSwitch library. */
  beforeInstall?(entry: StoreEntry): Promise<StoreEntry> | StoreEntry
  afterUninstall?(entry: StoreEntry): Promise<void> | void
}

export interface McpDraft {
  name: string
  description?: string
  config: McpConfig
}

export type CapabilityMutation =
  | { op: 'enable'; id: string; enabled: boolean }
  | { op: 'pin'; id: string; pinned: boolean }
  | { op: 'hide'; id: string }
  | { op: 'unhide-all' }
  | { op: 'remove'; id: string }
  | { op: 'set-mcp-profile'; profile: McpProfile }
  | { op: 'set-rule-sync'; enabled: boolean; id?: string }

/** Detail drawer payload: the readable file (skill / agent / rule) and MCP compatibility notes. */
export interface CapabilityDetail {
  id: string
  path: string | null
  display: string | null
  raw: string
  body: string
  truncated: boolean
  /** MCP: CLI families that cannot launch this server's transport at run time. */
  incompatible: ProfileKind[]
}

export interface CapabilityMcpTestResult {
  ok: boolean
  detail: string
  tools?: number
  ms: number
}

// ---- naming / dedupe ----------------------------------------------------------------------

/** Lowercased, NFKC-folded, separators collapsed: `Chrome_DevTools` ≡ `chrome-devtools`. */
export function normalizeCapabilityName(name: string): string {
  return name.normalize('NFKC').toLowerCase().trim().replace(/^[/$@]+/u, '').replace(/[\s_.]+/gu, '-').replace(/-+/gu, '-')
}

export const capabilityId = (kind: CapabilityKind, name: string): string => `${kind}:${normalizeCapabilityName(name)}`

/** Command fingerprint used to recognize the same MCP server configured under different names. */
export function mcpFingerprint(config: Pick<McpConfig, 'transport' | 'command' | 'args' | 'url'>): string {
  if (config.url) return `url:${config.url.trim().replace(/\/+$/u, '').toLowerCase()}`
  const parts = [config.command ?? '', ...(config.args ?? [])].map((part) => part.trim()).filter(Boolean)
  // `npx -y pkg@latest` and `npx pkg` launch the same server.
  const meaningful = parts.filter((part) => !/^-(y|-yes)$/u.test(part)).map((part) => part.replace(/@latest$/u, ''))
  return `cmd:${meaningful.join(' ').toLowerCase()}`
}

/** Stable short hash (FNV-1a) for content-addressed ids; not for security. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

// ---- MCP JSON import -----------------------------------------------------------------------

const VALID_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/u

export function isValidMcpName(name: string): boolean {
  return VALID_NAME.test(name)
}

const stringMap = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') out[key] = String(entry)
  }
  return Object.keys(out).length ? out : undefined
}

/** One raw server entry (Claude / Codex / Gemini / Kiro shapes) → normalized config. */
export function normalizeMcpConfig(raw: unknown): McpConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const v = raw as Record<string, unknown>
  const declared = String(v.type ?? v.transport ?? '').toLowerCase()
  const url = [v.url, v.serverUrl, v.httpUrl].find((entry): entry is string => typeof entry === 'string' && !!entry.trim())?.trim()
  let command: string | undefined
  let args: string[] = Array.isArray(v.args) ? v.args.map((entry) => String(entry)) : []
  if (typeof v.command === 'string' && v.command.trim()) command = v.command.trim()
  else if (Array.isArray(v.command) && v.command.length) {
    const [head, ...rest] = v.command.map((entry) => String(entry))
    command = head
    args = [...rest, ...args]
  }
  const transport: CapabilityTransport = declared.includes('sse') ? 'sse'
    : declared.includes('http') ? 'http'
    : command ? 'stdio' : url ? 'http' : 'stdio'
  if (transport === 'stdio' && !command) return null
  if (transport !== 'stdio' && !url) return null
  const env = stringMap(v.env)
  const headers = stringMap(v.headers ?? v.http_headers)
  return {
    transport,
    ...(command && transport === 'stdio' ? { command, args } : {}),
    ...(url && transport !== 'stdio' ? { url } : {}),
    ...(typeof v.cwd === 'string' && v.cwd.trim() ? { cwd: v.cwd.trim() } : {}),
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {})
  }
}

export class McpJsonError extends Error {
  constructor(readonly code: 'invalid-json' | 'empty' | 'invalid-entry', readonly detail?: string) {
    super(code)
  }
}

/**
 * Accepts `{ "mcpServers": { name: {...} } }`, a bare `{ name: {...} }` map, a single server
 * object with a `name` field, or Codex `[mcp_servers.x]`-style JSON (`{ "mcp_servers": {...} }`).
 */
export function parseMcpServersJson(text: string): McpDraft[] {
  let parsed: unknown
  const trimmed = text.trim().replace(/^```(?:json)?\s*/iu, '').replace(/```\s*$/u, '')
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Pasting the inner `"name": {...}` fragment is common: wrap it once.
    try {
      parsed = JSON.parse(`{${trimmed.replace(/,\s*$/u, '')}}`)
    } catch (error) {
      throw new McpJsonError('invalid-json', error instanceof Error ? error.message : undefined)
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new McpJsonError('invalid-json')
  const root = parsed as Record<string, unknown>
  const map = (root.mcpServers ?? root.mcp_servers ?? root.servers) as Record<string, unknown> | undefined
  let entries: [string, unknown][]
  if (map && typeof map === 'object' && !Array.isArray(map)) entries = Object.entries(map)
  else if (typeof root.name === 'string' && (root.command || root.url)) entries = [[root.name, root]]
  else entries = Object.entries(root)
  const drafts: McpDraft[] = []
  for (const [name, value] of entries) {
    const config = normalizeMcpConfig(value)
    if (!config) continue
    if (!isValidMcpName(name)) throw new McpJsonError('invalid-entry', name)
    const description = value && typeof value === 'object' && typeof (value as Record<string, unknown>).description === 'string'
      ? String((value as Record<string, unknown>).description) : undefined
    drafts.push({ name, config, ...(description ? { description } : {}) })
  }
  if (!drafts.length) throw new McpJsonError('empty')
  return drafts
}

// ---- runtime compatibility -------------------------------------------------------------------

/** A launchable MCP server resolved from the global library for one run. */
export interface RuntimeMcpServer {
  id: string
  name: string
  config: McpConfig
  /** Paths it was discovered at (used to avoid double-loading natively loaded servers). */
  sourcePaths: string[]
  /** User pinned this MCP server (always included in `project` tier). */
  pinned?: boolean
  /** Server is declared in the current project config (always included in `project` tier). */
  project?: boolean
  /** Server is installed/managed in AgentSwitch (always included in `project` tier). */
  managed?: boolean
  /** User explicitly enabled this server in AgentSwitch registry (always included in `project` tier). */
  explicitlyEnabled?: boolean
}

/** Returns normalized names of MCP servers explicitly mentioned in a prompt/task string. */
export function mentionedMcpNames(prompt: string, servers: readonly Pick<RuntimeMcpServer, 'name'>[]): Set<string> {
  const hits = new Set<string>()
  const text = prompt.trim()
  if (!text || !servers.length) return hits
  for (const server of servers) {
    const norm = normalizeCapabilityName(server.name)
    if (norm.length < 2) continue
    const pattern = norm.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\\-/gu, '[-_]')
    const re = new RegExp(`(?:^|[^A-Za-z0-9-]|__)${pattern}(?=$|[^A-Za-z0-9-]|__)`, 'iu')
    if (re.test(text)) hits.add(norm)
  }
  return hits
}

export type McpRuntimeChannel =
  /** Replace the CLI's own set (Claude --strict-mcp-config, Codex mcp_servers override). */
  | 'replace'
  /** Add to the CLI's own set via ACP session parameters (Gemini / Kiro). */
  | 'acp'
  /** No non-invasive channel (Reasonix print mode, Gemini print mode). */
  | 'none'

export interface EngineMcpSupport {
  channel: McpRuntimeChannel
  transports: readonly CapabilityTransport[]
}

/** How each engine receives the global MCP set without touching its config files. */
export function engineMcpSupport(kind: ProfileKind, opts: { acp?: boolean; acpHttp?: boolean; acpSse?: boolean } = {}): EngineMcpSupport {
  switch (kind) {
    case 'claude': return { channel: 'replace', transports: ['stdio', 'http', 'sse'] }
    case 'codex': return { channel: 'replace', transports: ['stdio', 'http'] }
    case 'gemini':
    case 'kiro':
      if (kind === 'gemini' && !opts.acp) return { channel: 'none', transports: [] }
      return { channel: 'acp', transports: ['stdio', ...(opts.acpHttp ? ['http' as const] : []), ...(opts.acpSse ? ['sse' as const] : [])] }
    default: return { channel: 'none', transports: [] }
  }
}

export interface NativeMcpMatch {
  names?: ReadonlySet<string>
  fingerprints?: ReadonlySet<string>
}

/** Splits the enabled set into what this engine can launch and what it safely skips. */
export function partitionMcpForEngine(
  servers: RuntimeMcpServer[],
  support: EngineMcpSupport,
  nativeRoots: string[] = [],
  nativeMatch?: NativeMcpMatch
) {
  const usable: RuntimeMcpServer[] = []
  const skipped: { server: RuntimeMcpServer; reason: 'transport' | 'native' | 'channel' }[] = []
  for (const server of servers) {
    if (support.channel === 'none') skipped.push({ server, reason: 'channel' })
    else if (!support.transports.includes(server.config.transport)) skipped.push({ server, reason: 'transport' })
    // Additive channels: the CLI already loads servers from its own folder or native config.
    else if (
      support.channel === 'acp' &&
      (
        server.sourcePaths.some((path) => nativeRoots.some((root) => isInsidePath(path, root))) ||
        nativeMatch?.names?.has(normalizeCapabilityName(server.name)) ||
        nativeMatch?.fingerprints?.has(mcpFingerprint(server.config))
      )
    ) {
      skipped.push({ server, reason: 'native' })
    } else usable.push(server)
  }
  return { usable, skipped }
}

export function isInsidePath(path: string, root: string): boolean {
  if (!root) return false
  const r = root.endsWith('/') ? root.slice(0, -1) : root
  return path === r || path.startsWith(`${r}/`)
}

/** Claude `--mcp-config` JSON (all transports). */
export function claudeMcpConfig(servers: RuntimeMcpServer[]): { mcpServers: Record<string, Record<string, unknown>> } {
  const mcpServers: Record<string, Record<string, unknown>> = {}
  for (const { name, config } of servers) {
    mcpServers[name] = config.transport === 'stdio'
      ? { type: 'stdio', command: config.command, args: config.args ?? [], ...(config.env ? { env: config.env } : {}), ...(config.cwd ? { cwd: config.cwd } : {}) }
      : { type: config.transport, url: config.url, ...(config.headers ? { headers: config.headers } : {}) }
  }
  return { mcpServers }
}

/** Codex `mcp_servers` table (stdio + streamable HTTP). */
export function codexMcpTable(servers: RuntimeMcpServer[]): Record<string, Record<string, unknown>> {
  const table: Record<string, Record<string, unknown>> = {}
  for (const { name, config } of servers) {
    table[name] = config.transport === 'stdio'
      ? { command: config.command, args: config.args ?? [], ...(config.env ? { env: config.env } : {}), ...(config.cwd ? { cwd: config.cwd } : {}) }
      : { url: config.url, ...(config.headers ? { http_headers: config.headers } : {}) }
  }
  return table
}

/**
 * Env names Codex itself (or its node launcher) reads. Setting one on the Codex process to hand it to
 * an MCP server would change Codex's own behaviour, so these values stay inline in the table.
 */
const CODEX_PROCESS_ENV = /^(PATH|HOME|SHELL|TMPDIR|USER|LOGNAME|NODE_[A-Z_]*|CODEX_[A-Z_]*|OPENAI_[A-Z_]*|RUST_[A-Z_]*|DYLD_[A-Z_]*|LD_[A-Z_]*|SSL_[A-Z_]*|(HTTPS?|ALL|NO)_PROXY|LANG|LC_[A-Z_]*|ELECTRON_[A-Z_]*)$/iu

/**
 * Takes MCP secrets off the `codex -c mcp_servers=...` command line (readable by any local process via
 * `ps`) and returns them as environment variables for the Codex process instead:
 * - stdio `env` values become `env_vars` names, which Codex forwards from its own environment;
 * - http `http_headers` values become `env_http_headers` references to generated variable names.
 * A value stays inline only when moving it is unsafe: the name is one Codex itself reads, or it is
 * already taken with a different value (by `baseEnv` or another server).
 */
export function splitCodexMcpSecrets(
  table: Record<string, Record<string, unknown>>,
  baseEnv: Readonly<Record<string, string | undefined>>
): { table: Record<string, Record<string, unknown>>; env: Record<string, string> } {
  const env: Record<string, string> = {}
  const out: Record<string, Record<string, unknown>> = {}
  let headerIndex = 0
  for (const [name, entry] of Object.entries(table)) {
    const next: Record<string, unknown> = { ...entry }
    const vars = entry.env as Record<string, string> | undefined
    if (vars && typeof vars === 'object') {
      const inline: Record<string, string> = {}
      const forwarded: string[] = []
      for (const [key, value] of Object.entries(vars)) {
        const current = Object.hasOwn(env, key) ? env[key] : baseEnv[key]
        if (CODEX_PROCESS_ENV.test(key) || (current !== undefined && current !== value)) inline[key] = value
        else {
          env[key] = value
          forwarded.push(key)
        }
      }
      delete next.env
      if (Object.keys(inline).length) next.env = inline
      if (forwarded.length) next.env_vars = forwarded
    }
    const headers = entry.http_headers as Record<string, string> | undefined
    if (headers && typeof headers === 'object') {
      const refs: Record<string, string> = {}
      for (const [header, value] of Object.entries(headers)) {
        // "TOKEN" in the name keeps it out of Codex's shell tool env (default excludes *TOKEN*)
        const variable = `AGENTSWITCH_MCP_HEADER_TOKEN_${headerIndex++}`
        env[variable] = value
        refs[header] = variable
      }
      delete next.http_headers
      if (Object.keys(refs).length) next.env_http_headers = refs
    }
    out[name] = next
  }
  return { table: out, env }
}

/** TOML inline value for `codex -c key=<value>` (JSON strings are valid TOML basic strings). */
export function tomlInline(value: unknown): string {
  if (value === null || value === undefined) return '""'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(tomlInline).join(', ')}]`
  const entries = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined)
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)} = ${tomlInline(entry)}`).join(', ')}}`
}

/** ACP `mcpServers` session parameter entries. */
export function acpMcpServers(servers: RuntimeMcpServer[]): Record<string, unknown>[] {
  return servers.map(({ name, config }) => config.transport === 'stdio'
    ? { name, command: config.command, args: config.args ?? [], env: Object.entries(config.env ?? {}).map(([key, value]) => ({ name: key, value })) }
    : { type: config.transport, name, url: config.url, headers: Object.entries(config.headers ?? {}).map(([key, value]) => ({ name: key, value })) })
}

/** The internal thread history server name; global servers can never take it over. */
export const THREAD_HISTORY_MCP_NAME = 'agentswitch'

// ---- hooks --------------------------------------------------------------------------------

export interface RuntimeHook {
  id: string
  event: string
  matcher?: string
  protocol: ProfileKind
  /** Raw handler objects in the protocol's own format. */
  handlers: Record<string, unknown>[]
  sourcePaths: string[]
}

/** Engines whose hook format AgentSwitch can inject without touching config files. */
const HOOK_INJECTABLE: ReadonlySet<ProfileKind> = new Set<ProfileKind>(['claude'])

/** Keeps only hooks written in this engine's protocol that it can receive at launch; everything else is skipped. */
export function compatibleHooks(kind: ProfileKind, hooks: RuntimeHook[], nativeRoots: string[] = []): RuntimeHook[] {
  if (!HOOK_INJECTABLE.has(kind)) return []
  return hooks.filter((hook) => hook.protocol === kind && hook.handlers.length > 0 &&
    !hook.sourcePaths.some((path) => nativeRoots.some((root) => isInsidePath(path, root))))
}

/** Claude `--settings` payload for the compatible hooks. */
export function claudeHookSettings(hooks: RuntimeHook[]): { hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> } | null {
  if (!hooks.length) return null
  const out: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> = {}
  for (const hook of hooks) (out[hook.event] ??= []).push({ ...(hook.matcher ? { matcher: hook.matcher } : {}), hooks: hook.handlers })
  return { hooks: out }
}

// ---- composer helpers -------------------------------------------------------------------------

export function countEnabled(items: readonly CapabilityItem[], kind: CapabilityKind): number {
  return items.reduce((n, item) => n + Number(item.kind === kind && item.enabled), 0)
}

export function countKind(items: readonly CapabilityItem[], kind: CapabilityKind): number {
  return items.reduce((n, item) => n + Number(item.kind === kind), 0)
}

/** Store categories (left nav) → capability kinds. */
export type StoreCategory = 'all' | 'skills' | 'mcp' | 'agents' | 'context'
export const STORE_CATEGORIES: readonly StoreCategory[] = ['all', 'skills', 'mcp', 'agents', 'context']

export function categoryOf(kind: CapabilityKind): Exclude<StoreCategory, 'all'> {
  return kind === 'skill' ? 'skills' : kind === 'mcp' ? 'mcp' : kind === 'agent' ? 'agents' : 'context'
}

export function inCategory(item: Pick<CapabilityItem, 'kind'>, category: StoreCategory): boolean {
  return category === 'all' || categoryOf(item.kind) === category
}

// ---- MCP display helpers ------------------------------------------------------------------------

/**
 * MCP servers that only work inside a specific host app: the ChatGPT / Codex desktop apps register
 * their private runtime processes (`node_repl`, `cua_repl`, bundled `codex_app` tools) in the
 * user's Codex config. They are not general connectors, so the library hides them by default.
 */
const HOST_PRIVATE_PATTERNS: readonly RegExp[] = [
  /\/Applications\/(?:ChatGPT|Codex)\.app\//iu,
  /[/\\]plugins[/\\]cache[/\\]openai-bundled[/\\]/iu
]

export function isHostPrivateMcp(input: { command?: string; paths?: readonly (string | undefined)[] }): boolean {
  const haystacks = [input.command, ...(input.paths ?? [])].filter((x): x is string => !!x)
  return haystacks.some((text) => HOST_PRIVATE_PATTERNS.some((re) => re.test(text)))
}

const LAUNCHERS = new Set(['npx', 'pnpx', 'bunx', 'uvx', 'uv', 'node', 'bun', 'deno', 'python', 'python3', 'pnpm', 'npm', 'yarn', 'docker', 'env', 'sh', 'bash', 'zsh', 'pipx', 'tsx', 'ts-node'])
const LAUNCHER_WORDS = new Set(['run', 'exec', 'dlx', 'x', 'tool'])
const VALUE_FLAGS = new Set(['--from', '--with', '-p', '--package', '-e', '--env', '-w', '--workdir'])
const GENERIC_FILES = new Set(['index', 'main', 'server', 'cli', 'start', 'run', 'bin', 'dist', 'build', 'lib', 'src', 'out'])

const baseName = (path: string): string => path.split(/[/\\]/u).filter(Boolean).pop() ?? path

/** Program name of a stdio launch line (`npx -y chrome-devtools-mcp@latest` → `chrome-devtools-mcp`). */
export function mcpProgramName(command: string): string {
  const tokens = command.trim().split(/\s+/u).filter(Boolean)
  if (!tokens.length) return ''
  let i = 0
  const first = baseName(tokens[0]).replace(/\.(?:exe|cmd)$/iu, '')
  if (LAUNCHERS.has(first.toLowerCase())) {
    i = 1
    while (i < tokens.length && (tokens[i].startsWith('-') || LAUNCHER_WORDS.has(tokens[i]) || /^[A-Z_]+=/u.test(tokens[i]))) {
      // Flags that take a value (`uvx --from git+…`, `npx -p pkg`) skip that value too.
      i += VALUE_FLAGS.has(tokens[i]) ? 2 : 1
    }
    if (i >= tokens.length) return first
  }
  const target = tokens[i]
  // npm package spec: keep the scope, drop the version.
  const scoped = /^@[\w.-]+\/[\w.-]+(?:@[\w.^~<>=-]+)?$/u.test(target)
  const bare = /^[\w.-]+(?:@[\w.^~<>=-]+)?$/u.test(target) && !/\.(?:m?js|cjs|ts|py|sh)$/iu.test(target)
  if (scoped || bare) return target.replace(/(?<=.)@[^/]*$/u, '')
  const parts = target.split(/[/\\]/u).filter(Boolean)
  for (let p = parts.length - 1; p >= 0; p--) {
    const name = parts[p].replace(/\.(?:m?js|cjs|ts|py|sh|exe)$/iu, '')
    if (name && !GENERIC_FILES.has(name.toLowerCase()) && !/^\d[\w.-]*$/u.test(name)) return name
  }
  return baseName(target)
}

/** Short, path-free source of an MCP server: the host of an HTTP endpoint or the stdio program. */
export function mcpSourceLabel(mcp: Pick<NonNullable<CapabilityItem['mcp']>, 'transport' | 'command' | 'url'> | undefined): string {
  if (!mcp) return ''
  if (mcp.url) {
    try {
      return new URL(mcp.url).host
    } catch {
      return mcp.url.replace(/^\w+:\/\//u, '').split('/')[0]
    }
  }
  return mcp.command ? mcpProgramName(mcp.command) : ''
}

/** True when a description is just a bare URL (e.g. `https://mcp.stripe.com`) rather than a readable summary. */
export function isBareUrlText(text: string | undefined | null): boolean {
  if (!text) return false
  return /^https?:\/\/\S+$/iu.test(text.trim())
}

/** One-line MCP summary for compact lists: readable description first, never a bare URL or raw path. */
export function mcpBrief(item: Pick<CapabilityItem, 'description' | 'translatedDescription' | 'mcp'>, original = false): string {
  const preferred = (original ? item.description || item.translatedDescription : item.translatedDescription || item.description)?.trim()
  if (preferred && !isBareUrlText(preferred)) return preferred
  const alt = (original ? item.translatedDescription : item.description)?.trim()
  if (alt && !isBareUrlText(alt)) return alt
  return mcpSourceLabel(item.mcp)
}
