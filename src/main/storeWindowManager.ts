import { BrowserWindow, screen, shell } from 'electron'
import { join } from 'node:path'
import { IPC } from '@shared/types'
import type {
  StoreNavigateEvent,
  StoreOpenParams,
  StoreOpenWindowResult,
  StoreWorkspaceChangedEvent
} from '@shared/agentIndex'
import { readSettings, writeSettings } from './appSettings'
import { applyWindowMaterial, themeState, windowBackgroundColor } from './theme'
import { sanitizeSavedWindowBounds, windowZoomController, type PersistedWindowBounds } from './windowZoom'

const DEFAULT_STORE_WINDOW_WIDTH = 1280
const DEFAULT_STORE_WINDOW_HEIGHT = 820
const MIN_STORE_WINDOW_WIDTH = 1020
const MIN_STORE_WINDOW_HEIGHT = 660

export function sanitizeStoreOpenParams(raw: unknown): StoreOpenParams {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const input = raw as Record<string, unknown>
  const out: StoreOpenParams = {}
  if (input.tab === 'installed' || input.tab === 'discover') out.tab = input.tab
  if (typeof input.category === 'string' && input.category.trim().length > 0 && input.category.length <= 120) {
    out.category = input.category.trim()
  }
  if (typeof input.capabilityId === 'string' && input.capabilityId.trim().length > 0 && input.capabilityId.length <= 400) {
    out.capabilityId = input.capabilityId.trim()
  }
  if (input.drawerTab === 'auth' || input.drawerTab === 'config') out.drawerTab = input.drawerTab
  if (typeof input.discoverSlug === 'string' && input.discoverSlug.trim().length > 0 && input.discoverSlug.length <= 200) {
    out.discoverSlug = input.discoverSlug.trim()
  }
  if (input.filter === 'all' || input.filter === 'enabled' || input.filter === 'needs-auth' || input.filter === 'pinned') {
    out.filter = input.filter
  }
  if (typeof input.cwd === 'string' && input.cwd.trim().length > 0 && input.cwd.length <= 4096) {
    out.cwd = input.cwd.trim()
  } else if (input.cwd === null) {
    out.cwd = null
  }
  return out
}

function readSavedStoreBounds(): Partial<PersistedWindowBounds> | null {
  try {
    const raw = readSettings().storeWindowBounds as Partial<PersistedWindowBounds> | undefined
    if (!raw || typeof raw !== 'object') return null
    return {
      ...(typeof raw.x === 'number' ? { x: raw.x } : {}),
      ...(typeof raw.y === 'number' ? { y: raw.y } : {}),
      width: typeof raw.width === 'number' ? raw.width : DEFAULT_STORE_WINDOW_WIDTH,
      height: typeof raw.height === 'number' ? raw.height : DEFAULT_STORE_WINDOW_HEIGHT,
      maximized: raw.maximized === true,
      fullScreen: raw.fullScreen === true
    }
  } catch {
    return null
  }
}

function writeSavedStoreBounds(bounds: PersistedWindowBounds): void {
  writeSettings({ storeWindowBounds: bounds })
}

export class StoreWindowManager {
  private win: BrowserWindow | null = null
  private lastCwd: string | null = null
  private pendingNavigate: StoreNavigateEvent | null = null
  private ready = false

  getWindow(): BrowserWindow | null {
    if (this.win && !this.win.isDestroyed()) return this.win
    this.win = null
    this.ready = false
    return null
  }

  openWindow(rawParams?: unknown): StoreOpenWindowResult {
    const params = sanitizeStoreOpenParams(rawParams)
    if (params.cwd !== undefined) this.lastCwd = params.cwd
    const effectiveParams: StoreOpenParams = {
      ...params,
      ...(params.cwd === undefined && this.lastCwd !== null ? { cwd: this.lastCwd } : {})
    }
    const navEvent: StoreNavigateEvent = { ...effectiveParams, at: Date.now() }

    const existing = this.getWindow()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      if (this.ready && !existing.webContents.isDestroyed()) {
        existing.webContents.send(IPC.storeNavigate, navEvent)
      } else {
        this.pendingNavigate = navEvent
      }
      return { ok: true, reused: true }
    }

