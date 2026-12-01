import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProbeFetcher } from './exitProbe'
import { GUARD_LEASE_MS, LocalGuardProxy } from './localGuardProxy'
import { dialUpstream, parseUpstream, type DialUpstream } from './upstreamDialer'

const cleanup: (() => void)[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) close()
})

async function upstreamServer(handler: (socket: Socket) => void, scheme = 'http') {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    handler(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => { for (const socket of sockets) socket.destroy(); server.close() })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock listener unavailable')
  return parseUpstream(`${scheme}://127.0.0.1:${address.port}`)
}

async function guardFor(upstream = parseUpstream('http://127.0.0.1:9'), dial?: DialUpstream, trip?: (reason: string) => void) {
  const guard = new LocalGuardProxy(upstream, trip, true, dial)
  await guard.start()
  cleanup.push(() => guard.stop())
  return guard
}

function clientFor(guard: LocalGuardProxy) {
  const socket = connect(guard.port!, '127.0.0.1')
  socket.on('error', () => socket.destroy())
  cleanup.push(() => socket.destroy())
  return socket
}

function readUntil(socket: Socket, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    const onClose = () => reject(new Error(`Socket closed: ${text}`))
    const onData = (chunk: Buffer) => {
      text += chunk.toString()
      if (text.includes(target)) {
        socket.off('data', onData)
        socket.off('close', onClose)
        resolve(text)
      }
    }
    socket.on('data', onData)
    socket.once('close', onClose)
  })
}

