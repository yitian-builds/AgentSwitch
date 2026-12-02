import { describe, expect, it } from 'vitest'
import {
  buildDirectEnv,
  buildProxyEnv,
  classifyNetworkError,
  detectUserProxy,
  normalizeProxyUrl,
  parseNpmrcProxy,
  parseNpmrcRegistry,
  parsePacProxyResult,
  PROXY_ENV_KEYS
} from './cliInstallProxy'

describe('cliInstallProxy — env stripping & proxy detection priority', () => {
  it('buildDirectEnv strips all proxy env vars and sets NO_PROXY=*', () => {
    const base: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      CUSTOM_KEEP: 'ok'
    }
    for (const key of PROXY_ENV_KEYS) {
      base[key] = 'http://example.test:8080'
    }
    const direct = buildDirectEnv(base)
    expect(direct.PATH).toBe('/usr/bin:/bin')
    expect(direct.CUSTOM_KEEP).toBe('ok')
    expect(direct.NO_PROXY).toBe('*')
    expect(direct.no_proxy).toBe('*')
    for (const key of PROXY_ENV_KEYS) {
      if (key.toLowerCase() === 'no_proxy') continue
      expect(direct[key]).toBeUndefined()
    }
  })

  it('buildProxyEnv removes NO_PROXY and injects proxy URL', () => {
    const env = buildProxyEnv({ PATH: '/usr/bin', NO_PROXY: '*', no_proxy: '*' }, 'http://example.test:8080')
    expect(env.NO_PROXY).toBeUndefined()
    expect(env.no_proxy).toBeUndefined()
    const nonBypassKeys = PROXY_ENV_KEYS.filter((k) => k.toLowerCase() !== 'no_proxy' && !k.startsWith('NPM_'))
    for (const key of nonBypassKeys) {
      expect(env[key]).toBe('http://example.test:8080')
    }
  })

  it('detectUserProxy follows priority: app > system > env > npmrc', async () => {
    const envKey = PROXY_ENV_KEYS[1]
    const allDeps = {
      getAppProxy: () => 'http://app.example.test:8001',
      resolveSystemProxy: async () => 'http://sys.example.test:8002',
      getShellEnv: () => ({ [envKey]: 'http://env.example.test:8003' }),
      readNpmConfig: () => 'https-proxy=http://npmrc.example.test:8004'
    }

    expect(await detectUserProxy('https://registry.npmjs.org', allDeps)).toEqual({
      url: 'http://app.example.test:8001',
      source: 'app'
    })

    expect(await detectUserProxy('https://registry.npmjs.org', { ...allDeps, getAppProxy: () => null })).toEqual({
      url: 'http://sys.example.test:8002',
      source: 'system'
    })

    expect(
      await detectUserProxy('https://registry.npmjs.org', {
        ...allDeps,
        getAppProxy: () => null,
        resolveSystemProxy: async () => null
      })
    ).toEqual({
      url: 'http://env.example.test:8003',
      source: 'env'
    })

    expect(
      await detectUserProxy('https://registry.npmjs.org', {
        ...allDeps,
        getAppProxy: () => null,
        resolveSystemProxy: async () => null,
        getShellEnv: () => ({})
      })
    ).toEqual({
      url: 'http://npmrc.example.test:8004',
      source: 'npmrc'
    })

    expect(
      await detectUserProxy('https://registry.npmjs.org', {
        getAppProxy: () => null,
        resolveSystemProxy: async () => null,
        getShellEnv: () => ({}),
        readNpmConfig: () => null
      })
    ).toBeNull()
  })

  it('parses PAC strings, npmrc config, and normalizes proxy URLs', () => {
    expect(parsePacProxyResult('DIRECT')).toBeNull()
    expect(parsePacProxyResult('PROXY example.test:8080; DIRECT')).toBe('http://example.test:8080')
    expect(normalizeProxyUrl('example.test:8080')).toBe('http://example.test:8080')
    expect(normalizeProxyUrl('DIRECT')).toBeNull()
    expect(normalizeProxyUrl('ftp://invalid.test:21')).toBeNull()

    const npmrc = '# comment\nproxy=http://http.example.test:8080\nhttps-proxy=http://https.example.test:8443\nregistry=https://registry.npmmirror.com/\n'
    expect(parseNpmrcProxy(npmrc)).toBe('http://https.example.test:8443')
    expect(parseNpmrcRegistry(npmrc)).toBe('https://registry.npmmirror.com')
  })

  it('classifies common network errors into human-readable categories', () => {
    expect(classifyNetworkError(new Error('CONNECT_TIMEOUT')).code).toBe('timeout')
    expect(classifyNetworkError(new Error('STALL_TIMEOUT')).code).toBe('stall')
    expect(classifyNetworkError(new Error('LOW_SPEED (420 B/s)')).code).toBe('low_speed')
    expect(classifyNetworkError(new Error('ECONNREFUSED')).code).toBe('refused')
    expect(classifyNetworkError(new Error('ENOTFOUND')).code).toBe('dns')
    expect(classifyNetworkError(new Error('CERT_HAS_EXPIRED')).code).toBe('tls')
    expect(classifyNetworkError(new Error('HTTP 502')).code).toBe('http')
  })
})
