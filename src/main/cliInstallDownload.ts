import { session } from 'electron'
import { createWriteStream, rmSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { CliNetworkRoute, CliProxySource } from '@shared/cliInstall'
import {
  CliRouteError,
  classifyNetworkError,
  detectUserProxy,
  type ProxyDetectionDeps,
  type RouteStartCallback
} from './cliInstallProxy'

export const DIRECT_CONNECT_TIMEOUT_MS = 9_000
export const DIRECT_STALL_TIMEOUT_MS = 8_000
export const DIRECT_LOW_SPEED_WINDOW_MS = 10_000
export const DIRECT_LOW_SPEED_MIN_BPS = 5 * 1024 // 5 KB/s
export const PROXY_CONNECT_TIMEOUT_MS = 12_000
export const PROXY_STALL_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 8

export interface StreamDownloadCallbacks {
  onHeaders?: (totalBytes: number | null) => void
  onChunk?: (deltaBytes: number, downloadedBytes: number, totalBytes: number | null) => void
}

export interface DownloadAttemptOptions {
  url: string
  destPath: string
  route: CliNetworkRoute
  proxyUrl?: string | null
  connectTimeoutMs: number
  stallTimeoutMs: number
  lowSpeedWindowMs?: number
  lowSpeedMinBps?: number
  signal: AbortSignal
  callbacks?: StreamDownloadCallbacks
}

export interface DownloadAttemptResult {
  totalBytes: number | null
  downloadedBytes: number
  finalUrl: string
}

export type StreamDownloadTransport = (opts: DownloadAttemptOptions) => Promise<DownloadAttemptResult>

export interface FetchTextAttemptOptions {
  url: string
  route: CliNetworkRoute
  proxyUrl?: string | null
  timeoutMs: number
  signal: AbortSignal
}

export type FetchTextTransport = (opts: FetchTextAttemptOptions) => Promise<string>

export interface CliInstallerNetworkDeps extends ProxyDetectionDeps {
  downloadTransport?: StreamDownloadTransport
  fetchTextTransport?: FetchTextTransport
}

export interface RoutedDownloadResult extends DownloadAttemptResult {
  route: CliNetworkRoute
  proxySource: CliProxySource | null
  proxyUrl: string | null
  fallbackReason: string | null
}

export interface RoutedTextResult {
  text: string
  route: CliNetworkRoute
  proxySource: CliProxySource | null
  proxyUrl: string | null
  fallbackReason: string | null
}

/**
 * Native Node HTTP/HTTPS direct streaming download (bypasses system/env proxies completely).
 * Enforces connect/TTFB timeout, stall fuse, low-speed fuse, and immediate AbortSignal teardown.
 */
function directNodeDownload(opts: DownloadAttemptOptions, redirectsLeft = MAX_REDIRECTS): Promise<DownloadAttemptResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new Error('ERR_ABORTED'))
    let settled = false
    const parsed = new URL(opts.url)
    const requestFn = parsed.protocol === 'http:' ? httpRequest : httpsRequest

    let connectTimer: NodeJS.Timeout | null = null
    let stallTimer: NodeJS.Timeout | null = null
    let lowSpeedTimer: NodeJS.Timeout | null = null
    let outStream: ReturnType<typeof createWriteStream> | null = null
    let activeRes: IncomingMessage | null = null

    const cleanupTimers = () => {
      if (connectTimer) clearTimeout(connectTimer)
      if (stallTimer) clearTimeout(stallTimer)
      if (lowSpeedTimer) clearTimeout(lowSpeedTimer)
      connectTimer = null
      stallTimer = null
      lowSpeedTimer = null
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanupTimers()
      opts.signal.removeEventListener('abort', onAbort)
      try { activeRes?.destroy() } catch { /* ignore */ }
      try { req.destroy() } catch { /* ignore */ }
      try { outStream?.destroy() } catch { /* ignore */ }
      try { rmSync(opts.destPath, { force: true }) } catch { /* ignore */ }
      reject(err)
    }

    const onAbort = () => fail(new Error('ERR_ABORTED'))
    opts.signal.addEventListener('abort', onAbort, { once: true })

    const req = requestFn(
      parsed,
      {
        method: 'GET',
        headers: { 'User-Agent': 'AgentSwitch-CLI-Installer/1.0', Accept: '*/*' }
      },
      (res) => {
        activeRes = res
        if (connectTimer) {
          clearTimeout(connectTimer)
          connectTimer = null
        }

        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (redirectsLeft <= 0) return fail(new Error('Too many redirects'))
          const nextUrl = new URL(res.headers.location, parsed).toString()
          settled = true
          cleanupTimers()
          opts.signal.removeEventListener('abort', onAbort)
          directNodeDownload({ ...opts, url: nextUrl }, redirectsLeft - 1).then(resolve, reject)
          return
        }

        if (status < 200 || status >= 300) {
          res.resume()
          return fail(new Error(`HTTP ${status}`))
        }

        const rawLen = res.headers['content-length']
        const totalBytes = rawLen && Number.isFinite(Number(rawLen)) && Number(rawLen) > 0 ? Number(rawLen) : null
        opts.callbacks?.onHeaders?.(totalBytes)

        outStream = createWriteStream(opts.destPath)
        outStream.on('error', (err) => fail(err))

        let downloadedBytes = 0
        let lowSpeedSince: number | null = null
        let lowSpeedBytesAtStart = 0

        const armStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer)
          stallTimer = setTimeout(() => fail(new Error('STALL_TIMEOUT')), opts.stallTimeoutMs)
        }
        armStallTimer()

        if (opts.lowSpeedWindowMs && opts.lowSpeedMinBps) {
          lowSpeedSince = Date.now()
          lowSpeedBytesAtStart = 0
          lowSpeedTimer = setInterval(() => {
            if (settled || lowSpeedSince === null) return
            const elapsed = Date.now() - lowSpeedSince
            if (elapsed >= opts.lowSpeedWindowMs!) {
              const bps = ((downloadedBytes - lowSpeedBytesAtStart) * 1000) / elapsed
              if (bps < opts.lowSpeedMinBps!) {
                fail(new Error(`LOW_SPEED (${Math.round(bps)} B/s)`))
              } else {
                lowSpeedSince = Date.now()
                lowSpeedBytesAtStart = downloadedBytes
              }
            }
          }, 1000)
        }

        res.on('data', (chunk: Buffer) => {
          if (settled) return
          downloadedBytes += chunk.length
          armStallTimer()
          outStream?.write(chunk)
          opts.callbacks?.onChunk?.(chunk.length, downloadedBytes, totalBytes)
        })

        res.on('error', (err) => fail(err))
        res.on('end', () => {
          if (settled) return
          cleanupTimers()
          outStream?.end(() => {
            if (settled) return
            settled = true
            opts.signal.removeEventListener('abort', onAbort)
            resolve({ totalBytes, downloadedBytes, finalUrl: parsed.toString() })
          })
        })
      }
    )

    connectTimer = setTimeout(() => fail(new Error('CONNECT_TIMEOUT')), opts.connectTimeoutMs)
    req.on('error', (err) => fail(err))
    req.end()
  })
}

