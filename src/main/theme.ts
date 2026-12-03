import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { IPC, type ThemeMode, type ThemeState, type WindowMaterial } from '@shared/types'

/**
 * Appearance: 'system' (default) follows macOS; 'light' / 'dark' pin it. nativeTheme.themeSource
 * drives the window chrome and native menus; the renderer toggles its `.dark` class
 * from the ThemeState broadcast on every change (incl. macOS switching appearance).
 */

const file = (): string => join(app.getPath('userData'), 'appearance.json')
const MODES: ThemeMode[] = ['system', 'light', 'dark']

function loadMode(): ThemeMode {
  try {
    const m = JSON.parse(readFileSync(file(), 'utf8'))?.themeMode
    return MODES.includes(m) ? m : 'system'
  } catch {
    return 'system'
  }
}

let mode: ThemeMode = 'system'
let windowMaterial: WindowMaterial = 'opaque'

type GlassBridge = { setGlass(handle: Buffer, enabled: boolean): boolean }
let glassBridge: GlassBridge | null = null
if (process.platform === 'darwin') {
  try {
    glassBridge = createRequire(__filename)('./window-material.node') as GlassBridge
  } catch {
    // A build without the native addon still has Electron's sidebar vibrancy.
  }
}

export const themeState = (): ThemeState => ({ mode, dark: nativeTheme.shouldUseDarkColors, windowMaterial })

export function windowBackgroundColor(dark: boolean): string {
  return dark ? '#111214' : '#F2F3F5'
}

const materialByWindow = new WeakMap<BrowserWindow, WindowMaterial>()

export function applyWindowMaterial(window: BrowserWindow): void {
  const previous = materialByWindow.get(window)
  const transparentShell = process.platform === 'darwin' &&
    !nativeTheme.prefersReducedTransparency && !nativeTheme.shouldUseHighContrastColors
  let material: WindowMaterial = 'opaque'
  if (transparentShell) {
    // AppKit availability is checked inside the bridge before creating the view.
    const glass = previous === 'liquid-glass' || glassBridge?.setGlass(window.getNativeWindowHandle(), true)
    material = glass ? 'liquid-glass' : 'vibrancy'
  } else if (previous === 'liquid-glass') {
    glassBridge?.setGlass(window.getNativeWindowHandle(), false)
  }
  if (material !== previous && process.platform === 'darwin') {
    window.setVibrancy(material === 'vibrancy' ? 'sidebar' : null)
  }
  window.setBackgroundColor(material === 'opaque' ? windowBackgroundColor(nativeTheme.shouldUseDarkColors) : '#00000000')
  materialByWindow.set(window, material)
  windowMaterial = material
}

function broadcast(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue
    applyWindowMaterial(w)
    w.webContents.send(IPC.themeChanged, themeState())
  }
}

export function initTheme(): void {
  mode = loadMode()
  nativeTheme.themeSource = mode
  // macOS appearance changes (and themeSource changes that flip the effective appearance)
  nativeTheme.on('updated', broadcast)
  // sync: the renderer applies the class before its first paint (no light flash in dark mode)
  ipcMain.on(IPC.themeGetSync, (e) => {
    e.returnValue = themeState()
  })
  ipcMain.handle(IPC.themeSet, (_e, m: unknown) => {
    if (!MODES.includes(m as ThemeMode)) throw new Error('bad theme mode')
    mode = m as ThemeMode
    try {
      writeFileSync(file(), JSON.stringify({ themeMode: mode }, null, 2))
    } catch (err) {
      console.error('[theme] save failed', err)
    }
    nativeTheme.themeSource = mode
    // 'updated' only fires when the effective appearance flips (system dark -> dark does not)
    broadcast()
    return themeState()
  })
}
