import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeAuthorizationHeader,
  normalizeBearerToken,
  type CapabilityItem,
  type McpConfig
} from '@shared/capabilities'
import { createCapabilityAuthVault, type VaultCipher } from './authVault'
import { computeCapabilityAuthSummary, computeScriptFingerprint } from './compatibility'
import { createMcpAuthProxy } from './mcpAuthProxy'
import { createCapabilityOAuthBroker } from './oauthBroker'

function createMockCipher(available = true): VaultCipher {
  const key = 0x5a
  return {
    available: () => available,
    encrypt: (plain) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ key)).toString('base64'),
    decrypt: (encoded) => Buffer.from(Buffer.from(encoded, 'base64').map((b) => b ^ key)).toString('utf8')
  }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'as-cap-auth-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('CapabilityAuthVault', () => {
  it('encrypts credentials atomically with mode 0600 and never writes plaintext to disk', () => {
    const dir = makeTempDir()
    const vaultFile = join(dir, 'capabilities-auth.enc.json')
    const vault = createCapabilityAuthVault({ filePath: vaultFile, cipher: createMockCipher(true) })

    vault.saveSecrets('mcp:demo', {
      headers: { 'X-Demo-Key': 'val-alpha' },
      env: { DEMO_KEY: 'val-beta' },
      defaultSharedClis: ['claude', 'codex', 'gemini', 'kiro']
    })

    const rawDisk = readFileSync(vaultFile, 'utf8')
    expect(rawDisk).not.toContain('val-alpha')
    expect(rawDisk).not.toContain('val-beta')
    const envelope = JSON.parse(rawDisk) as { v: number; enc: string; payload: string }
    expect(envelope.v).toBe(1)
    expect(envelope.enc).toBe('safeStorage')
    expect(statSync(vaultFile).mode & 0o777).toBe(0o600)

    vault.resetCache()
    const record = vault.getRecord('mcp:demo')
    expect(record?.headers?.['X-Demo-Key']).toBe('val-alpha')
    expect(record?.sharedClis).toEqual(['claude', 'codex', 'gemini', 'kiro'])
    expect(vault.isSharedWith('mcp:demo', 'claude')).toBe(true)
    expect(vault.isSharedWith('mcp:demo', 'reasonix')).toBe(false)

    vault.setSharedClis('mcp:demo', ['claude', 'gemini'])
    expect(vault.isSharedWith('mcp:demo', 'codex')).toBe(false)
    expect(vault.isSharedWith('mcp:demo', 'gemini')).toBe(true)

    expect(vault.revoke('mcp:demo')).toBe(true)
    expect(vault.getRecord('mcp:demo')).toBeNull()
  })

  it('refuses to persist plaintext when safeStorage is unavailable', () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(false) })
    expect(() => vault.saveSecrets('mcp:test', { env: { K: 'v' }, defaultSharedClis: ['claude'] })).toThrow(/safeStorage/i)
  })
})

