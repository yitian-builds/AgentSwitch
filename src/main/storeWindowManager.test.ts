import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../shared/types'

const electronMocks = vi.hoisted(() => {
  const createdWindows: FakeWindow[] = []
  let savedSettings: Record<string, unknown> = {}

  class FakeWindow {
    destroyed = false
    minimized = false
    maximized = false
    fullScreen = false
    bounds = { x: 120, y: 80, width: 1280, height: 820 }
    loadedUrl = ''
    loadedFile: { path: string; query?: Record<string, string> } | null = null
    sentEvents: Array<{ channel: string; payload: unknown }> = []
    restoreCalls = 0
    showCalls = 0
    focusCalls = 0
    destroyCalls = 0
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    private wcListeners = new Map<string, Set<(...args: unknown[]) => void>>()

    webContents = {
      isDestroyed: () => this.destroyed,
      send: (channel: string, payload: unknown) => {
        this.sentEvents.push({ channel, payload })
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const set = this.wcListeners.get(event) ?? new Set()
        set.add(fn)
        this.wcListeners.set(event, set)
      },
      once: (event: string, fn: (...args: unknown[]) => void) => {
        const set = this.wcListeners.get(event) ?? new Set()
        set.add(fn)
        this.wcListeners.set(event, set)
      },
      setWindowOpenHandler: vi.fn(),
      emit: (event: string, ...args: unknown[]) => {
        for (const fn of this.wcListeners.get(event) ?? []) fn(...args)
        this.wcListeners.delete(event)
      }
    }

    constructor(opts: { x?: number; y?: number; width?: number; height?: number }) {
      this.bounds = {
        x: opts.x ?? 120,
        y: opts.y ?? 80,
        width: opts.width ?? 1280,
        height: opts.height ?? 820
      }
      createdWindows.push(this)
    }

    isDestroyed() { return this.destroyed }
    isMinimized() { return this.minimized }
    isMaximized() { return this.maximized }
    isFullScreen() { return this.fullScreen }
    getBounds() { return { ...this.bounds } }
    getNormalBounds() { return { ...this.bounds } }
    setBounds(next: { x: number; y: number; width: number; height: number }) { this.bounds = { ...next } }
    restore() { this.minimized = false; this.restoreCalls++ }
    show() { this.showCalls++ }
    focus() { this.focusCalls++ }
    maximize() { this.maximized = true }
    unmaximize() { this.maximized = false }
    destroy() {
      this.destroyed = true
      this.destroyCalls++
      this.emit('closed')
    }
    loadURL(url: string) {
      this.loadedUrl = url
      this.webContents.emit('did-finish-load')
      return Promise.resolve()
    }
    loadFile(path: string, opts?: { query?: Record<string, string> }) {
      this.loadedFile = { path, query: opts?.query }
      this.webContents.emit('did-finish-load')
      return Promise.resolve()
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = this.listeners.get(event) ?? new Set()
      set.add(fn)
      this.listeners.set(event, set)
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      this.on(event, fn)
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of this.listeners.get(event) ?? []) fn(...args)
    }
  }

  return {
    FakeWindow,
    createdWindows,
    getSettings: () => savedSettings,
    setSettings: (next: Record<string, unknown>) => { savedSettings = { ...next } },
    patchSettings: (patch: Record<string, unknown>) => { savedSettings = { ...savedSettings, ...patch } },
    workArea: { x: 0, y: 0, width: 1920, height: 1080 }
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/agentswitch-store-window-test'
  },
  BrowserWindow: electronMocks.FakeWindow,
  screen: {
    getAllDisplays: () => [{ workArea: electronMocks.workArea }],
    getPrimaryDisplay: () => ({ workArea: electronMocks.workArea }),
    getDisplayMatching: () => ({ workArea: electronMocks.workArea })
  },
  shell: {
    openExternal: vi.fn()
  },
  systemPreferences: {
    getUserDefault: () => 'Maximize'
  }
}))

vi.mock('./appSettings', () => ({
  readSettings: () => electronMocks.getSettings(),
  writeSettings: (patch: Record<string, unknown>) => electronMocks.patchSettings(patch)
}))

vi.mock('./theme', () => ({
  themeState: () => ({ mode: 'light', dark: false, windowMaterial: 'opaque' }),
  windowBackgroundColor: () => '#F2F3F5',
  applyWindowMaterial: vi.fn()
}))

import { sanitizeStoreOpenParams, StoreWindowManager } from './storeWindowManager'
import { windowZoomController } from './windowZoom'