function sendConnect(socket: Socket, auth?: string, authority = 'mock.example.com:443', head = '') {
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n${head}`)
}

async function status(guard: LocalGuardProxy, auth?: string, authority?: string) {
  const client = clientFor(guard)
  const response = readUntil(client, '\r\n\r\n')
  sendConnect(client, auth, authority)
  const head = await response
  client.destroy()
  return Number(head.split(' ')[1])
}

function mockHttpConnect(socket: Socket, ready: (socket: Socket, header: string) => void) {
  let request = ''
  const onData = (chunk: Buffer) => {
    request += chunk.toString()
    if (request.includes('\r\n\r\n')) {
      socket.off('data', onData)
      ready(socket, request)
    }
  }
  socket.on('data', onData)
}

describe('LocalGuardProxy', () => {
  it('rejects unauthenticated, private and unleased requests before dialing', async () => {
    const dial = vi.fn<DialUpstream>()
    const guard = await guardFor(undefined, dial)
    expect(await status(guard)).toBe(407)
    expect(await status(guard, 'Basic wrong')).toBe(407)
    expect(await status(guard, guard.authorization)).toBe(503)
    for (const authority of ['[::1]:443', '[2001:db8::1]:443', '127.0.0.1:443', '10.0.0.1:443',
      'localhost:443', 'foo.local:443', '0x7f.0.0.1:443', '2130706433:443']) {
      expect(await status(guard, guard.authorization, authority)).toBe(403)
    }
    expect(dial).not.toHaveBeenCalled()
  })

  it('passes the isolated drill and returns 502 on real upstream failure without dialing a target directly', async () => {
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, () => socket.end('HTTP/1.1 503 Upstream Failed\r\n\r\n')))
    const dial = vi.fn(dialUpstream)
    const guard = await guardFor(upstream, dial)
    await guard.runFailClosedDrill()
    expect(dial).not.toHaveBeenCalled()
    expect(guard.isLeaseValid()).toBe(false)
    guard.recoverLease()
    expect(await status(guard, guard.authorization)).toBe(502)
    expect(dial).toHaveBeenCalledExactlyOnceWith(upstream, 'mock.example.com', 443, expect.any(AbortSignal))
  })

  it('preserves fragmented upstream headers and post-handshake bytes in both directions', async () => {
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, (tunnel) => {
      tunnel.write('HTTP/1.1 200 Connection Est')
      setTimeout(() => {
        tunnel.write('ablished\r\n\r\nserver-first:')
        tunnel.on('data', (chunk) => tunnel.write(chunk))
      }, 10)
    }))
    const guard = await guardFor(upstream)
    guard.recoverLease()
    const client = clientFor(guard)
    const text = readUntil(client, 'server-first:client-first')
    sendConnect(client, guard.authorization, undefined, 'client-first')
    expect(await text).toBe('HTTP/1.1 200 Connection Established\r\n\r\nserver-first:client-first')
    const later = readUntil(client, 'later')
    client.write('later')
    expect(await later).toBe('later')
  })

  it('uses the SOCKS5 domain address type and preserves the final handshake remainder', async () => {
    const upstream = await upstreamServer((socket) => {
      socket.once('data', (greeting) => {
        expect([...greeting]).toEqual([5, 1, 0])
        socket.write(Buffer.from([5]))
        setTimeout(() => socket.write(Buffer.from([0])), 5)
        socket.once('data', (data) => {
          const request = Buffer.from(data)
          expect([...request.subarray(0, 5)]).toEqual([5, 1, 0, 3, 16])
          expect(request.subarray(5, 21).toString()).toBe('mock.example.com')
          expect(request.readUInt16BE(21)).toBe(443)
          socket.write(Buffer.concat([Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from('socks-data')]))
        })
      })
    }, 'socks5h')
    const guard = await guardFor(upstream)
    guard.recoverLease()
    const client = clientFor(guard)
    const result = readUntil(client, 'socks-data')
    sendConnect(client, guard.authorization)
    expect(await result).toContain('\r\n\r\nsocks-data')
  })

  it('uses Node HTTP framing to decode a chunked response inside the tunnel', async () => {
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, (tunnel, header) => {
      expect(header).toMatch(/^CONNECT mock.example.com:80 /)
      tunnel.write('HTTP/1.1 200 OK\r\n\r\n')
      tunnel.once('data', (data) => {
        expect(data.toString()).toContain('GET /probe?x=1 HTTP/1.1')
        tunnel.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nexit\r\n4\r\n=abc\r\n0\r\n\r\n')
      })
    }))
    await expect(createProbeFetcher()(upstream, 'http://mock.example.com/probe?x=1')).resolves.toBe('exit=abc')
  })

  it('forwards absolute-form HTTP through CONNECT without forwarding proxy credentials', async () => {
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, (tunnel, header) => {
      expect(header).toMatch(/^CONNECT mock.example.com:80 /)
      expect(header).not.toMatch(/Proxy-Authorization/i)
      tunnel.write('HTTP/1.1 200 OK\r\n\r\n')
      tunnel.once('data', (data) => {
        expect(data.toString()).toMatch(/^GET \/health HTTP\/1.1/)
        expect(data.toString()).not.toMatch(/Proxy-Authorization|X-Connection-Only/i)
        tunnel.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nhealthy')
      })
    }))
    const guard = await guardFor(upstream)
    guard.recoverLease()
    const client = clientFor(guard)
    const result = readUntil(client, 'healthy')
    client.write(`GET http://mock.example.com/health HTTP/1.1\r\nHost: mock.example.com\r\nProxy-Authorization: ${guard.authorization}\r\nConnection: X-Connection-Only\r\nX-Connection-Only: ignored\r\n\r\n`)
    expect(await result).toContain('HTTP/1.1 200 OK')
  })

  it('expires a 90-second lease using a monotonic watchdog', async () => {
    const trips = vi.fn()
    const guard = await guardFor(undefined, undefined, trips)
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    guard.recoverLease()
    vi.advanceTimersByTime(GUARD_LEASE_MS - 1)
    expect(guard.isLeaseValid()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(guard.isLeaseValid()).toBe(false)
    expect(trips).toHaveBeenCalledExactlyOnceWith('lease_expired')
  })

  it('trips active tunnels on both sides and reopens the same port with a new lease', async () => {
    const upstreamClosed = vi.fn()
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, (tunnel) => {
      tunnel.on('close', upstreamClosed)
      tunnel.write('HTTP/1.1 200 OK\r\n\r\n')
      tunnel.on('data', (chunk) => tunnel.write(chunk))
    }))
    const guard = await guardFor(upstream)
    const port = guard.port
    guard.recoverLease()
    const client = clientFor(guard)
    const text = readUntil(client, 'before-trip')
    sendConnect(client, guard.authorization, undefined, 'before-trip')
    await text
    const closed = once(client, 'close')
    guard.trip('ip_drift')
    await closed
    await vi.waitFor(() => expect(upstreamClosed).toHaveBeenCalledOnce())
    expect(guard.port).toBe(port)
    expect(await status(guard, guard.authorization)).toBe(503)
    guard.recoverLease()
    expect(await status(guard, guard.authorization)).toBe(200)
  })

  it('discards a dial completed after trip even when a new lease has already been issued', async () => {
    const upstream = await upstreamServer((socket) => mockHttpConnect(socket, (tunnel) => tunnel.write('HTTP/1.1 200 OK\r\n\r\n')))
    let release!: () => void
    const wait = new Promise<void>((resolve) => { release = resolve })
    let delayed: Socket | undefined
    const dial = vi.fn<DialUpstream>(async (proxy, host, port) => {
      delayed = await dialUpstream(proxy, host, port)
      await wait
      return delayed
    })
    const guard = await guardFor(upstream, dial)
    guard.recoverLease()
    const client = clientFor(guard)
    const data = vi.fn()
    client.on('data', data)
    sendConnect(client, guard.authorization)
    await vi.waitFor(() => expect(delayed).toBeDefined())
    const closed = once(client, 'close')
    guard.trip('ip_drift')
    guard.recoverLease()
    release()
    await closed
    await vi.waitFor(() => expect(delayed?.destroyed).toBe(true))
    expect(data).not.toHaveBeenCalled()
  })
})
