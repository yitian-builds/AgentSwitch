import { BrowserWindow, screen, shell } from 'electron'
import { realpathSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import {
  IPC,
  type GitOpenWindowRequest,
  type GitOpenWindowResult,
  type GitRepoChangedEvent,
  type GitWindowInitialTab,
  type GitWindowNavigateEvent
} from '@shared/types'
import { readSettings, writeSettings } from './appSettings'
import { gitWorktree } from './gitOps'
import { applyWindowMaterial, themeState, windowBackgroundColor } from './theme'

export const DEFAULT_GIT_WINDOW_WIDTH = 1280
export const DEFAULT_GIT_WINDOW_HEIGHT = 820
export const MIN_GIT_WINDOW_WIDTH = 960
export const MIN_GIT_WINDOW_HEIGHT = 620
export const GIT_WINDOW_BOUNDS_SETTING_KEY = 'gitWindowBounds'

export interface SavedGitWindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
  fullScreen?: boolean
}

export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export interface GitWindowWebContentsLike {
  isDestroyed(): boolean
  send(channel: string, payload: unknown): void
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
}

export interface GitBrowserWindowLike {
  id?: number
  isDestroyed(): boolean
  isMinimized(): boolean
  isMaximized(): boolean
  isFullScreen(): boolean
  restore(): void
  show(): void
  focus(): void
  maximize(): void
  setFullScreen(flag: boolean): void
  setTitle(title: string): void
  close(): void
  destroy(): void
  getNormalBounds(): { x: number; y: number; width: number; height: number }
  on(event: string, listener: (...args: unknown[]) => void): void
  once(event: string, listener: (...args: unknown[]) => void): void
  loadURL(url: string): Promise<void>
  loadFile(filePath: string, options?: { query?: Record<string, string> }): Promise<void>
  webContents: GitWindowWebContentsLike
}

/**
 * Normalizes a repository path string for deduplication in `GitWindowManager`:
 * resolves symlinks when the path exists on disk, trims trailing slashes, and resolves to an absolute path.
 */
export function normalizeGitRepoKey(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const abs = resolve(trimmed)
  try {
    return realpathSync.native(abs)
  } catch {
    return abs
  }
}

/**
 * Validates and clamps saved Git window bounds against active display work areas so the window
 * never opens off-screen in multi-monitor setups.
 */
export function clampGitWindowBounds(
  raw: Partial<SavedGitWindowBounds> | undefined | null,
  workAreas: readonly DisplayWorkArea[]
): SavedGitWindowBounds {
  const width =
    typeof raw?.width === 'number' && Number.isFinite(raw.width)
      ? Math.max(MIN_GIT_WINDOW_WIDTH, Math.round(raw.width))
      : DEFAULT_GIT_WINDOW_WIDTH
  const height =
    typeof raw?.height === 'number' && Number.isFinite(raw.height)
      ? Math.max(MIN_GIT_WINDOW_HEIGHT, Math.round(raw.height))
      : DEFAULT_GIT_WINDOW_HEIGHT

  const out: SavedGitWindowBounds = {
    width,
    height,
    maximized: raw?.maximized === true,
    fullScreen: raw?.fullScreen === true
  }

  if (
    typeof raw?.x === 'number' &&
    Number.isFinite(raw.x) &&
    typeof raw?.y === 'number' &&
    Number.isFinite(raw.y)
  ) {
    const x = Math.round(raw.x)
    const y = Math.round(raw.y)
    if (workAreas.length === 0) {
      out.x = x
      out.y = y
      return out
    }
    const visible = workAreas.some((wa) => {
      const overlapX = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x)
      const overlapY = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y)
      return overlapX >= 100 && overlapY >= 60 && y >= wa.y - 20
    })
    if (visible) {
      out.x = x
      out.y = y
    } else {
      const primary = workAreas[0]
      const clampedW = Math.min(width, primary.width)
      const clampedH = Math.min(height, primary.height)
      out.width = Math.max(MIN_GIT_WINDOW_WIDTH, clampedW)
      out.height = Math.max(MIN_GIT_WINDOW_HEIGHT, clampedH)
      out.x = primary.x + Math.max(0, Math.round((primary.width - out.width) / 2))
      out.y = primary.y + Math.max(0, Math.round((primary.height - out.height) / 2))
    }
  }
  return out
}

export function formatGitWindowTitle(repoPath: string): string {
  const name = basename(repoPath) || repoPath
  return `${name} — AgentSwitch Git`
}

export function normalizeInitialGitTab(tab: unknown): GitWindowInitialTab {
  return tab === 'status' ? 'status' : 'history'
}