describe('StoreWindowManager', () => {
  beforeEach(() => {
    electronMocks.createdWindows.length = 0
    electronMocks.setSettings({})
  })

  it('sanitizes untrusted StoreOpenParams safely', () => {
    expect(sanitizeStoreOpenParams({
      tab: 'discover',
      category: 'mcp',
      capabilityId: 'cap-1',
      drawerTab: 'auth',
      discoverSlug: 'context7',
      filter: 'needs-auth',
      cwd: '/repo'
    })).toEqual({
      tab: 'discover',
      category: 'mcp',
      capabilityId: 'cap-1',
      drawerTab: 'auth',
      discoverSlug: 'context7',
      filter: 'needs-auth',
      cwd: '/repo'
    })

    expect(sanitizeStoreOpenParams({ tab: 'bad', drawerTab: 'bad', filter: 'bad' })).toEqual({})
  })

  it('creates a singleton window and reuses + navigates it on subsequent openWindow calls', () => {
    const manager = new StoreWindowManager()
    const r1 = manager.openWindow({ tab: 'installed', category: 'mcp', cwd: '/proj/a' })
    expect(r1.reused).toBe(false)
    expect(electronMocks.createdWindows).toHaveLength(1)

    const win = electronMocks.createdWindows[0]
    win.minimized = true

    const r2 = manager.openWindow({ tab: 'discover', discoverSlug: 'playwright-mcp', cwd: '/proj/b' })
    expect(r2.reused).toBe(true)
    expect(electronMocks.createdWindows).toHaveLength(1)
    expect(win.restoreCalls).toBe(1)
    expect(win.focusCalls).toBeGreaterThanOrEqual(1)
    const navEvents = win.sentEvents.filter((e) => e.channel === IPC.storeNavigate)
    expect(navEvents.length).toBeGreaterThanOrEqual(1)
    expect(navEvents.at(-1)?.payload).toMatchObject({ tab: 'discover', discoverSlug: 'playwright-mcp', cwd: '/proj/b' })
  })

  it('pushes workspace changes only when the store window is open', () => {
    const manager = new StoreWindowManager()
    expect(() => manager.pushWorkspaceChanged('/proj/none')).not.toThrow()

    manager.openWindow({ tab: 'installed' })
    const win = electronMocks.createdWindows[0]
    manager.pushWorkspaceChanged('/proj/next')
    expect(win.sentEvents).toContainEqual({
      channel: IPC.storeWorkspaceChanged,
      payload: { cwd: '/proj/next' }
    })
  })

  it('clamps persisted off-screen window bounds into display workArea and destroys cleanly on quit', () => {
    electronMocks.setSettings({
      storeWindowBounds: { x: 9999, y: -500, width: 800, height: 500 }
    })
    const manager = new StoreWindowManager()
    manager.openWindow()
    const win = electronMocks.createdWindows[0]
    expect(win.bounds.width).toBeGreaterThanOrEqual(1020)
    expect(win.bounds.height).toBeGreaterThanOrEqual(660)
    expect(win.bounds.x).toBeLessThanOrEqual(1920 - win.bounds.width)
    expect(win.bounds.y).toBeGreaterThanOrEqual(0)

    manager.destroyAll()
    expect(win.destroyCalls).toBe(1)
    expect(win.isDestroyed()).toBe(true)
  })

  it('toggles title-bar double-click zoom and restores exact pre-zoom bounds even when isMaximized() is false within workArea ± 8px', () => {
    vi.useFakeTimers()
    try {
      electronMocks.setSettings({
        storeWindowBounds: { x: 140, y: 90, width: 1280, height: 820 }
      })
      const manager = new StoreWindowManager()
      manager.openWindow({ tab: 'discover' })
      const win = electronMocks.createdWindows[0]
      win.maximize = () => {
        win.maximized = true
        win.bounds = { ...electronMocks.workArea }
      }
      win.unmaximize = () => {
        win.maximized = false
      }

      const r1 = windowZoomController.toggleZoom(win as never)
      expect(r1.action).toBe('zoom')
      expect(win.bounds).toEqual(electronMocks.workArea)

      // Advance past NATIVE_ZOOM_GUARD_MS (350ms) and simulate macOS hiddenInset rounding:
      // isMaximized() returns false while bounds are within workArea ± 2px
      vi.advanceTimersByTime(400)
      win.maximized = false
      win.bounds = { x: 0, y: 1, width: 1920, height: 1078 }
      win.emit('resize')
      vi.advanceTimersByTime(400)
      const savedWhileZoomed = electronMocks.getSettings().storeWindowBounds as { width?: number; height?: number } | undefined
      expect(savedWhileZoomed?.width).toBe(1280)
      expect(savedWhileZoomed?.height).toBe(820)

      const r2 = windowZoomController.toggleZoom(win as never)
      expect(r2.action).toBe('restore')
      expect(win.bounds).toEqual({ x: 140, y: 90, width: 1280, height: 820 })
    } finally {
      vi.useRealTimers()
    }
  })
})
