import { describe, expect, it, vi } from 'vitest'
import { CliRouteError } from './cliInstallProxy'
import {
  downloadWithDirectFirst,
  fetchTextWithDirectFirst,
  type DownloadAttemptOptions,
  type FetchTextAttemptOptions
} from './cliInstallDownload'
import { parseNpmGlobalPackage, parseOutputHints } from './cliInstaller'

describe('cliInstallDownload — Direct-First -> Proxy-Fallback state machine', () => {
  it('succeeds via direct route and never queries proxy', async () => {
    const resolveSystemProxy = vi.fn(async () => 'http://sys.example.test:8080')
    const onRouteStart = vi.fn()
    const downloadTransport = vi.fn(async (opts: DownloadAttemptOptions) => {
      expect(opts.route).toBe('direct')
      expect(opts.proxyUrl).toBeNull()
      return { totalBytes: 1024, downloadedBytes: 1024, finalUrl: opts.url }
    })

    const result = await downloadWithDirectFirst({
      url: 'https://example.test/archive.tgz',
      destPath: 'archive.tgz',
      signal: new AbortController().signal,
      onRouteStart,
      deps: {
        downloadTransport,
        getAppProxy: () => null,
        resolveSystemProxy,
        getShellEnv: () => ({})
      }
    })

    expect(result.route).toBe('direct')
    expect(result.proxySource).toBeNull()
    expect(result.fallbackReason).toBeNull()
    expect(resolveSystemProxy).not.toHaveBeenCalled()
    expect(onRouteStart).toHaveBeenCalledTimes(1)
    expect(onRouteStart).toHaveBeenCalledWith('direct', null, null)
  })

  it('falls back to user proxy when direct hits stall and succeeds', async () => {
    const onRouteStart = vi.fn()
    const calls: string[] = []
    const downloadTransport = vi.fn(async (opts: DownloadAttemptOptions) => {
      calls.push(opts.route)
      if (opts.route === 'direct') throw new Error('STALL_TIMEOUT')
      expect(opts.proxyUrl).toBe('http://app.example.test:8080')
      return { totalBytes: 2048, downloadedBytes: 2048, finalUrl: opts.url }
    })

    const result = await downloadWithDirectFirst({
      url: 'https://example.test/archive.tgz',
      destPath: 'archive.tgz',
      signal: new AbortController().signal,
      onRouteStart,
      deps: {
        downloadTransport,
        getAppProxy: () => 'http://app.example.test:8080'
      }
    })

    expect(calls).toEqual(['direct', 'proxy'])
    expect(result.route).toBe('proxy')
    expect(result.proxySource).toBe('app')
    expect(result.fallbackReason).toMatch(/stalled/i)
    expect(onRouteStart).toHaveBeenNthCalledWith(1, 'direct', null, null)
    expect(onRouteStart).toHaveBeenNthCalledWith(2, 'proxy', 'app', expect.stringMatching(/stalled/i))
  })

  it('throws no_proxy_available when direct fails and no proxy is configured', async () => {
    const downloadTransport = vi.fn(async () => {
      throw new Error('LOW_SPEED (800 B/s)')
    })

    await expect(
      downloadWithDirectFirst({
        url: 'https://example.test/archive.tgz',
        destPath: 'archive.tgz',
        signal: new AbortController().signal,
        deps: {
          downloadTransport,
          getAppProxy: () => null,
          resolveSystemProxy: async () => null,
          getShellEnv: () => ({}),
          readNpmConfig: () => null
        }
      })
    ).rejects.toMatchObject({
      name: 'CliRouteError',
      code: 'no_proxy_available',
      noProxyDetected: true,
      directError: { code: 'low_speed' }
    })
  })

  it('aggregates direct and proxy errors into dual_route_failed when both fail', async () => {
    const fetchTextTransport = vi.fn(async (opts: FetchTextAttemptOptions) => {
      if (opts.route === 'direct') throw new Error('CONNECT_TIMEOUT')
      throw new Error('ECONNREFUSED')
    })

    try {
      await fetchTextWithDirectFirst({
        url: 'https://example.test/meta.json',
        signal: new AbortController().signal,
        deps: {
          fetchTextTransport,
          getAppProxy: () => null,
          resolveSystemProxy: async () => 'http://sys.example.test:8080'
        }
      })
      expect.unreachable('should have thrown CliRouteError')
    } catch (err) {
      expect(err).toBeInstanceOf(CliRouteError)
      const routeErr = err as CliRouteError
      expect(routeErr.code).toBe('dual_route_failed')
      expect(routeErr.directError.code).toBe('timeout')
      expect(routeErr.proxyError?.code).toBe('refused')
      expect(routeErr.proxySource).toBe('system')
      expect(routeErr.noProxyDetected).toBe(false)
    }
  })

  it('aborts immediately without triggering proxy fallback when signal is cancelled', async () => {
    const controller = new AbortController()
    const resolveSystemProxy = vi.fn(async () => 'http://sys.example.test:8080')
    const downloadTransport = vi.fn(async () => {
      controller.abort()
      throw new Error('ERR_ABORTED')
    })

    await expect(
      downloadWithDirectFirst({
        url: 'https://example.test/archive.tgz',
        destPath: 'archive.tgz',
        signal: controller.signal,
        deps: {
          downloadTransport,
          getAppProxy: () => null,
          resolveSystemProxy
        }
      })
    ).rejects.toMatchObject({ code: 'aborted' })

    expect(resolveSystemProxy).not.toHaveBeenCalled()
  })

  it('parses package commands and installer output hints', () => {
    expect(parseNpmGlobalPackage(['npm', 'install', '-g', '@openai/codex@latest'].join(' '))).toEqual({
      pkgName: '@openai/codex',
      tag: 'latest'
    })
    expect(parseNpmGlobalPackage(['npm', 'i', '-g', 'reasonix'].join(' '))).toEqual({
      pkgName: 'reasonix',
      tag: 'latest'
    })
    expect(parseOutputHints('Downloading v2.1.4 ... 64%')).toEqual({
      percent: 64,
      version: '2.1.4'
    })
    expect(parseOutputHints('Installed version 3.0.1 successfully')).toEqual({
      version: '3.0.1'
    })
  })
})
