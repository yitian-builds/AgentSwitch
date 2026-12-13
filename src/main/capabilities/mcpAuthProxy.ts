import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { CAPABILITY_CLI_ORDER } from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { capabilityAuthVault, type CapabilityAuthVault } from './authVault'
import { capabilityOAuthBroker, type CapabilityOAuthBroker } from './oauthBroker'

/**
 * On-demand local loopback proxy (`127.0.0.1:<ephemeralPort>`) that shares one GUI authorization
 * across every compatible CLI without ever exposing plaintext tokens or writing CLI config files.
 *
 * Route format:
 *   http://127.0.0.1:<port>/mcp/<sessionToken>/<encodedCapabilityId>/<cliKind>[/<subpath>]
 *
 * Security & live-control guarantees:
 * - Binds strictly to `127.0.0.1`.
 * - Every request verifies the high-entropy `sessionToken` in constant time.
 * - Live-checks `vault.isSharedWith(capabilityId, cliKind)` on every request: pausing a CLI or
 *   revoking authorization takes effect immediately with HTTP 403 (no CLI restart needed).
 * - Automatically attaches OAuth Bearer tokens (with Single-Flight refresh + 1 retry on 401)
 *   or encrypted vault HTTP headers before forwarding to the real upstream MCP endpoint.
 * - Transparently forwards HTTP JSON-RPC, SSE streams, and `Mcp-Session-Id` headers.
 */

export interface ProxyUpstreamTarget {
  url: string
  baseHeaders?: Record<string, string>
}

export interface McpAuthProxyDeps {
  vault?: CapabilityAuthVault
  oauthBroker?: CapabilityOAuthBroker
  fetcher?: typeof fetch
}

const VALID_CLI_SET = new Set<string>(CAPABILITY_CLI_ORDER)

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length'
])

function safeTokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export class McpAuthProxy {
  private readonly vault: CapabilityAuthVault
  private readonly oauthBroker: CapabilityOAuthBroker
  private readonly fetcher: typeof fetch
  private readonly sessionToken: string = randomBytes(24).toString('hex')
  private readonly upstreams = new Map<string, ProxyUpstreamTarget>()
  private server: Server | null = null
  private port: number | null = null
  private starting: Promise<number> | null = null

  constructor(deps: McpAuthProxyDeps = {}) {
    this.vault = deps.vault ?? capabilityAuthVault
    this.oauthBroker = deps.oauthBroker ?? capabilityOAuthBroker
    this.fetcher = deps.fetcher ?? fetch
  }

  getPort(): number | null {
    return this.port
  }

  registerUpstream(capabilityId: string, target: ProxyUpstreamTarget): void {
    this.upstreams.set(capabilityId, target)
  }

  async ensureStarted(): Promise<number> {
    if (this.port !== null) return this.port
    if (this.starting) return this.starting
    this.starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      server.once('error', (err) => {
        this.starting = null
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          this.starting = null
          reject(new Error('Failed to bind MCP auth loopback proxy'))
          return
        }
        this.server = server
        this.port = addr.port
        resolve(addr.port)
      })
    })
    return this.starting
  }

  /** Registers an upstream target and returns the loopback proxy URL for this `(capabilityId, cliKind)` pair. */
  async proxyUrlFor(capabilityId: string, cliKind: ProfileKind, target: ProxyUpstreamTarget): Promise<string> {
    this.registerUpstream(capabilityId, target)
    const port = await this.ensureStarted()
    return `http://127.0.0.1:${port}/mcp/${this.sessionToken}/${encodeURIComponent(capabilityId)}/${cliKind}`
  }

  /** Synchronous URL builder when the proxy is already started (returns null if not yet running). */
  getProxyUrlSync(capabilityId: string, cliKind: ProfileKind, target: ProxyUpstreamTarget): string | null {
    this.registerUpstream(capabilityId, target)
    if (this.port === null) return null
    return `http://127.0.0.1:${this.port}/mcp/${this.sessionToken}/${encodeURIComponent(capabilityId)}/${cliKind}`
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = null
    this.starting = null
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async resolveAuthHeaders(capabilityId: string, forceRefresh = false): Promise<Record<string, string> | null> {
    const record = this.vault.getRecord(capabilityId)
    if (!record || record.expired) return null
    if (record.oauth?.accessToken) {
      const token = await this.oauthBroker.getValidAccessToken(capabilityId, { forceRefresh })
      if (!token) return null
      const scheme = record.oauth.tokenType || 'Bearer'
      return { Authorization: `${scheme} ${token}` }
    }
    if (record.headers && Object.keys(record.headers).length > 0) {
      return { ...record.headers }
    }
    return {}
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.port ?? 0}`)
    const parts = reqUrl.pathname.split('/').filter(Boolean)
    // Expected: ['mcp', sessionToken, encodedCapabilityId, cliKind, ...rest]
    if (parts.length < 4 || parts[0] !== 'mcp' || !safeTokenEqual(parts[1], this.sessionToken)) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    const capabilityId = decodeURIComponent(parts[2])
    const cliKind = parts[3] as ProfileKind
    if (!VALID_CLI_SET.has(cliKind)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid_cli' }))
      return
    }
    const upstream = this.upstreams.get(capabilityId)
    if (!upstream) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unknown_capability' }))
      return
    }

    // Live check: if revoked, expired, or sharing paused for this CLI -> immediate 403.
    if (!this.vault.isSharedWith(capabilityId, cliKind)) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'sharing_paused_or_revoked', capabilityId, cli: cliKind }))
      return
    }

    const authHeaders = await this.resolveAuthHeaders(capabilityId, false)
    if (!authHeaders) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'authorization_expired', capabilityId }))
      return
    }

    const method = (req.method ?? 'POST').toUpperCase()
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const bodyBuf = hasBody ? await readRequestBody(req) : undefined

    const extraPath = parts.slice(4).join('/')
    const targetUrl = new URL(upstream.url)
    if (extraPath) {
      targetUrl.pathname = `${targetUrl.pathname.replace(/\/+$/u, '')}/${extraPath}`
    }
    if (reqUrl.search) targetUrl.search = reqUrl.search

    const buildHeaders = (injectedAuth: Record<string, string>): Record<string, string> => {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (!v || HOP_BY_HOP.has(k.toLowerCase())) continue
        out[k] = Array.isArray(v) ? v.join(', ') : v
      }
      if (upstream.baseHeaders) {
        for (const [k, v] of Object.entries(upstream.baseHeaders)) {
          // Do not forward unexpanded `${VAR}` placeholders when vault overrides them.
          if (!/\$\{[A-Z0-9_]+\}/u.test(v)) out[k] = v
        }
      }
      for (const [k, v] of Object.entries(injectedAuth)) out[k] = v
      return out
    }

    try {
      let upstreamRes = await this.fetcher(targetUrl.toString(), {
        method,
        headers: buildHeaders(authHeaders),
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined
      })

      // Upstream 401 on OAuth -> single-flight silent refresh + retry once.
      if (upstreamRes.status === 401) {
        const record = this.vault.getRecord(capabilityId)
        if (record?.oauth?.refreshToken) {
          const refreshed = await this.resolveAuthHeaders(capabilityId, true)
          if (refreshed) {
            upstreamRes = await this.fetcher(targetUrl.toString(), {
              method,
              headers: buildHeaders(refreshed),
              body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined
            })
          }
        }
      }

      const resHeaders: Record<string, string> = {}
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP.has(key.toLowerCase())) resHeaders[key] = value
      })
      res.writeHead(upstreamRes.status, resHeaders)
      if (!upstreamRes.body) {
        res.end()
        return
      }
      const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream)
      nodeStream.pipe(res)
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end()
      })
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'upstream_unreachable', detail: error instanceof Error ? error.message : String(error) }))
    }
  }
}

export function createMcpAuthProxy(deps?: McpAuthProxyDeps): McpAuthProxy {
  return new McpAuthProxy(deps)
}

export const mcpAuthProxy = new McpAuthProxy()
