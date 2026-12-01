import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { networkInterfaces } from 'node:os'
import { isIP, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { ExitProfile, ProbeAttempt } from '@shared/claudeSecurity'
import { assertPublicTarget, dialUpstream, UpstreamDialError, type DialUpstream, type Upstream } from './upstreamDialer'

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
    if (response.status !== 200) throw Object.assign(new Error('Probe endpoint rejected the request'), { httpStatus: response.status })
    return response.text
  }
}

export interface DetailedExit {
  profile: ExitProfile | null
  reputation?: 'pass' | 'warn' | 'skipped'
  durationMs: number
  attempts: ProbeAttempt[]
}

export interface LeakProbeResult {
  ipv6Status: 'blocked' | 'tunneled_ok' | 'leak_detected' | 'probe_unavailable'
  ipv6: string | null
  ipv6Error?: string
  ipv6ErrorCode?: string
  dnsStatus: 'ok' | 'leak_detected' | 'probe_unavailable'
  dnsAnswers?: string[]
  dnsError?: string
  durationMs: number
  attempts: ProbeAttempt[]
}

const BLOCKED_IPV6_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT',
  'TARGET_FORBIDDEN', 'SOCKS5_REPLY_2', 'SOCKS5_REPLY_3', 'SOCKS5_REPLY_4', 'SOCKS5_REPLY_5', 'SOCKS5_REPLY_8'
])
const PROBE_ERROR_CODES = new Set([...BLOCKED_IPV6_CODES, 'ETIMEDOUT', 'ETLS', 'ABORT_ERR',
  'PROXY_CONNECT_REJECTED', 'UPSTREAM_CLOSED', 'INVALID_RESPONSE', 'DNS_RCODE'])

export function describeProbeError(error: unknown): Pick<ProbeAttempt, 'error' | 'errorCode' | 'httpStatus'> {
  const cause = error as { code?: string; httpStatus?: number; name?: string; message?: string } | null
  const message = typeof cause?.message === 'string' ? cause.message : ''
  const status = cause?.httpStatus ?? Number(/\bHTTP (?:status )?(\d{3})\b/.exec(message)?.[1])
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
  let errorCode = cause?.code && PROBE_ERROR_CODES.has(cause.code) ? cause.code : undefined
  if (!errorCode && /timed out|timeout/i.test(message)) errorCode = 'ETIMEDOUT'
  if (!errorCode && cause?.name === 'SyntaxError') errorCode = 'INVALID_RESPONSE'
  if (!errorCode && /^(?:ERR_TLS_|CERT_|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(cause?.code ?? '')) errorCode = 'ETLS'
  const errorText = httpStatus ? `${error instanceof UpstreamDialError ? 'Proxy CONNECT' : 'Probe endpoint'} HTTP ${httpStatus}` :
    errorCode === 'ETIMEDOUT' ? 'Timed out' :
    errorCode === 'INVALID_RESPONSE' ? 'Invalid probe response' :
    errorCode === 'DNS_RCODE' ? message.match(/^DNS RCODE \d+$/)?.[0] ?? 'DNS query failed' : errorCode ?? 'Tunnel connection failed'
  return { error: errorText, errorCode: errorCode ?? (httpStatus ? 'HTTP_ERROR' : 'PROBE_FAILED'), httpStatus }
}

function canonicalPublicIpv6(ip: unknown): string | null {
  if (typeof ip !== 'string' || isIP(ip) !== 6 || !/^[23]/.test(ip)) return null
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1)
}

const localIpv6 = (): string[] => Object.values(networkInterfaces()).flatMap((entries) =>
  (entries ?? []).filter((entry) => !entry.internal && entry.family === 'IPv6').map((entry) => entry.address))

const defaultEndpoints = {
  trace: 'https://www.cloudflare.com/cdn-cgi/trace',
  json: 'https://ipwho.is/',
  ipv6: 'https://api6.ipify.org?format=json',
  dns: 'https://dns.google/resolve?name=www.example.com&type=A&edns_client_subnet=0.0.0.0%2F0',
  reputation: 'https://ipwho.is/?fields=success,ip,security'
}

const invalidResponse = () => Object.assign(new Error('Invalid probe response'), { code: 'INVALID_RESPONSE' })
const displayText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100) : undefined

export function parseIpWhoReputation(data: unknown): 'pass' | 'warn' | 'skipped' {
  if (!data || typeof data !== 'object') return 'skipped'
  const record = data as { success?: boolean; security?: { proxy?: unknown; hosting?: unknown; tor?: unknown; vpn?: unknown } }
  if (record.success === false || !record.security || typeof record.security !== 'object') return 'skipped'
  const { proxy, hosting, tor, vpn } = record.security
  return proxy || hosting || tor || vpn ? 'warn' : 'pass'
}

