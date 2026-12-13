import { shell } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type {
  CapabilityOAuthDiscoveredEndpoints,
  CapabilityOAuthProgress,
  CapabilityOAuthResult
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
 * - Distinguishes `OAUTH_DCR_CLIENT_REJECTED` (HTTP 403), `OAUTH_DCR_INVALID_REDIRECT` (HTTP 400
 *   invalid_redirect_uri), and `OAUTH_DCR_UNAVAILABLE` (missing endpoint / 404 / 405 / 501).
 * - Preserves DCR-issued `client_secret` and `token_endpoint_auth_method` encrypted in `authVault`
 *   for both initial code exchange and Single-Flight silent refresh.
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
  timeoutMs?: number
}

export interface OAuthBrokerDeps {
  vault?: CapabilityAuthVault
  fetcher?: typeof fetch
  openExternal?: (url: string) => Promise<void> | void
  onProgress?: (progress: CapabilityOAuthProgress) => void
}

interface ActiveFlow {
  server: Server
  timer: ReturnType<typeof setTimeout>
  cancel: () => void
}

const REFRESH_LEAD_MS = 60_000
const DEFAULT_TIMEOUT_MS = 5 * 60_000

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
  if (!header) return null as unknown as undefined
  const match = /(?:^|[\s,])scope="([^"]+)"/iu.exec(header)
  if (!match?.[1]) return undefined
  const parts = match[1].trim().split(/\s+/u).filter(Boolean)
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
  private readonly progressListeners = new Set<(progress: CapabilityOAuthProgress) => void>()
  private readonly activeFlows = new Map<string, ActiveFlow>()
  /** Single-flight refresh promises keyed by capabilityId. */
  private readonly refreshInFlight = new Map<string, Promise<string | null>>()

  constructor(deps: OAuthBrokerDeps = {}) {
    this.vault = deps.vault ?? capabilityAuthVault
    this.fetcher = deps.fetcher ?? fetch
    this.openExternal = deps.openExternal ?? ((url) => shell.openExternal(url))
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

  /** Cancels an in-progress browser OAuth flow and cleans up its loopback callback server. */
  cancel(capabilityId: string): boolean {
    const flow = this.activeFlows.get(capabilityId)
    if (!flow) return false
    flow.cancel()
    return true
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

    const { verifier, challenge, state } = generatePkce()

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

    const bindHost =
      customRedirect && (customRedirect.hostname === '127.0.0.1' || customRedirect.hostname === 'localhost')
        ? '127.0.0.1'
        : '127.0.0.1'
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
      const clientName = input.clientName?.trim() || 'AgentSwitch'
      try {
        const regRes = await this.fetcher(meta.registrationEndpoint, {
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
          server.close()
          const snippet = rawText.trim().slice(0, 300)
          const detail = `HTTP ${regRes.status} from ${meta.registrationEndpoint}${snippet ? `: ${snippet}` : ''}`

          if (regRes.status === 403) {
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

          const errCode = typeof regJson?.error === 'string' ? regJson.error : ''
          if (regRes.status === 400 && (/invalid_redirect_uri/iu.test(errCode) || /invalid_redirect_uri/iu.test(rawText))) {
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

        if (typeof regJson?.client_id === 'string' && regJson.client_id) {
          clientId = regJson.client_id
          if (typeof regJson.client_secret === 'string' && regJson.client_secret) {
            clientSecret = regJson.client_secret
          }
          if (typeof regJson.token_endpoint_auth_method === 'string' && regJson.token_endpoint_auth_method) {
            tokenEndpointAuthMethod = regJson.token_endpoint_auth_method
          }
        } else {
          server.close()
          const detail = `DCR response from ${meta.registrationEndpoint} missing client_id`
          this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, discoveredEndpoints })
          return { ok: false, code: 'OAUTH_DCR_UNAVAILABLE', error: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
        }
      } catch (error) {
        server.close()
        const detail = error instanceof Error ? `DCR request failed: ${error.message}` : 'DCR request failed'
        this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, discoveredEndpoints })
        return { ok: false, code: 'OAUTH_DCR_UNAVAILABLE', error: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
      }
    }

    if (!clientId) {
      server.close()
      const detail = 'registration_endpoint not advertised by authorization server'
      this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, discoveredEndpoints })
      return { ok: false, code: 'OAUTH_DCR_UNAVAILABLE', error: 'OAUTH_DCR_UNAVAILABLE', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints }
    }

    const authUrl = new URL(meta.authorizationEndpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)
    const scopes = input.scopes ?? meta.scopes
    if (scopes?.length) authUrl.searchParams.set('scope', scopes.join(' '))

    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => {
        const current = this.activeFlows.get(input.capabilityId)
        if (current) {
          clearTimeout(current.timer)
          this.activeFlows.delete(input.capabilityId)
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
        this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_TIMEOUT', detail, supportsManualTokenFallback: true, discoveredEndpoints })
        finish({ ok: false, code: 'OAUTH_TIMEOUT', error: 'OAUTH_TIMEOUT', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
      }, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)

      this.activeFlows.set(input.capabilityId, {
        server,
        timer,
        cancel: () => {
          this.emit({ capabilityId: input.capabilityId, stage: 'cancelled', code: 'OAUTH_CANCELLED' })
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
          this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail: errorParam, supportsManualTokenFallback: true, discoveredEndpoints })
          finish({ ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail: errorParam, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          return
        }
        if (!code || returnedState !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(CALLBACK_HTML_ERR('Invalid OAuth state or missing code'))
          const detail = 'Invalid OAuth callback state.'
          this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
          finish({ ok: false, code: 'OAUTH_CALLBACK_FAILED', error: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(CALLBACK_HTML_OK)

        // Exchange authorization code for tokens.
        this.emit({ capabilityId: input.capabilityId, stage: 'exchanging' })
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
        applyClientAuth(body, tokenHeaders, clientId!, clientSecret, tokenEndpointAuthMethod)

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
              input.capabilityId,
              {
                accessToken,
                refreshToken,
                tokenType: typeof tokenJson?.token_type === 'string' ? tokenJson.token_type : 'Bearer',
                tokenEndpoint: meta.tokenEndpoint,
                clientId: clientId!,
                ...(clientSecret ? { clientSecret } : {}),
                ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
                scopes,
                expiresAt
              },
              { accountLabel, defaultSharedClis: input.defaultSharedClis }
            )
            this.emit({ capabilityId: input.capabilityId, stage: 'authorized' })
            finish({ ok: true })
          })
          .catch((error) => {
            const detail = error instanceof Error ? error.message : String(error)
            this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_TOKEN_EXCHANGE_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
            finish({ ok: false, code: 'OAUTH_TOKEN_EXCHANGE_FAILED', error: 'OAUTH_TOKEN_EXCHANGE_FAILED', detail, supportsManualTokenFallback: true, fallbackHint: 'manual-token', discoveredEndpoints })
          })
      })

      this.emit({ capabilityId: input.capabilityId, stage: 'waiting-browser', authorizeUrl: authUrl.toString(), discoveredEndpoints })
      void Promise.resolve(this.openExternal(authUrl.toString())).catch((error) => {
        const detail = error instanceof Error ? error.message : String(error)
        this.emit({ capabilityId: input.capabilityId, stage: 'failed', code: 'OAUTH_CALLBACK_FAILED', detail, supportsManualTokenFallback: true, discoveredEndpoints })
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
