import { describe, expect, it } from 'vitest'
import { IPC } from '../shared/types'
import {
  broadcastGitRepoChanged,
  buildGitBrowserWindowOptions,
  clampGitWindowBounds,
  DEFAULT_GIT_WINDOW_HEIGHT,
  DEFAULT_GIT_WINDOW_WIDTH,
  formatGitWindowTitle,
  GitWindowManager,
  MIN_GIT_WINDOW_HEIGHT,
  MIN_GIT_WINDOW_WIDTH,
  normalizeGitRepoKey,
  normalizeInitialGitTab,
  type GitBrowserWindowLike,
  type SavedGitWindowBounds
} from './gitWindowManager'

class FakeGitWindow implements GitBrowserWindowLike {
  private destroyed = false
  private minimized = false
  private maximized = false
  private fullScreen = false
  private normalBounds: { x: number; y: number; width: number; height: number }
  private title = ''
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  public restoreCalls = 0
  public showCalls = 0
  public focusCalls = 0
  public destroyCalls = 0
  public sentEvents: Array<{ channel: string; payload: unknown }> = []

  public webContents = {
    isDestroyed: () => this.destroyed,
    send: (channel: string, payload: unknown) => {
      this.sentEvents.push({ channel, payload })
    }
  }

  constructor(bounds: SavedGitWindowBounds, title: string) {
    this.normalBounds = {
      x: bounds.x ?? 100,
      y: bounds.y ?? 80,
      width: bounds.width,
      height: bounds.height
    }
    this.title = title
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMinimized(): boolean {
    return this.minimized
  }

  setMinimized(val: boolean): void {
    this.minimized = val
  }

  isMaximized(): boolean {
    return this.maximized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }

  restore(): void {
    this.minimized = false
    this.restoreCalls++
  }

  show(): void {
    this.showCalls++
  }

  focus(): void {
    this.focusCalls++
  }

  maximize(): void {
    this.maximized = true
  }

  unmaximize(): void {
    this.maximized = false
  }

  minimize(): void {
    this.minimized = true
  }

  setFullScreen(flag: boolean): void {
    this.fullScreen = flag
  }

  setTitle(title: string): void {
    this.title = title
  }

  getTitle(): string {
    return this.title
  }

  close(): void {
    this.emit('close')
    this.destroy()
  }

  destroy(): void {
    this.destroyCalls++
    this.destroyed = true
    this.emit('closed')
  }

  getBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.normalBounds }
  }

  getNormalBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.normalBounds }
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.normalBounds = { ...bounds }
  }

  setNormalBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.normalBounds = { ...bounds }
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  once(event: string, listener: (...args: unknown[]) => void): void {
    const wrapper = (...args: unknown[]) => {
      this.listeners.get(event)?.delete(wrapper)
      listener(...args)
    }
    this.on(event, wrapper)
  }

  async loadURL(_url: string): Promise<void> {}

  async loadFile(_filePath: string, _options?: { query?: Record<string, string> }): Promise<void> {}

  emit(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      fn(...args)
    }
  }
}

describe('gitWindowManager helpers', () => {
  it('normalizes repository keys and initial tabs', () => {
    expect(normalizeGitRepoKey('  /Users/yitian/Project/AgentSwitch/  ')).toBe('/Users/yitian/Project/AgentSwitch')
    expect(normalizeGitRepoKey('')).toBe('')
    expect(normalizeInitialGitTab('status')).toBe('status')
    expect(normalizeInitialGitTab('history')).toBe('history')
    expect(normalizeInitialGitTab(undefined)).toBe('history')
    expect(formatGitWindowTitle('/Users/yitian/Project/AgentSwitch')).toBe('AgentSwitch — AgentSwitch Git')
  })

  it('clamps persisted window bounds inside connected displays, recovers off-screen windows, and heals zoomed workArea bounds', () => {
    const displays = [{ x: 0, y: 25, width: 1440, height: 875 }]

    // Default dimensions when no saved bounds exist
    const defaults = clampGitWindowBounds(null, displays)
    expect(defaults.width).toBe(DEFAULT_GIT_WINDOW_WIDTH)
    expect(defaults.height).toBe(DEFAULT_GIT_WINDOW_HEIGHT)

    // Heals persisted bounds that were previously overwritten with full workArea size during zoom
    const healedZoomed = clampGitWindowBounds(
      { x: 0, y: 25, width: 1440, height: 875, maximized: true },
      displays
    )
    expect(healedZoomed.width).toBe(DEFAULT_GIT_WINDOW_WIDTH)
    expect(healedZoomed.height).toBe(DEFAULT_GIT_WINDOW_HEIGHT)
    expect(healedZoomed.maximized).toBe(false)

    // Enforces minimum size and recovers off-screen coordinates into primary display workArea
    const offscreen = clampGitWindowBounds(
      { x: -3000, y: -2000, width: 400, height: 300 },
      displays
    )
    expect(offscreen.width).toBe(MIN_GIT_WINDOW_WIDTH)
    expect(offscreen.height).toBe(MIN_GIT_WINDOW_HEIGHT)
    expect(offscreen.x).toBeGreaterThanOrEqual(0)
    expect(offscreen.y).toBeGreaterThanOrEqual(25)

    // Preserves visible coordinates on connected displays
    const visible = clampGitWindowBounds(
      { x: 120, y: 60, width: 1320, height: 840 },
      displays
    )
    expect(visible.x).toBe(120)
    expect(visible.y).toBe(60)
    expect(visible.width).toBe(1320)
    expect(visible.height).toBe(840)
  })

  it('builds native macOS BrowserWindow options with hiddenInset title bar and full drag/zoom capabilities', () => {
    const opts = buildGitBrowserWindowOptions({
      title: 'XSeamlessTranslator — AgentSwitch Git',
      bounds: { x: 100, y: 80, width: 1280, height: 820 },
      dark: true,
      preloadPath: '/app/out/preload/index.js'
    })

    expect(opts).toMatchObject({
      title: 'XSeamlessTranslator — AgentSwitch Git',
      x: 100,
      y: 80,
      width: 1280,
      height: 820,
      minWidth: MIN_GIT_WINDOW_WIDTH,
      minHeight: MIN_GIT_WINDOW_HEIGHT,
      resizable: true,
      maximizable: true,
      minimizable: true,
      movable: true,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 14 }
    })
    expect(opts.frame).toBeUndefined()
  })
})