async function getProxySession(proxyUrl: string): Promise<Electron.Session> {
  const s = session.fromPartition('cli-installer-proxy', { cache: false })
  await s.setProxy({ proxyRules: proxyUrl })
  return s
}

async function electronProxyDownload(opts: DownloadAttemptOptions): Promise<DownloadAttemptResult> {
  if (opts.signal.aborted) throw new Error('ERR_ABORTED')
  const proxyUrl = opts.proxyUrl
  if (!proxyUrl) throw new Error('Proxy URL missing')

  const proxySession = await getProxySession(proxyUrl)
  const localController = new AbortController()
  const onParentAbort = () => localController.abort()
  opts.signal.addEventListener('abort', onParentAbort, { once: true })

  let connectTimer: NodeJS.Timeout | null = null
  let stallTimer: NodeJS.Timeout | null = null
  let timedOutReason: 'CONNECT_TIMEOUT' | 'STALL_TIMEOUT' | null = null
  const outStream = createWriteStream(opts.destPath)

  const clearAllTimers = () => {
    if (connectTimer) clearTimeout(connectTimer)
    if (stallTimer) clearTimeout(stallTimer)
    connectTimer = null
    stallTimer = null
  }

  try {
    connectTimer = setTimeout(() => {
      timedOutReason = 'CONNECT_TIMEOUT'
      localController.abort()
    }, opts.connectTimeoutMs)

    const response = await proxySession.fetch(opts.url, {
      method: 'GET',
      redirect: 'follow',
      signal: localController.signal,
      headers: { 'User-Agent': 'AgentSwitch-CLI-Installer/1.0' }
    })

    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }

    if (!response.ok) throw new Error(`HTTP ${response.status}`)

    const rawLen = response.headers.get('content-length')
    const totalBytes = rawLen && Number.isFinite(Number(rawLen)) && Number(rawLen) > 0 ? Number(rawLen) : null
    opts.callbacks?.onHeaders?.(totalBytes)

    const reader = response.body?.getReader()
    let downloadedBytes = 0

    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        timedOutReason = 'STALL_TIMEOUT'
        localController.abort()
      }, opts.stallTimeoutMs)
    }

    if (reader) {
      armStall()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          armStall()
          downloadedBytes += value.byteLength
          outStream.write(Buffer.from(value))
          opts.callbacks?.onChunk?.(value.byteLength, downloadedBytes, totalBytes)
        }
      }
    }

    clearAllTimers()
    await new Promise<void>((res, rej) => {
      outStream.once('error', rej)
      outStream.end(() => res())
    })
    return { totalBytes, downloadedBytes, finalUrl: response.url || opts.url }
  } catch (err) {
    clearAllTimers()
    try { outStream.destroy() } catch { /* ignore */ }
    try { rmSync(opts.destPath, { force: true }) } catch { /* ignore */ }
    if (opts.signal.aborted) throw new Error('ERR_ABORTED')
    if (timedOutReason) throw new Error(timedOutReason)
    throw err
  } finally {
    clearAllTimers()
    opts.signal.removeEventListener('abort', onParentAbort)
  }
}

