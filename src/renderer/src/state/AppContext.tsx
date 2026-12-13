import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  type AppInfo,
  type CliInstallProgressState,
  type KindState,
  type ProfileId,
  type ProfileKind,
  type ProfileState,
  type SessionId,
  type Snapshot
} from '@shared/types'
import { loadEditorLayoutPrefs, resolveTrafficLightOwner, saveEditorLayoutPrefs, toggleEditorMaximized, type EditorLayoutPrefs, type TrafficLightOwner } from '../lib/editorLayout'
import { KIND_META, isReady, isSignedIn } from '../lib/ui'
import { canUseOAuthLogin } from '@shared/providerCapabilities'
import { t } from './i18n'
import { applyUpdatedModelList, forgetAccountModels, loadModels, reloadAccountModels } from './models'

export type Page = 'workbench' | 'engines' | 'usage'
export type SettingsSection = 'general' | 'appearance' | 'engines' | 'usage' | 'extensions' | 'data' | 'developer' | 'shortcuts' | 'about'

export interface Toast {
  id: number
  kind: 'success' | 'error' | 'info' | 'warn'
  title: string
  desc?: string
  action?: { label: string; run: () => void }
}

export interface ConfirmOptions {
  title: string
  message: string
  confirmLabel: string
  destructive?: boolean
  native?: boolean
  /** Optional checkbox (unchecked by default); its value is reported through onChange. */
  option?: { label: string; hint?: string; onChange: (checked: boolean) => void }
}

interface AddAccountRequest {
  kind: ProfileKind
  /** Called with the new id after creation (e.g. bind it to a workflow node). */
  onCreated?: (id: ProfileId) => void
}

export interface AppDataState {
  info: AppInfo | null
  loaded: boolean
  profiles: ProfileState[]
  kinds: KindState[]
  cliVersions: Partial<Record<ProfileKind, string | null>>
  cliInstallStates: Partial<Record<ProfileKind, CliInstallProgressState>>
  byId: (id: ProfileId) => ProfileState | undefined
  kindState: (k: ProfileKind) => KindState | undefined
}

export interface AppLayoutState {
  page: Page
  engineFocus: { target: ProfileId | ProfileKind; at: number } | null
  sidebarOpen: boolean
  platform: string
  isFullScreen: boolean
  trafficLightOwner: TrafficLightOwner
  editorLayout: EditorLayoutPrefs
  editorMaximized: boolean
  workspaceEditorOpen: boolean
}

export interface AppDrawerState {
  drawer: { open: boolean; session: SessionId | null }
}

export interface AppOverlaysState {
  settingsSection: SettingsSection
  /** Settings is a dialog over the current page (which keeps its state). */
  settingsOpen: boolean
  /** Monotonic counter incremented when Settings -> About is opened with autoDownloadUpdate. */
  settingsAutoDownloadSeq: number
  loginId: ProfileId | null
  loginForceRelogin: boolean
  configId: ProfileId | null
  cliConfigKind: ProfileKind | null
  addRequest: AddAccountRequest | null
  confirmState: (ConfirmOptions & { resolve: (ok: boolean) => void }) | null
}

export interface AppActions {
  refresh: () => Promise<Snapshot>
  navigate: (page: Page, focus?: ProfileId | ProfileKind) => void
  setSidebarOpen: (open: boolean) => void
  toggleSidebar: () => void
  setEditorLayout: (update: (prefs: EditorLayoutPrefs) => EditorLayoutPrefs) => void
  setEditorMaximized: (maximized: boolean) => void
  setWorkspaceEditorOpen: (open: boolean) => void
  consumeSettingsAutoDownload: (seq: number) => void
  openSettings: (section?: SettingsSection, options?: { autoDownloadUpdate?: boolean }) => void
  closeSettings: () => void
  /** ⌘, : opens, or closes when already open. */
  toggleSettings: () => void
  openDrawer: (session?: SessionId) => void
  closeDrawer: () => void
  setDrawerSession: (session: SessionId | null) => void
  openLogin: (id: ProfileId, opts?: { forceRelogin?: boolean }) => void
  closeLogin: () => void
  openConfig: (id: ProfileId | null) => void
  openCliConfig: (k: ProfileKind | null) => void
  openAddAccount: (kind: ProfileKind, onCreated?: (id: ProfileId) => void) => void
  closeAddAccount: () => void
  confirm: (o: ConfirmOptions) => Promise<boolean>
  removeAccount: (id: ProfileId) => Promise<void>
  toast: (t: Omit<Toast, 'id'>) => void
  dismissToast: (id: number) => void
  install: (kind: ProfileKind, update?: boolean) => Promise<InstallResult>
  cancelInstall: (kind: ProfileKind) => Promise<void>
  dismissInstallState: (kind: ProfileKind) => void
}

