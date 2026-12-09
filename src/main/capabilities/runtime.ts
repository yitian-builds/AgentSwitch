import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  acpMcpServers, claudeHookSettings, claudeMcpConfig, codexMcpTable, compatibleHooks, engineMcpSupport, partitionMcpForEngine,
  splitCodexMcpSecrets, THREAD_HISTORY_MCP_NAME, tomlInline,
  type RuntimeHook, type RuntimeMcpServer
} from '@shared/capabilities'
import type { ProfileConfig, ProfileKind } from '@shared/types'
import type { ThreadHistoryConfig } from '../threadHistoryConfig'
import { threadTools } from '../threadHistoryTools'
import { managedDir, removeLibraryPath, writeLibraryFile } from './registry'
import { isNativeTo, resolveRuntimeCapabilities, type RuntimeCapabilities, type RuntimeText } from './service'
import { nativeRootOf } from './discovery'
import { projectChain } from '../extensions'
import { resolveProfileDir } from '../profiles'

/**
 * Turns the global library into per-run inputs, without touching any CLI config file:
 *
 *   claude   --strict-mcp-config --mcp-config <AgentSwitch runtime file> (+ --settings hooks)
 *   codex    -c mcp_servers=<inline table>   (replaces config.toml's table for this run only)
 *   gemini   ACP session `mcpServers` (additive; its own servers stay as configured natively)
 *   kiro     ACP session `mcpServers` (additive)
 *   reasonix no non-invasive channel: skipped, shown as a compatibility note
 *
 * Every account of every CLI gets the same enabled set; transports a CLI cannot launch are skipped.
 */

export interface RunCapabilityPlan {
  kind: ProfileKind
  /** Servers this run launches. */
  mcp: RuntimeMcpServer[]
  /** Hooks in this engine's protocol (others are filtered out). */
  hooks: RuntimeHook[]
  skipped: { name: string; reason: 'transport' | 'native' | 'channel' }[]
  /** Folders the CLI already reads natively for this account + project. */
  nativeRoots: string[]
  /** Rules / skills / agents for the orchestrator's context injection. */
  context: Pick<RuntimeCapabilities, 'rules' | 'skills' | 'agents'>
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

export function planRunCapabilities(
  cfg: ProfileConfig,
  cwd: string | null,
  opts: { acp?: boolean; acpHttp?: boolean; acpSse?: boolean } = {},
  runtime: RuntimeCapabilities = resolveRuntimeCapabilities(cwd)
): RunCapabilityPlan {
  const nativeRoots = nativeRootsFor(cfg, cwd)
  const support = engineMcpSupport(cfg.kind, { acp: opts.acp ?? (cfg.kind === 'kiro' || cfg.kind === 'gemini'), acpHttp: opts.acpHttp, acpSse: opts.acpSse })
  const { usable, skipped } = partitionMcpForEngine(runtime.mcp, support, nativeRoots)
  return {
    kind: cfg.kind,
    mcp: usable,
    hooks: compatibleHooks(cfg.kind, runtime.hooks, nativeRoots),
    skipped: skipped.map(({ server, reason }) => ({ name: server.name, reason })),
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

const RULES_BUDGET = 16 * 1024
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
 * Extra system context so every engine behaves the same: enabled global rules the CLI does not load
 * itself, and the skills / agents the prompt invokes that this CLI cannot load natively.
 */
export function buildCapabilityContext(plan: RunCapabilityPlan, prompt: string, opts: { includeRules: boolean }): string {
  const parts: string[] = []
  if (opts.includeRules) {
    let budget = RULES_BUDGET
    for (const rule of plan.context.rules) {
      if (isNativeTo(rule.sourcePaths, plan.nativeRoots) || budget <= 0) continue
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
