import { describe, expect, it } from 'vitest'
import { IPC } from '../shared/types'
import {
  isRoughlyWorkArea,
  isRoughlyWorkAreaSize,
  sanitizeSavedWindowBounds,
  WindowZoomController,
  type PersistedWindowBounds,
  type WindowBoundsRect,
  type ZoomableWindowLike
} from './windowZoom'

class FakeZoomableWindow implements ZoomableWindowLike {
  private destroyed = false
  private minimized = false
  private maximized = false
  private fullScreen = false
  private bounds: WindowBoundsRect
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  public minimizeCalls = 0
  public unmaximizeCalls = 0
  public maximizeCalls = 0
  public setBoundsCalls: Array<{ bounds: WindowBoundsRect; animate?: boolean }> = []
  public sentEvents: Array<{ channel: string; payload: unknown }> = []

  public webContents = {
    isDestroyed: () => this.destroyed,
    send: (channel: string, payload: unknown) => {
      this.sentEvents.push({ channel, payload })
    }
  }

  constructor(initialBounds: WindowBoundsRect) {
    this.bounds = { ...initialBounds }
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMaximized(): boolean {
    return this.maximized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }

  isMinimized(): boolean {
    return this.minimized
  }

  maximize(): void {
    this.maximizeCalls++
    this.maximized = true
  }

  unmaximize(): void {
    this.unmaximizeCalls++
    this.maximized = false
  }

  minimize(): void {
    this.minimizeCalls++
    this.minimized = true
  }

  getBounds(): WindowBoundsRect {
    return { ...this.bounds }
  }

  setBounds(bounds: WindowBoundsRect, animate?: boolean): void {
    this.bounds = { ...bounds }
    this.setBoundsCalls.push({ bounds: { ...bounds }, animate })
    this.emit('resize')
    this.emit('move')
  }

  simulateNativeZoomToWorkArea(workArea: WindowBoundsRect): void {
    this.maximized = true
    this.bounds = { ...workArea }
    this.emit('resize')
    this.emit('move')
    this.emit('maximize')
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      fn(...args)
    }
  }
}

describe('windowZoom geometry & saved bounds sanitization', () => {
  const workArea: WindowBoundsRect = { x: 0, y: 25, width: 1512, height: 917 }

  it('detects workArea bounds and size within tolerance', () => {
    expect(isRoughlyWorkArea({ x: 0, y: 25, width: 1512, height: 917 }, workArea, 8)).toBe(true)
    expect(isRoughlyWorkArea({ x: 4, y: 28, width: 1508, height: 913 }, workArea, 8)).toBe(true)
    expect(isRoughlyWorkArea({ x: 120, y: 70, width: 1280, height: 820 }, workArea, 8)).toBe(false)

    expect(isRoughlyWorkAreaSize({ width: 1512, height: 917 }, workArea, 8)).toBe(true)
    expect(isRoughlyWorkAreaSize({ width: 1280, height: 820 }, workArea, 8)).toBe(false)
  })

  it('heals saved windowBounds that were previously overwritten with a zoomed workArea size', () => {
    const healedMain = sanitizeSavedWindowBounds({
      raw: { x: 0, y: 25, width: 1512, height: 917, maximized: true },
      workAreas: [workArea],
      defaultWidth: 1360,
      defaultHeight: 880,
      minWidth: 1020,
      minHeight: 640
    })
    expect(healedMain.maximized).toBe(false)
    expect(healedMain.width).toBe(1360)
    expect(healedMain.height).toBe(880)
    expect(healedMain.x).toBe(Math.round((1512 - 1360) / 2))
    expect(healedMain.y).toBe(25 + Math.round((917 - 880) / 2))

    const normalSaved = sanitizeSavedWindowBounds({
      raw: { x: 110, y: 65, width: 1280, height: 820, maximized: false },
      workAreas: [workArea],
      defaultWidth: 1280,
      defaultHeight: 820,
      minWidth: 920,
      minHeight: 600
    })
    expect(normalSaved).toEqual({
      x: 110,
      y: 65,
      width: 1280,
      height: 820,
      maximized: false,
      fullScreen: false
    })
  })
})

