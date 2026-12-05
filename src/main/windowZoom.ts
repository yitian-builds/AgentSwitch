import { screen, systemPreferences } from 'electron'
import { IPC } from '@shared/types'

export interface WindowBoundsRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PersistedWindowBounds extends WindowBoundsRect {
  maximized?: boolean
  fullScreen?: boolean
}

export interface ZoomableWindowLike {
  isDestroyed(): boolean
  isMaximized(): boolean
  isFullScreen(): boolean
  getBounds(): WindowBoundsRect
  setBounds(bounds: WindowBoundsRect, animate?: boolean): void
  maximize(): void
  unmaximize(): void
  minimize(): void
  on(event: string, listener: (...args: unknown[]) => void): void
  webContents?: {
    isDestroyed(): boolean
    send(channel: string, payload: unknown): void
  }
}

export const WORK_AREA_TOLERANCE_PX = 8
export const NATIVE_ZOOM_GUARD_MS = 350

/**
 * Returns true when `bounds` matches `workArea` within `tolerance` pixels on all four coordinates.
 * Used on macOS `titleBarStyle: 'hiddenInset'` where a zoomed window fills `workArea` while
 * `win.isMaximized()` (`-[NSWindow isZoomed]`) can return `false` due to 1-2px rounding/inset deltas.
 */
export function isRoughlyWorkArea(
  bounds: WindowBoundsRect,
  workArea: WindowBoundsRect,
  tolerance = WORK_AREA_TOLERANCE_PX
): boolean {
  return (
    Math.abs(bounds.x - workArea.x) <= tolerance &&
    Math.abs(bounds.y - workArea.y) <= tolerance &&
    Math.abs(bounds.width - workArea.width) <= tolerance &&
    Math.abs(bounds.height - workArea.height) <= tolerance
  )
}

/**
 * Returns true when `bounds` has width and height filling (or nearly filling) `workArea`.
 */
export function isRoughlyWorkAreaSize(
  bounds: Pick<WindowBoundsRect, 'width' | 'height'>,
  workArea: Pick<WindowBoundsRect, 'width' | 'height'>,
  tolerance = WORK_AREA_TOLERANCE_PX
): boolean {
  return (
    bounds.width >= workArea.width - tolerance &&
    bounds.height >= workArea.height - tolerance
  )
}

export function defaultCenteredBounds(
  workArea: WindowBoundsRect,
  defaultWidth: number,
  defaultHeight: number,
  minWidth: number,
  minHeight: number
): WindowBoundsRect {
  const width = Math.max(minWidth, Math.min(defaultWidth, workArea.width))
  const height = Math.max(minHeight, Math.min(defaultHeight, workArea.height))
  const x = workArea.x + Math.max(0, Math.round((workArea.width - width) / 2))
  const y = workArea.y + Math.max(0, Math.round((workArea.height - height) / 2))
  return { x, y, width, height }
}

/**
 * Sanitizes persisted window bounds on startup:
 * - Ensures width/height meet minimum constraints.
 * - Ensures the window is visible on at least one connected display.
 * - If previously persisted bounds were corrupted with a zoomed `workArea` size, resets the
 *   normal bounds to a centered default rectangle so the window starts draggable and unzooms cleanly.
 */
export function sanitizeSavedWindowBounds({
  raw,
  workAreas,
  defaultWidth,
  defaultHeight,
  minWidth,
  minHeight
}: {
  raw: Partial<PersistedWindowBounds> | undefined | null
  workAreas: readonly WindowBoundsRect[]
  defaultWidth: number
  defaultHeight: number
  minWidth: number
  minHeight: number
}): {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
  fullScreen: boolean
} {
  const primary = workAreas[0] ?? {
    x: 0,
    y: 0,
    width: Math.max(defaultWidth, 1440),
    height: Math.max(defaultHeight, 900)
  }

  let width =
    typeof raw?.width === 'number' && Number.isFinite(raw.width)
      ? Math.max(minWidth, Math.round(raw.width))
      : defaultWidth
  let height =
    typeof raw?.height === 'number' && Number.isFinite(raw.height)
      ? Math.max(minHeight, Math.round(raw.height))
      : defaultHeight

  const fullScreen = raw?.fullScreen === true

  // Heal bounds that were previously overwritten while the window was zoomed to workArea.
  const matchesWorkAreaSize =
    workAreas.length > 0 &&
    workAreas.some((wa) => isRoughlyWorkAreaSize({ width, height }, wa))

  if (matchesWorkAreaSize) {
    const centered = defaultCenteredBounds(primary, defaultWidth, defaultHeight, minWidth, minHeight)
    return {
      ...centered,
      maximized: false,
      fullScreen
    }
  }

  const out: {
    x?: number
    y?: number
    width: number
    height: number
    maximized: boolean
    fullScreen: boolean
  } = {
    width,
    height,
    maximized: false,
    fullScreen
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
      width = Math.max(minWidth, Math.min(width, primary.width))
      height = Math.max(minHeight, Math.min(height, primary.height))
      out.width = width
      out.height = height
      out.x = primary.x + Math.max(0, Math.round((primary.width - width) / 2))
      out.y = primary.y + Math.max(0, Math.round((primary.height - height) / 2))
    }
  }

  return out
}