    const dark = themeState().dark
    const workAreas = screen.getAllDisplays().map((d) => d.workArea)
    const bounds = sanitizeSavedWindowBounds({
      raw: readSavedStoreBounds(),
      workAreas,
      defaultWidth: DEFAULT_STORE_WINDOW_WIDTH,
      defaultHeight: DEFAULT_STORE_WINDOW_HEIGHT,
      minWidth: MIN_STORE_WINDOW_WIDTH,
      minHeight: MIN_STORE_WINDOW_HEIGHT
    })

    const win = new BrowserWindow({
      ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
      width: bounds.width,
      height: bounds.height,
      minWidth: MIN_STORE_WINDOW_WIDTH,
      minHeight: MIN_STORE_WINDOW_HEIGHT,
      resizable: true,
      maximizable: true,
      minimizable: true,
      movable: true,
      title: 'AgentSwitch — Capabilities & Discover',
      backgroundColor: windowBackgroundColor(dark),
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 14 },
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        backgroundThrottling: false,
        nodeIntegration: false,
        sandbox: false
      }
    })

    applyWindowMaterial(win)
    this.win = win
    this.ready = false
    this.pendingNavigate = navEvent

    const stopTracking = windowZoomController.track({
      win,
      initialNormalBounds: bounds,
      defaultWidth: DEFAULT_STORE_WINDOW_WIDTH,
      defaultHeight: DEFAULT_STORE_WINDOW_HEIGHT,
      minWidth: MIN_STORE_WINDOW_WIDTH,
      minHeight: MIN_STORE_WINDOW_HEIGHT,
      writeBounds: writeSavedStoreBounds
    })

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.show()
      win.focus()
    })

    win.on('enter-full-screen', () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC.windowFullScreenChanged, true)
      }
    })
    win.on('leave-full-screen', () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC.windowFullScreenChanged, false)
      }
    })

    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return
      this.ready = true
      if (this.pendingNavigate) {
        win.webContents.send(IPC.storeNavigate, this.pendingNavigate)
        this.pendingNavigate = null
      }
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })

    win.on('closed', () => {
      stopTracking()
      if (this.win === win) {
        this.win = null
        this.ready = false
        this.pendingNavigate = null
      }
    })

    const query: Record<string, string> = { window: 'store' }
    if (effectiveParams.tab) query.tab = effectiveParams.tab
    if (effectiveParams.category) query.category = effectiveParams.category
    if (effectiveParams.capabilityId) query.capabilityId = effectiveParams.capabilityId
    if (effectiveParams.drawerTab) query.drawerTab = effectiveParams.drawerTab
    if (effectiveParams.discoverSlug) query.discoverSlug = effectiveParams.discoverSlug
    if (effectiveParams.filter) query.filter = effectiveParams.filter
    if (effectiveParams.cwd) query.cwd = effectiveParams.cwd

    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl) {
      const target = new URL(devUrl)
      for (const [k, v] of Object.entries(query)) target.searchParams.set(k, v)
      void win.loadURL(target.toString())
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { query })
    }

    return { ok: true, reused: false }
  }

  pushWorkspaceChanged(cwd: string | null): void {
    this.lastCwd = cwd
    const win = this.getWindow()
    if (!win || !this.ready || win.webContents.isDestroyed()) return
    const payload: StoreWorkspaceChangedEvent = { cwd }
    win.webContents.send(IPC.storeWorkspaceChanged, payload)
  }

  destroyAll(): void {
    const win = this.win
    this.win = null
    this.ready = false
    this.pendingNavigate = null
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        /* ignore during shutdown */
      }
    }
  }
}

export const storeWindowManager = new StoreWindowManager()
