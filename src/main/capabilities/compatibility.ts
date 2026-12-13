import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join } from 'node:path'
import {
  CAPABILITY_CLI_ORDER,
  normalizeCapabilityName,
  type CapabilityAuthFieldSpec,
  type CapabilityAuthMethod,
  type CapabilityAuthSummary,
  type CapabilityCliMatrixEntry,
  type CapabilityCredentialStatus,
  type CapabilityItem,
  type CliCapabilitySupportLevel,
  type CliShareState,
  type McpConfig
} from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { capabilityAuthVault, type CapabilityAuthVault } from './authVault'

/**
 * Compatibility matrix & unified auth detection across all 4 capability categories:
 *   1. MCP (stdio / http / sse, OAuth 2.1, API Key/Env/Header, macOS system permissions)
 *   2. Hooks (CLI-specific protocol boundaries + executable script SHA-256 trust)
 *   3. Skills (cross-CLI prompt injection + optional script-trust when folder contains scripts)
 *   4. Agents & Rules (cross-CLI injection or native loading)
 */

const KNOWN_OAUTH_MCPS = new Set([
  'stripe',
  'figma',
  'cloudflare-api',
  'linear',
  'notion',
  'sentry',
  'supabase',
  'slack',
  'atlassian',
  'vercel',
  'asana',
  'intercom',
  'paypal',
  'square',
  'webflow'
])

const SYSTEM_PERMISSION_MCPS: Record<string, 'automation' | 'accessibility' | 'xcode'> = {
  xcode: 'xcode',
  xcodebuildmcp: 'xcode',
  blender: 'automation'
}

const SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts'])
const PLACEHOLDER_RE = /\$\{([A-Z0-9_]+)\}/gu

function isLocalhostUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')
  } catch {
    return false
  }
}

function extractPlaceholderKeys(map: Record<string, string> | undefined): string[] {
  if (!map) return []
  const keys = new Set<string>()
  for (const val of Object.values(map)) {
    for (const match of val.matchAll(PLACEHOLDER_RE)) {
      if (match[1]) keys.add(match[1])
    }
  }
  return [...keys]
}

function hasUnresolvedPlaceholder(val: string | undefined): boolean {
  if (!val) return false
  return /\$\{[A-Z0-9_]+\}/u.test(val)
}

function isSecretKeyName(key: string): boolean {
  return /(token|secret|key|auth|password|passwd|credential|cookie)/iu.test(key)
}

/** Computes a deterministic SHA-256 over a list of script files or inline hook command text. */
export function computeScriptFingerprint(paths: string[], fallbackText = ''): { sha256: string; preview: string } {
  const hash = createHash('sha256')
  let preview = ''
  const existing = paths.filter((p) => existsSync(p))
  if (existing.length > 0) {
    for (const filePath of [...existing].sort()) {
      try {
        const content = readFileSync(filePath, 'utf8')
        hash.update(filePath)
        hash.update('\0')
        hash.update(content)
        hash.update('\0')
        if (!preview) preview = content.slice(0, 1200)
      } catch {
        hash.update(filePath)
      }
    }
  } else {
    hash.update(fallbackText)
    preview = fallbackText.slice(0, 1200)
  }
  return { sha256: hash.digest('hex'), preview }
}

const ALWAYS_SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.py'])
const JS_TS_SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts'])
const IGNORED_SCRIPT_FILE_RE = /(?:^|\.)(?:test|spec|example|sample|template|mock|fixture)\./iu

/** Checks whether a JS/TS file in a skill's `scripts/` directory is actually an executable script. */
function isRunnableJsTsScript(filePath: string, fileName: string, skillDocText: string): boolean {
  if (fileName.endsWith('.d.ts') || IGNORED_SCRIPT_FILE_RE.test(fileName)) return false
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if ((st.mode & 0o111) !== 0) return true
    const head = readFileSync(filePath, 'utf8').slice(0, 128)
    if (head.startsWith('#!')) return true
    if (skillDocText && skillDocText.includes(fileName)) return true
  } catch {
    return false
  }
  return false
}