export type DoubleClickTitleBarAction = 'Maximize' | 'Minimize' | 'None'

export function readMacTitleBarDoubleClickAction(
  getUserDefault: (key: string, type: 'string') => string = (key, type) =>
    systemPreferences.getUserDefault(key, type)
): DoubleClickTitleBarAction {
  if (process.platform !== 'darwin') return 'Maximize'
  try {
    const raw = String(getUserDefault('AppleActionOnDoubleClick', 'string') ?? '').trim()
    if (raw === 'None') return 'None'
    if (raw === 'Minimize') return 'Minimize'
    return 'Maximize'
  } catch {
    return 'Maximize'
  }
}

interface WindowZoomEntry {
  win: ZoomableWindowLike
  defaultWidth: number
  defaultHeight: number
  minWidth: number
  minHeight: number
  getWorkArea: (bounds: WindowBoundsRect) => WindowBoundsRect
  getDoubleClickAction: () => DoubleClickTitleBarAction
  now: () => number
  writeBounds: (bounds: PersistedWindowBounds) => void
  lastNormalBounds: WindowBoundsRect
  preZoomBounds: WindowBoundsRect | null
  isZoomed: boolean
  lastNativeTransitionAt: number
}

export interface TrackWindowZoomOptions {
  win: ZoomableWindowLike
  initialNormalBounds?: Partial<WindowBoundsRect>
  defaultWidth: number
  defaultHeight: number
  minWidth: number
  minHeight: number
  writeBounds: (bounds: PersistedWindowBounds) => void
  getWorkArea?: (bounds: WindowBoundsRect) => WindowBoundsRect
  getDoubleClickAction?: () => DoubleClickTitleBarAction
  now?: () => number
  debounceMs?: number
}

export type ToggleWindowZoomResult =
  | { action: 'none' }
  | { action: 'minimize' }
  | { action: 'zoom'; bounds: WindowBoundsRect }
  | { action: 'restore'; bounds: WindowBoundsRect }

function defaultGetWorkArea(bounds: WindowBoundsRect): WindowBoundsRect {
  try {
    return screen.getDisplayMatching(bounds).workArea
  } catch {
    return { x: 0, y: 25, width: 1440, height: 875 }
  }
}

export class WindowZoomController {
  private readonly entries = new WeakMap<object, WindowZoomEntry>()

