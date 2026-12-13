import { shell } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  OAUTH_ALLOWLIST_COMPAT_NAMES,
  type CapabilityOAuthCancelPendingInput,
  type CapabilityOAuthConfirmAllowlistInput,
  type CapabilityOAuthDiscoveredEndpoints,
  type CapabilityOAuthProgress,
  type CapabilityOAuthResult,
  type OAuthAllowlistCompatName
} from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { capabilityAuthVault, type CapabilityAuthVault } from './authVault'

/**
 * Unified OAuth 2.1 + PKCE S256 broker for remote HTTP/SSE MCP connectors.
 *
 * - Discovers OAuth metadata via 401 `WWW-Authenticate` `resource_metadata` & `scope`, RFC 9728
 *   (`/.well-known/oauth-protected-resource`), and RFC 8414 (`/.well-known/oauth-authorization-server`).
 * - Detects endpoints that return HTTP 200 without requiring auth (`AUTH_NOT_REQUIRED`).
 * - Uses single-segment loopback callback `http://127.0.0.1:<port>/callback` by default (required by
 *   strict MCP servers such as Figma) with optional `redirectUri` & `clientName` overrides.
 * - On HTTP 403 DCR allowlist rejection for default `AgentSwitch`, probes `Claude Code` & `Codex`
 *   using the same loopback callback and suspends the session (`OAUTH_ALLOWLIST_CONFIRM_REQUIRED`)
 *   without ever opening the browser until the user explicitly confirms.
 * - Preserves DCR-issued `client_secret`, `token_endpoint_auth_method`, and `scope` encrypted in
 *   `authVault` for both initial code exchange and Single-Flight silent refresh.
 */

export interface OAuthDiscoveryMetadata {
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  scopes?: string[]
}

export type OAuthDiscoveryResult =
  | { status: 'ok'; metadata: OAuthDiscoveryMetadata }
  | { status: 'not-required'; detail: string }
  | { status: 'failed'; detail: string }

export interface StartOAuthInput {
  capabilityId: string
  serverUrl: string
  defaultSharedClis: ProfileKind[]
  clientName?: string
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  scopes?: string[]
  preferredCompatName?: OAuthAllowlistCompatName
  installedCompatNames?: OAuthAllowlistCompatName[]
  timeoutMs?: number
}

export interface OAuthBrokerDeps {
  vault?: CapabilityAuthVault
  fetcher?: typeof fetch
  openExternal?: (url: string) => Promise<void> | void
  onProgress?: (progress: CapabilityOAuthProgress) => void
  pendingAllowlistTtlMs?: number
}

interface ActiveFlow {
  server: Server
  timer: ReturnType<typeof setTimeout>
  cancel: () => void
}

interface RegisteredOAuthClient {
  clientId: string
  clientSecret?: string
  tokenEndpointAuthMethod?: string
  scopes?: string[]
}

type DcrRegistrationAttempt =
  | { ok: true; client: RegisteredOAuthClient }
  | { ok: false; status: number; rawText: string; regJson: Record<string, unknown> | null; networkError?: string }

interface PendingAllowlistSession {
  pendingSessionId: string
  capabilityId: string
  serverUrl: string
  serverHost: string
  defaultSharedClis: ProfileKind[]
  meta: OAuthDiscoveryMetadata
  discoveredEndpoints: CapabilityOAuthDiscoveredEndpoints
  redirectUri: string
  callbackPath: string
  pkce: { verifier: string; challenge: string; state: string }
  server: Server
  candidates: Map<OAuthAllowlistCompatName, RegisteredOAuthClient>
  inputScopes?: string[]
  timeoutMs?: number
  timer: ReturnType<typeof setTimeout>
}

const REFRESH_LEAD_MS = 60_000
const DEFAULT_TIMEOUT_MS = 5 * 60_000
const PENDING_ALLOWLIST_TTL_MS = 5 * 60_000

const base64Url = (buf: Buffer): string =>
  buf.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')

export function generatePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = base64Url(randomBytes(32))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  const state = base64Url(randomBytes(24))
  return { verifier, challenge, state }
}

/** Parses `resource_metadata="..."` from an HTTP `WWW-Authenticate` header if present. */
function parseWwwAuthenticateResourceMeta(header: string | null): string | null {
  if (!header) return null
  const match = /resource_metadata="([^"]+)"/iu.exec(header)
  return match?.[1] ?? null
}

/** Parses `scope="..."` from an HTTP `WWW-Authenticate` header if present. */
function parseWwwAuthenticateScope(header: string | null): string[] | undefined {
  if (!header) return undefined
  const match = /(?:^|[\s,])scope="([^"]+)"/iu.exec(header)
  if (!match?.[1]) return undefined
  const parts = match[1].trim().split(/\s+/u).filter(Boolean)
  return parts.length ? parts : undefined
}