export const createProbe = (fetch: ProbeFetcher = createProbeFetcher(), endpoints = defaultEndpoints,
  getLocalIpv6: () => readonly string[] = localIpv6) => {
  const profile = (ip: unknown, country: unknown, source: string): ExitProfile => {
    if (typeof ip !== 'string' || !isIP(ip) || typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || country === 'XX') {
      throw invalidResponse()
    }
    return { ip, country, source, probedAt: Date.now() }
  }

  async function measure<T>(source: string, run: () => Promise<T>): Promise<{ value: T | null; attempt: ProbeAttempt }> {
    const started = performance.now()
    try {
      const value = await run()
      return { value, attempt: { source, ok: true, httpStatus: 200, durationMs: Math.round(performance.now() - started) } }
    } catch (error) {
      return { value: null, attempt: { source, ok: false, ...describeProbeError(error), durationMs: Math.round(performance.now() - started) } }
    }
  }

  async function exitDetailed(upstream: Upstream, signal?: AbortSignal, enrich = false): Promise<DetailedExit> {
    const started = performance.now()
    const trace = measure('Cloudflare', async () => {
      const body = await fetch(upstream, endpoints.trace, signal)
      const values = new URLSearchParams(body.trim().replace(/\r?\n/g, '&'))
      const result = profile(values.get('ip'), values.get('loc'), 'Cloudflare')
      const timezone = COLO_TIMEZONE[values.get('colo') ?? '']
      return timezone ? { ...result, timezone } : result
    })
    const readJson = () => measure('ipwho.is', async () => {
      const data = JSON.parse(await fetch(upstream, endpoints.json, signal))
      if (!data || data.success === false) throw invalidResponse()
      return {
        profile: {
          ...profile(data.ip, data.country_code ?? data.country, 'ipwho.is'),
          city: displayText(data.city), region: displayText(data.region_code),
          asn: Number.isSafeInteger(data.connection?.asn) ? `AS${data.connection.asn}` : undefined,
          timezone: displayText(data.timezone?.id)
        },
        reputation: parseIpWhoReputation(data)
      }
    })
    const [primary, secondary] = enrich ? await Promise.all([trace, readJson()]) : [await trace, undefined]
    const backup = secondary ?? (!primary.value ? await readJson() : undefined)
    const backupProfile = backup?.value?.profile ?? null
    let result = primary.value ?? backupProfile
    if (primary.value && backupProfile && primary.value.ip === backupProfile.ip && primary.value.country === backupProfile.country) {
      result = { ...primary.value, ...backupProfile, timezone: backupProfile.timezone ?? primary.value.timezone, source: 'Cloudflare + ipwho.is' }
    }
    return {
      profile: result, reputation: backup?.value?.reputation,
      durationMs: Math.round(performance.now() - started), attempts: [primary.attempt, ...(backup ? [backup.attempt] : [])]
    }
  }

  async function exit(upstream: Upstream, signal?: AbortSignal, enrich = false): Promise<ExitProfile> {
    const result = await exitDetailed(upstream, signal, enrich)
    if (result.profile) return result.profile
    throw new Error(result.attempts.map(({ source, error }) => `${source}: ${error}`).join(' / '))
  }

  async function leaks(upstream: Upstream, signal?: AbortSignal): Promise<LeakProbeResult> {
    const started = performance.now()
    const [v6, dns] = await Promise.all([
      measure('ipify IPv6', async () => {
        const ip = canonicalPublicIpv6(JSON.parse(await fetch(upstream, endpoints.ipv6, signal))?.ip)
        if (!ip) throw invalidResponse()
        return ip
      }),
      measure('Google DoH', async () => {
        const data = JSON.parse(await fetch(upstream, endpoints.dns, signal))
        if (Number.isInteger(data?.Status) && data.Status !== 0) {
          throw Object.assign(new Error(`DNS RCODE ${data.Status}`), { code: 'DNS_RCODE' })
        }
        const answers: string[] = Array.isArray(data?.Answer) ? data.Answer.flatMap((record: { type?: number; data?: string }) =>
          record?.type === 1 && typeof record.data === 'string' && isIP(record.data) === 4 ? [record.data] : []) : []
        if (data?.Status !== 0 || !answers.length) throw invalidResponse()
        const blocked = answers.some((ip) => {
          try { assertPublicTarget(ip, 443); return false } catch { return true }
        })
        return { answers, blocked }
      })
    ])
    const { errorCode, httpStatus } = v6.attempt
    const ipv6Status = v6.value ? getLocalIpv6().some((address) => canonicalPublicIpv6(address) === v6.value) ? 'leak_detected' : 'tunneled_ok' :
      (errorCode && BLOCKED_IPV6_CODES.has(errorCode)) ||
        (errorCode === 'PROXY_CONNECT_REJECTED' && (httpStatus === 403 || httpStatus === 502)) ? 'blocked' : 'probe_unavailable'
    return {
      ipv6: v6.value, ipv6Status, ipv6Error: v6.attempt.error, ipv6ErrorCode: errorCode,
      dnsStatus: dns.value ? dns.value.blocked ? 'leak_detected' : 'ok' : 'probe_unavailable',
      dnsAnswers: dns.value?.answers, dnsError: dns.attempt.error, durationMs: Math.round(performance.now() - started),
      attempts: [v6.attempt, dns.attempt]
    }
  }

  async function reputation(upstream: Upstream, signal?: AbortSignal): Promise<'pass' | 'warn' | 'skipped'> {
    try {
      return parseIpWhoReputation(JSON.parse(await fetch(upstream, endpoints.reputation, signal)))
    } catch {
      return 'skipped'
    }
  }
  return { exit, exitDetailed, leaks, reputation }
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
