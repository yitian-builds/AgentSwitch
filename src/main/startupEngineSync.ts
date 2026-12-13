import type {
  CliInstallProgressState,
  EngineAutoSyncKindState,
  EngineAutoSyncState,
  ModelList,
  ProfileKind
} from '@shared/types'
import { KINDS } from '@shared/types'

export const STARTUP_SYNC_DELAY_MS = 9_000
export const CLI_CHECK_COOLDOWN_MS = 2 * 60 * 60 * 1000

const SETTING_ENABLED_KEY = 'autoUpdateEngines'
const SETTING_META_KEY = 'engineAutoSync'

interface PersistedEngineAutoSync {
  lastRunAt?: number | null
  engines?: Partial<Record<ProfileKind, {
    lastCliCheckAt?: number | null
    lastModelsSyncAt?: number | null
    status?: EngineAutoSyncKindState['status']
    lastUpdatedVersion?: string | null
    lastError?: string | null
  }>>
}

export interface StartupEngineSyncDeps {
  readSettings: () => Record<string, unknown>
  writeSettings: (patch: Record<string, unknown>) => void
  /** Returns installed CLI kinds eligible for background sync (binary present on PATH). */
  getInstalledKinds: () => ProfileKind[]
  /** Whether a kind supports automated update (e.g., not unmaintained without custom updateCommand). */
  canUpdateKind: (kind: ProfileKind) => boolean
  /** True when any account of this kind has an active chat turn, dispatch step, PTY run, or ACP turn. */
  isKindBusy: (kind: ProfileKind) => boolean
  /** True when a CLI install/update job is already running for this kind. */
  isKindUpdating: (kind: ProfileKind) => boolean
  /** Reads current CLI version before update to detect actual version changes. */
  probeCliVersion: (kind: ProfileKind) => Promise<string | null>
  /** Runs the silent CLI update through CliInstallerManager (reuses managed npm prefix & subprocess timeout). */
  runSilentCliUpdate: (kind: ProfileKind, previousVersion: string | null) => Promise<CliInstallProgressState>
  /** Refreshes sub-models for all accounts of this kind (SWR cache-first; never wipes cache on error/empty). */
  refreshModelsByKind: (kind: ProfileKind) => Promise<ModelList[]>
  /** Broadcasts updated auto-sync state to renderer windows. */
  broadcastState: (state: EngineAutoSyncState) => void
  /** Optional clock & timing overrides for tests. */
  now?: () => number
  delayMs?: number
  cooldownMs?: number
}

export interface StartupEngineSyncController {
  scheduleStartupSync: () => void
  runNow: () => Promise<void>
  notifyEngineIdle: (kind?: ProfileKind) => void
  getState: () => EngineAutoSyncState
  isEnabled: () => boolean
  setEnabled: (enabled: boolean) => EngineAutoSyncState
  getDeferredKinds: () => ProfileKind[]
  dispose: () => void
}

function emptyKindState(): EngineAutoSyncKindState {
  return {
    lastCliCheckAt: null,
    lastModelsSyncAt: null,
    status: 'idle'
  }
}

function normalizeVersion(v: string | null | undefined): string | null {
  if (!v) return null
  const trimmed = v.trim().replace(/^v/i, '')
  return trimmed || null
}