interface AppState extends AppDataState, AppLayoutState, AppDrawerState, AppOverlaysState, AppActions {
  toasts: Toast[]
}

/** ok: the CLI is on PATH afterwards. error: why it could not start / failed (for inline help). */
export interface InstallResult {
  ok: boolean
  cancelled?: boolean
  error?: string
}

/** `Error invoking remote method 'x': Error: msg` → `msg` */
export const ipcError = (e: unknown): string => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '')

const DataCtx = createContext<AppDataState | null>(null)
const LayoutCtx = createContext<AppLayoutState | null>(null)
const DrawerCtx = createContext<AppDrawerState | null>(null)
const OverlaysCtx = createContext<AppOverlaysState | null>(null)
const ToastsCtx = createContext<Toast[] | null>(null)
const ActionsCtx = createContext<AppActions | null>(null)

export const useAppData = (): AppDataState => {
  const v = useContext(DataCtx)
  if (!v) throw new Error('useAppData outside provider')
  return v
}

export const useAppLayout = (): AppLayoutState => {
  const v = useContext(LayoutCtx)
  if (!v) throw new Error('useAppLayout outside provider')
  return v
}

export const useAppDrawer = (): AppDrawerState => {
  const v = useContext(DrawerCtx)
  if (!v) throw new Error('useAppDrawer outside provider')
  return v
}

export const useAppOverlays = (): AppOverlaysState => {
  const v = useContext(OverlaysCtx)
  if (!v) throw new Error('useAppOverlays outside provider')
  return v
}

export const useToasts = (): Toast[] => {
  const v = useContext(ToastsCtx)
  if (!v) throw new Error('useToasts outside provider')
  return v
}

export const useAppActions = (): AppActions => {
  const v = useContext(ActionsCtx)
  if (!v) throw new Error('useAppActions outside provider')
  return v
}

export const useApp = (): AppState => {
  const data = useAppData()
  const layout = useAppLayout()
  const drawer = useAppDrawer()
  const overlays = useAppOverlays()
  const toasts = useToasts()
  const actions = useAppActions()
  return useMemo<AppState>(
    () => ({ ...data, ...layout, ...drawer, ...overlays, toasts, ...actions }),
    [data, layout, drawer, overlays, toasts, actions]
  )
}

const EMPTY_PROFILES: ProfileState[] = []
const EMPTY_KINDS: KindState[] = []

