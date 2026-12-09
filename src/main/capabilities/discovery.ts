import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import {
  capabilityId, normalizeCapabilityName, normalizeMcpConfig, shortHash,
  type CapabilityItem, type CapabilityKind, type CapabilitySource, type McpConfig
} from '@shared/capabilities'
import type { ExtPackMeta, HookItem, McpServer, ProfileKind, RuleFile } from '@shared/types'
import { allowCapabilityFile, handlerSummary, scanCliHome, tilde, type CliScan } from '../extensions'
import { claudeDirs, listConfigs, resolveProfileDir } from '../profiles'
import { realHome } from '../shellEnv'

/**
 * LocalDiscoveryProvider: read-only discovery of every local CLI folder on this Mac
 * (`~/.claude*`, `~/.codex*`, `~/.gemini`, `~/.reasonix`, `~/.kiro`, `~/.agents`, plus the
 * folders of accounts added in AgentSwitch). Only `readFileSync` / `readdirSync` / `statSync`
 * are used here: discovery never creates, edits or removes anything in those folders.
 */

export interface CliHome {
  kind: ProfileKind
  /** Folder handed to the scanner (gemini: the HOME that holds `.gemini`). */
  dir: string
  /** Folder whose files the CLI loads natively for accounts using this home. */
  nativeRoot: string
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const homeDirs = (pattern: RegExp): string[] => {
  try {
    return readdirSync(realHome).filter((name) => pattern.test(name)).map((name) => join(realHome, name)).filter(isDir)
  } catch {
    return []
  }
}

export const nativeRootOf = (kind: ProfileKind, dir: string): string => (kind === 'gemini' ? join(dir, '.gemini') : dir)

/** Every local CLI home: the default folders plus every AgentSwitch account folder, deduped by real path. */
export function localCliHomes(): CliHome[] {
  const candidates: { kind: ProfileKind; dir: string }[] = [
    ...claudeDirs().map((name) => ({ kind: 'claude' as const, dir: join(realHome, name) })),
    ...homeDirs(/^\.codex([0-9]+|[-_][\w-]+)?$/u).map((dir) => ({ kind: 'codex' as const, dir })),
    ...(isDir(join(realHome, '.gemini')) ? [{ kind: 'gemini' as const, dir: realHome }] : []),
    ...(isDir(join(realHome, '.reasonix')) ? [{ kind: 'reasonix' as const, dir: join(realHome, '.reasonix') }] : []),
    ...(isDir(join(realHome, '.kiro')) ? [{ kind: 'kiro' as const, dir: join(realHome, '.kiro') }] : [])
  ]
  try {
    for (const cfg of listConfigs()) candidates.push({ kind: cfg.kind, dir: resolveProfileDir(cfg) })
  } catch {
    // Profiles not initialised (tests / early startup): the default folders are enough.
  }
  const seen = new Set<string>()
  const homes: CliHome[] = []
  for (const { kind, dir } of candidates) {
    const key = `${kind}|${real(dir)}`
    if (seen.has(key) || !isDir(kind === 'gemini' ? join(dir, '.gemini') : dir)) continue
    seen.add(key)
    homes.push({ kind, dir, nativeRoot: nativeRootOf(kind, dir) })
  }
  return homes
}

// ---- raw configs (for runtime injection; values never leave the main process) ----------------

const readJson = (path: string): any => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Re-reads one server's full config (env included) from the file it was discovered in. */
export function resolveRawMcp(configPath: string, name: string, cwd: string | null = null): McpConfig | null {
  let entry: unknown
  if (configPath.endsWith('.toml')) {
    let parsed: Record<string, any> | null = null
    try {
      parsed = parseToml(readFileSync(configPath, 'utf8')) as Record<string, any>
    } catch {
      return null
    }
    entry = parsed?.mcp_servers?.[name] ?? (Array.isArray(parsed?.plugins) ? parsed.plugins.find((p: any) => p?.name === name) : undefined)
  } else {
    const json = readJson(configPath)
    if (!json || typeof json !== 'object') return null
    const projects = json.projects && typeof json.projects === 'object' ? json.projects : {}
    entry = (cwd ? projects[cwd]?.mcpServers?.[name] : undefined) ?? json.mcpServers?.[name] ?? json.mcp_servers?.[name] ??
      Object.values<any>(projects).find((p) => p?.mcpServers?.[name])?.mcpServers?.[name] ??
      (json[name] && typeof json[name] === 'object' && (json[name].command || json[name].url) ? json[name] : undefined)
  }
  const config = normalizeMcpConfig(entry)
  if (!config) return null
  // Plugin servers refer to their own folder.
  const pluginRoot = dirname(configPath).replace(/\/\.claude-plugin$/u, '')
  const expand = (value: string) => value.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot)
  return {
    ...config,
    ...(config.command ? { command: expand(config.command) } : {}),
    ...(config.args ? { args: config.args.map(expand) } : {}),
    ...(config.env ? { env: Object.fromEntries(Object.entries(config.env).map(([k, v]) => [k, expand(v)])) } : {})
  }
}

/** Raw Claude-format handlers of one discovered hook (matched by event, matcher and summary). */
export function resolveRawHookHandlers(file: string, event: string, matcher: string | undefined, summary: string): Record<string, unknown>[] {
  const json = readJson(file)
  const map = json && typeof json === 'object' ? (json.hooks && typeof json.hooks === 'object' ? json.hooks : json) : null
  const groups = map?.[event]
  if (!Array.isArray(groups)) return []
  const out: Record<string, unknown>[] = []
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const groupMatcher = typeof group.matcher === 'string' && group.matcher !== '*' ? group.matcher : undefined
    if (groupMatcher !== matcher) continue
    const handlers = Array.isArray(group.hooks) ? group.hooks : [group]
    for (const handler of handlers) {
      if (handler && typeof handler === 'object' && handlerSummary(handler).summary === summary) out.push(handler)
    }
  }
  return out
}