export const defaultDownloadTransport: StreamDownloadTransport = (opts) => {
  if (opts.route === 'direct') return directNodeDownload(opts)
  return electronProxyDownload(opts)
}

function directNodeFetchText(opts: FetchTextAttemptOptions, redirectsLeft = MAX_REDIRECTS): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new Error('ERR_ABORTED'))
    let settled = false
    const parsed = new URL(opts.url)
    const requestFn = parsed.protocol === 'http:' ? httpRequest : httpsRequest
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal.removeEventListener('abort', onAbort)
      try { req.destroy() } catch { /* ignore */ }
      reject(err)
    }
    const onAbort = () => fail(new Error('ERR_ABORTED'))
    opts.signal.addEventListener('abort', onAbort, { once: true })

    const req = requestFn(
      parsed,
      { method: 'GET', headers: { 'User-Agent': 'AgentSwitch-CLI-Installer/1.0', Accept: 'application/json, text/plain, */*' } },
      (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (redirectsLeft <= 0) return fail(new Error('Too many redirects'))
          settled = true
          clearTimeout(timer)
          opts.signal.removeEventListener('abort', onAbort)
          directNodeFetchText({ ...opts, url: new URL(res.headers.location, parsed).toString() }, redirectsLeft - 1).then(resolve, reject)
          return
        }
        if (status < 200 || status >= 300) {
          res.resume()
          return fail(new Error(`HTTP ${status}`))
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', (err) => fail(err))
        res.on('end', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          opts.signal.removeEventListener('abort', onAbort)
          resolve(Buffer.concat(chunks).toString('utf8'))
        })
      }
    )
    const timer = setTimeout(() => fail(new Error('CONNECT_TIMEOUT')), opts.timeoutMs)
    req.on('error', (err) => fail(err))
    req.end()
  })
}

