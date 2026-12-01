import { connect, isIP, Socket } from 'node:net'

export class UpstreamDialError extends Error {
  constructor(message: string, readonly status: 403 | 502 = 502, readonly code?: string, readonly httpStatus?: number) {
    super(message)
    this.name = 'UpstreamDialError'
  }
}

export interface Upstream {
  scheme: 'http' | 'socks5' | 'socks5h'
  host: string
  port: number
  username: string
  password: string
}

export function parseUpstream(value: string): Upstream {
  const url = new URL(value)
  const scheme = url.protocol.slice(0, -1)
  if (scheme !== 'http' && scheme !== 'socks5' && scheme !== 'socks5h') throw new Error('Unsupported upstream proxy scheme')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  // Require a numeric proxy endpoint, so even connecting to the proxy cannot trigger local DNS.
  if (!isIP(host) || (url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('Use a numeric IP address for the upstream proxy')
  }
  const port = Number(url.port || (scheme === 'http' ? 80 : 1080))
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid upstream proxy port')
  return { scheme, host, port, username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
}

export function assertPublicTarget(host: string, port: number): void {
  const normalized = host.toLowerCase().replace(/\.$/, '')
  const ipv4 = isIP(normalized) === 4
  const [a, b, c] = normalized.split('.').map(Number)
  const reserved = ipv4 && (a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
  const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.test(normalized) &&
    !/\.(?:localhost|local|internal|lan|home|arpa|invalid|test|onion)$/.test(normalized)
  if (reserved || (!ipv4 && !domain) || host.length > 253 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UpstreamDialError('Destination is forbidden', 403, 'TARGET_FORBIDDEN')
  }
}

export type DialUpstream = (upstream: Upstream, host: string, port: number, signal?: AbortSignal) => Promise<Socket>

function readHandshake(socket: Socket, complete: (buffer: Buffer) => number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const cleanup = (): void => {
      socket.pause()
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onError = (error: Error): void => { cleanup(); reject(error) }
    const onClose = (): void => onError(new UpstreamDialError('Upstream closed during handshake', 502, 'UPSTREAM_CLOSED'))
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      try {
        const length = complete(buffer)
        if (length > 0 && buffer.length >= length) {
          cleanup()
          const rest = buffer.subarray(length)
          if (rest.length) socket.unshift(rest)
          resolve(buffer.subarray(0, length))
        } else if (buffer.length > 16384) onError(new Error('Upstream handshake exceeded size limit'))
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
    socket.on('error', onError)
    socket.once('close', onClose)
    socket.on('data', onData)
    socket.resume()
    if (socket.destroyed) onClose()
  })
}

async function socksHandshake(socket: Socket, upstream: Upstream, host: string, port: number): Promise<void> {
  const auth = !!(upstream.username || upstream.password)
  socket.write(Buffer.from([5, 1, auth ? 2 : 0]))
  const method = await readHandshake(socket, () => 2)
  if (method[0] !== 5 || method[1] !== (auth ? 2 : 0)) throw new Error('SOCKS5 authentication method rejected')
  if (auth) {
    const user = Buffer.from(upstream.username)
    const pass = Buffer.from(upstream.password)
    if (!user.length || user.length > 255 || !pass.length || pass.length > 255) throw new Error('Invalid SOCKS5 credentials')
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]))
    const reply = await readHandshake(socket, () => 2)
    if (reply[0] !== 1 || reply[1] !== 0) throw new Error('SOCKS5 authentication rejected')
  }
  const name = Buffer.from(host, 'ascii')
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
  await readHandshake(socket, (buffer) => {
    if (buffer.length < 5) return 0
    if (buffer[0] !== 5 || buffer[2] !== 0) throw new Error('Invalid SOCKS5 response')
    if (buffer[1] !== 0) throw new UpstreamDialError('SOCKS5 tunnel rejected', 502, `SOCKS5_REPLY_${buffer[1]}`)
    switch (buffer[3]) {
      case 1: return 10
      case 3: return 7 + buffer[4]
      case 4: return 22
      default: throw new Error('Invalid SOCKS5 response')
    }
  })
}

export const dialUpstream: DialUpstream = async (upstream, host, port, signal) => {
  assertPublicTarget(host, port)
  if (!isIP(upstream.host)) throw new UpstreamDialError('Upstream proxy must use a numeric IP address')
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000)
  if (deadline.aborted) throw new UpstreamDialError('Upstream dial cancelled')
  const socket = connect({ host: upstream.host, port: upstream.port })
  // Own errors during the handoff between handshake readers and the caller.
  socket.on('error', () => {})
  const abort = (): void => { socket.destroy() }
  deadline.addEventListener('abort', abort, { once: true })
  try {
    if (upstream.scheme === 'http') {
      const authority = `${host}:${port}`
      const credentials = upstream.username || upstream.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${upstream.username}:${upstream.password}`).toString('base64')}\r\n` : ''
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${credentials}\r\n`)
      const reply = await readHandshake(socket, (buffer) => {
        const end = buffer.indexOf('\r\n\r\n')
        if (end > 16384) throw new Error('Upstream response exceeded size limit')
        return end < 0 ? 0 : end + 4
      })
      const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(reply.toString('latin1'))?.[1])
      if (status !== 200) throw new UpstreamDialError('HTTP upstream tunnel rejected', 502, 'PROXY_CONNECT_REJECTED', status || undefined)
    } else {
      await socksHandshake(socket, upstream, host, port)
    }
    if (socket.destroyed || deadline.aborted) throw new Error('Upstream tunnel closed')
    return socket
  } catch (error) {
    socket.destroy()
    if (deadline.aborted) throw new UpstreamDialError(signal?.aborted && signal.reason?.name !== 'TimeoutError'
      ? 'Upstream dial cancelled' : 'Upstream dial timed out', 502, signal?.aborted && signal.reason?.name !== 'TimeoutError' ? 'ABORT_ERR' : 'ETIMEDOUT')
    if (error instanceof UpstreamDialError) throw error
    throw new UpstreamDialError('Upstream tunnel failed', 502, (error as NodeJS.ErrnoException).code)
  } finally {
    deadline.removeEventListener('abort', abort)
  }
}
