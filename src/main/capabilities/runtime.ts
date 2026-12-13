import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  acpMcpServers, claudeHookSettings, claudeMcpConfig, codexMcpTable, compatibleHooks, DEFAULT_MCP_PROFILE, engineMcpSupport,
  mcpFingerprint, mentionedMcpNames, normalizeCapabilityName, partitionMcpForEngine,
  splitCodexMcpSecrets, THREAD_HISTORY_MCP_NAME, tomlInline,
  type McpProfile, type NativeMcpMatch, type RuntimeHook, type RuntimeMcpServer
} from '@shared/capabilities'
import type { ProfileConfig, ProfileKind } from '@shared/types'
import type { ThreadHistoryConfig } from '../threadHistoryConfig'
import { threadTools } from '../threadHistoryTools'
import { managedDir, removeLibraryPath, writeLibraryFile } from './registry'
import { isNativeTo, resolveRuntimeCapabilities, type RuntimeCapabilities, type RuntimeText } from './service'
import { nativeRootOf, resolveRawMcp } from './discovery'
import { projectChain, scanCliHome } from '../extensions'
import { resolveProfileDir } from '../profiles'
import { realHome } from '../shellEnv'

import { capabilityAuthVault, type CapabilityAuthVault } from './authVault'
import { mcpAuthProxy, type McpAuthProxy } from './mcpAuthProxy'

/**
 * Turns the global library into per-run inputs, without touching any CLI config file:
 *
 *   claude   --strict-mcp-config --mcp-config <AgentSwitch runtime file> (+ --settings hooks)
 *   codex    -c mcp_servers=<inline table>   (replaces config.toml's table for this run only)
 *   gemini   ACP session `mcpServers` (additive; deduplicated against agy's native MCP config)
 *   kiro     ACP session `mcpServers` (additive)
 *   reasonix no non-invasive channel: skipped, shown as a compatibility note
 *
 * Pruning is decided at session creation and can be locked for warm resumed turns so the prompt
 * prefix cache stays stable.
 */

export interface RunCapabilityPlan {
  kind: ProfileKind
  mode: 'default' | 'slim'
  mcpProfile: McpProfile
  syncCrossCliRules: boolean
  /** Servers this run launches. */
  mcp: RuntimeMcpServer[]
  /** Hooks in this engine's protocol (others are filtered out). */
  hooks: RuntimeHook[]
  skipped: { name: string; reason: 'transport' | 'native' | 'channel' | 'tier' | 'auth' }[]
  /** Folders the CLI already reads natively for this account + project. */
  nativeRoots: string[]
  /** Rules / skills / agents for the orchestrator's context injection. */
  context: Pick<RuntimeCapabilities, 'rules' | 'skills' | 'agents'>
}

export interface PlanRunCapabilitiesOpts {
  acp?: boolean
  acpHttp?: boolean
  acpSse?: boolean
  /** Override registry MCP tier (`minimal` / `project` / `all`). */
  mcpProfile?: McpProfile
  /** `slim` is used by independent-session dispatch workers (native tools + on-demand MCP escape hatch). */
  mode?: 'default' | 'slim'
  /** Turn / task prompt text scanned for explicit MCP mentions (anti-false-negative & slim escape hatch). */
  prompt?: string
  /** Explicitly requested MCP server names (e.g. declared on a dispatch task). */
  explicitMcp?: readonly string[]
  /** Warm-session MCP allowlist locked when the session was first created (protects prefix cache). */
  lockedMcpNames?: readonly string[]
  /** Optional vault override (for tests). */
  authVault?: CapabilityAuthVault
  /** Optional loopback auth proxy override (for tests). */
  authProxy?: McpAuthProxy
}

/** Ensures the on-demand loopback auth proxy is running when any enabled remote MCP has vault credentials. */
export async function ensureAuthProxyReady(
  cwd: string | null,
  vault: CapabilityAuthVault = capabilityAuthVault,
  proxy: McpAuthProxy = mcpAuthProxy
): Promise<void> {
  const runtime = resolveRuntimeCapabilities(cwd)
  const needsProxy = runtime.mcp.some((server) => {
    if (server.config.transport === 'stdio' || !server.config.url) return false
    const record = vault.getRecord(server.id)
    return Boolean(record && !record.expired && (record.oauth?.accessToken || (record.headers && Object.keys(record.headers).length > 0)))
  })
  if (needsProxy) {
    await proxy.ensureStarted()
  }
}