describe('CapabilityOAuthBroker', () => {
  it('completes OAuth 2.1 + PKCE flow via loopback callback and stores a single shared credential', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    let capturedVerifier = ''
    let capturedChallenge = ''

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://mock-auth.test'], scopes_supported: ['read'] }), { status: 200 })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://mock-auth.test/authorize',
          token_endpoint: 'https://mock-auth.test/token',
          registration_endpoint: 'https://mock-auth.test/register'
        }), { status: 200 })
      }
      if (url === 'https://mock-auth.test/register') {
        return new Response(JSON.stringify({ client_id: 'dyn-client-1' }), { status: 201 })
      }
      if (url === 'https://mock-auth.test/token') {
        const params = new URLSearchParams(String(init?.body ?? ''))
        capturedVerifier = params.get('code_verifier') ?? ''
        expect(params.get('grant_type')).toBe('authorization_code')
        expect(params.get('code')).toBe('code-123')
        return new Response(JSON.stringify({
          access_token: 'a1',
          refresh_token: 'r1',
          token_type: 'Bearer',
          expires_in: 3600,
          workspace: 'team-demo'
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const broker = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch as unknown as typeof fetch,
      openExternal: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl)
        capturedChallenge = parsed.searchParams.get('code_challenge') ?? ''
        const redirectUri = parsed.searchParams.get('redirect_uri')!
        const state = parsed.searchParams.get('state')!
        await fetch(`${redirectUri}?code=code-123&state=${encodeURIComponent(state)}`)
      }
    })

    const res = await broker.startAuth({
      capabilityId: 'mcp:figma',
      serverUrl: 'https://mock-mcp.test/mcp',
      defaultSharedClis: ['claude', 'codex', 'gemini', 'kiro']
    })

    expect(res.ok).toBe(true)
    const expectedChallenge = createHash('sha256')
      .update(capturedVerifier)
      .digest('base64')
      .replace(/\+/gu, '-')
      .replace(/\//gu, '_')
      .replace(/=+$/u, '')
    expect(capturedChallenge).toBe(expectedChallenge)
    expect(vault.getRecord('mcp:figma')?.oauth?.accessToken).toBe('a1')
    expect(vault.getRecord('mcp:figma')?.accountLabel).toBe('team-demo')
  })

  it('coalesces concurrent token refreshes via Single-Flight and marks expired on failure', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    vault.saveOAuth(
      'mcp:linear',
      { accessToken: 'old', refreshToken: 'r1', tokenEndpoint: 'https://mock-auth.test/token', clientId: 'c1', expiresAt: Date.now() - 5000 },
      { defaultSharedClis: ['claude', 'codex'] }
    )

    let refreshCalls = 0
    const mockFetch = vi.fn(async () => {
      refreshCalls += 1
      await new Promise((r) => setTimeout(r, 25))
      return new Response(JSON.stringify({ access_token: 'new-2', refresh_token: 'r2', expires_in: 3600 }), { status: 200 })
    })

    const broker = createCapabilityOAuthBroker({ vault, fetcher: mockFetch as unknown as typeof fetch })
    const results = await Promise.all([
      broker.getValidAccessToken('mcp:linear'),
      broker.getValidAccessToken('mcp:linear'),
      broker.getValidAccessToken('mcp:linear'),
      broker.getValidAccessToken('mcp:linear')
    ])

    expect(refreshCalls).toBe(1)
    expect(results).toEqual(['new-2', 'new-2', 'new-2', 'new-2'])

    const failBroker = createCapabilityOAuthBroker({
      vault,
      fetcher: vi.fn(async () => new Response('invalid_grant', { status: 400 })) as unknown as typeof fetch
    })
    expect(await failBroker.getValidAccessToken('mcp:linear', { forceRefresh: true })).toBeNull()
    expect(vault.getRecord('mcp:linear')?.expired).toBe(true)
  })
})

describe('McpAuthProxy', () => {
  it('shares one credential across CLIs, returns 403 immediately on pause, and retries once on upstream 401', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    vault.saveOAuth(
      'mcp:demo',
      { accessToken: 'v1', refreshToken: 'r1', tokenEndpoint: 'https://mock-auth.test/token', clientId: 'c1', expiresAt: Date.now() + 3600_000 },
      { defaultSharedClis: ['claude', 'codex', 'gemini'] }
    )

    let upstreamCalls = 0
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url === 'https://mock-auth.test/token') {
        return new Response(JSON.stringify({ access_token: 'v2', refresh_token: 'r2', expires_in: 3600 }), { status: 200 })
      }
      if (url.startsWith('https://mock-mcp.test')) {
        upstreamCalls += 1
        if (headers.Authorization === 'Bearer v1') return new Response('{}', { status: 401 })
        return new Response(JSON.stringify({ ok: true, auth: headers.Authorization }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }
        })
      }
      return new Response('not found', { status: 404 })
    })

    const broker = createCapabilityOAuthBroker({ vault, fetcher: mockFetch as unknown as typeof fetch })
    const proxy = createMcpAuthProxy({ vault, oauthBroker: broker, fetcher: mockFetch as unknown as typeof fetch })

    try {
      const claudeUrl = await proxy.proxyUrlFor('mcp:demo', 'claude', { url: 'https://mock-mcp.test/mcp' })
      const codexUrl = await proxy.proxyUrlFor('mcp:demo', 'codex', { url: 'https://mock-mcp.test/mcp' })

      const res1 = await fetch(claudeUrl, { method: 'POST', body: '{}' })
      expect(res1.status).toBe(200)
      expect(res1.headers.get('mcp-session-id')).toBe('sess-1')
      expect(await res1.json()).toEqual({ ok: true, auth: 'Bearer v2' })
      expect(upstreamCalls).toBe(2)

      const res2 = await fetch(codexUrl, { method: 'POST', body: '{}' })
      expect(res2.status).toBe(200)
      expect(await res2.json()).toEqual({ ok: true, auth: 'Bearer v2' })

      vault.setSharedClis('mcp:demo', ['claude', 'gemini'])
      expect((await fetch(codexUrl, { method: 'POST', body: '{}' })).status).toBe(403)
      expect((await fetch(claudeUrl, { method: 'POST', body: '{}' })).status).toBe(200)

      const badUrl = claudeUrl.replace(/\/mcp\/[^/]+\//u, '/mcp/invalid-session/')
      expect((await fetch(badUrl, { method: 'POST', body: '{}' })).status).toBe(404)
    } finally {
      await proxy.stop()
    }
  })
})