  track(options: TrackWindowZoomOptions): () => void {
    const {
      win,
      initialNormalBounds,
      defaultWidth,
      defaultHeight,
      minWidth,
      minHeight,
      writeBounds,
      getWorkArea = defaultGetWorkArea,
      getDoubleClickAction = () => readMacTitleBarDoubleClickAction(),
      now = () => Date.now(),
      debounceMs = 300
    } = options

    const currentBounds = win.getBounds()
    const initialWorkArea = getWorkArea(currentBounds)
    const fallbackNormal = defaultCenteredBounds(
      initialWorkArea,
      defaultWidth,
      defaultHeight,
      minWidth,
      minHeight
    )

    const initialCandidate: WindowBoundsRect = {
      x:
        typeof initialNormalBounds?.x === 'number' && Number.isFinite(initialNormalBounds.x)
          ? Math.round(initialNormalBounds.x)
          : !isRoughlyWorkArea(currentBounds, initialWorkArea)
            ? currentBounds.x
            : fallbackNormal.x,
      y:
        typeof initialNormalBounds?.y === 'number' && Number.isFinite(initialNormalBounds.y)
          ? Math.round(initialNormalBounds.y)
          : !isRoughlyWorkArea(currentBounds, initialWorkArea)
            ? currentBounds.y
            : fallbackNormal.y,
      width: Math.max(
        minWidth,
        typeof initialNormalBounds?.width === 'number' && Number.isFinite(initialNormalBounds.width)
          ? Math.round(initialNormalBounds.width)
          : !isRoughlyWorkAreaSize(currentBounds, initialWorkArea)
            ? currentBounds.width
            : fallbackNormal.width
      ),
      height: Math.max(
        minHeight,
        typeof initialNormalBounds?.height === 'number' && Number.isFinite(initialNormalBounds.height)
          ? Math.round(initialNormalBounds.height)
          : !isRoughlyWorkAreaSize(currentBounds, initialWorkArea)
            ? currentBounds.height
            : fallbackNormal.height
      )
    }

    const startNormal = isRoughlyWorkAreaSize(initialCandidate, initialWorkArea)
      ? fallbackNormal
      : initialCandidate

    const initiallyZoomed =
      !win.isFullScreen() &&
      (isRoughlyWorkArea(currentBounds, initialWorkArea) || win.isMaximized())

    const entry: WindowZoomEntry = {
      win,
      defaultWidth,
      defaultHeight,
      minWidth,
      minHeight,
      getWorkArea,
      getDoubleClickAction,
      now,
      writeBounds,
      lastNormalBounds: { ...startNormal },
      preZoomBounds: initiallyZoomed ? { ...startNormal } : null,
      isZoomed: initiallyZoomed,
      lastNativeTransitionAt: 0
    }

    this.entries.set(win, entry)
    this.notifyRendererZoomState(entry)

    let timer: ReturnType<typeof setTimeout> | null = null

    const evaluateAndPersist = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (win.isDestroyed()) return
      const bounds = win.getBounds()
      const workArea = entry.getWorkArea(bounds)
      const fullScreen = win.isFullScreen()
      const zoomed = !fullScreen && isRoughlyWorkArea(bounds, workArea)

      if (!fullScreen && !zoomed) {
        const clamped: WindowBoundsRect = {
          x: bounds.x,
          y: bounds.y,
          width: Math.max(minWidth, bounds.width),
          height: Math.max(minHeight, bounds.height)
        }
        if (entry.isZoomed) {
          entry.isZoomed = false
          entry.preZoomBounds = null
          entry.lastNativeTransitionAt = entry.now()
          this.notifyRendererZoomState(entry)
        }
        entry.lastNormalBounds = clamped
        entry.writeBounds({
          ...clamped,
          maximized: false,
          fullScreen: false
        })
        return
      }

      if (zoomed && !entry.isZoomed) {
        entry.preZoomBounds = { ...entry.lastNormalBounds }
        entry.isZoomed = true
        entry.lastNativeTransitionAt = entry.now()
        this.notifyRendererZoomState(entry)
      }

      // Never overwrite lastNormalBounds while zoomed or fullscreen.
      entry.writeBounds({
        ...entry.lastNormalBounds,
        maximized: zoomed,
        fullScreen
      })
    }

    const schedule = (): void => {
      if (win.isDestroyed()) return
      // Detect immediate transitions into/out of workArea without waiting 300ms so renderer
      // `data-window-zoomed` updates immediately after a native double-click zoom.
      const bounds = win.getBounds()
      const workArea = entry.getWorkArea(bounds)
      const fullScreen = win.isFullScreen()
      const zoomed = !fullScreen && isRoughlyWorkArea(bounds, workArea)
      if (zoomed !== entry.isZoomed) {
        if (zoomed) {
          entry.preZoomBounds = { ...entry.lastNormalBounds }
          entry.isZoomed = true
        } else {
          entry.isZoomed = false
          entry.preZoomBounds = null
          if (!fullScreen) {
            entry.lastNormalBounds = {
              x: bounds.x,
              y: bounds.y,
              width: Math.max(minWidth, bounds.width),
              height: Math.max(minHeight, bounds.height)
            }
          }
        }
        entry.lastNativeTransitionAt = entry.now()
        this.notifyRendererZoomState(entry)
      }
      if (timer) clearTimeout(timer)
      timer = setTimeout(evaluateAndPersist, debounceMs)
    }