async function electronProxyFetchText(opts: FetchTextAttemptOptions): Promise<string> {
  if (opts.signal.aborted) throw new Error('ERR_ABORTED')
  if (!opts.proxyUrl) throw new Error('Proxy URL missing')
  const proxySession = await getProxySession(opts.proxyUrl)
  const localController = new AbortController()
  const onParentAbort = () => localController.abort()
  opts.signal.addEventListener('abort', onParentAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    localController.abort()
  }, opts.timeoutMs)
  try {
    const res = await proxySession.fetch(opts.url, {
      method: 'GET',
      redirect: 'follow',
      signal: localController.signal,
      headers: { 'User-Agent': 'AgentSwitch-CLI-Installer/1.0', Accept: 'application/json, text/plain, */*' }
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } catch (err) {
    if (opts.signal.aborted) throw new Error('ERR_ABORTED')
    if (timedOut) throw new Error('CONNECT_TIMEOUT')
    throw err
  } finally {
    clearTimeout(timer)
    opts.signal.removeEventListener('abort', onParentAbort)
  }
}

export const defaultFetchTextTransport: FetchTextTransport = (opts) => {
  if (opts.route === 'direct') return directNodeFetchText(opts)
  return electronProxyFetchText(opts)
}

/**
 * Strict Direct-First -> Proxy-Fallback streaming download.
 * Never touches proxy if direct succeeds; fails fast on timeout/stall/low-speed and retries via detected user proxy.
 */
export async function downloadWithDirectFirst(params: {
  url: string
  destPath: string
  signal: AbortSignal
  onRouteStart?: RouteStartCallback
  callbacks?: StreamDownloadCallbacks
  deps?: CliInstallerNetworkDeps
}): Promise<RoutedDownloadResult> {
  const { url, destPath, signal, onRouteStart, callbacks, deps = {} } = params
  const transport = deps.downloadTransport ?? defaultDownloadTransport

  onRouteStart?.('direct', null, null)
  try {
    const res = await transport({
      url,
      destPath,
      route: 'direct',
      proxyUrl: null,
      connectTimeoutMs: DIRECT_CONNECT_TIMEOUT_MS,
      stallTimeoutMs: DIRECT_STALL_TIMEOUT_MS,
      lowSpeedWindowMs: DIRECT_LOW_SPEED_WINDOW_MS,
      lowSpeedMinBps: DIRECT_LOW_SPEED_MIN_BPS,
      signal,
      callbacks
    })
    return { ...res, route: 'direct', proxySource: null, proxyUrl: null, fallbackReason: null }
  } catch (err) {
    const directError = classifyNetworkError(err)
    if (signal.aborted || directError.code === 'aborted') {
      throw new CliRouteError({ code: 'aborted', message: 'cancelled', directError })
    }

    const proxy = await detectUserProxy(url, deps)
    if (!proxy) {
      throw new CliRouteError({
        code: 'no_proxy_available',
        message: `${directError.message}; no system or app proxy detected`,
        directError,
        noProxyDetected: true
      })
    }

    onRouteStart?.('proxy', proxy.source, directError.message)
    try {
      const res = await transport({
        url,
        destPath,
        route: 'proxy',
        proxyUrl: proxy.url,
        connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
        stallTimeoutMs: PROXY_STALL_TIMEOUT_MS,
        signal,
        callbacks
      })
      return {
        ...res,
        route: 'proxy',
        proxySource: proxy.source,
        proxyUrl: proxy.url,
        fallbackReason: directError.message
      }
    } catch (proxyErr) {
      const proxyFailure = classifyNetworkError(proxyErr)
      if (signal.aborted || proxyFailure.code === 'aborted') {
        throw new CliRouteError({ code: 'aborted', message: 'cancelled', directError, proxyError: proxyFailure, proxySource: proxy.source })
      }
      throw new CliRouteError({
        code: 'dual_route_failed',
        message: `Direct: ${directError.message}; Proxy: ${proxyFailure.message}`,
        directError,
        proxyError: proxyFailure,
        proxySource: proxy.source
      })
    }
  }
}

/** Strict Direct-First -> Proxy-Fallback small text/JSON fetch (e.g. npm metadata, install scripts). */
export async function fetchTextWithDirectFirst(params: {
  url: string
  signal: AbortSignal
  onRouteStart?: RouteStartCallback
  deps?: CliInstallerNetworkDeps
}): Promise<RoutedTextResult> {
  const { url, signal, onRouteStart, deps = {} } = params
  const transport = deps.fetchTextTransport ?? defaultFetchTextTransport

  onRouteStart?.('direct', null, null)
  try {
    const text = await transport({ url, route: 'direct', proxyUrl: null, timeoutMs: DIRECT_CONNECT_TIMEOUT_MS, signal })
    return { text, route: 'direct', proxySource: null, proxyUrl: null, fallbackReason: null }
  } catch (err) {
    const directError = classifyNetworkError(err)
    if (signal.aborted || directError.code === 'aborted') {
      throw new CliRouteError({ code: 'aborted', message: 'cancelled', directError })
    }
    const proxy = await detectUserProxy(url, deps)
    if (!proxy) {
      throw new CliRouteError({
        code: 'no_proxy_available',
        message: `${directError.message}; no system or app proxy detected`,
        directError,
        noProxyDetected: true
      })
    }
    onRouteStart?.('proxy', proxy.source, directError.message)
    try {
      const text = await transport({ url, route: 'proxy', proxyUrl: proxy.url, timeoutMs: PROXY_CONNECT_TIMEOUT_MS, signal })
      return { text, route: 'proxy', proxySource: proxy.source, proxyUrl: proxy.url, fallbackReason: directError.message }
    } catch (proxyErr) {
      const proxyFailure = classifyNetworkError(proxyErr)
      if (signal.aborted || proxyFailure.code === 'aborted') {
        throw new CliRouteError({ code: 'aborted', message: 'cancelled', directError, proxyError: proxyFailure, proxySource: proxy.source })
      }
      throw new CliRouteError({
        code: 'dual_route_failed',
        message: `Direct: ${directError.message}; Proxy: ${proxyFailure.message}`,
        directError,
        proxyError: proxyFailure,
        proxySource: proxy.source
      })
    }
  }
}
