import { session } from 'electron'
import type { CliNetworkRoute, CliProxySource } from '@shared/cliInstall'
import { readSettings } from './appSettings'
import { getBaseEnv } from './shellEnv'

const ENV_BASES = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const
const NPM_ENV_BASES = ['npm_config_proxy', 'npm_config_https_proxy'] as const

/** All proxy-related env vars that must be stripped during strict direct-first attempts. */
export const PROXY_ENV_KEYS: readonly string[] = [
  ...ENV_BASES.map((k) => k.toUpperCase()),
  ...ENV_BASES,
  ...NPM_ENV_BASES,
  ...NPM_ENV_BASES.map((k) => k.toUpperCase())
]

export interface DetectedProxy {
  url: string
  source: CliProxySource
}

export interface NetworkFailure {
  code: 'timeout' | 'stall' | 'low_speed' | 'dns' | 'tls' | 'refused' | 'http' | 'permission' | 'aborted' | 'unknown'
  message: string
  raw: string
  httpStatus?: number
}

export class CliRouteError extends Error {
  readonly code: 'no_proxy_available' | 'dual_route_failed' | 'aborted'
  readonly directError: NetworkFailure
  readonly proxyError: NetworkFailure | null
  readonly proxySource: CliProxySource | null
  readonly noProxyDetected: boolean

  constructor(params: {
    code: 'no_proxy_available' | 'dual_route_failed' | 'aborted'
    message: string
    directError: NetworkFailure
    proxyError?: NetworkFailure | null
    proxySource?: CliProxySource | null
    noProxyDetected?: boolean
  }) {
    super(params.message)
    this.name = 'CliRouteError'
    this.code = params.code
    this.directError = params.directError
    this.proxyError = params.proxyError ?? null
    this.proxySource = params.proxySource ?? null
    this.noProxyDetected = params.noProxyDetected ?? false
  }
}

export interface ProxyDetectionDeps {
  getAppProxy?: () => string | null
  resolveSystemProxy?: (targetUrl: string) => Promise<string | null>
  getShellEnv?: () => Record<string, string | undefined>
  readNpmConfig?: () => string | null
}

export type RouteStartCallback = (route: CliNetworkRoute, proxySource: CliProxySource | null, fallbackReason: string | null) => void

export function normalizeProxyUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /^direct$/i.test(trimmed)) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (!parsed.hostname) return null
    if (!['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
      return null
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function parsePacProxyResult(pac: string): string | null {
  if (!pac || typeof pac !== 'string') return null
  for (const part of pac.split(';')) {
    const token = part.trim()
    if (!token || /^DIRECT$/i.test(token)) continue
    const match = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+([^\s;]+)$/i.exec(token)
    if (!match) continue
    const kind = match[1].toUpperCase()
    const hostPort = match[2]
    const scheme = kind === 'HTTPS' ? 'https' : kind.startsWith('SOCKS') ? 'socks5' : 'http'
    const normalized = normalizeProxyUrl(`${scheme}://${hostPort}`)
    if (normalized) return normalized
  }
  return null
}

export function parseNpmrcProxy(content: string | null | undefined): string | null {
  if (!content) return null
  let fallbackHttp: string | null = null
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
    if (key === 'https-proxy') {
      const normalized = normalizeProxyUrl(val)
      if (normalized) return normalized
    } else if (key === 'proxy' && !fallbackHttp) {
      fallbackHttp = normalizeProxyUrl(val)
    }
  }
  return fallbackHttp
}

export function parseNpmrcRegistry(content: string | null | undefined): string {
  const fallback = 'https://registry.npmjs.org'
  if (!content) return fallback
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    if (key === 'registry') {
      const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, '')
      if (/^https?:\/\//i.test(val)) return val
    }
  }
  return fallback
}

export function buildDirectEnv(baseEnv: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  const blocked = new Set<string>(PROXY_ENV_KEYS)
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || blocked.has(k)) continue
    env[k] = v
  }
  env.NO_PROXY = '*'
  env.no_proxy = '*'
  return env
}

