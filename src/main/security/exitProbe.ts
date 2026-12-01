import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { ExitProfile } from '@shared/claudeSecurity'
import { dialUpstream, type DialUpstream, type Upstream } from './upstreamDialer'

export type ProbeFetcher = (upstream: Upstream, url: string, signal?: AbortSignal) => Promise<string>

interface TunnelRequestOptions {
  signal?: AbortSignal
  timeout?: number
  maxBytes?: number
  headers?: Record<string, string>
  body?: string
  dial?: DialUpstream
}

interface TunnelResponse {
  status: number
  text: string
  headers: Record<string, string>
}

// Supplying createConnection without an Agent makes Node use this exact tunnel.
export async function requestOverTunnel(upstream: Upstream, endpoint: string, options: TunnelRequestOptions = {}): Promise<TunnelResponse> {
  const url = new URL(endpoint)
  const secure = url.protocol === 'https:'
  if (!secure && url.protocol !== 'http:') throw new Error('Unsupported tunnel protocol')
  const timeout = AbortSignal.timeout(options.timeout ?? 5000)
  const deadline = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const port = Number(url.port || (secure ? 443 : 80))
  const raw = await (options.dial ?? dialUpstream)(upstream, url.hostname, port, deadline)
  let socket: Socket = raw
  try {
    deadline.throwIfAborted()
    if (secure) {
      socket = tlsConnect({ socket: raw, servername: url.hostname, rejectUnauthorized: true })
      socket.on('error', () => {})
    }
    return await new Promise<TunnelResponse>((resolve, reject) => {
      const req = (secure ? httpsRequest : httpRequest)({
        host: url.hostname, port, path: url.pathname + url.search, signal: deadline,
        method: options.body === undefined ? 'GET' : 'POST',
        createConnection: () => socket, headers: { ...options.headers, Connection: 'close' }
      }, (res) => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('error', reject)
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > (options.maxBytes ?? 65536)) req.destroy(new Error('Tunnel response exceeded size limit'))
          else chunks.push(chunk)
        })
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
          headers: Object.fromEntries(Object.entries(res.headers).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, Array.isArray(value) ? value.join(', ') : value]]))
        }))
      })
      req.on('error', reject)
      req.once('socket', () => socket.resume())
      req.end(options.body)
    })
  } catch (error) {
    if (timeout.aborted && !options.signal?.aborted) throw new Error('Tunnel request timed out')
    throw error
  } finally {
    socket.destroy()
    raw.destroy()
  }
}

export function createProbeFetcher(dial: DialUpstream = dialUpstream, timeout = 5000): ProbeFetcher {
  return async (upstream, endpoint, signal) => {
    const response = await requestOverTunnel(upstream, endpoint, { dial, signal, timeout })
    if (response.status !== 200) throw new Error(`Probe HTTP status ${response.status}`)
    return response.text
  }
}