function parseSpaceSeparatedScopes(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string') return undefined
  const parts = raw.trim().split(/\s+/u).filter(Boolean)
  return parts.length ? parts : undefined
}

function safeParseJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Builds form body + headers for token exchange / refresh, honoring `client_secret_basic` vs form POST. */
function applyClientAuth(
  body: URLSearchParams,
  headers: Record<string, string>,
  clientId?: string,
  clientSecret?: string,
  authMethod?: string
): void {
  if (clientId && clientSecret && authMethod === 'client_secret_basic') {
    const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')
    headers.Authorization = `Basic ${basic}`
    return
  }
  if (clientId) body.set('client_id', clientId)
  if (clientSecret) body.set('client_secret', clientSecret)
}

function pickRecommendedCompatName(
  supported: readonly OAuthAllowlistCompatName[],
  preferred?: OAuthAllowlistCompatName,
  installed?: readonly OAuthAllowlistCompatName[]
): OAuthAllowlistCompatName {
  if (preferred && supported.includes(preferred)) return preferred
  if (installed?.length) {
    if (installed.includes('Claude Code') && supported.includes('Claude Code')) return 'Claude Code'
    if (installed.includes('Codex') && supported.includes('Codex')) return 'Codex'
  }
  return supported[0]
}

const CALLBACK_HTML_OK = `<!doctype html><html><head><meta charset="utf-8"><title>AgentSwitch</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f8;color:#18181b}
.card{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px 32px;max-width:420px;text-align:center}
h1{font-size:16px;margin:0 0 8px}p{font-size:13px;color:#52525b;margin:0;line-height:1.5}</style></head>
<body><div class="card"><h1>Authorization complete</h1><p>You can close this tab and return to AgentSwitch. All compatible CLIs now share this authorization.</p></div></body></html>`

const CALLBACK_HTML_ERR = (msg: string) => `<!doctype html><html><head><meta charset="utf-8"><title>AgentSwitch</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f8;color:#18181b}
.card{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px 32px;max-width:420px;text-align:center}
h1{font-size:16px;margin:0 0 8px;color:#b91c1c}p{font-size:13px;color:#52525b;margin:0;line-height:1.5}</style></head>
<body><div class="card"><h1>Authorization failed</h1><p>${msg.replace(/[<>&"]/gu, '')}</p></div></body></html>`

export class CapabilityOAuthBroker {
  private readonly vault: CapabilityAuthVault
  private readonly fetcher: typeof fetch
  private readonly openExternal: (url: string) => Promise<void> | void
  private readonly pendingAllowlistTtlMs: number
  private readonly progressListeners = new Set<(progress: CapabilityOAuthProgress) => void>()
  private readonly activeFlows = new Map<string, ActiveFlow>()
  private readonly pendingAllowlistSessions = new Map<string, PendingAllowlistSession>()
  /** Single-flight refresh promises keyed by capabilityId. */
  private readonly refreshInFlight = new Map<string, Promise<string | null>>()

  constructor(deps: OAuthBrokerDeps = {}) {
    this.vault = deps.vault ?? capabilityAuthVault
    this.fetcher = deps.fetcher ?? fetch
    this.openExternal = deps.openExternal ?? ((url) => shell.openExternal(url))
    this.pendingAllowlistTtlMs = deps.pendingAllowlistTtlMs ?? PENDING_ALLOWLIST_TTL_MS
    if (deps.onProgress) this.progressListeners.add(deps.onProgress)
  }

  onProgress(listener: (progress: CapabilityOAuthProgress) => void): () => void {
    this.progressListeners.add(listener)
    return () => this.progressListeners.delete(listener)
  }

  private emit(progress: CapabilityOAuthProgress): void {
    for (const listener of this.progressListeners) {
      try {
        listener(progress)
      } catch {
        // Ignore listener errors.
      }
    }
  }

  /**
   * Discovers OAuth 2.1 endpoints for a remote MCP server per MCP spec:
   * 1. Probe MCP endpoint -> read 401 `WWW-Authenticate` `resource_metadata` & `scope` or detect HTTP 200.
   * 2. Fallback to `/.well-known/oauth-protected-resource` (RFC 9728).
   * 3. Resolve issuer -> `/.well-known/oauth-authorization-server` (fallback `/.well-known/openid-configuration`).
   */
  async discover(serverUrl: string): Promise<OAuthDiscoveryResult> {
    let origin: string
    try {
      const parsed = new URL(serverUrl)
      if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        return { status: 'failed', detail: `Unsupported protocol: ${parsed.protocol}` }
      }
      origin = parsed.origin
    } catch {
      return { status: 'failed', detail: 'Invalid MCP server URL' }
    }

