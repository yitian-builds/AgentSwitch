import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIdleCliInstallState } from '@shared/cliInstall'
import type { CliInstallProgressState, ModelList, ProfileKind } from '@shared/types'
import {
  CLI_CHECK_COOLDOWN_MS,
  STARTUP_SYNC_DELAY_MS,
  createStartupEngineSync
} from './startupEngineSync'
import { createCliUpdateHandler } from './cliUpdate'

function makeInstallState(
  kind: ProfileKind,
  overrides: Partial<CliInstallProgressState> = {}
): CliInstallProgressState {
  return {
    ...createIdleCliInstallState(kind, 'update', Date.now()),
    stage: 'success',
    route: 'direct',
    percent: 100,
    installedVersion: '2.1.346',
    ...overrides
  }
}

function createHarness(overrides: Partial<{
  initialSettings: Record<string, unknown>
  installedKinds: ProfileKind[]
  busyKinds: Set<ProfileKind>
  updatingKinds: Set<ProfileKind>
  versions: Partial<Record<ProfileKind, string | null>>
  now: () => number
  runSilentCliUpdate: (kind: ProfileKind, previousVersion: string | null) => Promise<CliInstallProgressState>
  refreshModelsByKind: (kind: ProfileKind) => Promise<ModelList[]>
}> = {}) {
  let settings: Record<string, unknown> = { ...(overrides.initialSettings ?? {}) }
  const installed = overrides.installedKinds ?? (['claude', 'codex'] as ProfileKind[])
  const busyKinds = overrides.busyKinds ?? new Set<ProfileKind>()
  const updatingKinds = overrides.updatingKinds ?? new Set<ProfileKind>()
  const versions = overrides.versions ?? { claude: '2.1.10', codex: '0.112.0' }
  const broadcasts: unknown[] = []
  const runSilentCliUpdate = vi.fn(
    overrides.runSilentCliUpdate ?? (async (kind: ProfileKind) => makeInstallState(kind))
  )
  const refreshModelsByKind = vi.fn(
    overrides.refreshModelsByKind ?? (async (): Promise<ModelList[]> => [])
  )

  const controller = createStartupEngineSync({
    readSettings: () => settings,
    writeSettings: (patch) => {
      settings = { ...settings, ...patch }
    },
    getInstalledKinds: () => installed,
    canUpdateKind: () => true,
    isKindBusy: (kind) => busyKinds.has(kind),
    isKindUpdating: (kind) => updatingKinds.has(kind),
    probeCliVersion: async (kind) => versions[kind] ?? null,
    runSilentCliUpdate,
    refreshModelsByKind,
    broadcastState: (state) => broadcasts.push(state),
    now: overrides.now ?? (() => Date.now())
  })

  return {
    controller,
    busyKinds,
    updatingKinds,
    runSilentCliUpdate,
    refreshModelsByKind,
    broadcasts,
    getSettings: () => settings
  }
}