describe('GitWindowManager lifecycle, deduplication & broadcasts', () => {
  function createHarness() {
    let savedBounds: SavedGitWindowBounds | undefined = {
      x: 100,
      y: 80,
      width: 1280,
      height: 820
    }
    const created: Array<{
      repoPath: string
      initialTab: string
      bounds: SavedGitWindowBounds
      title: string
      win: FakeGitWindow
    }> = []

    const manager = new GitWindowManager({
      resolveRepoRoot: async (dir) => {
        if (dir.startsWith('/repos/alpha')) return '/repos/alpha'
        if (dir.startsWith('/repos/beta')) return '/repos/beta'
        return null
      },
      readBounds: () => savedBounds,
      writeBounds: (b: SavedGitWindowBounds) => {
        savedBounds = { ...b }
      },
      getWorkAreas: () => [{ x: 0, y: 0, width: 1920, height: 1080 }],
      createWindow: ({ repoPath, initialTab, bounds, title }) => {
        const win = new FakeGitWindow(bounds, title)
        created.push({ repoPath, initialTab, bounds, title, win })
        return win
      }
    })

    return { manager, created, getSavedBounds: () => savedBounds }
  }

  it('deduplicates by canonical repo root, restores minimized state, focuses, and sends navigation event', async () => {
    const { manager, created } = createHarness()

    const first = await manager.openWindow({ repoPath: '/repos/alpha/src/main', initialTab: 'history' })
    expect(first).toEqual({ ok: true, repoPath: '/repos/alpha', reused: false })
    expect(created).toHaveLength(1)
    expect(created[0].repoPath).toBe('/repos/alpha')
    expect(manager.getOpenRepoPaths()).toEqual(['/repos/alpha'])

    const win = created[0].win
    win.setMinimized(true)

    // Opening again from repo root or another subdirectory reuses and focuses the same window
    const second = await manager.openWindow({ repoPath: '/repos/alpha/', initialTab: 'status' })
    expect(second).toEqual({ ok: true, repoPath: '/repos/alpha', reused: true })
    expect(created).toHaveLength(1)
    expect(win.restoreCalls).toBe(1)
    expect(win.showCalls).toBe(1)
    expect(win.focusCalls).toBe(1)
    expect(win.sentEvents).toContainEqual({
      channel: IPC.gitWindowNavigate,
      payload: { repoPath: '/repos/alpha', tab: 'status' }
    })
  })

  it('supports opening separate windows for different repositories and cleans up on close or quit', async () => {
    const { manager, created, getSavedBounds } = createHarness()

    const resAlpha = await manager.openWindow({ repoPath: '/repos/alpha' })
    const resBeta = await manager.openWindow({ repoPath: '/repos/beta', initialTab: 'status' })

    expect(resAlpha).toEqual({ ok: true, repoPath: '/repos/alpha', reused: false })
    expect(resBeta).toEqual({ ok: true, repoPath: '/repos/beta', reused: false })
    expect(manager.getOpenRepoPaths()).toHaveLength(2)
    expect(created[1].bounds.x).toBe((created[0].bounds.x ?? 0) + 26)
    expect(created[1].bounds.y).toBe((created[0].bounds.y ?? 0) + 26)

    // Resizing / closing a window persists its normal bounds
    created[0].win.setNormalBounds({ x: 140, y: 90, width: 1360, height: 860 })
    created[0].win.emit('resize')
    created[0].win.emit('close')
    expect(getSavedBounds()).toMatchObject({ x: 140, y: 90, width: 1360, height: 860 })

    // Emitting 'closed' removes only that repo's window from the map
    created[0].win.emit('closed')
    expect(manager.getOpenRepoPaths()).toEqual(['/repos/beta'])
    expect(manager.getWindow('/repos/alpha')).toBeNull()
    expect(manager.getWindow('/repos/beta')).toBe(created[1].win)

    // destroyAll() cleans up all remaining Git windows on application quit
    manager.destroyAll()
    expect(manager.getOpenRepoPaths()).toHaveLength(0)
    expect(created[1].win.isDestroyed()).toBe(true)
    expect(created[1].win.destroyCalls).toBe(1)
  })

  it('broadcasts git:repo-changed to all non-destroyed windows', () => {
    const win1 = new FakeGitWindow({ width: 1280, height: 820 }, 'Main')
    const win2 = new FakeGitWindow({ width: 1280, height: 820 }, 'Git')
    const winDestroyed = new FakeGitWindow({ width: 1280, height: 820 }, 'Closed')
    winDestroyed.destroy()

    broadcastGitRepoChanged('/repos/alpha/', [win1, win2, winDestroyed])

    expect(win1.sentEvents).toEqual([
      { channel: IPC.gitRepoChanged, payload: { repoPath: '/repos/alpha' } }
    ])
    expect(win2.sentEvents).toEqual([
      { channel: IPC.gitRepoChanged, payload: { repoPath: '/repos/alpha' } }
    ])
    expect(winDestroyed.sentEvents).toHaveLength(0)
  })
})
