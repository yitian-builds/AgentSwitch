import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, request, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { assertPublicTarget, dialUpstream, type DialUpstream, type Upstream } from './upstreamDialer'

export const GUARD_LEASE_MS = 90_000

export function guardProxySecret(env: NodeJS.ProcessEnv): string | undefined {
  return env.HTTPS_PROXY?.match(/^http:\/\/agentswitch:([0-9a-f]{32})@127\.0\.0\.1:\d+$/)?.[1]
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const dropped = new Set([
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
    ...(headers.connection?.toLowerCase().split(',').map((name) => name.trim()) ?? [])
  ])
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name)))
}

export class LocalGuardProxy {
  private readonly secret = randomBytes(16).toString('hex')
  private readonly activeSockets = new Set<Socket>()
  private pending = new AbortController()
  private expires = 0
  private watchdog?: NodeJS.Timeout
  private drillToken?: string
  private stopped = false
  private portNumber: number | null = null
  private readonly server = createServer({ headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 },
    (req, res) => {
      void this.handleHttp(req, res).catch(() => req.socket.destroy())
    })

  constructor(
    private readonly upstream: Upstream,
    private readonly onTrip: (reason: string) => void = () => {},
    private readonly requireAuth = true,
    private readonly dial: DialUpstream = dialUpstream
  ) {
    this.server.on('connection', (socket) => this.track(socket))
    this.server.on('connect', (req, socket: Socket, head) => {
      void this.handleConnect(req.url ?? '', req.headers['proxy-authorization'], req.headers['x-agentswitch-drill'], socket, head)
        .catch(() => socket.destroy())
    })
    this.server.on('error', () => this.trip('listener_error'))
  }