describe('startupEngineSync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('delays startup sync by 9s and processes installed CLIs serially (concurrency = 1)', async () => {
    let active = 0
    let maxConcurrency = 0
    const order: ProfileKind[] = []

    const h = createHarness({
      installedKinds: ['claude', 'codex', 'gemini'],
      runSilentCliUpdate: async (kind) => {
        active += 1
        maxConcurrency = Math.max(maxConcurrency, active)
        order.push(kind)
        await Promise.resolve()
        await Promise.resolve()
        active -= 1
        return makeInstallState(kind)
      }
    })

    const start = Date.now()
    h.controller.scheduleStartupSync()
    await vi.advanceTimersByTimeAsync(STARTUP_SYNC_DELAY_MS - 100)
    expect(h.runSilentCliUpdate).not.toHaveBeenCalled()
    expect(h.refreshModelsByKind).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(150)
    expect(order).toEqual(['claude', 'codex', 'gemini'])
    expect(maxConcurrency).toBe(1)
    expect(h.refreshModelsByKind).toHaveBeenCalledTimes(3)
    expect(h.controller.getState().running).toBe(false)
    expect(h.controller.getState().lastRunAt).toBe(start + STARTUP_SYNC_DELAY_MS)
  })

  it('does not run startup sync when the user disables auto-update', async () => {
    const h = createHarness({ initialSettings: { autoUpdateEngines: false } })
    expect(h.controller.getState().enabled).toBe(false)

    h.controller.scheduleStartupSync()
    await vi.advanceTimersByTimeAsync(STARTUP_SYNC_DELAY_MS + 1000)

    expect(h.runSilentCliUpdate).not.toHaveBeenCalled()
    expect(h.refreshModelsByKind).not.toHaveBeenCalled()
  })

  it('skips CLI upgrade within the 2h cooldown while still refreshing sub-model lists', async () => {
    const now = Date.now()
    const h = createHarness({
      installedKinds: ['claude', 'codex'],
      initialSettings: {
        engineAutoSync: {
          lastRunAt: now - 30 * 60 * 1000,
          engines: {
            claude: { lastCliCheckAt: now - 30 * 60 * 1000, status: 'up-to-date' },
            codex: { lastCliCheckAt: now - CLI_CHECK_COOLDOWN_MS - 1000, status: 'up-to-date' }
          }
        }
      }
    })

    await h.controller.runNow()

    expect(h.refreshModelsByKind).toHaveBeenCalledWith('claude')
    expect(h.refreshModelsByKind).toHaveBeenCalledWith('codex')
    expect(h.runSilentCliUpdate).not.toHaveBeenCalledWith('claude', expect.anything())
    expect(h.runSilentCliUpdate).toHaveBeenCalledWith('codex', '0.112.0')
  })

  it('skips busy engines without interrupting active chats and retries automatically when idle', async () => {
    const busyKinds = new Set<ProfileKind>(['claude'])
    const h = createHarness({
      installedKinds: ['claude', 'codex'],
      busyKinds
    })

    await h.controller.runNow()

    expect(h.runSilentCliUpdate).not.toHaveBeenCalledWith('claude', expect.anything())
    expect(h.runSilentCliUpdate).toHaveBeenCalledWith('codex', '0.112.0')
    expect(h.controller.getState().engines.claude?.status).toBe('deferred')
    expect(h.controller.getDeferredKinds()).toEqual(['claude'])

    // Active chat finishes -> notifyEngineIdle triggers deferred update
    busyKinds.delete('claude')
    h.controller.notifyEngineIdle('claude')
    await vi.runAllTimersAsync()

    expect(h.runSilentCliUpdate).toHaveBeenCalledWith('claude', '2.1.10')
    expect(h.controller.getState().engines.claude?.status).toBe('updated')
    expect(h.controller.getDeferredKinds()).toEqual([])
  })

  it('skips engines that already have an active manual or background update job', async () => {
    const h = createHarness({
      installedKinds: ['claude', 'codex'],
      updatingKinds: new Set<ProfileKind>(['codex'])
    })

    await h.controller.runNow()

    expect(h.runSilentCliUpdate).toHaveBeenCalledWith('claude', '2.1.10')
    expect(h.runSilentCliUpdate).not.toHaveBeenCalledWith('codex', expect.anything())
  })

  it('fails silently without throwing when a single engine update or model refresh fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = createHarness({
      installedKinds: ['claude', 'codex'],
      runSilentCliUpdate: async (kind) => {
        if (kind === 'claude') throw new Error('network offline')
        return makeInstallState(kind, { installedVersion: '0.112.0' })
      },
      refreshModelsByKind: async (kind) => {
        if (kind === 'claude') throw new Error('offline')
        return []
      }
    })

    await expect(h.controller.runNow()).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalled()
    expect(h.controller.getState().engines.claude?.status).toBe('error')
    expect(h.controller.getState().engines.claude?.lastError).toContain('network offline')
    expect(h.runSilentCliUpdate).toHaveBeenCalledWith('codex', '0.112.0')
    expect(h.controller.getState().engines.codex?.status).toBe('up-to-date')
  })

  it('propagates source="auto" and previousVersion through cliUpdate, retires idle pools, and refreshes sub-models immediately', async () => {
    const events: unknown[] = []
    const refreshModelsByKind = vi.fn(async (): Promise<ModelList[]> => [])
    const retireKiro = vi.fn()
    const retireClaude = vi.fn()

    const onCliUpdated = createCliUpdateHandler({
      invalidateCliPathCache: vi.fn(),
      invalidateCliVersionCache: vi.fn(),
      kindBinaryPath: (kind) => `/opt/test/bin/${kind}`,
      probeCliVersion: async () => '2.1.346',
      retireAgyAcpOnCliUpdate: vi.fn(),
      retireKiroAcpOnCliUpdate: retireKiro,
      retireCodexAppServerOnCliUpdate: vi.fn(),
      retireClaudeStreamOnCliUpdate: retireClaude,
      listProfiles: () => [
        { id: 'p-claude', kind: 'claude' },
        { id: 'p-kiro', kind: 'kiro' }
      ],
      isProfileRunning: () => false,
      forgetModelsByKind: vi.fn(),
      refreshModelsByKind,
      broadcastState: vi.fn(),
      broadcastCliUpdated: (event) => events.push(event)
    })

    await onCliUpdated('claude', { source: 'auto', previousVersion: '2.1.300', silent: true })
    await onCliUpdated('kiro', { source: 'auto', previousVersion: '1.2.0', silent: true })

    expect(retireClaude).toHaveBeenCalledTimes(1)
    expect(retireKiro).toHaveBeenCalledTimes(1)
    expect(refreshModelsByKind).toHaveBeenCalledWith('claude')
    expect(refreshModelsByKind).toHaveBeenCalledWith('kiro')
    expect(events[0]).toEqual(
      expect.objectContaining({
        kind: 'claude',
        version: '2.1.346',
        previousVersion: '2.1.300',
        source: 'auto',
        silent: true,
        hasRunningTasks: false
      })
    )
  })
})