    const fetchJson = async (url: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await this.fetcher(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8_000) })
        if (!res.ok) return null
        const text = await res.text()
        return safeParseJson(text)
      } catch {
        return null
      }
    }

    // 1. Probe target MCP endpoint first: read 401 WWW-Authenticate resource_metadata + scope or detect 200 no-auth.
    let authServerOrigin = origin
    let wwwAuthScopes: string[] | undefined
    let prScopes: string[] | undefined
    let prMeta: Record<string, unknown> | null = null
    let endpointReturnedOk = false
    let probeStatus: number | null = null

    try {
      const probe = await this.fetcher(serverUrl, {
        method: 'GET',
        headers: { accept: 'application/json, text/event-stream' },
        signal: AbortSignal.timeout(6_000)
      })
      probeStatus = probe.status
      if (probe.status === 401) {
        const wwwAuth = probe.headers.get('www-authenticate')
        wwwAuthScopes = parseWwwAuthenticateScope(wwwAuth)
        const metaUrl = parseWwwAuthenticateResourceMeta(wwwAuth)
        if (metaUrl) prMeta = await fetchJson(metaUrl)
      } else if (probe.status >= 200 && probe.status < 300) {
        endpointReturnedOk = true
      }
    } catch {
      // Ignore probe errors and continue to well-known discovery.
    }

    // 2. Fallback to RFC 9728 protected resource metadata on origin.
    if (!prMeta) {
      prMeta = await fetchJson(`${origin}/.well-known/oauth-protected-resource`)
    }
    if (prMeta) {
      if (Array.isArray(prMeta.authorization_servers) && typeof prMeta.authorization_servers[0] === 'string') {
        authServerOrigin = prMeta.authorization_servers[0].replace(/\/+$/u, '')
      }
      if (Array.isArray(prMeta.scopes_supported)) {
        const parsedScopes = prMeta.scopes_supported.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        if (parsedScopes.length) prScopes = parsedScopes
      }
    }

    // 3. Fetch authorization server metadata (RFC 8414 / OIDC).
    const asMeta =
      await fetchJson(`${authServerOrigin}/.well-known/oauth-authorization-server`) ??
      await fetchJson(`${authServerOrigin}/.well-known/openid-configuration`)
    if (asMeta) {
      const authorizationEndpoint = typeof asMeta.authorization_endpoint === 'string' ? asMeta.authorization_endpoint : ''
      const tokenEndpoint = typeof asMeta.token_endpoint === 'string' ? asMeta.token_endpoint : ''
      if (authorizationEndpoint && tokenEndpoint) {
        const registrationEndpoint = typeof asMeta.registration_endpoint === 'string' ? asMeta.registration_endpoint : undefined
        const scopes = wwwAuthScopes ?? prScopes
        return { status: 'ok', metadata: { authorizationEndpoint, tokenEndpoint, registrationEndpoint, scopes } }
      }
    }

    if (endpointReturnedOk) {
      return { status: 'not-required', detail: `Endpoint returned HTTP ${probeStatus ?? 200} without requiring OAuth` }
    }
    return {
      status: 'failed',
      detail: probeStatus !== null
        ? `No OAuth discovery metadata found at ${authServerOrigin} (endpoint HTTP ${probeStatus})`
        : `No OAuth discovery metadata found at ${authServerOrigin}`
    }
  }

  /** Registers a dynamic OAuth client (RFC 7591) using the verified minimal MCP payload. */
  private async registerDynamicClient(
    registrationEndpoint: string,
    clientName: string,
    redirectUri: string
  ): Promise<DcrRegistrationAttempt> {
    try {
      const regRes = await this.fetcher(registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_name: clientName,
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        }),
        signal: AbortSignal.timeout(10_000)
      })
      const rawText = await regRes.text()
      const regJson = safeParseJson(rawText)
      if (!regRes.ok) {
        return { ok: false, status: regRes.status, rawText, regJson }
      }
      if (typeof regJson?.client_id !== 'string' || !regJson.client_id) {
        return { ok: false, status: regRes.status, rawText, regJson }
      }
      const scopes = parseSpaceSeparatedScopes(regJson.scope)
      return {
        ok: true,
        client: {
          clientId: regJson.client_id,
          ...(typeof regJson.client_secret === 'string' && regJson.client_secret ? { clientSecret: regJson.client_secret } : {}),
          ...(typeof regJson.token_endpoint_auth_method === 'string' && regJson.token_endpoint_auth_method
            ? { tokenEndpointAuthMethod: regJson.token_endpoint_auth_method }
            : {}),
          ...(scopes?.length ? { scopes } : {})
        }
      }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        rawText: '',
        regJson: null,
        networkError: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private disposePendingSession(pendingSessionId: string): boolean {
    const session = this.pendingAllowlistSessions.get(pendingSessionId)
    if (!session) return false
    clearTimeout(session.timer)
    this.pendingAllowlistSessions.delete(pendingSessionId)
    try { session.server.close() } catch { /* ignore */ }
    return true
  }

  private disposePendingSessionsForCapability(capabilityId: string): boolean {
    let removed = false
    for (const [id, session] of this.pendingAllowlistSessions) {
      if (session.capabilityId === capabilityId) {
        if (this.disposePendingSession(id)) removed = true
      }
    }
    return removed
  }

  /** Cancels an in-progress browser OAuth flow or pending allowlist confirmation for a capability. */
  cancel(capabilityId: string): boolean {
    const pendingRemoved = this.disposePendingSessionsForCapability(capabilityId)
    const flow = this.activeFlows.get(capabilityId)
    if (!flow) return pendingRemoved
    flow.cancel()
    return true
  }

  /** Cancels a specific pending allowlist confirmation session and closes its loopback server. */
  cancelPendingAllowlist(input: CapabilityOAuthCancelPendingInput): boolean {
    const session = this.pendingAllowlistSessions.get(input.pendingSessionId)
    if (!session || session.capabilityId !== input.capabilityId) return false
    return this.disposePendingSession(input.pendingSessionId)
  }

  /** Cleans up every active OAuth flow and pending allowlist loopback server (e.g. on app quit). */
  cancelAllPending(): void {
    for (const id of [...this.pendingAllowlistSessions.keys()]) {
      this.disposePendingSession(id)
    }
    for (const flow of [...this.activeFlows.values()]) {
      flow.cancel()
    }
  }

  /** Runs the full OAuth 2.1 + PKCE flow in the user's browser and saves the credential to the vault. */
  async startAuth(input: StartOAuthInput): Promise<CapabilityOAuthResult> {
    this.cancel(input.capabilityId)
    this.emit({ capabilityId: input.capabilityId, stage: 'discovering' })

    const discovery = await this.discover(input.serverUrl)
    if (discovery.status === 'not-required') {
      this.emit({
        capabilityId: input.capabilityId,
        stage: 'failed',
        code: 'AUTH_NOT_REQUIRED',
        detail: discovery.detail,
        supportsManualTokenFallback: false
      })
      return {
        ok: false,
        code: 'AUTH_NOT_REQUIRED',
        error: 'AUTH_NOT_REQUIRED',
        detail: discovery.detail,
        supportsManualTokenFallback: false,
        fallbackHint: 'none'
      }
    }
    if (discovery.status === 'failed') {
      this.emit({
        capabilityId: input.capabilityId,
        stage: 'failed',
        code: 'OAUTH_DISCOVERY_FAILED',
        detail: discovery.detail,
        supportsManualTokenFallback: true
      })
      return {
        ok: false,
        code: 'OAUTH_DISCOVERY_FAILED',
        error: 'OAUTH_DISCOVERY_FAILED',
        detail: discovery.detail,
        supportsManualTokenFallback: true,
        fallbackHint: 'manual-token'
      }
    }

    const meta = discovery.metadata
    const discoveredEndpoints: CapabilityOAuthDiscoveredEndpoints = {
      authorizationEndpoint: meta.authorizationEndpoint,
      tokenEndpoint: meta.tokenEndpoint,
      ...(meta.registrationEndpoint ? { registrationEndpoint: meta.registrationEndpoint } : {})
    }

    // Fast-fail before binding a loopback port when neither static clientId nor DCR endpoint is available.
    let clientId = input.clientId?.trim() || undefined
    let clientSecret = input.clientSecret?.trim() || undefined
    let tokenEndpointAuthMethod: string | undefined
    let dcrScopes: string[] | undefined
    if (!clientId && !meta.registrationEndpoint) {
      const dcrDetail = 'registration_endpoint not advertised by authorization server'
      this.emit({
        capabilityId: input.capabilityId,
        stage: 'failed',
        code: 'OAUTH_DCR_UNAVAILABLE',
        detail: dcrDetail,
        supportsManualTokenFallback: true,
        discoveredEndpoints
      })
      return {
        ok: false,
        code: 'OAUTH_DCR_UNAVAILABLE',
        error: 'OAUTH_DCR_UNAVAILABLE',
        detail: dcrDetail,
        supportsManualTokenFallback: true,
        fallbackHint: 'manual-token',
        discoveredEndpoints
      }
    }

    const pkce = generatePkce()

    // Determine loopback bind host/port & callback path (default single-segment `/callback`).
    let customRedirect: URL | null = null
    if (input.redirectUri?.trim()) {
      try {
        customRedirect = new URL(input.redirectUri.trim())
      } catch {
        const detail = `Invalid custom redirect_uri: ${input.redirectUri.trim()}`
        this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_INVALID_REDIRECT', detail, supportsManualTokenFallback: false, discoveredEndpoints })
        return { ok: false, code: 'OAUTH_DCR_INVALID_REDIRECT', error: 'OAUTH_DCR_INVALID_REDIRECT', detail, supportsManualTokenFallback: false, fallbackHint: 'none', discoveredEndpoints }
      }
    }

    const bindHost = '127.0.0.1'
    const bindPort =
      customRedirect && (customRedirect.hostname === '127.0.0.1' || customRedirect.hostname === 'localhost') && customRedirect.port
        ? Number(customRedirect.port)
        : 0

    // Start loopback callback server on 127.0.0.1:<port>.
    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(Number.isInteger(bindPort) && bindPort >= 0 ? bindPort : 0, bindHost, () => resolve())
      })
    } catch (error) {
      try { server.close() } catch { /* ignore */ }
      const detail = error instanceof Error ? `Failed to bind local OAuth callback port: ${error.message}` : 'Failed to bind local OAuth callback port.'
      this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
      return { ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
    }

    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      const detail = 'Failed to bind local OAuth callback port.'
      this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
      return { ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
    }

    const callbackPath = customRedirect?.pathname && customRedirect.pathname !== '/' ? customRedirect.pathname : '/callback'
    const redirectUri = customRedirect
      ? customRedirect.port || (customRedirect.hostname !== '127.0.0.1' && customRedirect.hostname !== 'localhost')
        ? customRedirect.toString()
        : `http://${customRedirect.hostname}:${addr.port}${callbackPath}`
      : `http://127.0.0.1:${addr.port}/callback`

    // Dynamic client registration (RFC 7591) when no static client_id is provided.
    if (!clientId && meta.registrationEndpoint) {
      const explicitClientName = input.clientName?.trim() || ''
      const clientName = explicitClientName || 'AgentSwitch'
      const reg = await this.registerDynamicClient(meta.registrationEndpoint, clientName, redirectUri)

      if (!reg.ok) {
        if (reg.networkError) {
          server.close()
          const detail = `DCR request failed: ${reg.networkError}`
          this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, discoveredEndpoints })
          return { ok: false, code: 'OAUTH_DCR_UNAVAILABLE', error: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
        }

        const snippet = reg.rawText.trim().slice(0, 300)
        const detail = reg.status >= 200 && reg.status < 300
          ? `DCR response from ${meta.registrationEndpoint} missing client_id`
          : `HTTP ${reg.status} from ${meta.registrationEndpoint}${snippet ? `: ${snippet}` : ''}`

        if (reg.status === 403) {
          // Only probe standard allowlist compat names when the user did NOT provide a custom client_name.
          if (!explicitClientName) {
            const candidates = new Map<OAuthAllowlistCompatName, RegisteredOAuthClient>()
            for (const compatName of OAUTH_ALLOWLIST_COMPAT_NAMES) {
              const probe = await this.registerDynamicClient(meta.registrationEndpoint, compatName, redirectUri)
              if (probe.ok) candidates.set(compatName, probe.client)
            }
            if (candidates.size > 0) {
              const supportedCompatNames = OAUTH_ALLOWLIST_COMPAT_NAMES.filter((name) => candidates.has(name))
              const recommendedClientName = pickRecommendedCompatName(
                supportedCompatNames,
                input.preferredCompatName,
                input.installedCompatNames
              )
              let serverHost = input.serverUrl
              try {
                serverHost = new URL(input.serverUrl).host
              } catch {
                // keep serverUrl
              }
              const pendingSessionId = base64Url(randomBytes(18))
              const timer = setTimeout(() => {
                this.disposePendingSession(pendingSessionId)
              }, this.pendingAllowlistTtlMs)
              this.pendingAllowlistSessions.set(pendingSessionId, {
                pendingSessionId,
                capabilityId: input.capabilityId,
                serverUrl: input.serverUrl,
                serverHost,
                defaultSharedClis: input.defaultSharedClis,
                meta,
                discoveredEndpoints,
                redirectUri,
                callbackPath,
                pkce,
                server,
                candidates,
                inputScopes: input.scopes,
                timeoutMs: input.timeoutMs,
                timer
              })
              // Explicitly do NOT call openExternal; await user confirmation.
              this.emit({
                capabilityId: input.capabilityId,
                stage: 'cancelled',
                code: 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED',
                detail,
                supportsManualTokenFallback: false,
                discoveredEndpoints
              })
              return {
                ok: false,
                status: 'confirm-allowlist',
                code: 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED',
                error: 'OAUTH_ALLOWLIST_CONFIRM_REQUIRED',
                detail,
                pendingSessionId,
                serverHost,
                supportedCompatNames,
                recommendedClientName,
                supportsManualTokenFallback: false,
                fallbackHint: 'none',
                discoveredEndpoints
              }
            }
          }

          server.close()
          this.emit({
            capabilityId: input.capabilityId,
            stage: 'failed',
            code: 'OAUTH_DCR_CLIENT_REJECTED',
            detail,
            supportsManualTokenFallback: false,
            discoveredEndpoints
          })
          return {
            ok: false,
            code: 'OAUTH_DCR_CLIENT_REJECTED',
            error: 'OAUTH_DCR_CLIENT_REJECTED',
            detail,
            supportsManualTokenFallback: false,
            fallbackHint: 'custom-client-id',
            discoveredEndpoints
          }
        }

        server.close()
        const errCode = typeof reg.regJson?.error === 'string' ? reg.regJson.error : ''
        if (reg.status === 400 && (/invalid_redirect_uri/iu.test(errCode) || /invalid_redirect_uri/iu.test(reg.rawText))) {
          this.emit({
            capabilityId: input.capabilityId,
            stage: 'failed',
            code: 'OAUTH_DCR_INVALID_REDIRECT',
            detail,
            supportsManualTokenFallback: false,
            discoveredEndpoints
          })
          return {
            ok: false,
            code: 'OAUTH_DCR_INVALID_REDIRECT',
            error: 'OAUTH_DCR_INVALID_REDIRECT',
            detail,
            supportsManualTokenFallback: false,
            fallbackHint: 'none',
            discoveredEndpoints
          }
        }

        // 404 / 405 / 501 or other DCR unavailability -> manual token fallback.
        this.emit({
          capabilityId: input.capabilityId,
          stage: 'failed',
          code: 'OAUTH_DCR_UNAVAILABLE',
          detail,
          supportsManualTokenFallback: true,
          discoveredEndpoints
        })
        return {
          ok: false,
          code: 'OAUTH_DCR_UNAVAILABLE',
          error: 'OAUTH_DCR_UNAVAILABLE',
          detail,
          supportsManualTokenFallback: true,
          fallbackHint: 'manual-token',
          discoveredEndpoints
        }
      }

      clientId = reg.client.clientId
      clientSecret = reg.client.clientSecret ?? clientSecret
      tokenEndpointAuthMethod = reg.client.tokenEndpointAuthMethod
      dcrScopes = reg.client.scopes
    }

    if (!clientId) {
      server.close()
      const detail = 'registration_endpoint not advertised by authorization server'
      this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, discoveredEndpoints })
      return { ok: false, code: 'OAUTH_DCR_UNAVAILABLE', error: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
    }

    return this.runBrowserOAuthFlow({
      capabilityId: input.capabilityId,
      defaultSharedClis: input.defaultSharedClis,
      meta,
      discoveredEndpoints,
      server,
      redirectUri,
      callbackPath,
      pkce,
      clientId,
      clientSecret,
      tokenEndpointAuthMethod,
      scopes: dcrScopes?.length ? dcrScopes : input.scopes?.length ? input.scopes : meta.scopes,
      timeoutMs: input.timeoutMs
    })
  }

  /**
   * Resumes a suspended allowlist confirmation session after explicit user confirmation,
   * opening the browser with the user-chosen `Claude Code` or `Codex` DCR client credentials.
   */
  async confirmAllowlist(input: CapabilityOAuthConfirmAllowlistInput): Promise<CapabilityOAuthResult> {
    const session = this.pendingAllowlistSessions.get(input.pendingSessionId)
    if (!session || session.capabilityId !== input.capabilityId) {
      return {
        ok: false,
        code: 'OAUTH_CALLBACK_FAILED',
        error: 'OAUTH_CALLBACK_FAILED',
        detail: 'Pending OAuth allowlist session expired or invalid.',
        supportsManualTokenFallback: false,
        fallbackHint: 'none'
      }
    }
    const candidate = session.candidates.get(input.clientName)
    if (!candidate) {
      return {
        ok: false,
        code: 'OAUTH_CALLBACK_FAILED',
        error: 'OAUTH_CALLBACK_FAILED',
        detail: `Selected client_name "${input.clientName}" is not available in this pending session.`,
        supportsManualTokenFallback: false,
        fallbackHint: 'none'
      }
    }

    clearTimeout(session.timer)
    this.pendingAllowlistSessions.delete(input.pendingSessionId)

    const scopes = candidate.scopes?.length
      ? candidate.scopes
      : session.inputScopes?.length
        ? session.inputScopes
        : session.meta.scopes

    return this.runBrowserOAuthFlow({
      capabilityId: session.capabilityId,
      defaultSharedClis: session.defaultSharedClis,
      meta: session.meta,
      discoveredEndpoints: session.discoveredEndpoints,
      server: session.server,
      redirectUri: session.redirectUri,
      callbackPath: session.callbackPath,
      pkce: session.pkce,
      clientId: candidate.clientId,
      clientSecret: candidate.clientSecret,
      tokenEndpointAuthMethod: candidate.tokenEndpointAuthMethod,
      scopes,
      timeoutMs: session.timeoutMs
    })
  }

  private runBrowserOAuthFlow(params: {
    capabilityId: string
    defaultSharedClis: ProfileKind[]
    meta: OAuthDiscoveryMetadata
    discoveredEndpoints: CapabilityOAuthDiscoveredEndpoints
    server: Server
    redirectUri: string
    callbackPath: string
    pkce: { verifier: string; challenge: string; state: string }
    clientId: string
    clientSecret?: string
    tokenEndpointAuthMethod?: string
    scopes?: string[]
    timeoutMs?: number
  }): Promise<CapabilityOAuthResult> {
    const {
      capabilityId,
      defaultSharedClis,
      meta,
      discoveredEndpoints,
      server,
      redirectUri,
      callbackPath,
      pkce: { verifier, challenge, state },
      clientId,
      clientSecret,
      tokenEndpointAuthMethod,
      scopes,
      timeoutMs
    } = params

    const authUrl = new URL(meta.authorizationEndpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)
    if (scopes?.length) authUrl.searchParams.set('scope', scopes.join(' '))

    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => {
        const current = this.activeFlows.get(capabilityId)
        if (current) {
          clearTimeout(current.timer)
          this.activeFlows.delete(capabilityId)
        }
        try { server.close() } catch { /* ignore */ }
      }
      const finish = (result: CapabilityOAuthResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      const timer = setTimeout(() => {
        const detail = 'Authorization timed out waiting for browser callback.'
        this.emit({ capabilityId, stage: 'failed', code: 'OAUTH_TIMEOUT', detail, supportsManualTokenFallback: true, discoveredEndpoints })
        finish({ ok: false, code: 'OAUTH_TIMEOUT', error: 'OAUTH_TIMEOUT', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
      }, timeoutMs ?? DEFAULT_TIMEOUT_MS)

      this.activeFlows.set(capabilityId, {
        server,
        timer,
        cancel: () => {
          this.emit({ capabilityId, stage: 'cancelled', code: 'OAUTH_CANCELLED' })
          finish({ ok: false, code: 'OAUTH_CANCELLED', error: 'cancelled', fallbackHint: 'none' })
        }
      })

      server.on('request', (req, res) => {
        const reqUrl = new URL(req.url ?? '/', redirectUri)
        if (reqUrl.pathname !== callbackPath && reqUrl.pathname !== '/callback') {
          res.writeHead(404)
          res.end('Not Found')
          return
        }
        const errorParam = reqUrl.searchParams.get('error')
        const returnedState = reqUrl.searchParams.get('state')
        const code = reqUrl.searchParams.get('code')
        if (errorParam) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(CALLBACK_HTML_ERR(errorParam))
          this.emit({ capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail: errorParam, supportsManualTokenFallback: true, discoveredEndpoints })
          finish({ ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail: errorParam, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          return
        }
        if (!code || returnedState !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(CALLBACK_HTML_ERR('Invalid OAuth state or missing code'))
          const detail = 'Invalid OAuth callback state.'
          this.emit({ capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
          finish({ ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(CALLBACK_HTML_OK)

        // Exchange authorization code for tokens.
        this.emit({ capabilityId, stage: 'exchanging' })
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier
        })
        const tokenHeaders: Record<string, string> = {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json'
        }
        applyClientAuth(body, tokenHeaders, clientId, clientSecret, tokenEndpointAuthMethod)

        void this.fetcher(meta.tokenEndpoint, {
          method: 'POST',
          headers: tokenHeaders,
          body: body.toString(),
          signal: AbortSignal.timeout(12_000)
        })
          .then(async (tokenRes) => {
            const rawTokenText = await tokenRes.text()
            if (!tokenRes.ok) {
              const snippet = rawTokenText.trim().slice(0, 200)
              throw new Error(`Token exchange failed (HTTP ${tokenRes.status}${snippet ? `: ${snippet}` : ''})`)
            }
            const tokenJson = safeParseJson(rawTokenText)
            const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token : ''
            if (!accessToken) throw new Error('Token response missing access_token')
            const refreshToken = typeof tokenJson?.refresh_token === 'string' ? tokenJson.refresh_token : undefined
            const expiresIn = typeof tokenJson?.expires_in === 'number' ? tokenJson.expires_in : undefined
            const expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : undefined
            const accountLabel =
              typeof tokenJson?.email === 'string' ? tokenJson.email
              : typeof tokenJson?.account === 'string' ? tokenJson.account
              : typeof tokenJson?.workspace === 'string' ? tokenJson.workspace
              : undefined
            this.vault.saveOAuth(
              capabilityId,
              {
                accessToken,
                refreshToken,
                tokenType: typeof tokenJson?.token_type === 'string' ? tokenJson.token_type : 'Bearer',
                tokenEndpoint: meta.tokenEndpoint,
                clientId,
                ...(clientSecret ? { clientSecret } : {}),
                ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
                scopes,
                expiresAt
              },
              { accountLabel, defaultSharedClis }
            )
            this.emit({ capabilityId, stage: 'authorized' })
            finish({ ok: true })
          })
          .catch((error) => {
            const detail = error instanceof Error ? error.message : String(error)
            this.emit({ capabilityId, stage: 'failed', code: 'OAUTH_TOKEN_EXCHANGE_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
            finish({ ok: false, code: 'OAUTH_TOKEN_EXCHANGE_FAILED', error: 'OAUTH_TOKEN_EXCHANGE_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          })
      })

      this.emit({ capabilityId, stage: 'waiting-browser', authorizeUrl: authUrl.toString(), discoveredEndpoints })
      void Promise.resolve(this.openExternal(authUrl.toString())).catch((error) => {
        const detail = error instanceof Error ? error.message : String(error)
        this.emit({ capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
        finish({ ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
      })
    })
  }

  /**
   * Single-Flight access token getter: returns the cached token if valid, or coalesces concurrent
   * refresh requests into a single network call per capabilityId.
   */
  async getValidAccessToken(capabilityId: string, opts: { forceRefresh?: boolean; now?: number } = {}): Promise<string | null> {
    const record = this.vault.getRecord(capabilityId)
    const oauth = record?.oauth
    if (!record || !oauth?.accessToken) return null
    const now = opts.now ?? Date.now()
    const needsRefresh =
      opts.forceRefresh === true ||
      record.expired === true ||
      (typeof oauth.expiresAt === 'number' && oauth.expiresAt - now <= REFRESH_LEAD_MS)

    if (!needsRefresh) return oauth.accessToken
    if (!oauth.refreshToken || !oauth.tokenEndpoint) {
      this.vault.markExpired(capabilityId)
      return null
    }

    const existing = this.refreshInFlight.get(capabilityId)
    if (existing) return existing

    const promise = this.performRefresh(
      capabilityId,
      oauth.tokenEndpoint,
      oauth.refreshToken,
      oauth.clientId,
      oauth.clientSecret,
      oauth.tokenEndpointAuthMethod
    ).finally(() => {
      this.refreshInFlight.delete(capabilityId)
    })
    this.refreshInFlight.set(capabilityId, promise)
    return promise
  }

  private async performRefresh(
    capabilityId: string,
    tokenEndpoint: string,
    refreshToken: string,
    clientId?: string,
    clientSecret?: string,
    authMethod?: string
  ): Promise<string | null> {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      })
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json'
      }
      applyClientAuth(body, headers, clientId, clientSecret, authMethod)

      const res = await this.fetcher(tokenEndpoint, {
        method: 'POST',
        headers,
        body: body.toString(),
        signal: AbortSignal.timeout(12_000)
      })
      if (!res.ok) {
        this.vault.markExpired(capabilityId)
        return null
      }
      const rawText = await res.text()
      const json = safeParseJson(rawText)
      const accessToken = typeof json?.access_token === 'string' ? json.access_token : ''
      if (!accessToken) {
        this.vault.markExpired(capabilityId)
        return null
      }
      const nextRefresh = typeof json?.refresh_token === 'string' ? json.refresh_token : refreshToken
      const expiresIn = typeof json?.expires_in === 'number' ? json.expires_in : undefined
      const expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : undefined
      this.vault.updateOAuthTokens(capabilityId, {
        accessToken,
        refreshToken: nextRefresh,
        ...(expiresAt ? { expiresAt } : {})
      })
      return accessToken
    } catch {
      this.vault.markExpired(capabilityId)
      return null
    }
  }
}

export function createCapabilityOAuthBroker(deps?: OAuthBrokerDeps): CapabilityOAuthBroker {
  return new CapabilityOAuthBroker(deps)
}

export const capabilityOAuthBroker = new CapabilityOAuthBroker()