export function buildProxyEnv(baseEnv: Record<string, string | undefined>, proxyUrl: string): Record<string, string> {
  const env = buildDirectEnv(baseEnv)
  delete env.NO_PROXY
  delete env.no_proxy
  for (const k of ['http_proxy', 'https_proxy', 'all_proxy']) {
    env[k] = proxyUrl
    env[k.toUpperCase()] = proxyUrl
  }
  if (/^https?:\/\//i.test(proxyUrl)) {
    for (const k of NPM_ENV_BASES) env[k] = proxyUrl
  }
  return env
}

export function classifyNetworkError(err: unknown): NetworkFailure {
  if (err && typeof err === 'object' && 'code' in err && 'message' in err && 'raw' in err) {
    return err as NetworkFailure
  }
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown network error')
  const codeProp = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
  const combined = `${codeProp} ${raw}`

  if (/abort|cancelled|canceled|ERR_ABORTED/i.test(combined)) return { code: 'aborted', message: 'cancelled', raw }
  if (/SUBPROCESS_UPDATE_TIMEOUT/i.test(combined)) return { code: 'timeout', message: 'Update download timed out', raw }
  if (/STALL_TIMEOUT|stall/i.test(combined)) return { code: 'stall', message: 'Transfer stalled (no data received)', raw }
  if (/LOW_SPEED|too slow/i.test(combined)) return { code: 'low_speed', message: 'Download speed too slow (< 5 KB/s)', raw }
  if (/ETIMEDOUT|CONNECT_TIMEOUT|timed?\s*out|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(combined)) return { code: 'timeout', message: 'Connection timed out', raw }
  if (/ECONNREFUSED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|proxy.*unreachable/i.test(combined)) return { code: 'refused', message: 'Connection refused or proxy port unreachable', raw }
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/i.test(combined)) return { code: 'dns', message: 'DNS lookup failed', raw }
  if (/CERT_|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED|ECONNRESET|ERR_SSL|ERR_CERT/i.test(combined)) return { code: 'tls', message: 'TLS/SSL handshake failed', raw }
  if (/EACCES|EPERM|permission denied/i.test(combined)) return { code: 'permission', message: 'Permission denied', raw }
  const httpMatch = /HTTP\s+(\d{3})/i.exec(combined)
  if (httpMatch) return { code: 'http', message: `HTTP ${httpMatch[1]}`, raw, httpStatus: Number(httpMatch[1]) }
  return { code: 'unknown', message: raw.split('\n')[0].slice(0, 140), raw }
}

function defaultGetAppProxy(): string | null {
  try {
    return normalizeProxyUrl(readSettings().networkProxy)
  } catch {
    return null
  }
}

async function defaultResolveSystemProxy(targetUrl: string): Promise<string | null> {
  try {
    const pac = await session?.defaultSession?.resolveProxy(targetUrl)
    return pac ? parsePacProxyResult(pac) : null
  } catch {
    return null
  }
}

function defaultGetShellEnv(): Record<string, string | undefined> {
  try {
    return getBaseEnv()
  } catch {
    return {}
  }
}

export async function detectUserProxy(
  targetUrl: string,
  deps: ProxyDetectionDeps = {}
): Promise<DetectedProxy | null> {
  const appProxy = normalizeProxyUrl((deps.getAppProxy ?? defaultGetAppProxy)())
  if (appProxy) return { url: appProxy, source: 'app' }

  const resolvedSys = await (deps.resolveSystemProxy ?? defaultResolveSystemProxy)(targetUrl)
  const sysProxy = normalizeProxyUrl(resolvedSys)
  if (sysProxy) return { url: sysProxy, source: 'system' }

  const env = (deps.getShellEnv ?? defaultGetShellEnv)()
  const lookupOrder = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
    'npm_config_https_proxy',
    'npm_config_proxy'
  ]
  for (const key of lookupOrder) {
    const candidate = normalizeProxyUrl(env[key])
    if (candidate) return { url: candidate, source: 'env' }
  }

  const npmrcProxy = parseNpmrcProxy(deps.readNpmConfig?.())
  if (npmrcProxy) return { url: npmrcProxy, source: 'npmrc' }

  return null
}