export function AppProvider({ children }: { children: ReactNode }) {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [snap, setSnap] = useState<Snapshot | null>(null)
  const [cliVersions, setCliVersions] = useState<AppState['cliVersions']>({}) 
  const [cliInstallStates, setCliInstallStates] = useState<Partial<Record<ProfileKind, CliInstallProgressState>>>({})
  const installAutoClearTimers = useRef(new Map<ProfileKind, ReturnType<typeof setTimeout>>())
  const versionProbes = useRef(new Map<ProfileKind, { binaryPath: string | null }>())
  const [page, setPage] = useState<Page>('workbench')
  const [engineFocus, setEngineFocus] = useState<AppState['engineFocus']>(null)
  const [sidebarOpen, setSidebarOpenState] = useState<boolean>(() => localStorage.getItem('agentswitch.sidebar.open') !== '0')
  const { platform } = window.agentswitch.sys
  const [isFullScreen, setIsFullScreen] = useState(() => window.agentswitch.sys.isFullScreen())
  const [editorLayout, setEditorLayout] = useState(() => loadEditorLayoutPrefs())
  const [workspaceEditorOpen, setWorkspaceEditorOpen] = useState(false)
  const editorMaximized = workspaceEditorOpen && editorLayout.dockPosition === 'maximized'
  const editorMaximizedRef = useRef(editorMaximized)
  editorMaximizedRef.current = editorMaximized
  const trafficLightOwner = resolveTrafficLightOwner({
    platform, isFullScreen, sidebarOpen, editorOpen: workspaceEditorOpen, dockPosition: editorLayout.dockPosition
  })
  useEffect(() => {
    const off = window.agentswitch.sys.onFullScreenChanged(setIsFullScreen)
    setIsFullScreen(window.agentswitch.sys.isFullScreen())
    return off
  }, [])
  useEffect(() => saveEditorLayoutPrefs(editorLayout), [editorLayout])
  const setEditorMaximized = useCallback((maximized: boolean) => {
    setEditorLayout((prefs) => (prefs.dockPosition === 'maximized') === maximized ? prefs : toggleEditorMaximized(prefs))
  }, [])
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsAutoDownloadSeq, setSettingsAutoDownloadSeq] = useState(0)
  const autoDownloadSeqRef = useRef(0)
  const [drawer, setDrawer] = useState<AppDrawerState['drawer']>({ open: false, session: null })
  const [loginId, setLoginId] = useState<ProfileId | null>(null)
  const [loginForceRelogin, setLoginForceRelogin] = useState(false)
  const [configId, setConfigId] = useState<ProfileId | null>(null)
  const [cliConfigKind, setCliConfigKind] = useState<ProfileKind | null>(null)
  const [addRequest, setAddRequest] = useState<AddAccountRequest | null>(null)
  const [confirmState, setConfirmState] = useState<AppOverlaysState['confirmState']>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastSeq = useRef(0)

  const profiles = snap?.profiles ?? EMPTY_PROFILES
  const kinds = snap?.kinds ?? EMPTY_KINDS
  const profilesRef = useRef(profiles)
  profilesRef.current = profiles
  const loginIdRef = useRef(loginId)
  loginIdRef.current = loginId
  const configIdRef = useRef(configId)
  configIdRef.current = configId

  const refresh = useCallback(async () => {
    const s = await window.agentswitch.state.get()
    setSnap(s)
    return s
  }, [])
  const byId = useCallback((id: ProfileId) => profiles.find((p) => p.id === id), [profiles])
  const kindState = useCallback((k: ProfileKind) => kinds.find((x) => x.kind === k), [kinds])

  useEffect(() => {
    void window.agentswitch.sys.info().then(setInfo)
    void refresh()
    const off = window.agentswitch.state.onChanged((s) => {
      setSnap(s)
      void window.agentswitch.sys.info().then(setInfo) // shell env may have refreshed
    })
    const offLogin = window.agentswitch.profiles.onLoginSuccess(({ profileId }) => {
      forgetAccountModels(profileId)
      void loadModels(profileId)
    })
    // Logins/installs happen out-of-band (CLIs write files) -> re-check on focus.
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      off()
      offLogin()
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  // ---- toasts / confirm ---------------------------------------------------------
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])
  const toast = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++toastSeq.current
      setToasts((prev) => [...prev.slice(-3), { ...t, id }])
      setTimeout(() => dismissToast(id), t.kind === 'error' ? 9000 : 4500)
    },
    [dismissToast]
  )

  useEffect(() => window.agentswitch.models.onChanged(({ profileId, list }) => {
    if (list?.models?.length) applyUpdatedModelList(list)
    else void reloadAccountModels(profileId)
  }), [])

  useEffect(() => window.agentswitch.cli.onUpdated((event) => {
    const { kind, binaryPath, version, previousVersion, source, affectedProfileIds, hasRunningTasks } = event
    versionProbes.current.set(kind, { binaryPath })
    setCliVersions((previous) => ({ ...previous, [kind]: version }))
    const ids = new Set(affectedProfileIds)
    for (const profile of profilesRef.current) if (profile.kind === kind) ids.add(profile.id)
    for (const id of ids) void reloadAccountModels(id)

    if (source === 'config') return
    if (source === 'auto') {
      const nextVer = version?.replace(/^v/i, '').trim() ?? ''
      const prevVer = previousVersion?.replace(/^v/i, '').trim() ?? ''
      if (nextVer && nextVer !== prevVer) {
        toast({ kind: 'success', title: t('eng.autoUpdatedToast', { name: KIND_META[kind].cli, v: nextVer }) })
      }
      return
    }
    const verb = t(source === 'update' ? 'install.verbUpdate' : 'install.verbInstall')
    const title = t('install.done', { name: KIND_META[kind].cli, verb })
    const desc = version
      ? t(hasRunningTasks ? 'install.updatedDeferred' : 'install.updatedReady', { v: version.replace(/^v/i, '') })
      : t(hasRunningTasks ? 'install.updatedDeferredNoVer' : 'install.updatedReadyNoVer')
    toast({ kind: 'success', title, desc })
  }), [toast])

  useEffect(() => {
    for (const { kind, binaryPath } of snap?.kinds ?? []) {
      if (versionProbes.current.get(kind)?.binaryPath === binaryPath) continue
      const probe = { binaryPath }
      versionProbes.current.set(kind, probe)
      setCliVersions((previous) => ({ ...previous, [kind]: binaryPath ? undefined : null }))
      if (!binaryPath) continue
      const setVersion = (version: string | null) => {
        if (versionProbes.current.get(kind) === probe) {
          setCliVersions((previous) => ({ ...previous, [kind]: version }))
        }
      }
      void window.agentswitch.cli.version(kind).then(setVersion, () => setVersion(null))
    }
  }, [snap?.kinds])

  const confirm = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((resolve) =>
        setConfirmState({
          ...o,
          resolve: (ok) => {
            setConfirmState(null)
            resolve(ok)
          }
        })
      ),
    []
  )

  // ---- navigation / drawer ---------------------------------------------------------
  const navigate = useCallback((p: Page, focus?: ProfileId | ProfileKind) => {
    setPage(p)
    if (focus) setEngineFocus({ target: focus, at: Date.now() })
  }, [])
  const setSidebarOpen = useCallback((open: boolean) => {
    if (open && editorMaximizedRef.current) setEditorMaximized(false)
    localStorage.setItem('agentswitch.sidebar.open', open ? '1' : '0')
    setSidebarOpenState(open)
  }, [setEditorMaximized])
  const toggleSidebar = useCallback(() => {
    if (editorMaximizedRef.current) {
      setSidebarOpen(true)
      return
    }
    setSidebarOpenState((o) => {
      const next = !o
      localStorage.setItem('agentswitch.sidebar.open', next ? '1' : '0')
      return next
    })
  }, [setSidebarOpen])
  const openSettings = useCallback((section?: SettingsSection, options?: { autoDownloadUpdate?: boolean }) => {
    if (section) setSettingsSection(section)
    if (options?.autoDownloadUpdate) {
      autoDownloadSeqRef.current += 1
      setSettingsAutoDownloadSeq(autoDownloadSeqRef.current)
    }
    setSettingsOpen(true)
  }, [])
  const consumeSettingsAutoDownload = useCallback((seq: number) => {
    setSettingsAutoDownloadSeq((cur) => (cur === seq ? 0 : cur))
  }, [])
  const closeSettings = useCallback(() => {
    setSettingsOpen(false)
    setSettingsAutoDownloadSeq(0)
  }, [])
  const toggleSettings = useCallback(() => setSettingsOpen((o) => !o), [])
  const openDrawer = useCallback(
    (session?: SessionId) => setDrawer((d) => ({ open: true, session: session ?? d.session })),
    []
  )
  const closeDrawer = useCallback(() => setDrawer((d) => ({ ...d, open: false })), [])
  const setDrawerSession = useCallback((session: SessionId | null) => setDrawer((d) => ({ ...d, session })), [])

  // ---- accounts ---------------------------------------------------------------------
  const openLogin = useCallback((id: ProfileId, opts?: { forceRelogin?: boolean }) => {
    setLoginForceRelogin(opts?.forceRelogin === true)
    setLoginId(id)
  }, [])
  const closeLogin = useCallback(() => {
    setLoginId(null)
    setLoginForceRelogin(false)
  }, [])
  const openAddAccount = useCallback((kind: ProfileKind, onCreated?: (id: ProfileId) => void) => setAddRequest({ kind, onCreated }), [])
  const closeAddAccount = useCallback(() => setAddRequest(null), [])

  const removeAccount = useCallback(
    async (id: ProfileId) => {
      const p = profilesRef.current.find((x) => x.id === id)
      if (!p) return
      const ok = await confirm({
        title: t('acct.removeTitle', { name: p.name }),
        message: p.kind === 'reasonix' && !p.imported
          ? t('reasonix.removeManaged')
          : p.isManagedDir ? t('acct.removeOwn') : t('acct.removeImported', { dir: p.resolvedConfigDir }),
        confirmLabel: t('acct.removeConfirm'),
        destructive: true
      })
      if (!ok) return
      if (loginIdRef.current === id) {
        setLoginId(null)
        setLoginForceRelogin(false)
      }
      if (configIdRef.current === id) setConfigId(null)
      await window.agentswitch.profiles.remove(id)
      forgetAccountModels(id)
      toast({
        kind: 'success',
        title: t('acct.removed', { name: p.name }),
        desc: canUseOAuthLogin(p.kind) && !p.isManagedDir ? t('acct.removedGlobalHint') : undefined
      })
    },
    [confirm, toast]
  )

  // ---- CLI install/update progress ---------------------------------------------------
  useEffect(() => {
    void window.agentswitch.cli.installState().then((initial) => {
      if (initial && Object.keys(initial).length > 0) setCliInstallStates(initial)
    })
    const off = window.agentswitch.cli.onInstallProgress((state) => {
      const existingTimer = installAutoClearTimers.current.get(state.kind)
      if (existingTimer) {
        clearTimeout(existingTimer)
        installAutoClearTimers.current.delete(state.kind)
      }
      setCliInstallStates((prev) => ({ ...prev, [state.kind]: state }))
      if (state.stage === 'success' || state.stage === 'cancelled') {
        const delay = state.stage === 'success' ? 8000 : 3000
        const timer = setTimeout(() => {
          installAutoClearTimers.current.delete(state.kind)
          setCliInstallStates((prev) => {
            const cur = prev[state.kind]
            if (!cur || cur.updatedAt !== state.updatedAt) return prev
            const next = { ...prev }
            delete next[state.kind]
            return next
          })
        }, delay)
        installAutoClearTimers.current.set(state.kind, timer)
      }
    })
    return () => {
      off()
      for (const timer of installAutoClearTimers.current.values()) clearTimeout(timer)
      installAutoClearTimers.current.clear()
    }
  }, [])

  const dismissInstallState = useCallback((kind: ProfileKind) => {
    const existingTimer = installAutoClearTimers.current.get(kind)
    if (existingTimer) {
      clearTimeout(existingTimer)
      installAutoClearTimers.current.delete(kind)
    }
    setCliInstallStates((prev) => {
      if (!prev[kind]) return prev
      const next = { ...prev }
      delete next[kind]
      return next
    })
  }, [])

  const cancelInstall = useCallback(async (kind: ProfileKind) => {
    await window.agentswitch.cli.cancelInstall(kind)
  }, [])

  // ---- CLI install / update ----------------------------------------------------------
  const install = useCallback(
    async (kind: ProfileKind, update = false): Promise<InstallResult> => {
      const name = KIND_META[kind].cli
      const verb = update ? t('install.verbUpdate') : t('install.verbInstall')
      let off = () => {}
      const done = new Promise<CliInstallProgressState>((resolve) => {
        off = window.agentswitch.cli.onInstallProgress((state) => {
          if (state.kind !== kind) return
          if (state.stage === 'success' || state.stage === 'error' || state.stage === 'cancelled') {
            off()
            resolve(state)
          }
        })
      })
      try {
        await window.agentswitch.cli.install(kind, update)
      } catch (e) {
        off()
        const error = ipcError(e)
        toast({ kind: 'error', title: t('install.startFailed', { name, verb }), desc: error })
        return { ok: false, error }
      }
      const finalState = await done
      const s = await refresh()
      const hasBinary = !!s.kinds.find((k) => k.kind === kind)?.binaryPath
      if (finalState.stage === 'success' && hasBinary) return { ok: true }
      if (finalState.stage === 'cancelled') {
        return { ok: false, cancelled: true }
      }
      return { ok: false, error: finalState.errorMessage ?? t('install.failed', { name, verb }) }
    },
    [refresh, toast]
  )

  const dataValue = useMemo<AppDataState>(
    () => ({
      info,
      loaded: snap !== null,
      profiles,
      kinds,
      cliVersions,
      cliInstallStates,
      byId,
      kindState
    }),
    [info, snap, profiles, kinds, cliVersions, cliInstallStates, byId, kindState]
  )

  const layoutValue = useMemo<AppLayoutState>(
    () => ({
      page,
      engineFocus,
      sidebarOpen,
      platform,
      isFullScreen,
      trafficLightOwner,
      editorLayout,
      editorMaximized,
      workspaceEditorOpen
    }),
    [page, engineFocus, sidebarOpen, platform, isFullScreen, trafficLightOwner, editorLayout, editorMaximized, workspaceEditorOpen]
  )

  const drawerValue = useMemo<AppDrawerState>(() => ({ drawer }), [drawer])

  const overlaysValue = useMemo<AppOverlaysState>(
    () => ({
      settingsSection,
      settingsOpen,
      settingsAutoDownloadSeq,
      loginId,
      loginForceRelogin,
      configId,
      cliConfigKind,
      addRequest,
      confirmState
    }),
    [settingsSection, settingsOpen, settingsAutoDownloadSeq, loginId, loginForceRelogin, configId, cliConfigKind, addRequest, confirmState]
  )

  const actionsValue = useMemo<AppActions>(
    () => ({
      refresh,
      navigate,
      setSidebarOpen,
      toggleSidebar,
      setEditorLayout,
      setEditorMaximized,
      setWorkspaceEditorOpen,
      consumeSettingsAutoDownload,
      openSettings,
      closeSettings,
      toggleSettings,
      openDrawer,
      closeDrawer,
      setDrawerSession,
      openLogin,
      closeLogin,
      openConfig: setConfigId,
      openCliConfig: setCliConfigKind,
      openAddAccount,
      closeAddAccount,
      confirm,
      removeAccount,
      toast,
      dismissToast,
      install,
      cancelInstall,
      dismissInstallState
    }),
    [
      refresh, navigate, setSidebarOpen, toggleSidebar, setEditorMaximized,
      consumeSettingsAutoDownload, openSettings, closeSettings, toggleSettings,
      openDrawer, closeDrawer, setDrawerSession, openLogin, closeLogin, openAddAccount,
      closeAddAccount, confirm, removeAccount, toast, dismissToast, install,
      cancelInstall, dismissInstallState
    ]
  )

  return (
    <ActionsCtx.Provider value={actionsValue}>
      <DataCtx.Provider value={dataValue}>
        <LayoutCtx.Provider value={layoutValue}>
          <DrawerCtx.Provider value={drawerValue}>
            <OverlaysCtx.Provider value={overlaysValue}>
              <ToastsCtx.Provider value={toasts}>{children}</ToastsCtx.Provider>
            </OverlaysCtx.Provider>
          </DrawerCtx.Provider>
        </LayoutCtx.Provider>
      </DataCtx.Provider>
    </ActionsCtx.Provider>
  )
}