// ---- scan → capability entries ---------------------------------------------------------------

/** One sighting of a capability in one CLI folder (merged into global items by the service). */
export interface Sighting {
  kind: CapabilityKind
  id: string
  name: string
  description: string
  nativeDescriptions?: Partial<Record<string, string>>
  pack?: string
  category?: string
  tags?: string[]
  path?: string
  source: CapabilitySource
  project: boolean
  defaultEnabled: boolean
  mcp?: McpServer
  hook?: HookItem
  agent?: { model: string | null; tools: string | null }
  rule?: { bytes: number; scope: RuleFile['scope'] }
}

const expandTilde = (path: string): string => (path === '~' ? realHome : path.startsWith('~/') ? join(realHome, path.slice(2)) : path)

function packOf(item: ExtPackMeta & { plugin?: string }): string | undefined {
  if (item.packKind === 'project' || item.packKind === 'builtin') return undefined
  if (item.plugin) return item.plugin
  if (item.packId === 'global:personal') return undefined
  return item.packName || undefined
}

function sourceOf(cli: CapabilitySource['cli'], path: string, scope: CapabilitySource['scope'], plugin?: string): CapabilitySource {
  // ~/.agents is shared by several CLIs: label it as its own family.
  const agents = path.startsWith(join(realHome, '.agents') + '/')
  return { cli: agents ? 'agents' : cli, path, display: tilde(path), scope, ...(plugin ? { plugin } : {}) }
}

const scopeOf = (source: string): CapabilitySource['scope'] => (source === 'project' ? 'project' : source === 'plugin' ? 'plugin' : 'global')

function ruleHash(path: string): string {
  try {
    const text = readFileSync(path, 'utf8').slice(0, 512 * 1024)
    return shortHash(text.replace(/\r\n/gu, '\n').trim())
  } catch {
    return shortHash(path)
  }
}

export function sightingsOf(kind: ProfileKind, scan: CliScan): Sighting[] {
  const out: Sighting[] = []
  for (const skill of scan.skills) {
    // CLI built-ins (/clear, Codex .system skills) only exist inside their own CLI.
    if (skill.source === 'builtin' || !skill.path) continue
    allowCapabilityFile(skill.path)
    out.push({
      kind: 'skill', id: capabilityId('skill', skill.name), name: skill.name, description: skill.description,
      nativeDescriptions: skill.nativeDescriptions, pack: packOf(skill), category: skill.category, tags: skill.tags,
      path: skill.path, source: sourceOf(kind, skill.path, scopeOf(skill.source), skill.plugin),
      project: skill.source === 'project', defaultEnabled: true
    })
  }
  for (const agent of scan.agents) {
    if (agent.source === 'builtin') continue
    allowCapabilityFile(agent.path)
    out.push({
      kind: 'agent', id: capabilityId('agent', agent.name), name: agent.name, description: agent.description,
      nativeDescriptions: agent.nativeDescriptions, pack: packOf(agent), category: agent.category, tags: agent.tags,
      path: agent.path, source: sourceOf(kind, agent.path, scopeOf(agent.source), agent.plugin),
      project: agent.source === 'project', defaultEnabled: true, agent: { model: agent.model, tools: agent.tools }
    })
  }
  for (const server of scan.mcp) {
    if (server.managed) continue
    const path = server.configPath ?? nativeRootOf(kind, scan.configDir)
    out.push({
      kind: 'mcp', id: capabilityId('mcp', server.name), name: server.name, description: '',
      pack: server.plugin, path: server.configPath, source: sourceOf(kind, path, scopeOf(server.source), server.plugin),
      project: server.source === 'project', defaultEnabled: server.state === 'on', mcp: server
    })
  }
  for (const rule of scan.rules) {
    if (rule.scope === 'managed' || rule.importedBy) continue
    out.push({
      kind: 'rule', id: `rule:${ruleHash(rule.path)}`, name: basename(rule.path), description: rule.display,
      path: rule.path, source: sourceOf(kind, rule.path, rule.scope === 'project' ? 'project' : rule.scope === 'plugin' ? 'plugin' : 'global', rule.plugin),
      project: rule.scope === 'project', defaultEnabled: true, rule: { bytes: rule.bytes, scope: rule.scope }
    })
  }
  for (const hook of scan.hooks) {
    const file = expandTilde(hook.file)
    const key = shortHash(`${hook.matcher ?? ''}|${hook.type}|${hook.summary}|${hook.name ?? ''}`)
    out.push({
      kind: 'hook', id: `hook:${kind}:${normalizeCapabilityName(hook.event)}:${key}`, name: hook.event,
      description: hook.summary, pack: hook.plugin, path: file,
      source: sourceOf(kind, file, scopeOf(hook.source), hook.plugin),
      project: hook.source === 'project', defaultEnabled: !hook.off, hook
    })
  }
  return out
}

/** Scans every local CLI home (and the open project) without writing anything. */
export function discoverLocal(cwd: string | null): { sightings: Sighting[]; errors: number; homes: CliHome[] } {
  const homes = localCliHomes()
  const sightings: Sighting[] = []
  let errors = 0
  for (const home of homes) {
    const { scan, errors: n } = scanCliHome(home.kind, home.dir, cwd)
    errors += n
    sightings.push(...sightingsOf(home.kind, scan))
  }
  return { sightings, errors, homes }
}

export type { CapabilityItem }
