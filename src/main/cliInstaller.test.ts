import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliInstallProgressState } from '@shared/cliInstall'
import {
  CLI_SUBPROCESS_SILENT_TIMEOUT_MS,
  CLI_SUBPROCESS_TOTAL_TIMEOUT_MS,
  CliInstallerManager,
  checkNpmGlobalPrefixWritable,
  hasSubprocessProgressOutput,
  isPermissionDeniedOutput,
  type CliInstallerDeps
} from './cliInstaller'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => tmpdir(),
    getAppPath: () => tmpdir()
  },
  session: {
    defaultSession: {
      resolveProxy: async () => 'DIRECT'
    }
  }
}))

interface MockChild extends EventEmitter {
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

function createMockSpawner(
  onRun?: (info: { args: string[]; env: Record<string, string | undefined>; child: MockChild }) => void
) {
  const calls: { args: string[]; env: Record<string, string | undefined>; child: MockChild }[] = []
  const spawnCommand = ((_cmd: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn()
    }) as MockChild
    const record = { args, env: opts?.env ?? {}, child }
    calls.push(record)
    onRun?.(record)
    return child
  }) as unknown as NonNullable<CliInstallerDeps['spawnCommand']>
  return { calls, spawnCommand }
}

describe('CliInstallerManager — npm EACCES fallback & claude update timeout', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentswitch-cli-installer-test-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('auto-switches to user-writable managed prefix when global node_modules is not writable', async () => {
    const sysPrefix = join(dir, 'readonly-global')
    const sysBin = join(sysPrefix, 'bin')
    const managedPrefix = join(dir, 'managed-npm-global')
    const managedCache = join(dir, 'managed-npm-cache')
    const { calls, spawnCommand } = createMockSpawner(({ child }) => {
      queueMicrotask(() => {
        child.stdout.end('added 1 package\n')
        child.stderr.end()
        child.emit('close', 0)
      })
    })

    const refreshRuntimePaths = vi.fn()
    const manager = new CliInstallerManager({
      broadcastProgress: () => {},
      broadcastState: () => {},
      onCliUpdated: async () => ({
        kind: 'codex',
        binaryPath: join(managedPrefix, 'bin', 'codex'),
        version: '1.4.0',
        source: 'update',
        hasRunningTasks: false,
        updatedAt: Date.now(),
        affectedProfileIds: []
      }),
      tempRoot: dir,
      spawnCommand,
      installCommand: () => 'npm install -g @openai/codex@latest',
      missingInstallTool: () => null,
      buildInstallSpec: () => ({
        shell: 'mock-shell',
        args: ['install'],
        cwd: dir,
        env: { PATH: sysBin, HOME: dir },
        injected: {}
      }),
      kindBinaryPath: () => join(managedPrefix, 'bin', 'codex'),
      refreshRuntimePaths,
      resolveNpmGlobalPrefix: async () => sysPrefix,
      checkDirWritable: async (target) => !target.startsWith(sysPrefix),
      managedNpmPrefix: () => managedPrefix,
      managedNpmCache: () => managedCache,
      network: {
        getAppProxy: () => '',
        resolveSystemProxy: async () => 'DIRECT',
        fetchTextTransport: async () =>
          JSON.stringify({
            version: '1.4.0',
            dist: { tarball: 'https://example.test/codex-1.4.0.tgz' }
          }),
        downloadTransport: async (opts) => ({
          totalBytes: 4,
          downloadedBytes: 4,
          finalUrl: opts.url
        })
      }
    })

    const result = await manager.start('codex', true)
    expect(result.stage).toBe('success')
    expect(result.installedVersion).toBe('1.4.0')
    expect(refreshRuntimePaths).toHaveBeenCalledTimes(1)
    expect(existsSync(join(managedPrefix, 'bin'))).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].args[1]).toContain(`--prefix '${managedPrefix}'`)
    expect(calls[0].env.npm_config_prefix).toBe(managedPrefix)
    expect(calls[0].env.PATH?.split(':')[0]).toBe(join(managedPrefix, 'bin'))
  })

  it('intercepts residual EACCES errors with permission_denied code and copyable fixCommand', async () => {
    const sysPrefix = join(dir, 'readonly-global')
    const sysBin = join(sysPrefix, 'bin')
    const managedPrefix = join(dir, 'managed-npm-global')
    const managedCache = join(dir, 'managed-npm-cache')
    const { spawnCommand } = createMockSpawner(({ child }) => {
      queueMicrotask(() => {
        child.stderr.end(
          `npm error code EACCES\nnpm error syscall mkdir\nnpm error path ${join(sysPrefix, 'lib', 'node_modules', '@openai')}\n`
        )
        child.stdout.end()
        child.emit('close', 243)
      })
    })

    const manager = new CliInstallerManager({
      broadcastProgress: () => {},
      broadcastState: () => {},
      onCliUpdated: async () => ({
        kind: 'codex',
        binaryPath: null,
        version: null,
        source: 'update',
        hasRunningTasks: false,
        updatedAt: Date.now(),
        affectedProfileIds: []
      }),
      tempRoot: dir,
      spawnCommand,
      installCommand: () => 'npm install -g @openai/codex@latest',
      missingInstallTool: () => null,
      buildInstallSpec: () => ({
        shell: 'mock-shell',
        args: ['install'],
        cwd: dir,
        env: { PATH: sysBin, HOME: dir },
        injected: {}
      }),
      kindBinaryPath: () => null,
      refreshRuntimePaths: () => {},
      resolveNpmGlobalPrefix: async () => sysPrefix,
      checkDirWritable: async () => true,
      managedNpmPrefix: () => managedPrefix,
      managedNpmCache: () => managedCache,
      network: {
        getAppProxy: () => '',
        resolveSystemProxy: async () => 'DIRECT',
        fetchTextTransport: async () =>
          JSON.stringify({
            version: '1.4.0',
            dist: { tarball: 'https://example.test/codex-1.4.0.tgz' }
          }),
        downloadTransport: async (opts) => ({
          totalBytes: 3,
          downloadedBytes: 3,
          finalUrl: opts.url
        })
      }
    })

    const result = await manager.start('codex', true)
    expect(result.stage).toBe('error')
    expect(result.errorCode).toBe('permission_denied')
    expect(result.noProxyDetected).toBe(false)
    expect(result.fixCommand).toContain('--prefix')
    expect(result.fixCommand).toContain('@openai/codex@1.4.0')
    expect(result.detailLog).toContain('EACCES')
  })

  it('detects non-writable global prefix via checkNpmGlobalPrefixWritable', async () => {
    const sysPrefix = join(dir, 'readonly-global')
    const writable = await checkNpmGlobalPrefixWritable(sysPrefix, '@openai/codex', async (p) => {
      return !p.includes('node_modules')
    })
    expect(writable).toBe(false)
    expect(isPermissionDeniedOutput('npm ERR! code EACCES')).toBe(true)
  })

  it('does not kill claude update when silent for > 15 seconds after printing Updating to ...', async () => {
    vi.useFakeTimers()
    expect(CLI_SUBPROCESS_SILENT_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000)
    expect(CLI_SUBPROCESS_TOTAL_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000)
    expect(hasSubprocessProgressOutput('Checking for updates...\nUpdating to 2.1.0')).toBe(true)

    const fakeClaudeBin = join(dir, 'bin', 'claude')
    const { calls, spawnCommand } = createMockSpawner()
    const states: CliInstallProgressState[] = []
    const manager = new CliInstallerManager({
      broadcastProgress: (s) => states.push(s),
      broadcastState: () => {},
      onCliUpdated: async () => ({
        kind: 'claude',
        binaryPath: fakeClaudeBin,
        version: '2.1.0',
        source: 'update',
        hasRunningTasks: false,
        updatedAt: Date.now(),
        affectedProfileIds: []
      }),
      tempRoot: dir,
      spawnCommand,
      installCommand: () => 'claude update',
      missingInstallTool: () => null,
      buildInstallSpec: () => ({
        shell: 'mock-shell',
        args: ['update'],
        cwd: dir,
        env: { PATH: join(dir, 'bin'), HOME: dir },
        injected: {}
      }),
      kindBinaryPath: () => fakeClaudeBin,
      refreshRuntimePaths: () => {}
    })

    const promise = manager.start('claude', true)
    expect(calls).toHaveLength(1)
    const { child } = calls[0]

    child.stdout.write('Checking for updates...\nUpdating to 2.1.0\n')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(child.kill).not.toHaveBeenCalled()

    child.stdout.end('Successfully updated to 2.1.0\n')
    child.stderr.end()
    child.emit('close', 0)

    const result = await promise
    expect(result.stage).toBe('success')
    expect(result.installedVersion).toBe('2.1.0')
    expect(states.some((s) => s.targetVersion === '2.1.0')).toBe(true)
  })

  it('reports update_timeout without false Transfer stalled / no data received attribution when timing out after progress', async () => {
    vi.useFakeTimers()
    const fakeClaudeBin = join(dir, 'bin', 'claude')
    const { calls, spawnCommand } = createMockSpawner()
    const manager = new CliInstallerManager({
      broadcastProgress: () => {},
      broadcastState: () => {},
      onCliUpdated: async () => ({
        kind: 'claude',
        binaryPath: null,
        version: null,
        source: 'update',
        hasRunningTasks: false,
        updatedAt: Date.now(),
        affectedProfileIds: []
      }),
      tempRoot: dir,
      spawnCommand,
      installCommand: () => 'claude update',
      missingInstallTool: () => null,
      buildInstallSpec: () => ({
        shell: 'mock-shell',
        args: ['update'],
        cwd: dir,
        env: { PATH: join(dir, 'bin'), HOME: dir },
        injected: {}
      }),
      kindBinaryPath: () => fakeClaudeBin,
      refreshRuntimePaths: () => {},
      network: {
        getAppProxy: () => '',
        resolveSystemProxy: async () => 'DIRECT'
      }
    })

    const promise = manager.start('claude', true)
    expect(calls).toHaveLength(1)
    const { child } = calls[0]

    child.stdout.write('Checking for updates...\nUpdating to 2.1.0\n')
    await vi.advanceTimersByTimeAsync(CLI_SUBPROCESS_SILENT_TIMEOUT_MS + 100)

    const result = await promise
    expect(result.stage).toBe('error')
    expect(result.errorCode).toBe('update_timeout')
    expect(result.noProxyDetected).toBe(false)
    expect(result.directError).toBeNull()
    expect(result.errorMessage).not.toMatch(/Transfer stalled|no data received|no system or app proxy detected/i)
  })
})