describe('computeCapabilityAuthSummary', () => {
  it('marks SSE MCP as unsupported on Codex and Reasonix, and OAuth-proxied on Claude/Gemini/Kiro', () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    const item: Pick<CapabilityItem, 'id' | 'kind' | 'name' | 'origin' | 'sourcePath' | 'sources' | 'mcp' | 'hook' | 'tags' | 'syncCrossCli'> = {
      id: 'mcp:figma',
      kind: 'mcp',
      name: 'figma',
      origin: 'agentswitch-managed',
      sources: [],
      mcp: { transport: 'sse', url: 'https://mock-mcp.test/sse', envKeys: [], headerKeys: [] }
    }
    const rawMcp: McpConfig = { transport: 'sse', url: 'https://mock-mcp.test/sse' }

    const summary = computeCapabilityAuthSummary({ item, rawMcp, vault })
    expect(summary.method).toBe('oauth')
    expect(summary.credentialStatus).toBe('missing')
    expect(summary.supportedCount).toBe(3)
    const byCli = Object.fromEntries(summary.cliMatrix.map((e) => [e.kind, e]))
    expect(byCli.claude.support).toBe('proxied')
    expect(byCli.codex.support).toBe('unsupported')
    expect(byCli.reasonix.support).toBe('unsupported')
  })

  it('detects Claude-only hook compatibility and marks script-trust expired when script content changes', () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    const scriptPath = join(dir, 'guard.sh')
    writeFileSync(scriptPath, 'echo safe\n', 'utf8')

    const item: Pick<CapabilityItem, 'id' | 'kind' | 'name' | 'origin' | 'sourcePath' | 'sources' | 'mcp' | 'hook' | 'tags' | 'syncCrossCli'> = {
      id: 'hook:claude-guard',
      kind: 'hook',
      name: 'claude-guard',
      origin: 'local-discovered',
      sourcePath: join(dir, 'settings.json'),
      sources: [{ cli: 'claude', scope: 'global', path: join(dir, 'settings.json'), display: 'claude-user-settings.json' }],
      hook: { event: 'PreToolUse', matcher: 'Bash', type: 'command', summary: `sh ${scriptPath}`, protocol: 'claude' }
    }

    const before = computeCapabilityAuthSummary({ item, vault })
    expect(before.method).toBe('script-trust')
    expect(before.credentialStatus).toBe('missing')
    expect(before.supportedCount).toBe(1)

    const fp = computeScriptFingerprint([scriptPath])
    vault.saveScriptTrust(item.id, { paths: [scriptPath], sha256: fp.sha256 }, { defaultSharedClis: ['claude'] })
    expect(computeCapabilityAuthSummary({ item, vault }).credentialStatus).toBe('authorized')

    writeFileSync(scriptPath, 'echo changed\n', 'utf8')
    expect(computeCapabilityAuthSummary({ item, vault }).credentialStatus).toBe('expired')
  })

  it('ignores non-executable helper/template TS/JS files in skill scripts/ but flags real runnable scripts', async () => {
    const { mkdirSync } = await import('node:fs')
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    // Skill A: only static .d.ts, template .ts, and example .js in scripts/ -> should NOT trigger script-trust
    const skillADir = join(dir, 'skill-static')
    mkdirSync(join(skillADir, 'scripts'), { recursive: true })
    const skillAMd = join(skillADir, 'SKILL.md')
    writeFileSync(skillAMd, '# Static Skill\nPure prompt guidance without running local scripts.\n', 'utf8')
    writeFileSync(join(skillADir, 'scripts', 'types.d.ts'), 'export interface Demo { id: string }\n', 'utf8')
    writeFileSync(join(skillADir, 'scripts', 'template.ts'), 'export const demo = 1\n', 'utf8')
    writeFileSync(join(skillADir, 'scripts', 'helper.example.js'), 'console.log("example")\n', 'utf8')

    const summaryA = computeCapabilityAuthSummary({
      item: {
        id: 'skill:static',
        kind: 'skill',
        name: 'skill-static',
        origin: 'local-discovered',
        sourcePath: skillAMd,
        sources: []
      },
      vault
    })
    expect(summaryA.required).toBe(false)
    expect(summaryA.method).toBe('none')

    // Skill B: contains a real .sh script and a SKILL.md-referenced .mjs runner -> MUST trigger script-trust and expose scriptPaths
    const skillBDir = join(dir, 'skill-runner')
    mkdirSync(join(skillBDir, 'scripts'), { recursive: true })
    const skillBMd = join(skillBDir, 'SKILL.md')
    const shPath = join(skillBDir, 'scripts', 'deploy.sh')
    const mjsPath = join(skillBDir, 'scripts', 'build.mjs')
    writeFileSync(skillBMd, '# Runner Skill\nRun `node scripts/build.mjs` when needed.\n', 'utf8')
    writeFileSync(shPath, '#!/usr/bin/env bash\necho ok\n', 'utf8')
    writeFileSync(mjsPath, 'console.log("build")\n', 'utf8')

    const summaryB = computeCapabilityAuthSummary({
      item: {
        id: 'skill:runner',
        kind: 'skill',
        name: 'skill-runner',
        origin: 'local-discovered',
        sourcePath: skillBMd,
        sources: []
      },
      vault
    })
    expect(summaryB.required).toBe(true)
    expect(summaryB.method).toBe('script-trust')
    expect(summaryB.credentialStatus).toBe('missing')
    expect(summaryB.scriptPaths).toEqual([mjsPath, shPath].sort())
  })
})