export const createProbe = (fetch: ProbeFetcher = createProbeFetcher(), endpoints = {
  trace: 'https://www.cloudflare.com/cdn-cgi/trace',
  json: 'https://ipwho.is/',
  ipv6: 'https://api6.ipify.org?format=json',
  dns: 'https://dns.google/resolve?name=www.example.com&type=A&edns_client_subnet=0.0.0.0%2F0',
  reputation: 'https://ipwho.is/?fields=success,ip,security'
}) => {
  const profile = (ip: unknown, country: unknown, source: string): ExitProfile => {
    if (typeof ip !== 'string' || !isIP(ip) || typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || country === 'XX') {
      throw new Error('Invalid exit profile')
    }
    return { ip, country, source, probedAt: Date.now() }
  }

  async function exit(upstream: Upstream, signal?: AbortSignal, enrich = false): Promise<ExitProfile> {
    const trace = fetch(upstream, endpoints.trace, signal).then((body) => {
      const values = new URLSearchParams(body.trim().replace(/\r?\n/g, '&'))
      const result = profile(values.get('ip'), values.get('loc'), 'Cloudflare')
      const timezone = COLO_TIMEZONE[values.get('colo') ?? '']
      return timezone ? { ...result, timezone } : result
    })
    const readJson = async (): Promise<ExitProfile> => {
      const data = JSON.parse(await fetch(upstream, endpoints.json, signal))
      if (data.success === false) throw new Error('Exit lookup failed')
      return {
        ...profile(data.ip, data.country_code ?? data.country, 'IP lookup'),
        city: typeof data.city === 'string' ? data.city : undefined,
        region: typeof data.region_code === 'string' ? data.region_code : undefined,
        asn: data.connection?.asn ? `AS${data.connection.asn}` : undefined,
        timezone: typeof data.timezone?.id === 'string' ? data.timezone.id : undefined
      }
    }
    if (!enrich) {
      try { return await trace } catch {
        return readJson()
      }
    }
    const [primary, secondary] = await Promise.allSettled([trace, readJson()])
    if (primary.status === 'fulfilled') {
      if (secondary.status === 'fulfilled' && primary.value.ip === secondary.value.ip &&
        primary.value.country === secondary.value.country) return { ...primary.value, ...secondary.value, timezone: secondary.value.timezone ?? primary.value.timezone, source: 'Cloudflare + IP lookup' }
      return primary.value
    }
    if (secondary.status === 'fulfilled') return secondary.value
    throw primary.reason
  }

  async function leaks(upstream: Upstream, signal?: AbortSignal) {
    const [ipv6, dns] = await Promise.allSettled([
      fetch(upstream, endpoints.ipv6, signal).then((body) => {
        const ip: unknown = JSON.parse(body).ip
        if (typeof ip !== 'string' || isIP(ip) !== 6) throw new Error('Unexpected IPv6 response')
        return ip
      }),
      fetch(upstream, endpoints.dns, signal).then((body) => {
        const data = JSON.parse(body)
        if (data.Status !== 0 || !Array.isArray(data.Answer) || !data.Answer.some((record: { type?: number; data?: string }) => record?.type === 1 && typeof record.data === 'string' && isIP(record.data) === 4)) {
          throw new Error('No usable DNS response')
        }
      })
    ])
    return { ipv6: ipv6.status === 'fulfilled' ? ipv6.value : null, dns: dns.status === 'fulfilled' }
  }

  async function reputation(upstream: Upstream, signal?: AbortSignal): Promise<'pass' | 'warn' | 'skipped'> {
    try {
      const data = JSON.parse(await fetch(upstream, endpoints.reputation, signal))
      if (!data.security || data.success === false) return 'skipped'
      return data.security.proxy || data.security.hosting || data.security.tor || data.security.vpn ? 'warn' : 'pass'
    } catch {
      return 'skipped'
    }
  }
  return { exit, leaks, reputation }
}

const COLO_TIMEZONE: Record<string, string> = {
  LAX: 'America/Los_Angeles', SJC: 'America/Los_Angeles', SFO: 'America/Los_Angeles', SEA: 'America/Los_Angeles',
  EWR: 'America/New_York', JFK: 'America/New_York', IAD: 'America/New_York', ATL: 'America/New_York',
  ORD: 'America/Chicago', DFW: 'America/Chicago', DEN: 'America/Denver',
  YYZ: 'America/Toronto', YVR: 'America/Vancouver', SYD: 'Australia/Sydney', PER: 'Australia/Perth'
}
const COUNTRY_TIMEZONE: Record<string, string> = {
  DE: 'Europe/Berlin', FR: 'Europe/Paris', GB: 'Europe/London', JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul', SG: 'Asia/Singapore', TW: 'Asia/Taipei', NL: 'Europe/Amsterdam'
}
export function exitTimezone(exit: ExitProfile | null): string {
  try {
    if (exit?.timezone && /^[A-Za-z0-9_+/-]+$/.test(exit.timezone)) {
      return new Intl.DateTimeFormat('en', { timeZone: exit.timezone }).resolvedOptions().timeZone
    }
  } catch { /* fallback for unknown IANA zones */ }
  return (exit?.country && COUNTRY_TIMEZONE[exit.country]) || 'UTC'
}
