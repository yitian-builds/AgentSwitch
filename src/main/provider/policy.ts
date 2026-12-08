import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import type { AutoApprove } from '@shared/types'
import { isThreadHistoryToolName } from '../threadHistoryTools'

/**
 * Auto-approve policy for permission requests that reach AgentSwitch (ACP today).
 * Each engine keeps its own rules: agy decides allow / ask / deny, Kiro allow or ask.
 */

/** An ACP tool call or permission request; fields vary by engine. */
type AcpFields = Record<string, any>

const EDIT_PERMISSIONS = new Set(['edit', 'delete', 'move', 'read', 'search', 'fetch', 'think'])
/** Kinds that change files: under `edits` they must stay inside the project, like agy's own accept-edits. */
const WRITE_KINDS = new Set(['edit', 'delete', 'move'])
const PATH_KEY = /path|file|target|dest|source/i

/** realpath of the nearest existing ancestor, so /var vs /private/var and new files compare correctly. */
function realish(p: string): string {
  let cur = p
  const rest: string[] = []
  for (;;) {
    try {
      return [realpathSync(cur), ...rest].join(sep)
    } catch {
      const up = dirname(cur)
      if (up === cur) return p
      rest.unshift(cur.slice(up.length + (up.endsWith(sep) ? 0 : 1)))
      cur = up
    }
  }
}

/** Every file a tool call names (ACP locations + path-like raw input values). */
export function toolPaths(tool: AcpFields | undefined): string[] {
  const out: string[] = []
  for (const loc of Array.isArray(tool?.locations) ? tool.locations : []) if (typeof loc?.path === 'string' && loc.path) out.push(loc.path)
  const input = tool?.rawInput ?? tool?.args
  if (input && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) if (PATH_KEY.test(k) && typeof v === 'string' && v) out.push(v)
  }
  return out
}

export function insideProject(paths: string[], cwd: string): boolean {
  if (!paths.length) return false
  const root = realish(resolve(cwd))
  return paths.every((p) => {
    const abs = realish(isAbsolute(p) ? resolve(p) : resolve(cwd, p))
    return abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep)
  })
}

export function isQuestion(tool: AcpFields | undefined): boolean {
  return typeof tool?.toolCallId === 'string' && tool.toolCallId.startsWith('interaction_')
}

export function historyToolName(tool: AcpFields | undefined): string | undefined {
  const input = tool?.rawInput ?? tool?.args
  if (tool?.kind === 'execute' || WRITE_KINDS.has(tool?.kind) || typeof input?.CommandLine === 'string') return undefined
  if (input?.ServerName !== undefined) {
    return input.ServerName === 'agentswitch' && isThreadHistoryToolName(input.ToolName) ? input.ToolName : undefined
  }
  // agy can send only a human-readable, namespaced title for MCP calls.
  const titleName = typeof tool?.title === 'string' ? /^Run (mcp_[\w-]+)\??$/.exec(tool.title)?.[1] : undefined
  if (titleName && !isThreadHistoryToolName(titleName)) return undefined
  const name = tool?.name ?? titleName ?? tool?.title
  return isThreadHistoryToolName(name) ? name : undefined
}

function isReadOnlyBlockedTool(tool: AcpFields | undefined): boolean {
  const input = tool?.rawInput ?? tool?.args
  if (WRITE_KINDS.has(tool?.kind) || tool?.kind === 'execute' || typeof input?.CommandLine === 'string') return true
  const name = String(tool?.name ?? tool?.title ?? '')
  return !historyToolName(tool) && /write|edit|replace|create|patch|delete|remove|move|rename|bash|shell|exec|command|terminal/i.test(name)
}

export function autoDecision(request: AcpFields, level: AutoApprove, cwd: string, mountedHistoryMcp = false, readOnly = false): 'allow' | 'ask' | 'deny' {
  const tool = request.toolCall
  if (isQuestion(tool)) return 'ask'
  if (mountedHistoryMcp && historyToolName(tool)) return 'allow'
  if (readOnly) {
    if (isReadOnlyBlockedTool(tool)) return 'deny'
    if (['read', 'search', 'fetch', 'think'].includes(tool?.kind)) return 'allow'
    return 'deny'
  }
  if (level === 'full') return 'allow'
  if (level === 'edits' && EDIT_PERMISSIONS.has(tool?.kind)) {
    if (!WRITE_KINDS.has(tool.kind) || insideProject(toolPaths(tool), cwd)) return 'allow'
  }
  return 'ask'
}

/** Kiro: true auto-approves the request; false asks the user. */
export function kiroAutoApprove(request: AcpFields, level: AutoApprove, cwd: string, readOnly = false): boolean {
  const tool = request.toolCall
  if (readOnly) {
    if (tool?.kind !== 'read' && tool?.kind !== 'search') return false
    const consent = request._meta?.kiro?.consent
    const paths = toolPaths(tool)
    if (typeof consent?.resource === 'string' && consent.resource) paths.push(consent.resource)
    return !paths.length || insideProject(paths, cwd)
  }
  if (level === 'full') return true
  if (level !== 'edits' || !['read', 'edit'].includes(tool?.kind)) return false
  const consent = request._meta?.kiro?.consent
  const paths = toolPaths(tool)
  if (typeof consent?.resource === 'string' && consent.resource) paths.push(consent.resource)
  return insideProject(paths, cwd)
}
