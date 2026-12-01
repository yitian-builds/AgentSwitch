import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { claudeSecurityPolicy } from '@shared/claudeSecurity'
import type { ProfileConfig } from '@shared/types'
import type { PreflightInput } from './preflight'

const root = mkdtempSync(join(tmpdir(), 'agentswitch-non-claude-isolation-'))
const home = join(root, 'home')
const userData = join(root, 'data')
const agyPoolRetire = vi.fn()
const kiroPoolRetire = vi.fn()
const runAgyAcpMock = vi.fn()

vi.mock('electron', () => ({ app: { getPath: () => userData, getVersion: () => '0.1.11' } }))
vi.mock('../shellEnv', async (original) => ({
  ...await original<typeof import('../shellEnv')>(),
  realHome: home,
  getBaseEnv: () => ({
    HOME: home,
    PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: '127.0.0.1,localhost,*.local',
    TZ: 'Asia/Shanghai',
    LANG: 'zh_CN.UTF-8',
    KIRO_HOME: join(home, '.kiro')
  })
}))
vi.mock('../secrets', () => ({ secrets: () => ({ remove: vi.fn(), get: () => null }) }))
vi.mock('../acp/pool', () => ({
  agyAcpPool: { disabled: () => false, retire: (...args: unknown[]) => agyPoolRetire(...args), retireWhenIdle: vi.fn() },
  kiroAcpPool: { disabled: () => false, retire: (...args: unknown[]) => kiroPoolRetire(...args), retireWhenIdle: vi.fn() }
}))
vi.mock('../acp/agySession', () => ({
  AgyAcpStartupError: class AgyAcpStartupError extends Error {},
  runAgyAcp: (...args: unknown[]) => runAgyAcpMock(...args)
}))
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawnSync: vi.fn((cmd: string, args?: string[]) => {
    if (cmd === '/usr/bin/security' && args?.[0] === 'create-keychain') {
      const kcPath = args[args.length - 1]
      if (kcPath) {
        mkdirSync(dirname(kcPath), { recursive: true })
        writeFileSync(kcPath, 'mock-keychain')
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  })
}))

const profiles = await import('../profiles')
const { sanitizeEnv, runPreflight } = await import('./preflight')
const { GuardSessionManager, claudeSecurityManager } = await import('./guardSessionManager')
const { runAgent } = await import('../agentRunner')

function fixture(kind: ProfileConfig['kind'], configDir: string, overrides: Partial<ProfileConfig> = {}): ProfileConfig {
  return {
    id: `${kind}-test`,
    name: kind,
    kind,
    configDir,
    imported: false,
    extraEnv: {},
    loginCommand: kind === 'gemini' ? 'agy' : kind,
    runCommand: kind === 'gemini' ? 'agy' : kind,
    defaultModel: '',
    autoApprove: 'edits',
    createdAt: 0,
    ...overrides
  }
}

function put(path: string, data = 'fixture'): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
  return path
}

function init(...accounts: ProfileConfig[]) {
  put(join(userData, 'config.json'), JSON.stringify({
    version: 2,
    profiles: accounts,
    kinds: {},
    migrations: ['agy-import', 'claude-auth-login', 'kiro-import'],
    firstRunDone: true
  }))
  profiles.initProfiles()
}