/** Finds executable scripts bundled inside a skill's `scripts/` directory (if any). */
function findSkillScripts(sourcePath: string | undefined): string[] {
  if (!sourcePath) return []
  const scriptsDir = join(dirname(sourcePath), 'scripts')
  try {
    if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) return []
    let skillDocText = ''
    try {
      if (existsSync(sourcePath) && statSync(sourcePath).isFile()) {
        skillDocText = readFileSync(sourcePath, 'utf8')
      }
    } catch {
      skillDocText = ''
    }
    return readdirSync(scriptsDir)
      .filter((name) => {
        if (name.startsWith('.') || IGNORED_SCRIPT_FILE_RE.test(name)) return false
        const ext = extname(name).toLowerCase()
        if (ALWAYS_SCRIPT_EXTENSIONS.has(ext)) return true
        if (JS_TS_SCRIPT_EXTENSIONS.has(ext)) return isRunnableJsTsScript(join(scriptsDir, name), name, skillDocText)
        return false
      })
      .map((name) => join(scriptsDir, name))
      .filter((p) => {
        try { return statSync(p).isFile() } catch { return false }
      })
      .sort()
      .slice(0, 16)
  } catch {
    return []
  }
}

/** Extracts absolute script path(s) referenced by a hook command summary if present. */
function extractHookScriptPaths(summary: string, sourcePath: string | undefined): string[] {
  const paths: string[] = []
  const tokens = summary.split(/\s+/u).filter(Boolean)
  const baseDir = sourcePath ? dirname(sourcePath) : null
  for (const raw of tokens) {
    const cleaned = raw.replace(/^['"]|['"]$/gu, '')
    if (!SCRIPT_EXTENSIONS.has(extname(cleaned).toLowerCase())) continue
    const candidate = isAbsolute(cleaned) ? cleaned : baseDir ? join(baseDir, cleaned) : null
    if (candidate && existsSync(candidate)) paths.push(candidate)
  }
  return [...new Set(paths)]
}

export interface ComputeAuthSummaryInput {
  item: Pick<CapabilityItem, 'id' | 'kind' | 'name' | 'origin' | 'sourcePath' | 'sources' | 'mcp' | 'hook' | 'tags' | 'syncCrossCli'>
  rawMcp?: McpConfig | null
  vault?: CapabilityAuthVault
}

function baseCliSupport(
  item: ComputeAuthSummaryInput['item'],
  method: CapabilityAuthMethod
): Array<{ kind: ProfileKind; support: CliCapabilitySupportLevel; unsupportedReason?: string }> {
  const sourceClis = new Set(item.sources.map((s) => s.cli))
  const needsProxy = item.kind === 'mcp' && item.mcp?.transport !== 'stdio' && (method === 'oauth' || method === 'api-key')

  if (item.kind === 'mcp') {
    const transport = item.mcp?.transport ?? 'stdio'
    return CAPABILITY_CLI_ORDER.map((kind) => {
      if (kind === 'reasonix') {
        return { kind, support: 'unsupported', unsupportedReason: 'Reasonix CLI 暂不支持运行时 MCP 注入' }
      }
      if (kind === 'codex' && transport === 'sse') {
        return { kind, support: 'unsupported', unsupportedReason: 'Codex CLI 暂不支持 SSE 传输协议的 MCP' }
      }
      if (needsProxy) {
        return { kind, support: 'proxied' }
      }
      return { kind, support: 'native' }
    })
  }

  if (item.kind === 'hook') {
    const protocol = item.hook?.protocol ?? 'claude'
    return CAPABILITY_CLI_ORDER.map((kind) => {
      if (kind === protocol) {
        return { kind, support: 'native' }
      }
      const label = protocol === 'claude' ? 'Claude' : protocol
      return {
        kind,
        support: 'unsupported',
        unsupportedReason: `${label} 私有钩子格式，当前 CLI 暂不支持`
      }
    })
  }

  if (item.kind === 'skill' || item.kind === 'agent') {
    const lowerTags = new Set((item.tags ?? []).map((t) => t.toLowerCase()))
    const restricted = CAPABILITY_CLI_ORDER.filter((cli) => lowerTags.has(`${cli}-only`))
    return CAPABILITY_CLI_ORDER.map((kind) => {
      if (restricted.length > 0 && !restricted.includes(kind)) {
        return { kind, support: 'unsupported', unsupportedReason: `仅限 ${restricted.join(' / ')} 专用` }
      }
      return {
        kind,
        support: sourceClis.has(kind) ? 'native' : 'injected'
      }
    })
  }

  // Rules
  return CAPABILITY_CLI_ORDER.map((kind) => ({
    kind,
    support: sourceClis.has(kind) ? 'native' : 'injected'
  }))
}

export function computeCapabilityAuthSummary(input: ComputeAuthSummaryInput): CapabilityAuthSummary {
  const { item, rawMcp } = input
  const vault = input.vault ?? capabilityAuthVault
  const record = vault.getRecord(item.id)
  const normName = normalizeCapabilityName(item.name)

  let method: CapabilityAuthMethod = 'none'
  let fields: CapabilityAuthFieldSpec[] | undefined
  let scriptPaths: string[] | undefined
  let scriptSha256: string | undefined
  let scriptPreview: string | undefined
  let systemPermissionTarget: 'automation' | 'accessibility' | 'xcode' | undefined
  let supportsManualTokenFallback = false

  if (item.kind === 'mcp') {
    const transport = rawMcp?.transport ?? item.mcp?.transport ?? 'stdio'
    const url = rawMcp?.url ?? item.mcp?.url
    const envKeys = rawMcp?.env ? Object.keys(rawMcp.env) : (item.mcp?.envKeys ?? [])
    const headerKeys = rawMcp?.headers ? Object.keys(rawMcp.headers) : (item.mcp?.headerKeys ?? [])
    const envPlaceholders = extractPlaceholderKeys(rawMcp?.env)
    const headerPlaceholders = extractPlaceholderKeys(rawMcp?.headers)

    const missingEnvOrHeader =
      envPlaceholders.length > 0 ||
      headerPlaceholders.length > 0 ||
      envKeys.some((k) => !rawMcp?.env?.[k]?.trim() || hasUnresolvedPlaceholder(rawMcp?.env?.[k])) ||
      headerKeys.some((k) => !rawMcp?.headers?.[k]?.trim() || hasUnresolvedPlaceholder(rawMcp?.headers?.[k]))

    const sysPerm = SYSTEM_PERMISSION_MCPS[normName]
    const isRemoteHttp = transport !== 'stdio' && Boolean(url) && !isLocalhostUrl(url)
    const hasPreconfiguredStaticHeader = headerKeys.length > 0 && !missingEnvOrHeader

    if (sysPerm) {
      method = 'system-permission'
      systemPermissionTarget = sysPerm
    } else if (missingEnvOrHeader || (record?.method === 'api-key' && !record.oauth)) {
      method = 'api-key'
      const specList: CapabilityAuthFieldSpec[] = []
      const seenKeys = new Set<string>()
      for (const k of [...headerKeys, ...headerPlaceholders]) {
        const key = headerKeys.includes(k) ? k : 'Authorization'
        if (seenKeys.has(`header:${key}`)) continue
        seenKeys.add(`header:${key}`)
        const rawVal = rawMcp?.headers?.[key]
        const configuredInRaw = Boolean(rawVal && rawVal.trim() && !hasUnresolvedPlaceholder(rawVal))
        const configuredInVault = vault.hasSecretKey(item.id, 'header', key)
        specList.push({
          key,
          label: key === 'Authorization' ? 'Authorization Header / Bearer Token' : key,
          target: 'header',
          secret: isSecretKeyName(key),
          required: true,
          placeholder: key === 'Authorization' ? 'Bearer ...' : `Enter ${key}`,
          hasValue: configuredInVault || configuredInRaw
        })
      }
      for (const k of [...envKeys, ...envPlaceholders]) {
        if (seenKeys.has(`env:${k}`)) continue
        seenKeys.add(`env:${k}`)
        const rawVal = rawMcp?.env?.[k]
        const configuredInRaw = Boolean(rawVal && rawVal.trim() && !hasUnresolvedPlaceholder(rawVal))
        const configuredInVault = vault.hasSecretKey(item.id, 'env', k)
        specList.push({
          key: k,
          label: k,
          target: 'env',
          secret: isSecretKeyName(k),
          required: true,
          placeholder: `Enter ${k}`,
          hasValue: configuredInVault || configuredInRaw
        })
      }
      fields = specList
    } else if (isRemoteHttp && (!hasPreconfiguredStaticHeader || KNOWN_OAUTH_MCPS.has(normName))) {
      method = 'oauth'
      supportsManualTokenFallback = true
      fields = [
        {
          key: 'Authorization',
          label: 'Authorization Header (Manual Fallback)',
          target: 'header',
          secret: true,
          required: true,
          placeholder: 'Bearer ...',
          hasValue: vault.hasSecretKey(item.id, 'header', 'Authorization')
        }
      ]
    }
  } else if (item.kind === 'hook') {
    if (item.hook && (item.hook.type === 'command' || item.hook.summary.trim().length > 0)) {
      method = 'script-trust'
      scriptPaths = extractHookScriptPaths(item.hook.summary, item.sourcePath)
      const fp = computeScriptFingerprint(scriptPaths, `${item.hook.event}:${item.hook.matcher ?? ''}:${item.hook.summary}`)
      scriptSha256 = fp.sha256
      scriptPreview = fp.preview
    }
  } else if (item.kind === 'skill') {
    const scripts = findSkillScripts(item.sourcePath)
    if (scripts.length > 0) {
      method = 'script-trust'
      scriptPaths = scripts
      const fp = computeScriptFingerprint(scripts)
      scriptSha256 = fp.sha256
      scriptPreview = fp.preview
    }
  }

  // Compute credentialStatus from method + vault record.
  let credentialStatus: CapabilityCredentialStatus = 'not-required'
  if (method === 'oauth') {
    if (!record) {
      credentialStatus = 'missing'
    } else if (record.expired) {
      credentialStatus = 'expired'
    } else if (record.oauth?.accessToken) {
      const expiredByClock = typeof record.oauth.expiresAt === 'number' && record.oauth.expiresAt <= Date.now() && !record.oauth.refreshToken
      credentialStatus = expiredByClock ? 'expired' : 'authorized'
    } else if (record.headers && Object.keys(record.headers).length > 0) {
      // Authorized via manual Bearer/Header fallback.
      credentialStatus = 'authorized'
    } else {
      credentialStatus = 'missing'
    }
  } else if (method === 'api-key') {
    const requiredFields = (fields ?? []).filter((f) => f.required)
    if (record?.expired) {
      credentialStatus = 'expired'
    } else if (requiredFields.length > 0 && requiredFields.every((f) => f.hasValue)) {
      credentialStatus = 'authorized'
    } else {
      credentialStatus = 'missing'
    }
  } else if (method === 'script-trust') {
    if (!record?.scriptTrust) {
      credentialStatus = 'missing'
    } else if (scriptSha256 && record.scriptTrust.sha256 !== scriptSha256) {
      // Local script content changed since trust was granted -> force re-authorization.
      credentialStatus = 'expired'
    } else {
      credentialStatus = 'authorized'
    }
  } else if (method === 'system-permission') {
    if (!record?.systemPermission) {
      credentialStatus = 'missing'
    } else if (!record.systemPermission.granted || record.expired) {
      credentialStatus = 'expired'
    } else {
      credentialStatus = 'authorized'
    }
  }

  const baseSupport = baseCliSupport(item, method)
  const sharedSet = new Set<ProfileKind>(
    record?.sharedClis ?? baseSupport.filter((e) => e.support !== 'unsupported').map((e) => e.kind)
  )

  const cliMatrix: CapabilityCliMatrixEntry[] = baseSupport.map((entry) => {
    if (entry.support === 'unsupported') {
      return { ...entry, shareState: 'unsupported' }
    }
    let shareState: CliShareState
    if (method === 'none') {
      shareState = 'not-required'
    } else if (credentialStatus === 'missing') {
      shareState = 'awaiting-auth'
    } else if (credentialStatus === 'expired') {
      shareState = 'expired'
    } else {
      shareState = sharedSet.has(entry.kind) ? 'shared' : 'paused'
    }
    return { ...entry, shareState }
  })

  const supportedCount = cliMatrix.filter((e) => e.support !== 'unsupported').length
  const sharedCount = cliMatrix.filter((e) => e.shareState === 'shared').length
  const required = method !== 'none'
  const needsAttention = credentialStatus === 'missing' || credentialStatus === 'expired'

  return {
    required,
    method,
    credentialStatus,
    ...(record?.authorizedAt ? { authorizedAt: record.authorizedAt } : {}),
    ...(record?.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(record?.accountLabel ? { accountLabel: record.accountLabel } : {}),
    ...(supportsManualTokenFallback ? { supportsManualTokenFallback: true } : {}),
    ...(fields ? { fields } : {}),
    ...(scriptPaths ? { scriptPaths } : {}),
    ...(scriptSha256 ? { scriptSha256 } : {}),
    ...(scriptPreview ? { scriptPreview } : {}),
    ...(systemPermissionTarget ? { systemPermissionTarget } : {}),
    cliMatrix,
    supportedCount,
    sharedCount,
    needsAttention
  }
}

/** Returns the default list of compatible CLIs for a capability (used on first-time authorization). */
export function compatibleClisOf(summary: CapabilityAuthSummary): ProfileKind[] {
  return summary.cliMatrix.filter((e) => e.support !== 'unsupported').map((e) => e.kind)
}