export interface GitWindowManagerDeps {
  resolveRepoRoot?: (dir: string) => Promise<string | null>
  readBounds?: () => Partial<SavedGitWindowBounds> | undefined
  writeBounds?: (bounds: SavedGitWindowBounds) => void
  getWorkAreas?: () => DisplayWorkArea[]
  createWindow?: (options: {
    repoPath: string
    title: string
    bounds: SavedGitWindowBounds
    initialTab: GitWindowInitialTab
  }) => GitBrowserWindowLike
}

export function buildGitBrowserWindowOptions({
  title,
  bounds,
  dark,
  preloadPath
}: {
  title: string
  bounds: SavedGitWindowBounds
  dark: boolean
  preloadPath: string
}): Electron.BrowserWindowConstructorOptions {
  return {
    title,
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: MIN_GIT_WINDOW_WIDTH,
    minHeight: MIN_GIT_WINDOW_HEIGHT,
    resizable: true,
    maximizable: true,
    minimizable: true,
    movable: true,
    backgroundColor: windowBackgroundColor(dark),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 14 },
    ...(bounds.fullScreen ? { fullscreen: true } : {}),
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      backgroundThrottling: false,
      nodeIntegration: false,
      sandbox: false
    }
  }
}

export class GitWindowManager {
  private readonly windows = new Map<string, GitBrowserWindowLike>()
  private readonly pendingOpens = new Map<string, Promise<GitOpenWindowResult>>()
  private readonly deps: Required<GitWindowManagerDeps>

  constructor(deps: GitWindowManagerDeps = {}) {
    this.deps = {
      resolveRepoRoot: deps.resolveRepoRoot ?? (async (dir: string) => {
        const wt = await gitWorktree(dir)
        return wt ? wt.root : null
      }),
      readBounds: deps.readBounds ?? (() => {
        const raw = readSettings()[GIT_WINDOW_BOUNDS_SETTING_KEY]
        return raw && typeof raw === 'object' ? (raw as Partial<SavedGitWindowBounds>) : undefined
      }),
      writeBounds: deps.writeBounds ?? ((bounds: SavedGitWindowBounds) => {
        writeSettings({ [GIT_WINDOW_BOUNDS_SETTING_KEY]: bounds })
      }),
      getWorkAreas: deps.getWorkAreas ?? (() => {
        try {
          return screen.getAllDisplays().map((d) => d.workArea)
        } catch {
          return []
        }
      }),
      createWindow: deps.createWindow ?? ((opts) => this.createElectronGitWindow(opts))
    }
  }

  getOpenRepoPaths(): string[] {
    for (const [key, win] of this.windows) {
      if (win.isDestroyed()) this.windows.delete(key)
    }
    return [...this.windows.keys()]
  }

  getWindow(repoPath: string): GitBrowserWindowLike | null {
    const key = normalizeGitRepoKey(repoPath)
    const win = this.windows.get(key)
    if (!win) return null
    if (win.isDestroyed()) {
      this.windows.delete(key)
      return null
    }
    return win
  }

  async openWindow(rawReq: GitOpenWindowRequest | string | unknown): Promise<GitOpenWindowResult> {
    const req: GitOpenWindowRequest =
      typeof rawReq === 'string'
        ? { repoPath: rawReq }
        : rawReq && typeof rawReq === 'object' && 'repoPath' in rawReq && typeof (rawReq as GitOpenWindowRequest).repoPath === 'string'
          ? (rawReq as GitOpenWindowRequest)
          : { repoPath: '' }

    const rawPath = req.repoPath.trim()
    if (!rawPath || !isAbsolute(rawPath) || rawPath.includes('\0')) {
      return { ok: false, error: 'Invalid repository path.' }
    }

    const initialTab = normalizeInitialGitTab(req.initialTab)
    const resolvedRoot = await this.deps.resolveRepoRoot(rawPath)
    const canonicalRepoPath = normalizeGitRepoKey(resolvedRoot ?? rawPath)
    if (!resolvedRoot || !canonicalRepoPath) {
      return { ok: false, error: 'This folder is not in a Git worktree.' }
    }

    const existing = this.windows.get(canonicalRepoPath)
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      if (req.initialTab && !existing.webContents.isDestroyed()) {
        const payload: GitWindowNavigateEvent = { repoPath: canonicalRepoPath, tab: initialTab }
        existing.webContents.send(IPC.gitWindowNavigate, payload)
      }
      return { ok: true, repoPath: canonicalRepoPath, reused: true }
    }
    this.windows.delete(canonicalRepoPath)

    const inFlight = this.pendingOpens.get(canonicalRepoPath)
    if (inFlight) return inFlight