    win.on('resize', schedule)
    win.on('move', schedule)
    win.on('maximize', () => {
      if (win.isDestroyed()) return
      if (!entry.isZoomed) {
        entry.preZoomBounds = { ...entry.lastNormalBounds }
        entry.isZoomed = true
        entry.lastNativeTransitionAt = entry.now()
        this.notifyRendererZoomState(entry)
      }
      evaluateAndPersist()
    })
    win.on('unmaximize', () => {
      if (win.isDestroyed()) return
      const target = entry.preZoomBounds ?? entry.lastNormalBounds
      entry.isZoomed = false
      entry.preZoomBounds = null
      entry.lastNativeTransitionAt = entry.now()
      this.notifyRendererZoomState(entry)
      // If Electron's native unzoom left the window stuck at workArea, restore preZoomBounds.
      const bounds = win.getBounds()
      const workArea = entry.getWorkArea(bounds)
      if (target && isRoughlyWorkArea(bounds, workArea)) {
        win.setBounds(target, true)
        entry.lastNormalBounds = { ...target }
      }
      evaluateAndPersist()
    })
    win.on('enter-full-screen', evaluateAndPersist)
    win.on('leave-full-screen', evaluateAndPersist)
    win.on('close', evaluateAndPersist)
    win.on('closed', () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    })

    return () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
  }

  isWindowZoomed(win: ZoomableWindowLike): boolean {
    if (win.isDestroyed()) return false
    const entry = this.entries.get(win)
    const bounds = win.getBounds()
    const workArea = entry ? entry.getWorkArea(bounds) : defaultGetWorkArea(bounds)
    return !win.isFullScreen() && (isRoughlyWorkArea(bounds, workArea) || Boolean(entry?.isZoomed))
  }

  getPreZoomBounds(win: ZoomableWindowLike): WindowBoundsRect | null {
    const entry = this.entries.get(win)
    return entry?.preZoomBounds ? { ...entry.preZoomBounds } : null
  }

  getLastNormalBounds(win: ZoomableWindowLike): WindowBoundsRect | null {
    const entry = this.entries.get(win)
    return entry ? { ...entry.lastNormalBounds } : null
  }

  toggleZoom(win: ZoomableWindowLike): ToggleWindowZoomResult {
    if (win.isDestroyed() || win.isFullScreen()) return { action: 'none' }

    const entry = this.entries.get(win)
    const action = entry ? entry.getDoubleClickAction() : readMacTitleBarDoubleClickAction()
    if (action === 'None') return { action: 'none' }
    if (action === 'Minimize') {
      win.minimize()
      return { action: 'minimize' }
    }

    const currentTime = entry ? entry.now() : Date.now()
    if (entry && currentTime - entry.lastNativeTransitionAt < NATIVE_ZOOM_GUARD_MS) {
      return { action: 'none' }
    }

    const currentBounds = win.getBounds()
    const workArea = entry ? entry.getWorkArea(currentBounds) : defaultGetWorkArea(currentBounds)
    const currentlyZoomed =
      isRoughlyWorkArea(currentBounds, workArea) || Boolean(entry?.isZoomed)

    if (!currentlyZoomed) {
      const normalToSave: WindowBoundsRect = {
        x: currentBounds.x,
        y: currentBounds.y,
        width: Math.max(entry?.minWidth ?? 640, currentBounds.width),
        height: Math.max(entry?.minHeight ?? 480, currentBounds.height)
      }
      if (entry) {
        entry.lastNormalBounds = normalToSave
        entry.preZoomBounds = { ...normalToSave }
        entry.isZoomed = true
        entry.lastNativeTransitionAt = currentTime
      }
      win.setBounds(workArea, true)
      if (entry) {
        this.notifyRendererZoomState(entry)
        entry.writeBounds({
          ...entry.lastNormalBounds,
          maximized: true,
          fullScreen: false
        })
      }
      return { action: 'zoom', bounds: { ...workArea } }
    }

    const fallbackRestore = defaultCenteredBounds(
      workArea,
      entry?.defaultWidth ?? 1280,
      entry?.defaultHeight ?? 820,
      entry?.minWidth ?? 640,
      entry?.minHeight ?? 480
    )

    const candidateRestore = entry?.preZoomBounds ?? entry?.lastNormalBounds ?? fallbackRestore
    const restoreBounds = isRoughlyWorkArea(candidateRestore, workArea)
      ? fallbackRestore
      : { ...candidateRestore }

    if (entry) {
      entry.isZoomed = false
      entry.preZoomBounds = null
      entry.lastNormalBounds = { ...restoreBounds }
      entry.lastNativeTransitionAt = currentTime
    }

    win.setBounds(restoreBounds, true)

    if (entry) {
      this.notifyRendererZoomState(entry)
      entry.writeBounds({
        ...restoreBounds,
        maximized: false,
        fullScreen: false
      })
    }

    return { action: 'restore', bounds: restoreBounds }
  }

  private notifyRendererZoomState(entry: WindowZoomEntry): void {
    const wc = entry.win.webContents
    if (!wc || entry.win.isDestroyed() || wc.isDestroyed()) return
    try {
      wc.send(IPC.windowZoomStateChanged, entry.isZoomed)
    } catch {
      /* ignore destroyed webContents */
    }
  }
}

export const windowZoomController = new WindowZoomController()