  get port(): number | null { return this.portNumber }
  get authorization(): string {
    return `Basic ${Buffer.from(`agentswitch:${this.secret}`).toString('base64')}`
  }
  get url(): string {
    if (!this.port) throw new Error('Guard listener is unavailable')
    const credentials = this.requireAuth ? `agentswitch:${this.secret}@` : ''
    return `http://${credentials}127.0.0.1:${this.port}`
  }
  get leaseRemainingMs(): number { return Math.max(0, this.expires - performance.now()) }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.server.off('listening', onListen)
        this.server.off('error', onError)
        this.server.off('close', onClose)
      }
      const onError = (error: Error): void => { cleanup(); reject(error) }
      const onClose = (): void => onError(new Error('Guard listener closed before binding'))
      const onListen = (): void => {
        cleanup()
        const address = this.server.address()
        if (this.stopped || !address || typeof address === 'string') {
          this.server.close()
          reject(new Error('Guard listener was stopped'))
          return
        }
        this.portNumber = address.port
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('close', onClose)
      this.server.once('listening', onListen)
      this.server.listen({ host: '127.0.0.1', port: 0, exclusive: true })
    })
  }

  isLeaseValid(): boolean { return !this.stopped && this.leaseRemainingMs > 0 }

  recoverLease(ttlMs = GUARD_LEASE_MS): void {
    if (this.stopped || !this.port) throw new Error('Guard listener is unavailable')
    clearTimeout(this.watchdog)
    this.expires = performance.now() + ttlMs
    const expire = (): void => {
      const remaining = this.leaseRemainingMs
      if (remaining === 0) this.trip('lease_expired')
      else this.watchdog = setTimeout(expire, Math.ceil(remaining)).unref()
    }
    this.watchdog = setTimeout(expire, ttlMs).unref()
  }

  trip(reason: string): void {
    clearTimeout(this.watchdog)
    this.expires = 0
    this.pending.abort()
    this.pending = new AbortController()
    for (const socket of this.activeSockets) socket.destroy()
    this.activeSockets.clear()
    if (!this.stopped) this.onTrip(reason)
  }

  stop(): void {
    this.stopped = true
    this.trip('stopped')
    this.server.close()
    this.portNumber = null
  }

  private track(socket: Socket): void {
    this.activeSockets.add(socket)
    socket.once('close', () => this.activeSockets.delete(socket))
    socket.on('error', () => socket.destroy())
  }

  private trackUpstream(socket: Socket): void {
    this.track(socket)
  }

  private authorized(value: string | undefined): boolean {
    if (!this.requireAuth) return true
    if (!value || !/^Basic /i.test(value) || value.length !== this.authorization.length) return false
    const offered = Buffer.from(value.slice(6))
    const expected = Buffer.from(this.authorization.slice(6))
    return offered.length === expected.length && timingSafeEqual(offered, expected)
  }

  private respond(socket: Socket, status: number): void {
    if (socket.destroyed) return
    const auth = status === 407 ? 'Proxy-Authenticate: Basic realm="AgentSwitch-Guard"\r\n' : ''
    socket.resume()
    const timer = setTimeout(() => socket.destroy(), 1000).unref()
    socket.once('close', () => clearTimeout(timer))
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${auth}Content-Length: 0\r\nConnection: close\r\n\r\n`, () => {
      socket.destroy()
    })
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const respond = (status: number): void => {
      if (res.destroyed) return
      res.setHeader('Connection', 'close')
      if (status === 407) res.setHeader('Proxy-Authenticate', 'Basic realm="AgentSwitch-Guard"')
      res.writeHead(status).end()
    }
    if (!this.authorized(req.headers['proxy-authorization'])) return respond(407)
    let target: URL
    try {
      target = new URL(req.url ?? '')
      if (target.protocol !== 'http:' || target.username || target.password || target.hash) return respond(403)
      assertPublicTarget(target.hostname, Number(target.port || 80))
    } catch { return respond(403) }
    if (!this.isLeaseValid()) return respond(503)

    const generation = this.pending.signal
    const disconnect = new AbortController()
    const abort = () => disconnect.abort()
    res.once('close', abort)
    res.once('error', abort)
    req.once('error', abort)
    const signal = AbortSignal.any([generation, disconnect.signal])
    let upstream: Socket
    try {
      upstream = await this.dial(this.upstream, target.hostname, Number(target.port || 80), signal)
    } catch {
      return respond(generation.aborted || !this.isLeaseValid() ? 503 : 502)
    }
    if (req.socket.destroyed || signal.aborted || !this.isLeaseValid()) {
      upstream.destroy()
      return respond(503)
    }

    this.trackUpstream(upstream)
    res.once('close', () => upstream.destroy())
    const outgoing = request({
      host: target.hostname, port: Number(target.port || 80), path: target.pathname + target.search,
      method: req.method, signal, createConnection: () => upstream,
      headers: { ...forwardHeaders(req.headers), Host: target.host, Connection: 'close' }
    }, (incoming) => {
      if (signal.aborted || !this.isLeaseValid()) { upstream.destroy(); return respond(503) }
      res.writeHead(incoming.statusCode ?? 502, { ...forwardHeaders(incoming.headers), Connection: 'close' })
      incoming.on('error', () => res.destroy())
      incoming.pipe(res)
    })
    outgoing.once('socket', () => upstream.resume())
    outgoing.once('error', () => {
      if (res.headersSent) res.destroy()
      else respond(generation.aborted || !this.isLeaseValid() ? 503 : 502)
      upstream.destroy()
    })
    req.pipe(outgoing)
  }

  private async handleConnect(authority: string, auth: string | undefined, drill: string | string[] | undefined, client: Socket, head: Buffer): Promise<void> {
    client.pause()
    if (!this.authorized(auth)) return this.respond(client, 407)
    const match = /^([^:]+):(\d{1,5})$/.exec(authority)
    if (!match) return this.respond(client, 403)
    const [, host, rawPort] = match
    const port = Number(rawPort)
    try { assertPublicTarget(host, port) } catch { return this.respond(client, 403) }
    const simulatedFailure = !!drill && drill === this.drillToken
    if (simulatedFailure) this.drillToken = undefined
    if (!simulatedFailure && !this.isLeaseValid()) return this.respond(client, 503)

    const generation = this.pending.signal
    const disconnect = new AbortController()
    const abort = (): void => disconnect.abort()
    client.once('close', abort)
    let upstream: Socket
    try {
      if (simulatedFailure) throw new Error('Simulated upstream failure')
      upstream = await this.dial(this.upstream, host, port, AbortSignal.any([generation, disconnect.signal]))
    } catch {
      return this.respond(client, !simulatedFailure && (generation.aborted || !this.isLeaseValid()) ? 503 : 502)
    } finally {
      client.off('close', abort)
    }
    if (client.destroyed || generation.aborted || !this.isLeaseValid()) {
      upstream.destroy()
      return this.respond(client, 503)
    }
    this.trackUpstream(upstream)
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    if (head.length) client.unshift(head)
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    client.pipe(upstream)
    upstream.pipe(client)
  }

  async runFailClosedDrill(): Promise<void> {
    if (!this.port || this.isLeaseValid()) throw new Error('Fail-closed drill requires a locked Guard')
    const check = (token?: string): Promise<number> => new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: this.port!, method: 'CONNECT', path: 'www.example.com:443',
        agent: false, signal: AbortSignal.timeout(3000), headers: {
          'Proxy-Authorization': this.authorization, ...(token ? { 'X-AgentSwitch-Drill': token } : {})
        }
      })
      req.on('error', reject)
      req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0) })
      req.end()
    })
    if (await check() !== 503) throw new Error('Locked Guard did not reject CONNECT')
    const token = this.drillToken = randomBytes(16).toString('hex')
    try {
      if (await check(token) !== 502) throw new Error('Guard did not fail closed on simulated upstream failure')
    } finally {
      this.drillToken = undefined
    }
  }
}