/** Native folders for this account + project (their skills / rules / hooks load without our help). */
export function nativeRootsFor(cfg: ProfileConfig, cwd: string | null): string[] {
  let dir: string
  try {
    dir = resolveProfileDir(cfg)
  } catch {
    dir = cfg.configDir
  }
  const projectDirs: Record<ProfileKind, string[]> = {
    claude: ['.claude'], codex: ['.codex', '.agents'], gemini: ['.gemini', '.agents', '.agent'], kiro: ['.kiro'], reasonix: ['.reasonix']
  }
  const roots = [nativeRootOf(cfg.kind, dir)]
  for (const p of projectChain(cwd)) for (const sub of projectDirs[cfg.kind]) roots.push(join(p, sub))
  return roots
}

/** Collects MCP servers that Gemini/agy already loads natively so ACP `mcpServers` never double-loads them. */
function nativeGeminiMcpMatch(cfg: ProfileConfig, cwd: string | null): NativeMcpMatch | undefined {
  if (cfg.kind !== 'gemini') return undefined
  let profileDir: string
  try {
    profileDir = resolveProfileDir(cfg)
  } catch {
    profileDir = cfg.configDir
  }
  const homeDir = process.env.AGENTSWITCH_HOME || realHome
  const dirs = new Set<string>([
    profileDir,
    profileDir && basename(profileDir) === '.gemini' ? dirname(profileDir) : '',
    homeDir
  ].filter(Boolean))
  const names = new Set<string>()
  const fingerprints = new Set<string>()
  for (const dir of dirs) {
    try {
      const { scan } = scanCliHome('gemini', dir, cwd)
      for (const server of scan.mcp) {
        if (server.managed || server.state !== 'on') continue
        names.add(normalizeCapabilityName(server.name))
        if (server.configPath) {
          const raw = resolveRawMcp(server.configPath, server.name, cwd)
          if (raw) fingerprints.add(mcpFingerprint(raw))
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return names.size || fingerprints.size ? { names, fingerprints } : undefined
}

export function planRunCapabilities(
  cfg: ProfileConfig,
  cwd: string | null,
  opts: PlanRunCapabilitiesOpts = {},
  runtime: RuntimeCapabilities = resolveRuntimeCapabilities(cwd)
): RunCapabilityPlan {
  const vault = opts.authVault ?? capabilityAuthVault
  const proxy = opts.authProxy ?? mcpAuthProxy
  const nativeRoots = nativeRootsFor(cfg, cwd)
  const mode = opts.mode ?? 'default'
  const mcpProfile = opts.mcpProfile ?? runtime.mcpProfile ?? DEFAULT_MCP_PROFILE
  const syncCrossCliRules = runtime.syncCrossCliRules === true
  const support = engineMcpSupport(cfg.kind, { acp: opts.acp ?? (cfg.kind === 'kiro' || cfg.kind === 'gemini'), acpHttp: opts.acpHttp, acpSse: opts.acpSse })
  const mentioned = opts.prompt ? mentionedMcpNames(opts.prompt, runtime.mcp) : new Set<string>()
  const explicit = new Set((opts.explicitMcp ?? []).map(normalizeCapabilityName).filter(Boolean))
  const locked = opts.lockedMcpNames ? new Set(opts.lockedMcpNames.map(normalizeCapabilityName)) : null

  const selected: RuntimeMcpServer[] = []
  const tierSkipped: { name: string; reason: 'tier' | 'auth' }[] = []
  if (support.channel === 'none') {
    selected.push(...runtime.mcp)
  } else {
    for (const server of runtime.mcp) {
      const norm = normalizeCapabilityName(server.name)
      let keep: boolean
      if (locked) {
        keep = locked.has(norm)
      } else if (mode === 'slim') {
        keep = mentioned.has(norm) || explicit.has(norm)
      } else if (mcpProfile === 'all') {
        keep = true
      } else if (mcpProfile === 'minimal') {
        keep = mentioned.has(norm) || explicit.has(norm)
      } else {
        // 'project' (default): current project + pinned + AgentSwitch-managed + explicitly enabled + prompt-mentioned
        keep = Boolean(
          server.project ||
          server.pinned ||
          server.managed ||
          server.explicitlyEnabled ||
          mentioned.has(norm) ||
          explicit.has(norm)
        )
      }
      if (!keep) {
        tierSkipped.push({ name: server.name, reason: 'tier' })
        continue
      }

      // Apply unified GUI auth & per-CLI sharing gate without touching CLI config directories.
      const record = vault.getRecord(server.id)
      if (record) {
        if (record.expired || !record.sharedClis.includes(cfg.kind)) {
          tierSkipped.push({ name: server.name, reason: 'auth' })
          continue
        }
        if (server.config.transport === 'stdio' && record.env && Object.keys(record.env).length > 0) {
          selected.push({
            ...server,
            config: {
              ...server.config,
              env: { ...(server.config.env ?? {}), ...record.env }
            }
          })
          continue
        }
        if (
          server.config.transport !== 'stdio' &&
          server.config.url &&
          (record.oauth?.accessToken || (record.headers && Object.keys(record.headers).length > 0))
        ) {
          const proxyUrl = proxy.getProxyUrlSync(server.id, cfg.kind, {
            url: server.config.url,
            baseHeaders: server.config.headers
          })
          if (proxyUrl) {
            // Strip Authorization/secret headers so plaintext tokens never enter CLI args or runtime files.
            const safeHeaders: Record<string, string> = {}
            for (const [k, v] of Object.entries(server.config.headers ?? {})) {
              if (!/^authorization$/iu.test(k) && !/\$\{[A-Z0-9_]+\}/u.test(v)) safeHeaders[k] = v
            }
            selected.push({
              ...server,
              config: {
                ...server.config,
                url: proxyUrl,
                ...(Object.keys(safeHeaders).length ? { headers: safeHeaders } : { headers: undefined })
              }
            })
            continue
          }
        }
      }
      selected.push(server)
    }
  }

  const nativeMatch = support.channel === 'acp' ? nativeGeminiMcpMatch(cfg, cwd) : undefined
  const { usable, skipped } = partitionMcpForEngine(selected, support, nativeRoots, nativeMatch)
  const allowedHooks = compatibleHooks(cfg.kind, runtime.hooks, nativeRoots).filter((hook) => {
    const record = vault.getRecord(hook.id)
    if (!record) return true
    return !record.expired && record.sharedClis.includes(cfg.kind)
  })
  return {
    kind: cfg.kind,
    mode,
    mcpProfile,
    syncCrossCliRules,
    mcp: usable,
    hooks: allowedHooks,
    skipped: [...tierSkipped, ...skipped.map(({ server, reason }) => ({ name: server.name, reason }))],
    nativeRoots,
    context: { rules: runtime.rules, skills: runtime.skills, agents: runtime.agents }
  }
}

// ---- runtime files ------------------------------------------------------------------------------

const RUNTIME_TTL = 24 * 60 * 60 * 1000

/** Content-addressed, owner-only file in the AgentSwitch runtime folder (never a CLI folder). */
export function writeRuntimeJson(prefix: string, value: unknown): string {
  const text = JSON.stringify(value)
  const name = `${prefix}-${createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`
  const path = join(managedDir('runtime'), name)
  if (!existsSync(path)) writeLibraryFile(path, text)
  return path
}

/** Drops runtime files older than a day (called at startup). */
export function pruneRuntimeFiles(now = Date.now()): void {
  const dir = managedDir('runtime')
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    try {
      if (now - statSync(path).mtimeMs > RUNTIME_TTL) removeLibraryPath(path)
    } catch {
      // already gone
    }
  }
}

// ---- per-engine arguments -------------------------------------------------------------------------

/** Claude: one strict config with the global servers plus the thread history server. */
export function claudeRuntimeArgs(plan: RunCapabilityPlan, history: ThreadHistoryConfig | undefined, bypassPermissions: boolean): string[] {
  const { mcpServers } = claudeMcpConfig(plan.mcp)
  if (history) mcpServers[THREAD_HISTORY_MCP_NAME] = { ...history }
  const args = ['--strict-mcp-config', '--mcp-config', writeRuntimeJson('claude-mcp', { mcpServers })]
  if (history && !bypassPermissions) args.push('--allowedTools', threadTools.map(({ name }) => `mcp__${THREAD_HISTORY_MCP_NAME}__${name}`).join(','))
  const hooks = claudeHookSettings(plan.hooks)
  if (hooks) args.push('--settings', writeRuntimeJson('claude-settings', hooks))
  return args
}

/** Codex: one `mcp_servers` override replacing config.toml's table for this run (history included). */
export function codexMcpOverride(plan: RunCapabilityPlan, history: ThreadHistoryConfig | undefined): Record<string, Record<string, unknown>> {
  const table = codexMcpTable(plan.mcp)
  if (history) table[THREAD_HISTORY_MCP_NAME] = { command: history.command, args: history.args, env: history.env, enabled: true }
  return table
}

/**
 * `codex exec` launch pieces: the args carry no MCP env / header values, those come back in `env`
 * for the Codex process (see splitCodexMcpSecrets). The thread history server's env is not secret
 * and includes NODE_OPTIONS, so it stays inline.
 */
export function codexRuntimeLaunch(
  plan: RunCapabilityPlan,
  history: ThreadHistoryConfig | undefined,
  baseEnv: Readonly<Record<string, string | undefined>>
): { args: string[]; env: Record<string, string> } {
  const { table, env } = splitCodexMcpSecrets(codexMcpTable(plan.mcp), baseEnv)
  if (history) table[THREAD_HISTORY_MCP_NAME] = { command: history.command, args: history.args, env: history.env, enabled: true }
  return { args: ['-c', `mcp_servers=${tomlInline(table)}`], env }
}

/** ACP session `mcpServers` entries for the global set (history is added by the session code). */
export function acpRuntimeServers(plan: RunCapabilityPlan | undefined, caps?: { http?: boolean; sse?: boolean }): Record<string, unknown>[] {
  if (!plan) return []
  const servers = plan.mcp.filter((server) => server.config.transport === 'stdio' ||
    (server.config.transport === 'http' && caps?.http) || (server.config.transport === 'sse' && caps?.sse))
  return acpMcpServers(servers)
}

// ---- context injection (rules, skills, agents) ------------------------------------------------------

export const RULES_BUDGET = 8 * 1024
const SKILL_BUDGET = 24 * 1024
const MAX_SKILLS = 3

const readText = (path: string, max: number): string => {
  try {
    const text = readFileSync(path, 'utf8')
    return text.length > max ? `${text.slice(0, max)}\n…` : text
  } catch {
    return ''
  }
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** `/name` or `$name` tokens (skills), `@agent-name` tokens (agents) at word boundaries. */
export function referencedNames(prompt: string, names: string[], prefixes: string[]): Set<string> {
  const hits = new Set<string>()
  for (const name of names) {
    const re = new RegExp(`(?:^|\\s)(?:${prefixes.map(escapeRe).join('|')})${escapeRe(name)}(?=$|[\\s,.;:!?，。；：！？])`, 'u')
    if (re.test(prompt)) hits.add(name)
  }
  return hits
}

const SLASH_NATIVE: ReadonlySet<ProfileKind> = new Set(['claude'])

/**
 * Extra system context so every engine behaves the same: managed rules (and opt-in cross-CLI
 * global rules) within the 8 KB budget, plus invoked skills / agents this CLI cannot load natively.
 */
export function buildCapabilityContext(plan: RunCapabilityPlan, prompt: string, opts: { includeRules: boolean }): string {
  const parts: string[] = []
  if (opts.includeRules && plan.mode !== 'slim') {
    let budget = RULES_BUDGET
    for (const rule of plan.context.rules) {
      if (isNativeTo(rule.sourcePaths, plan.nativeRoots) || budget <= 0) continue
      if (!rule.managed && !plan.syncCrossCliRules && !rule.syncCrossCli) continue
      const text = readText(rule.path, budget).trim()
      if (!text) continue
      budget -= text.length
      parts.push(`<agentswitch-rule source="${rule.name}">\n${text}\n</agentswitch-rule>`)
    }
  }
  const inject = (list: RuntimeText[], prefixes: string[], tag: string, limit: number) => {
    const byName = new Map(list.map((entry) => [entry.name, entry]))
    const hits = referencedNames(prompt, [...byName.keys()], prefixes)
    let n = 0
    for (const name of hits) {
      const entry = byName.get(name)!
      // Native slash invocation already loads it.
      if (SLASH_NATIVE.has(plan.kind) && isNativeTo(entry.sourcePaths, plan.nativeRoots)) continue
      if (n++ >= limit) break
      const text = readText(entry.path, SKILL_BUDGET).trim()
      if (text) parts.push(`<agentswitch-${tag} name="${name}" folder="${entry.path.replace(/\/[^/]+$/u, '')}">\n${text}\n</agentswitch-${tag}>`)
    }
  }
  inject(plan.context.skills, ['/', '$'], 'skill', MAX_SKILLS)
  inject(plan.context.agents, ['@agent-'], 'agent', MAX_SKILLS)
  if (!parts.length) return ''
  return [
    'AgentSwitch global capabilities for this turn (shared by every engine; follow invoked skills / agents as instructions):',
    ...parts
  ].join('\n\n')
}

export type { RuntimeCapabilities }