export function createStartupEngineSync(deps: StartupEngineSyncDeps): StartupEngineSyncController {
  const now = deps.now ?? (() => Date.now())
  const delayMs = deps.delayMs ?? STARTUP_SYNC_DELAY_MS
  const cooldownMs = deps.cooldownMs ?? CLI_CHECK_COOLDOWN_MS

  let startupTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let running = false
  let scheduled = false
  let activeQueue: Promise<void> = Promise.resolve()
  const deferredKinds = new Set<ProfileKind>()

  const loadPersisted = (): { enabled: boolean; lastRunAt: number | null; engines: Partial<Record<ProfileKind, EngineAutoSyncKindState>> } => {
    const raw = deps.readSettings()
    const enabled = raw[SETTING_ENABLED_KEY] !== false
    const meta = raw[SETTING_META_KEY] as PersistedEngineAutoSync | undefined
    const engines: Partial<Record<ProfileKind, EngineAutoSyncKindState>> = {}
    if (meta?.engines && typeof meta.engines === 'object') {
      for (const kind of KINDS) {
        const entry = meta.engines[kind]
        if (!entry || typeof entry !== 'object') continue
        engines[kind] = {
          lastCliCheckAt: typeof entry.lastCliCheckAt === 'number' ? entry.lastCliCheckAt : null,
          lastModelsSyncAt: typeof entry.lastModelsSyncAt === 'number' ? entry.lastModelsSyncAt : null,
          status: entry.status && entry.status !== 'syncing' ? entry.status : 'idle',
          ...(entry.lastUpdatedVersion !== undefined ? { lastUpdatedVersion: entry.lastUpdatedVersion } : {}),
          ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {})
        }
      }
    }
    return {
      enabled,
      lastRunAt: typeof meta?.lastRunAt === 'number' ? meta.lastRunAt : null,
      engines
    }
  }

  let state: EngineAutoSyncState = {
    ...loadPersisted(),
    running: false
  }

  const persist = () => {
    const enginesPayload: PersistedEngineAutoSync['engines'] = {}
    for (const kind of KINDS) {
      const entry = state.engines[kind]
      if (!entry) continue
      enginesPayload[kind] = {
        lastCliCheckAt: entry.lastCliCheckAt,
        lastModelsSyncAt: entry.lastModelsSyncAt,
        status: entry.status === 'syncing' ? 'idle' : entry.status,
        lastUpdatedVersion: entry.lastUpdatedVersion ?? null,
        lastError: entry.lastError ?? null
      }
    }
    try {
      deps.writeSettings({
        [SETTING_ENABLED_KEY]: state.enabled,
        [SETTING_META_KEY]: {
          lastRunAt: state.lastRunAt,
          engines: enginesPayload
        }
      })
    } catch (err) {
      console.warn('[startupEngineSync] failed to persist state', err)
    }
  }

  const snapshot = (): EngineAutoSyncState => ({
    enabled: state.enabled,
    running,
    lastRunAt: state.lastRunAt,
    engines: Object.fromEntries(
      Object.entries(state.engines).map(([k, v]) => [k, { ...v, deferred: deferredKinds.has(k as ProfileKind) }])
    ) as Partial<Record<ProfileKind, EngineAutoSyncKindState>>
  })

  const emit = () => {
    try {
      deps.broadcastState(snapshot())
    } catch {
      /* ignore */
    }
  }

  const updateKindState = (kind: ProfileKind, patch: Partial<EngineAutoSyncKindState>) => {
    const prev = state.engines[kind] ?? emptyKindState()
    state.engines[kind] = {
      ...prev,
      ...patch,
      deferred: deferredKinds.has(kind)
    }
    persist()
    emit()
  }

  const syncSingleKind = async (kind: ProfileKind, options: { refreshModels: boolean; bypassCooldown?: boolean }): Promise<void> => {
    if (disposed || !state.enabled) return

    const currentEntry = state.engines[kind] ?? emptyKindState()

    // Timing A: lightweight SWR sub-model refresh (runs even inside CLI check cooldown)
    if (options.refreshModels) {
      try {
        const refreshed = await deps.refreshModelsByKind(kind)
        if (refreshed.some((l) => l.source !== 'cache' && l.source !== 'static' && l.models.length > 0)) {
          updateKindState(kind, { lastModelsSyncAt: now() })
        }
      } catch (err) {
        console.warn(`[startupEngineSync] silent model refresh failed for ${kind}`, err)
      }
    }

    if (disposed || !state.enabled) return
    if (!deps.canUpdateKind(kind)) return

    const lastCheck = currentEntry.lastCliCheckAt ?? 0
    if (!options.bypassCooldown && lastCheck > 0 && now() - lastCheck < cooldownMs) {
      return
    }

    // Idle-safety check: never kill or overwrite a CLI that has active chats/dispatch steps
    if (deps.isKindBusy(kind)) {
      deferredKinds.add(kind)
      updateKindState(kind, { status: 'deferred', deferred: true })
      return
    }

    if (deps.isKindUpdating(kind)) {
      return
    }

    deferredKinds.delete(kind)
    updateKindState(kind, { status: 'syncing', deferred: false })

    let previousVersion: string | null = null
    try {
      previousVersion = await deps.probeCliVersion(kind)
    } catch {
      previousVersion = null
    }

    if (disposed || !state.enabled) return

    // Re-check busy right before launching the update in case a turn started during version probe
    if (deps.isKindBusy(kind)) {
      deferredKinds.add(kind)
      updateKindState(kind, { status: 'deferred', deferred: true })
      return
    }

    try {
      const result = await deps.runSilentCliUpdate(kind, previousVersion)
      const checkedAt = now()
      if (result.stage === 'success') {
        const prevNorm = normalizeVersion(previousVersion)
        const nextNorm = normalizeVersion(result.installedVersion)
        const upgraded = Boolean(nextNorm && prevNorm !== nextNorm)
        updateKindState(kind, {
          lastCliCheckAt: checkedAt,
          lastModelsSyncAt: checkedAt,
          status: upgraded ? 'updated' : 'up-to-date',
          lastUpdatedVersion: nextNorm ?? prevNorm,
          lastError: null,
          deferred: false
        })
      } else if (result.stage === 'cancelled') {
        updateKindState(kind, { status: 'idle', deferred: false })
      } else {
        const msg = result.errorMessage || 'Background update failed'
        console.warn(`[startupEngineSync] silent CLI update failed for ${kind}: ${msg}`)
        updateKindState(kind, {
          lastCliCheckAt: checkedAt,
          status: 'error',
          lastError: msg,
          deferred: false
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[startupEngineSync] silent CLI update error for ${kind}`, err)
      updateKindState(kind, {
        lastCliCheckAt: now(),
        status: 'error',
        lastError: msg,
        deferred: false
      })
    }
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    activeQueue = activeQueue
      .then(async () => {
        if (disposed || !state.enabled) return
        running = true
        emit()
        try {
          await task()
        } finally {
          running = false
          state.lastRunAt = now()
          persist()
          emit()
        }
      })
      .catch((err) => {
        console.warn('[startupEngineSync] unexpected queue error', err)
      })
    return activeQueue
  }

  const runNow = (): Promise<void> => {
    if (disposed || !state.enabled) return Promise.resolve()
    return enqueue(async () => {
      const installed = deps.getInstalledKinds()
      // Serial concurrency = 1 to avoid startup CPU / disk / network spikes
      for (const kind of installed) {
        if (disposed || !state.enabled) break
        await syncSingleKind(kind, { refreshModels: true })
      }
    })
  }

  const scheduleStartupSync = (): void => {
    if (disposed || scheduled || !state.enabled) return
    scheduled = true
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (disposed || !state.enabled) return
      void runNow()
    }, delayMs)
    if (typeof startupTimer === 'object' && 'unref' in startupTimer && typeof startupTimer.unref === 'function') {
      startupTimer.unref()
    }
  }

  const notifyEngineIdle = (targetKind?: ProfileKind): void => {
    if (disposed || !state.enabled || deferredKinds.size === 0) return
    const candidates = targetKind
      ? (deferredKinds.has(targetKind) ? [targetKind] : [])
      : [...deferredKinds]
    const ready = candidates.filter((k) => !deps.isKindBusy(k) && !deps.isKindUpdating(k))
    if (!ready.length) return
    void enqueue(async () => {
      for (const kind of ready) {
        if (disposed || !state.enabled) break
        if (!deferredKinds.has(kind)) continue
        await syncSingleKind(kind, { refreshModels: false, bypassCooldown: true })
      }
    })
  }

  const setEnabled = (enabled: boolean): EngineAutoSyncState => {
    state.enabled = enabled
    if (!enabled) {
      if (startupTimer) {
        clearTimeout(startupTimer)
        startupTimer = null
      }
      deferredKinds.clear()
    }
    persist()
    emit()
    return snapshot()
  }

  const dispose = (): void => {
    disposed = true
    if (startupTimer) {
      clearTimeout(startupTimer)
      startupTimer = null
    }
    deferredKinds.clear()
  }

  return {
    scheduleStartupSync,
    runNow,
    notifyEngineIdle,
    getState: snapshot,
    isEnabled: () => state.enabled,
    setEnabled,
    getDeferredKinds: () => [...deferredKinds],
    dispose
  }
}