beforeEach(() => {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  agyPoolRetire.mockClear()
  kiroPoolRetire.mockClear()
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('Non-Claude isolation from Claude Security Guard', () => {
  it('never mutates process.env or input env when sanitizeEnv runs for Claude', () => {
    const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'no_proxy', 'TZ', 'LANG', 'LC_ALL', 'NODE_USE_ENV_PROXY'] as const
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    const cfg = fixture('claude', join(userData, 'profiles', 'claude-test'))
    const inputEnv: Record<string, string> = {
      HOME: home,
      PATH: '/usr/bin:/bin',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost,*.local',
      TZ: 'Asia/Shanghai',
      LANG: 'zh_CN.UTF-8'
    }
    const hostEnv = { ...inputEnv }
    const input: PreflightInput = {
      cfg,
      env: inputEnv,
      hostEnv,
      credentials: {},
      configDir: cfg.configDir,
      systemDir: false,
      otherDirs: [],
      launchContext: { mode: 'run' }
    }
    const policy = { ...claudeSecurityPolicy(cfg), allowLocalHttpMcp: true }
    const fakeProxy = { url: 'http://agentswitch:0123456789abcdef0123456789abcdef@127.0.0.1:43210' } as never

    const sanitized = sanitizeEnv(input, policy, { ip: '8.8.8.8', country: 'US', timezone: 'America/New_York', source: 'test', probedAt: 1 }, fakeProxy)

    expect(sanitized.HTTPS_PROXY).toBe('http://agentswitch:0123456789abcdef0123456789abcdef@127.0.0.1:43210')
    expect(sanitized.NODE_USE_ENV_PROXY).toBe('1')
    expect(sanitized.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(sanitized.TZ).toBe('America/New_York')
    expect(sanitized.LANG).toBe('en_US.UTF-8')

    // Original process.env and input copies remain completely untouched.
    for (const k of keys) expect(process.env[k]).toBe(before[k])
    expect(inputEnv).toEqual(hostEnv)
  })

  it.each(['gemini', 'codex', 'kiro'] as const)('keeps %s spawn environment completely free of Claude Guard proxy and overrides', (kind) => {
    const dir = join(userData, 'profiles', `${kind}-test`, ...(kind === 'gemini' ? ['home'] : []))
    const account = fixture(kind, dir, {
      ...(kind === 'gemini' ? { agyTransport: 'acp' as const } : {}),
      extraEnv: { CUSTOM_FLAG: '1' }
    })
    init(account)

    const spec = profiles.buildSpawnSpec(account.id, 'run', undefined, false)

    expect(spec.env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(spec.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(spec.env.HTTPS_PROXY).not.toMatch(/^http:\/\/agentswitch:[0-9a-f]{32}@127\.0\.0\.1:/)
    expect(spec.env.NODE_USE_ENV_PROXY).toBeUndefined()
    expect(spec.env.NO_PROXY).toBe('127.0.0.1,localhost,*.local')
    expect(spec.env.TZ).toBe('Asia/Shanghai')
    expect(spec.env.LANG).toBe('zh_CN.UTF-8')
    expect(spec.env.CUSTOM_FLAG).toBe('1')
    if (kind === 'gemini') {
      expect(spec.env.HOME).toBe(dir)
      expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    }
  })

  it('strips stray claudeSecurity fields from non-Claude profiles during load, migration, and update', () => {
    const strayPolicy = {
      enabled: true,
      preset: 'strict_official' as const,
      upstreamProxyUrl: 'http://127.0.0.1:7890',
      baseline: { mode: 'same_country' as const, locked: true, country: 'US' }
    }
    const agyDir = join(userData, 'profiles', 'gemini-test', 'home')
    const codexDir = join(userData, 'profiles', 'codex-test')
    init(
      fixture('gemini', agyDir, { agyTransport: 'acp', claudeSecurity: strayPolicy }),
      fixture('codex', codexDir, { claudeSecurity: strayPolicy })
    )

    const agyLoaded = profiles.getConfig('gemini-test')
    const codexLoaded = profiles.getConfig('codex-test')
    expect(agyLoaded.claudeSecurity).toBeUndefined()
    expect(agyLoaded.agyTransport).toBe('acp')
    expect(codexLoaded.claudeSecurity).toBeUndefined()

    const agyUpdated = profiles.updateProfile('gemini-test', { name: 'agy-renamed', claudeSecurity: strayPolicy })
    expect(agyUpdated.claudeSecurity).toBeUndefined()
    expect(agyUpdated.agyTransport).toBe('acp')
    expect(agyUpdated.name).toBe('agy-renamed')
  })

  it.each(['gemini', 'codex', 'kiro'] as const)('rejects %s accounts from claudeLaunchInput, runPreflight, and GuardSessionManager', async (kind) => {
    const dir = join(userData, 'profiles', `${kind}-test`, ...(kind === 'gemini' ? ['home'] : []))
    const account = fixture(kind, dir)
    init(account)

    expect(() => profiles.claudeLaunchInput(account.id, 'run', {})).toThrow('Expected a Claude account')

    const nonClaudeInput: PreflightInput = {
      cfg: account,
      env: { HOME: dir, PATH: '/usr/bin:/bin' },
      hostEnv: { HOME: home, PATH: '/usr/bin:/bin' },
      credentials: {},
      configDir: dir,
      systemDir: false,
      otherDirs: [],
      launchContext: { mode: 'run' }
    }
    const manager = new GuardSessionManager()
    await expect(runPreflight('bad-session', nonClaudeInput, {
      cliVersion: async () => '2.2.0',
      probe: {} as never,
      signal: new AbortController().signal,
      makeGuard: () => { throw new Error('must not create guard for non-claude') }
    })).rejects.toThrow('Expected a Claude account')

    await expect(manager.prepare(() => nonClaudeInput, async () => '2.2.0')).rejects.toThrow('Expected a Claude account')
    expect(manager.list()).toEqual([])
  })

  it('preserves isolated agy profile directory setup when clearIsolatedCredentials runs before buildSpawnSpec', () => {
    const agyDir = join(userData, 'profiles', 'gemini-test', 'home')
    const account = fixture('gemini', agyDir, { agyTransport: 'acp' })
    init(account)

    // Simulate stale token file before login cleanup.
    const staleToken = put(join(agyDir, '.gemini', 'oauth_token.json'), '{"old":true}')
    expect(existsSync(staleToken)).toBe(true)

    // Login order: clear credentials FIRST, then buildSpawnSpec(..., prepare=true) prepares dir/keychain.
    profiles.clearIsolatedCredentials(account)
    expect(existsSync(staleToken)).toBe(false)

    const spec = profiles.buildSpawnSpec(account.id, 'login', undefined, true)
    expect(existsSync(agyDir)).toBe(true)
    if (process.platform === 'darwin') {
      expect(existsSync(join(agyDir, 'Library', 'Keychains', 'agentswitch.keychain-db'))).toBe(true)
      expect(existsSync(join(agyDir, 'Library', 'Keychains', 'login.keychain-db'))).toBe(true)
      expect(existsSync(join(agyDir, 'Library', 'Keychains', '.passphrase'))).toBe(true)
    }
    expect(spec.env.HOME).toBe(agyDir)
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(spec.env.NODE_USE_ENV_PROXY).toBeUndefined()
  })

  it('routes agy ACP sessions directly to runAgyAcp without invoking Claude Security Guard', async () => {
    const agyDir = join(userData, 'profiles', 'gemini-test', 'home')
    const account = fixture('gemini', agyDir, { agyTransport: 'acp' })
    init(account)

    const prepareSpy = vi.spyOn(claudeSecurityManager, 'prepare')
    runAgyAcpMock.mockReset().mockReturnValue({
      done: Promise.resolve({ ok: true, stopped: false, text: 'ok', sessionId: 'sess-1', model: null, error: null, rateLimited: false }),
      kill: vi.fn()
    })

    const handle = runAgent({
      cfg: account,
      cwd: home,
      prompt: 'hello agy',
      system: null,
      model: null,
      resume: null,
      images: [],
      outDir: home
    }, () => {}, () => {})

    const result = await handle.done
    expect(result.ok).toBe(true)
    expect(runAgyAcpMock).toHaveBeenCalledTimes(1)
    expect(prepareSpy).not.toHaveBeenCalled()
    prepareSpy.mockRestore()
  })

  it('migrates persisted unlocked strict_official Claude profiles to dynamic mode while preserving locked ones', () => {
    const unlockedDir = join(userData, 'profiles', 'claude-unlocked')
    const lockedDir = join(userData, 'profiles', 'claude-locked')
    const unlocked = fixture('claude', unlockedDir, {
      id: 'claude-unlocked',
      claudeSecurity: {
        enabled: true,
        preset: 'strict_official',
        upstreamProxyUrl: null,
        baseline: { mode: 'same_country', locked: false }
      }
    })
    const locked = fixture('claude', lockedDir, {
      id: 'claude-locked',
      claudeSecurity: {
        enabled: true,
        preset: 'strict_official',
        upstreamProxyUrl: null,
        baseline: { mode: 'same_country', locked: true, country: 'US' }
      }
    })
    init(unlocked, locked)

    expect(profiles.getConfig('claude-unlocked').claudeSecurity).toMatchObject({
      preset: 'balanced_official',
      baseline: { mode: 'disabled', locked: false }
    })
    expect(profiles.getConfig('claude-locked').claudeSecurity).toMatchObject({
      preset: 'strict_official',
      baseline: { mode: 'same_country', locked: true, country: 'US' }
    })
  })
})