/**
 * Lightweight provider for standalone Git windows (`?window=git`).
 * Avoids loading profiles, CLI versions, or AI engine snapshots while supporting
 * platform/fullscreen layout state, confirmation dialogs, and toasts.
 */
export function GitWindowAppProvider({ children }: { children: ReactNode }) {
  const { platform } = window.agentswitch.sys
  const [isFullScreen, setIsFullScreen] = useState(() => window.agentswitch.sys.isFullScreen())
  const [confirmState, setConfirmState] = useState<AppOverlaysState['confirmState']>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastSeq = useRef(0)

  useEffect(() => {
    const off = window.agentswitch.sys.onFullScreenChanged(setIsFullScreen)
    setIsFullScreen(window.agentswitch.sys.isFullScreen())
    return off
  }, [])

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])
  const toast = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = ++toastSeq.current
      setToasts((prev) => [...prev.slice(-3), { ...t, id }])
      setTimeout(() => dismissToast(id), t.kind === 'error' ? 9000 : 4500)
    },
    [dismissToast]
  )

  const confirm = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((resolve) =>
        setConfirmState({
          ...o,
          resolve: (ok) => {
            setConfirmState(null)
            resolve(ok)
          }
        })
      ),
    []
  )

  const dataValue = useMemo<AppDataState>(
    () => ({
      info: null,
      loaded: true,
      profiles: EMPTY_PROFILES,
      kinds: EMPTY_KINDS,
      cliVersions: {},
      cliInstallStates: {},
      byId: () => undefined,
      kindState: () => undefined
    }),
    []
  )

  const layoutValue = useMemo<AppLayoutState>(
    () => ({
      page: 'workbench',
      engineFocus: null,
      sidebarOpen: false,
      platform,
      isFullScreen,
      trafficLightOwner: platform === 'darwin' && !isFullScreen ? 'chat' : 'none',
      editorLayout: loadEditorLayoutPrefs(),
      editorMaximized: false,
      workspaceEditorOpen: false
    }),
    [platform, isFullScreen]
  )

  const drawerValue = useMemo<AppDrawerState>(() => ({ drawer: { open: false, session: null } }), [])

  const overlaysValue = useMemo<AppOverlaysState>(
    () => ({
      settingsSection: 'general',
      settingsOpen: false,
      settingsAutoDownloadSeq: 0,
      loginId: null,
      loginForceRelogin: false,
      configId: null,
      cliConfigKind: null,
      addRequest: null,
      confirmState
    }),
    [confirmState]
  )

  const noopAsync = useCallback(async () => ({ profiles: [], kinds: [] }), [])
  const noopVoid = useCallback(() => {}, [])
  const noopPromiseVoid = useCallback(async () => {}, [])
  const noopInstall = useCallback(async (): Promise<InstallResult> => ({ ok: false }), [])

  const actionsValue = useMemo<AppActions>(
    () => ({
      refresh: noopAsync,
      navigate: noopVoid,
      setSidebarOpen: noopVoid,
      toggleSidebar: noopVoid,
      setEditorLayout: noopVoid,
      setEditorMaximized: noopVoid,
      setWorkspaceEditorOpen: noopVoid,
      consumeSettingsAutoDownload: noopVoid,
      openSettings: noopVoid,
      closeSettings: noopVoid,
      toggleSettings: noopVoid,
      openDrawer: noopVoid,
      closeDrawer: noopVoid,
      setDrawerSession: noopVoid,
      openLogin: noopVoid,
      closeLogin: noopVoid,
      openConfig: noopVoid,
      openCliConfig: noopVoid,
      openAddAccount: noopVoid,
      closeAddAccount: noopVoid,
      confirm,
      removeAccount: noopPromiseVoid,
      toast,
      dismissToast,
      install: noopInstall,
      cancelInstall: noopPromiseVoid,
      dismissInstallState: noopVoid
    }),
    [noopAsync, noopVoid, noopPromiseVoid, noopInstall, confirm, toast, dismissToast]
  )

  return (
    <ActionsCtx.Provider value={actionsValue}>
      <DataCtx.Provider value={dataValue}>
        <LayoutCtx.Provider value={layoutValue}>
          <DrawerCtx.Provider value={drawerValue}>
            <OverlaysCtx.Provider value={overlaysValue}>
              <ToastsCtx.Provider value={toasts}>{children}</ToastsCtx.Provider>
            </OverlaysCtx.Provider>
          </DrawerCtx.Provider>
        </LayoutCtx.Provider>
      </DataCtx.Provider>
    </ActionsCtx.Provider>
  )
}

/** Accounts sorted: ready first, then kind order, then creation. */
export function useSortedAccounts(): ProfileState[] {
  const { profiles } = useAppData()
  return useMemo(() => {
    const order = { claude: 0, codex: 1, gemini: 2, reasonix: 3, kiro: 4 } as const
    return [...profiles].sort(
      (a, b) => Number(isReady(b)) - Number(isReady(a)) || Number(isSignedIn(b)) - Number(isSignedIn(a)) || order[a.kind] - order[b.kind] || a.createdAt - b.createdAt
    )
  }, [profiles])
}