    const task = (async (): Promise<GitOpenWindowResult> => {
      const workAreas = this.deps.getWorkAreas()
      const baseBounds = clampGitWindowBounds(this.deps.readBounds(), workAreas)
      const activeCount = this.getOpenRepoPaths().length
      const bounds: SavedGitWindowBounds = { ...baseBounds }
      if (activeCount > 0 && bounds.x !== undefined && bounds.y !== undefined) {
        const offset = (activeCount % 6) * 26
        const cascaded = clampGitWindowBounds(
          { ...bounds, x: bounds.x + offset, y: bounds.y + offset },
          workAreas
        )
        bounds.x = cascaded.x
        bounds.y = cascaded.y
      }

      const title = formatGitWindowTitle(canonicalRepoPath)
      const win = this.deps.createWindow({
        repoPath: canonicalRepoPath,
        title,
        bounds,
        initialTab
      })

      this.windows.set(canonicalRepoPath, win)
      this.trackBounds(canonicalRepoPath, win)
      return { ok: true, repoPath: canonicalRepoPath, reused: false }
    })().finally(() => {
      this.pendingOpens.delete(canonicalRepoPath)
    })

    this.pendingOpens.set(canonicalRepoPath, task)
    return task
  }

  private trackBounds(repoPath: string, win: GitBrowserWindowLike): void {
    let timer: ReturnType<typeof setTimeout> | null = null
    const save = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (win.isDestroyed()) return
      const b = win.getNormalBounds()
      this.deps.writeBounds({
        x: b.x,
        y: b.y,
        width: Math.max(MIN_GIT_WINDOW_WIDTH, b.width),
        height: Math.max(MIN_GIT_WINDOW_HEIGHT, b.height),
        maximized: win.isMaximized(),
        fullScreen: win.isFullScreen()
      })
    }
    const schedule = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(save, 300)
    }
    win.on('resize', schedule)
    win.on('move', schedule)
    win.on('maximize', save)
    win.on('unmaximize', save)
    win.on('enter-full-screen', save)
    win.on('leave-full-screen', save)
    win.on('close', save)
    win.on('closed', () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (this.windows.get(repoPath) === win) {
        this.windows.delete(repoPath)
      }
    })
  }

  private createElectronGitWindow({
    repoPath,
    title,
    bounds,
    initialTab
  }: {
    repoPath: string
    title: string
    bounds: SavedGitWindowBounds
    initialTab: GitWindowInitialTab
  }): GitBrowserWindowLike {
    const win = new BrowserWindow(
      buildGitBrowserWindowOptions({
        title,
        bounds,
        dark: themeState().dark,
        preloadPath: join(__dirname, '../preload/index.js')
      })
    )

    applyWindowMaterial(win)
    const sendFullScreen = () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC.windowFullScreenChanged, win.isFullScreen())
      }
    }
    win.on('enter-full-screen', sendFullScreen)
    win.on('leave-full-screen', sendFullScreen)

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.setTitle(title)
      if (bounds.maximized && !bounds.fullScreen) win.maximize()
      win.show()
      win.focus()
      if (bounds.fullScreen && !win.isFullScreen()) win.setFullScreen(true)
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })

    if (process.env.ELECTRON_RENDERER_URL) {
      const target = new URL(process.env.ELECTRON_RENDERER_URL)
      target.searchParams.set('window', 'git')
      target.searchParams.set('repo', repoPath)
      target.searchParams.set('tab', initialTab)
      void win.loadURL(target.toString())
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), {
        query: { window: 'git', repo: repoPath, tab: initialTab }
      })
    }

    return win
  }

  /**
   * Destroys all currently open Git windows on application shutdown (`before-quit` / `will-quit`)
   * so no orphan Git window blocks quitting or leaks memory.
   */
  destroyAll(): void {
    for (const [, win] of this.windows) {
      if (!win.isDestroyed()) {
        try {
          win.destroy()
        } catch {
          /* ignore */
        }
      }
    }
    this.windows.clear()
    this.pendingOpens.clear()
  }
}

export const gitWindowManager = new GitWindowManager()

/**
 * Broadcasts a lightweight `{ repoPath }` notification to every open window (main chat window +
 * any open Git workbench windows) after a repository mutation completes.
 */
export function broadcastGitRepoChanged(
  repoPath: string,
  windows: readonly { isDestroyed(): boolean; webContents: { isDestroyed(): boolean; send(channel: string, payload: unknown): void } }[] = BrowserWindow.getAllWindows()
): void {
  const normalized = normalizeGitRepoKey(repoPath)
  if (!normalized) return
  const payload: GitRepoChangedEvent = { repoPath: normalized }
  for (const win of windows) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(IPC.gitRepoChanged, payload)
    } catch {
      /* ignore destroyed webContents */
    }
  }
}