describe('WindowZoomController state machine (zoom in -> restore to preZoomBounds -> repeat)', () => {
  const workArea: WindowBoundsRect = { x: 0, y: 25, width: 1512, height: 917 }

  it('preserves preZoomBounds during native zoom and restores exact size & position on second double-click', () => {
    let persisted: PersistedWindowBounds | null = null
    let currentTime = 1_000
    const controller = new WindowZoomController()

    const initialBounds: WindowBoundsRect = { x: 140, y: 80, width: 1280, height: 820 }
    const win = new FakeZoomableWindow(initialBounds)
    controller.track({
      win,
      initialNormalBounds: initialBounds,
      defaultWidth: 1280,
      defaultHeight: 820,
      minWidth: 920,
      minHeight: 600,
      getWorkArea: () => workArea,
      getDoubleClickAction: () => 'Maximize',
      now: () => currentTime,
      writeBounds: (snapshot) => {
        persisted = { ...snapshot }
      }
    })

    expect(controller.isWindowZoomed(win)).toBe(false)

    // User moves/resizes window to a custom non-zoomed rect
    win.setBounds({ x: 180, y: 95, width: 1240, height: 790 })
    win.emit('close')
    expect(controller.isWindowZoomed(win)).toBe(false)
    expect(controller.getLastNormalBounds(win)).toEqual({ x: 180, y: 95, width: 1240, height: 790 })

    // 1st double-click: native Cocoa zoom or toggleZoom zooms to workArea
    win.simulateNativeZoomToWorkArea(workArea)
    expect(controller.isWindowZoomed(win)).toBe(true)
    expect(win.sentEvents.at(-1)).toEqual({
      channel: IPC.windowZoomStateChanged,
      payload: true
    })

    // Critical invariant: preZoomBounds / lastNormalBounds MUST NOT be overwritten with workArea!
    expect(controller.getPreZoomBounds(win)).toEqual({ x: 180, y: 95, width: 1240, height: 790 })
    expect(controller.getLastNormalBounds(win)).toEqual({ x: 180, y: 95, width: 1240, height: 790 })
    win.emit('close')
    expect(persisted).toEqual({
      x: 180,
      y: 95,
      width: 1240,
      height: 790,
      maximized: true,
      fullScreen: false
    })

    // Advance clock past the 350ms native duplicate-event guard
    currentTime += 500

    // 2nd double-click: toggleZoom shrinks the window back to { x: 180, y: 95, width: 1240, height: 790 }
    const restoreRes = controller.toggleZoom(win)
    expect(restoreRes).toEqual({
      action: 'restore',
      bounds: { x: 180, y: 95, width: 1240, height: 790 }
    })
    expect(win.getBounds()).toEqual({ x: 180, y: 95, width: 1240, height: 790 })
    expect(controller.isWindowZoomed(win)).toBe(false)
    expect(win.sentEvents.at(-1)).toEqual({
      channel: IPC.windowZoomStateChanged,
      payload: false
    })

    // 3rd double-click: toggleZoom zooms back to workArea
    currentTime += 500
    const zoomAgainRes = controller.toggleZoom(win)
    expect(zoomAgainRes).toEqual({
      action: 'zoom',
      bounds: workArea
    })
    expect(win.getBounds()).toEqual(workArea)
    expect(controller.isWindowZoomed(win)).toBe(true)

    // 4th double-click: toggleZoom shrinks back to { x: 180, y: 95, width: 1240, height: 790 } again
    currentTime += 500
    const restoreAgainRes = controller.toggleZoom(win)
    expect(restoreAgainRes).toEqual({
      action: 'restore',
      bounds: { x: 180, y: 95, width: 1240, height: 790 }
    })
    expect(win.getBounds()).toEqual({ x: 180, y: 95, width: 1240, height: 790 })
  })

  it('respects macOS AppleActionOnDoubleClick system preference (Minimize / None)', () => {
    const win = new FakeZoomableWindow({ x: 140, y: 80, width: 1280, height: 820 })

    const minimizeController = new WindowZoomController()
    minimizeController.track({
      win,
      initialNormalBounds: { x: 140, y: 80, width: 1280, height: 820 },
      defaultWidth: 1280,
      defaultHeight: 820,
      minWidth: 920,
      minHeight: 600,
      getWorkArea: () => workArea,
      getDoubleClickAction: () => 'Minimize',
      writeBounds: () => {}
    })
    expect(minimizeController.toggleZoom(win)).toEqual({
      action: 'minimize'
    })
    expect(win.minimizeCalls).toBe(1)

    const noneController = new WindowZoomController()
    noneController.track({
      win,
      initialNormalBounds: { x: 140, y: 80, width: 1280, height: 820 },
      defaultWidth: 1280,
      defaultHeight: 820,
      minWidth: 920,
      minHeight: 600,
      getWorkArea: () => workArea,
      getDoubleClickAction: () => 'None',
      writeBounds: () => {}
    })
    expect(noneController.toggleZoom(win)).toEqual({
      action: 'none'
    })
  })
})