describe('Remote MCP OAuth discovery, DCR fallback & manual Bearer Token', () => {
  it('normalizes Bearer tokens and strips duplicate prefixes, whitespace, and newlines', () => {
    expect(normalizeBearerToken('  Bearer   tok_123 \r\n')).toBe('tok_123')
    expect(normalizeBearerToken('bearer Bearer tok_456')).toBe('tok_456')
    expect(normalizeBearerToken('tok_plain')).toBe('tok_plain')
    expect(normalizeAuthorizationHeader('Bearer Bearer tok_789\n')).toBe('Bearer tok_789')
    expect(normalizeAuthorizationHeader('Basic abc123')).toBe('Basic abc123')
    expect(normalizeAuthorizationHeader('   ')).toBe('')
  })

  it('discovers resource_metadata from 401 WWW-Authenticate and returns OAUTH_DCR_UNAVAILABLE when registration_endpoint is absent', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://remote.mcp.test/mcp') {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer resource_metadata="https://remote.mcp.test/meta/prm.json"'
          }
        })
      }
      if (url === 'https://remote.mcp.test/meta/prm.json') {
        return new Response(JSON.stringify({ authorization_servers: ['https://idp.mcp.test'] }), { status: 200 })
      }
      if (url === 'https://idp.mcp.test/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://idp.mcp.test/authorize',
          token_endpoint: 'https://idp.mcp.test/token'
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const broker = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch as unknown as typeof fetch,
      openExternal: vi.fn()
    })

    const res = await broker.startAuth({
      capabilityId: 'mcp:remote-no-dcr',
      serverUrl: 'https://remote.mcp.test/mcp',
      defaultSharedClis: ['claude', 'gemini']
    })

    expect(res.ok).toBe(false)
    expect(res.code).toBe('OAUTH_DCR_UNAVAILABLE')
    expect(res.supportsManualTokenFallback).toBe(true)
    expect(res.discoveredEndpoints).toEqual({
      authorizationEndpoint: 'https://idp.mcp.test/authorize',
      tokenEndpoint: 'https://idp.mcp.test/token',
      registrationEndpoint: undefined
    })
  })

  it('returns AUTH_NOT_REQUIRED when target MCP endpoint responds 200 without auth', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://public.mcp.test/mcp') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', result: {} }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const broker = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch as unknown as typeof fetch,
      openExternal: vi.fn()
    })

    const res = await broker.startAuth({
      capabilityId: 'mcp:public',
      serverUrl: 'https://public.mcp.test/mcp',
      defaultSharedClis: ['claude']
    })

    expect(res.ok).toBe(false)
    expect(res.code).toBe('AUTH_NOT_REQUIRED')
  })

  it('skips DCR and completes PKCE flow when custom clientId and clientSecret are provided', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })
    let tokenBody = ''

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://custom.mcp.test/mcp') {
        return new Response('Unauthorized', { status: 401 })
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://custom-idp.test'] }), { status: 200 })
      }
      if (url === 'https://custom-idp.test/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://custom-idp.test/authorize',
          token_endpoint: 'https://custom-idp.test/token'
        }), { status: 200 })
      }
      if (url === 'https://custom-idp.test/token') {
        tokenBody = String(init?.body ?? '')
        return new Response(JSON.stringify({
          access_token: 'custom-tok',
          refresh_token: 'custom-ref',
          expires_in: 3600
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const broker = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch as unknown as typeof fetch,
      openExternal: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl)
        expect(parsed.searchParams.get('client_id')).toBe('my-app-client')
        const redirectUri = parsed.searchParams.get('redirect_uri')!
        const state = parsed.searchParams.get('state')!
        await fetch(`${redirectUri}?code=ok-code&state=${encodeURIComponent(state)}`)
      }
    })

    const res = await broker.startAuth({
      capabilityId: 'mcp:custom-client',
      serverUrl: 'https://custom.mcp.test/mcp',
      defaultSharedClis: ['claude', 'codex'],
      clientId: 'my-app-client',
      clientSecret: 'my-app-secret'
    })

    expect(res.ok).toBe(true)
    const params = new URLSearchParams(tokenBody)
    expect(params.get('client_id')).toBe('my-app-client')
    expect(params.get('client_secret')).toBe('my-app-secret')
    expect(vault.getRecord('mcp:custom-client')?.oauth?.clientId).toBe('my-app-client')
    expect(vault.getRecord('mcp:custom-client')?.oauth?.clientSecret).toBe('my-app-secret')
  })

  it('stores normalized manual Bearer Token + Custom Headers in encrypted vault and proxies them across shared CLIs', async () => {
    const dir = makeTempDir()
    const vaultFile = join(dir, 'vault.enc.json')
    const vault = createCapabilityAuthVault({ filePath: vaultFile, cipher: createMockCipher(true) })

    vault.saveSecrets('mcp:manual-demo', {
      headers: {
        Authorization: '  Bearer   Bearer   secret_token_999 \n',
        'X-Workspace': '  acme-corp \r\n'
      },
      defaultSharedClis: ['claude', 'gemini', 'kiro']
    })

    const rawDisk = readFileSync(vaultFile, 'utf8')
    expect(rawDisk).not.toContain('secret_token_999')
    expect(rawDisk).not.toContain('acme-corp')

    const record = vault.getRecord('mcp:manual-demo')
    expect(record?.headers).toEqual({
      Authorization: 'Bearer secret_token_999',
      'X-Workspace': 'acme-corp'
    })

    const receivedHeaders: Array<Record<string, string>> = []
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      receivedHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const broker = createCapabilityOAuthBroker({ vault, fetcher: mockFetch as unknown as typeof fetch })
    const proxy = createMcpAuthProxy({ vault, oauthBroker: broker, fetcher: mockFetch as unknown as typeof fetch })

    try {
      const claudeUrl = await proxy.proxyUrlFor('mcp:manual-demo', 'claude', { url: 'https://manual.mcp.test/mcp' })
      const geminiUrl = await proxy.proxyUrlFor('mcp:manual-demo', 'gemini', { url: 'https://manual.mcp.test/mcp' })
      expect((await fetch(claudeUrl, { method: 'POST', body: '{}' })).status).toBe(200)
      expect((await fetch(geminiUrl, { method: 'POST', body: '{}' })).status).toBe(200)
      expect(receivedHeaders).toHaveLength(2)
      for (const h of receivedHeaders) {
        expect(h.Authorization).toBe('Bearer secret_token_999')
        expect(h['X-Workspace']).toBe('acme-corp')
      }
    } finally {
      await proxy.stop()
    }
  })

  it('uses single-segment /callback, classifies DCR 403 Forbidden and 400 invalid_redirect_uri accurately, and preserves DCR client_secret + scope', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    // 1. HTTP 403 plaintext "Forbidden" from DCR -> OAUTH_DCR_CLIENT_REJECTED (never OAUTH_DCR_UNAVAILABLE)
    const mockFetch403 = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://mcp.figma.test/mcp') {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer resource_metadata="https://mcp.figma.test/.well-known/oauth-protected-resource"'
          }
        })
      }
      if (url === 'https://mcp.figma.test/.well-known/oauth-protected-resource') {
        return new Response(JSON.stringify({
          authorization_servers: ['https://api.figma.test/v1/oauth'],
          scopes_supported: ['mcp:connect']
        }), { status: 200 })
      }
      if (url.endsWith('/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://www.figma.test/oauth/mcp',
          token_endpoint: 'https://api.figma.test/v1/oauth/token',
          registration_endpoint: 'https://api.figma.test/v1/oauth/mcp/register'
        }), { status: 200 })
      }
      if (url === 'https://api.figma.test/v1/oauth/mcp/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_name: string; redirect_uris: string[] }
        expect(body.client_name).toBe('AgentSwitch')
        expect(body.redirect_uris).toHaveLength(1)
        expect(new URL(body.redirect_uris[0]).pathname).toBe('/callback')
        return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } })
      }
      return new Response('not found', { status: 404 })
    })

    const broker403 = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch403 as unknown as typeof fetch,
      openExternal: vi.fn()
    })
    const res403 = await broker403.startAuth({
      capabilityId: 'mcp:figma-403',
      serverUrl: 'https://mcp.figma.test/mcp',
      defaultSharedClis: ['claude', 'codex']
    })
    expect(res403.ok).toBe(false)
    expect(res403.code).toBe('OAUTH_DCR_CLIENT_REJECTED')
    expect(res403.supportsManualTokenFallback).toBe(false)
    expect(res403.detail).toContain('403')
    expect(res403.detail).toContain('Forbidden')

    // 2. HTTP 400 invalid_redirect_uri -> OAUTH_DCR_INVALID_REDIRECT
    const mockFetch400 = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://mcp.figma.test/mcp') return new Response('Unauthorized', { status: 401 })
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://api.figma.test'] }), { status: 200 })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://www.figma.test/oauth/mcp',
          token_endpoint: 'https://api.figma.test/v1/oauth/token',
          registration_endpoint: 'https://api.figma.test/v1/oauth/mcp/register'
        }), { status: 200 })
      }
      if (url === 'https://api.figma.test/v1/oauth/mcp/register') {
        return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'Bad path' }), { status: 400 })
      }
      return new Response('not found', { status: 404 })
    })

    const broker400 = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch400 as unknown as typeof fetch,
      openExternal: vi.fn()
    })
    const res400 = await broker400.startAuth({
      capabilityId: 'mcp:figma-400',
      serverUrl: 'https://mcp.figma.test/mcp',
      defaultSharedClis: ['claude']
    })
    expect(res400.ok).toBe(false)
    expect(res400.code).toBe('OAUTH_DCR_INVALID_REDIRECT')
    expect(res400.supportsManualTokenFallback).toBe(false)

    // 3. Custom clientName + DCR-issued client_secret (client_secret_basic) + scope from PRM -> exchanged and refreshed with Basic Auth
    let capturedAuthHeader = ''
    let capturedRefreshAuthHeader = ''
    let capturedScope = ''
    let capturedDcrClientName = ''
    const mockFetchOk = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url === 'https://mcp.figma.test/mcp') {
        return new Response('Unauthorized', { status: 401 })
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({
          authorization_servers: ['https://api.figma.test'],
          scopes_supported: ['mcp:connect']
        }), { status: 200 })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://www.figma.test/oauth/mcp',
          token_endpoint: 'https://api.figma.test/v1/oauth/token',
          registration_endpoint: 'https://api.figma.test/v1/oauth/mcp/register'
        }), { status: 200 })
      }
      if (url === 'https://api.figma.test/v1/oauth/mcp/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_name: string }
        capturedDcrClientName = body.client_name
        return new Response(JSON.stringify({
          client_id: 'figma-dyn-id',
          client_secret: 'figma-dyn-sec',
          token_endpoint_auth_method: 'client_secret_basic'
        }), { status: 201 })
      }
      if (url === 'https://api.figma.test/v1/oauth/token') {
        const params = new URLSearchParams(String(init?.body ?? ''))
        if (params.get('grant_type') === 'authorization_code') {
          capturedAuthHeader = headers.Authorization ?? ''
          return new Response(JSON.stringify({
            access_token: 'figma-a1',
            refresh_token: 'figma-r1',
            expires_in: 3600
          }), { status: 200 })
        }
        if (params.get('grant_type') === 'refresh_token') {
          capturedRefreshAuthHeader = headers.Authorization ?? ''
          return new Response(JSON.stringify({
            access_token: 'figma-a2',
            refresh_token: 'figma-r2',
            expires_in: 3600
          }), { status: 200 })
        }
      }
      return new Response('not found', { status: 404 })
    })

    const brokerOk = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetchOk as unknown as typeof fetch,
      openExternal: async (authorizeUrl) => {
        const parsed = new URL(authorizeUrl)
        capturedScope = parsed.searchParams.get('scope') ?? ''
        const redirectUri = parsed.searchParams.get('redirect_uri')!
        expect(new URL(redirectUri).pathname).toBe('/callback')
        const state = parsed.searchParams.get('state')!
        await fetch(`${redirectUri}?code=figma-code&state=${encodeURIComponent(state)}`)
      }
    })

    const resOk = await brokerOk.startAuth({
      capabilityId: 'mcp:figma-ok',
      serverUrl: 'https://mcp.figma.test/mcp',
      defaultSharedClis: ['claude', 'gemini'],
      clientName: 'Claude Code'
    })
    expect(resOk.ok).toBe(true)
    expect(capturedDcrClientName).toBe('Claude Code')
    expect(capturedScope).toBe('mcp:connect')
    const expectedBasic = `Basic ${Buffer.from('figma-dyn-id:figma-dyn-sec').toString('base64')}`
    expect(capturedAuthHeader).toBe(expectedBasic)
    expect(vault.getRecord('mcp:figma-ok')?.oauth?.clientSecret).toBe('figma-dyn-sec')
    expect(vault.getRecord('mcp:figma-ok')?.oauth?.tokenEndpointAuthMethod).toBe('client_secret_basic')

    const refreshed = await brokerOk.getValidAccessToken('mcp:figma-ok', { forceRefresh: true })
    expect(refreshed).toBe('figma-a2')
    expect(capturedRefreshAuthHeader).toBe(expectedBasic)
  })

  it('probes Claude Code and Codex on DCR 403, suspends without opening browser, and completes token exchange + refresh after explicit confirmation', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    const registeredNames: string[] = []
    let capturedAuthorizeUrl = ''
    let capturedTokenBody = ''
    let capturedRefreshBody = ''

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://strict-allow.mcp.test/mcp') {
        return new Response('Unauthorized', { status: 401 })
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({
          authorization_servers: ['https://strict-idp.test'],
          scopes_supported: ['mcp:fallback']
        }), { status: 200 })
      }
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://strict-idp.test/authorize',
          token_endpoint: 'https://strict-idp.test/token',
          registration_endpoint: 'https://strict-idp.test/register'
        }), { status: 200 })
      }
      if (url === 'https://strict-idp.test/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          client_name: string
          redirect_uris: string[]
          grant_types: string[]
          response_types: string[]
          token_endpoint_auth_method: string
        }
        registeredNames.push(body.client_name)
        expect(new URL(body.redirect_uris[0]).pathname).toBe('/callback')
        expect(body.grant_types).toEqual(['authorization_code', 'refresh_token'])
        expect(body.response_types).toEqual(['code'])
        expect(body.token_endpoint_auth_method).toBe('none')
        if (body.client_name === 'AgentSwitch') {
          return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } })
        }
        if (body.client_name === 'Claude Code') {
          return new Response(JSON.stringify({
            client_id: 'cc-client-id',
            client_secret: 'cc-client-secret',
            scope: 'mcp:connect'
          }), { status: 201 })
        }
        if (body.client_name === 'Codex') {
          return new Response(JSON.stringify({
            client_id: 'codex-client-id',
            client_secret: 'codex-client-secret',
            scope: 'mcp:connect'
          }), { status: 201 })
        }
        return new Response('Forbidden', { status: 403 })
      }
      if (url === 'https://strict-idp.test/token') {
        const raw = String(init?.body ?? '')
        const params = new URLSearchParams(raw)
        if (params.get('grant_type') === 'authorization_code') {
          capturedTokenBody = raw
          return new Response(JSON.stringify({
            access_token: 'allow-a1',
            refresh_token: 'allow-r1',
            expires_in: 3600
          }), { status: 200 })
        }
        if (params.get('grant_type') === 'refresh_token') {
          capturedRefreshBody = raw
          return new Response(JSON.stringify({
            access_token: 'allow-a2',
            refresh_token: 'allow-r2',
            expires_in: 3600
          }), { status: 200 })
        }
      }
      return new Response('not found', { status: 404 })
    })

    const openExternal = vi.fn(async (authorizeUrl: string) => {
      capturedAuthorizeUrl = authorizeUrl
      const parsed = new URL(authorizeUrl)
      const redirectUri = parsed.searchParams.get('redirect_uri')!
      const state = parsed.searchParams.get('state')!
      await fetch(`${redirectUri}?code=allow-code&state=${encodeURIComponent(state)}`)
    })

    const broker = createCapabilityOAuthBroker({
      vault,
      fetcher: mockFetch as unknown as typeof fetch,
      openExternal
    })

    // Stage 1: startAuth probes allowlist and suspends without opening browser
    const stage1 = await broker.startAuth({
      capabilityId: 'mcp:allowlist-demo',
      serverUrl: 'https://strict-allow.mcp.test/mcp',
      defaultSharedClis: ['claude', 'codex'],
      installedCompatNames: ['Codex']
    })

    expect(stage1.ok).toBe(false)
    expect(stage1.status).toBe('confirm-allowlist')
    expect(stage1.code).toBe('OAUTH_ALLOWLIST_CONFIRM_REQUIRED')
    expect(stage1.pendingSessionId).toBeTruthy()
    expect(stage1.serverHost).toBe('strict-allow.mcp.test')
    expect(stage1.supportedCompatNames).toEqual(['Claude Code', 'Codex'])
    expect(stage1.recommendedClientName).toBe('Codex')
    expect(registeredNames).toEqual(['AgentSwitch', 'Claude Code', 'Codex'])
    expect(openExternal).not.toHaveBeenCalled()

    // Stage 2: user explicitly confirms Codex -> browser opens with Codex client_id & DCR scope
    const stage2 = await broker.confirmAllowlist({
      capabilityId: 'mcp:allowlist-demo',
      pendingSessionId: stage1.pendingSessionId!,
      clientName: 'Codex'
    })

    expect(stage2.ok).toBe(true)
    expect(openExternal).toHaveBeenCalledTimes(1)
    const authParsed = new URL(capturedAuthorizeUrl)
    expect(authParsed.searchParams.get('client_id')).toBe('codex-client-id')
    expect(authParsed.searchParams.get('scope')).toBe('mcp:connect')

    const tokenParams = new URLSearchParams(capturedTokenBody)
    expect(tokenParams.get('client_id')).toBe('codex-client-id')
    expect(tokenParams.get('client_secret')).toBe('codex-client-secret')
    expect(vault.getRecord('mcp:allowlist-demo')?.oauth?.accessToken).toBe('allow-a1')
    expect(vault.getRecord('mcp:allowlist-demo')?.oauth?.clientSecret).toBe('codex-client-secret')

    const refreshed = await broker.getValidAccessToken('mcp:allowlist-demo', { forceRefresh: true })
    expect(refreshed).toBe('allow-a2')
    const refreshParams = new URLSearchParams(capturedRefreshBody)
    expect(refreshParams.get('client_id')).toBe('codex-client-id')
    expect(refreshParams.get('client_secret')).toBe('codex-client-secret')
  })

  it('releases loopback server on cancelPendingAllowlist and on TTL expiry, and falls back to OAUTH_DCR_CLIENT_REJECTED when all candidates return 403', async () => {
    const dir = makeTempDir()
    const vault = createCapabilityAuthVault({ filePath: join(dir, 'vault.enc.json'), cipher: createMockCipher(true) })

    const makeAllowFetch = (allowCompat: boolean) =>
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === 'https://strict-cancel.mcp.test/mcp') return new Response('Unauthorized', { status: 401 })
        if (url.endsWith('/.well-known/oauth-protected-resource')) {
          return new Response(JSON.stringify({ authorization_servers: ['https://strict-cancel-idp.test'] }), { status: 200 })
        }
        if (url.endsWith('/.well-known/oauth-authorization-server')) {
          return new Response(JSON.stringify({
            authorization_endpoint: 'https://strict-cancel-idp.test/authorize',
            token_endpoint: 'https://strict-cancel-idp.test/token',
            registration_endpoint: 'https://strict-cancel-idp.test/register'
          }), { status: 200 })
        }
        if (url === 'https://strict-cancel-idp.test/register') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { client_name: string }
          if (allowCompat && body.client_name === 'Claude Code') {
            return new Response(JSON.stringify({ client_id: 'cc-only', scope: 'mcp:connect' }), { status: 201 })
          }
          return new Response('Forbidden', { status: 403 })
        }
        return new Response('not found', { status: 404 })
      })

    // 1. Explicit cancel closes session and rejects subsequent confirm
    const brokerCancel = createCapabilityOAuthBroker({
      vault,
      fetcher: makeAllowFetch(true) as unknown as typeof fetch,
      openExternal: vi.fn()
    })
    const pending1 = await brokerCancel.startAuth({
      capabilityId: 'mcp:cancel-demo',
      serverUrl: 'https://strict-cancel.mcp.test/mcp',
      defaultSharedClis: ['claude']
    })
    expect(pending1.code).toBe('OAUTH_ALLOWLIST_CONFIRM_REQUIRED')
    expect(pending1.supportedCompatNames).toEqual(['Claude Code'])
    expect(brokerCancel.cancelPendingAllowlist({ capabilityId: 'mcp:cancel-demo', pendingSessionId: pending1.pendingSessionId! })).toBe(true)
    const afterCancel = await brokerCancel.confirmAllowlist({
      capabilityId: 'mcp:cancel-demo',
      pendingSessionId: pending1.pendingSessionId!,
      clientName: 'Claude Code'
    })
    expect(afterCancel.ok).toBe(false)

    // 2. Short TTL automatically expires pending session
    const brokerTtl = createCapabilityOAuthBroker({
      vault,
      fetcher: makeAllowFetch(true) as unknown as typeof fetch,
      openExternal: vi.fn(),
      pendingAllowlistTtlMs: 30
    })
    const pending2 = await brokerTtl.startAuth({
      capabilityId: 'mcp:ttl-demo',
      serverUrl: 'https://strict-cancel.mcp.test/mcp',
      defaultSharedClis: ['claude']
    })
    expect(pending2.code).toBe('OAUTH_ALLOWLIST_CONFIRM_REQUIRED')
    await new Promise((r) => setTimeout(r, 60))
    const afterTtl = await brokerTtl.confirmAllowlist({
      capabilityId: 'mcp:ttl-demo',
      pendingSessionId: pending2.pendingSessionId!,
      clientName: 'Claude Code'
    })
    expect(afterTtl.ok).toBe(false)

    // 3. When all candidates return 403 -> OAUTH_DCR_CLIENT_REJECTED immediately
    const brokerAll403 = createCapabilityOAuthBroker({
      vault,
      fetcher: makeAllowFetch(false) as unknown as typeof fetch,
      openExternal: vi.fn()
    })
    const all403 = await brokerAll403.startAuth({
      capabilityId: 'mcp:all-403',
      serverUrl: 'https://strict-cancel.mcp.test/mcp',
      defaultSharedClis: ['claude']
    })
    expect(all403.ok).toBe(false)
    expect(all403.code).toBe('OAUTH_DCR_CLIENT_REJECTED')
    expect(all403.pendingSessionId).toBeUndefined()
  })
})
