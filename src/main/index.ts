import { flushTranslationCache } from './extensionTranslationCache'
import { app, BrowserWindow, dialog, ipcMain, nativeImage, screen, shell } from 'electron'
import { CHAT_CLOSE_EVENT } from '@shared/chat'
import { IPC, QUIT_FLUSH_TIMEOUT_MS, type ChatFlushAck, type ChatFlushRequest } from '@shared/types'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readSettings, writeSettings } from './appSettings'
import { initProfiles } from './profiles'
import { registerIpc } from './ipc'
import type { EditorFileWatcher, WorkspaceSingleWatcher } from './editorFiles'
import { initShellEnv } from './shellEnv'
import { handleFileProtocol } from './fileProtocol'
import { applyWindowMaterial, initTheme, themeState, windowBackgroundColor } from './theme'
import { initI18n, t } from './i18n'
import { buildMenu } from './menu'
import { agyAcpPool, kiroAcpPool } from './acp/pool'
import { codexAppServerPool } from './provider/codexAppServer/pool'
import { claudeStreamPool } from './provider/claudeStream/pool'
import { permissions } from './acp/permissions'
import { cleanupAllPersistentThreadHistory } from './threadHistoryConfig'
import { pruneStaleDispatchWorktrees } from './dispatchWorktree'
import { getActiveTransferType } from './threadTransfer'
import { writeCrashLog } from './crashLog'
import { appUpdater } from './appUpdater'
import { gitWindowManager } from './gitWindowManager'
import { storeWindowManager } from './storeWindowManager'
import { disposeCapabilityOAuthSessions } from './capabilities/service'
import { initProcessRegistry, type ProcessRegistry } from './processRegistry'
import { pruneIsolatedHomeCaches } from './profileCaches'
import type { Orchestrator } from './orchestrator'
import { sanitizeSavedWindowBounds, windowZoomController } from './windowZoom'

const isolatedData = process.env.AGENTSWITCH_USER_DATA
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

function logCrash(event: string, details: unknown): void {
  writeCrashLog(join(app.getPath('logs'), 'crash.log'), event, details)
}

const DEFAULT_WIDTH = 1360
const DEFAULT_HEIGHT = 880
const MIN_WIDTH = 1080
const MIN_HEIGHT = 640

interface SavedWindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
  fullScreen?: boolean
}

function loadWindowBounds(): SavedWindowBounds {
  const raw = readSettings().windowBounds as Partial<SavedWindowBounds> | undefined
  let workAreas: { x: number; y: number; width: number; height: number }[] = []
  try {
    workAreas = screen.getAllDisplays().map((d) => d.workArea)
  } catch {
    workAreas = []
  }
  return sanitizeSavedWindowBounds({
    raw,
    workAreas,
    defaultWidth: DEFAULT_WIDTH,
    defaultHeight: DEFAULT_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT
  })
}

function trackWindowBounds(win: BrowserWindow, initialBounds: SavedWindowBounds): void {
  windowZoomController.track({
    win,
    initialNormalBounds: initialBounds,
    defaultWidth: DEFAULT_WIDTH,
    defaultHeight: DEFAULT_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    writeBounds: (payload) => {
      writeSettings({ windowBounds: payload })
    }
  })
}

let mainWindow: BrowserWindow | null = null
let orchestrator: Orchestrator | undefined
let processRegistry: ProcessRegistry | undefined
let shutdownPending = false
let sendsPaused = false
let quitApproved = false
type ShutdownReason = ChatFlushRequest['reason']

function quitApp(): void {
  quitApproved = true
  app.quit()
}

let showingTransferWarning = false

function blockCloseForTransfer(win: BrowserWindow | null): boolean {
  const type = getActiveTransferType()
  if (!type) return false
  if (!showingTransferWarning) {
    showingTransferWarning = true
    const options: Electron.MessageBoxOptions = {
      type: 'info',
      message: t(type === 'export' ? 'xfer.blockCloseExport' : 'xfer.blockCloseImport')
    }
    const warning = win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
    void warning.catch((error) => console.warn('[threadTransfer] close warning failed', error)).finally(() => {
      showingTransferWarning = false
    })
  }
  return true
}

function trackChatClose(win: BrowserWindow): void {
  win.on('close', (event) => {
    if (quitApproved) return
    event.preventDefault()
    void coordinateShutdown('close', win)
  })
}

const CLOSE_PING_MS = 3000
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function confirmChatClose(win: BrowserWindow, flushFailed = false): Promise<'saved' | 'discarded' | 'cancelled'> {
  if (win.isDestroyed() || win.webContents.isCrashed()) return 'saved'
  const contents = win.webContents
  // The save check can wait for the user's choice after a successful renderer ping.
  const responsive = flushFailed || await Promise.race([contents.executeJavaScript('1').then(() => true, () => false), delay(CLOSE_PING_MS).then(() => false)])
  if (win.isDestroyed()) return 'saved'
  if (responsive && !flushFailed) {
    const decision: unknown = await contents.executeJavaScript(`
      new Promise((resolve) => {
        const event = new CustomEvent(${JSON.stringify(CHAT_CLOSE_EVENT)}, { cancelable: true, detail: resolve })
        if (window.dispatchEvent(event)) resolve('saved')
      })
    `).catch(() => null)
    if (win.isDestroyed()) return 'saved'
    if (decision === 'saved' || decision === 'discarded' || decision === 'cancelled') return decision
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: t(responsive ? 'chat.closeUnsaved' : 'chat.closeUnresponsive'),
    buttons: [t('common.cancel'), t('chat.closeAnyway')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return response === 1 ? 'discarded' : 'cancelled'
}

function requestChatFlush(win: BrowserWindow | null, reason: ShutdownReason): Promise<boolean> {
  if (!win || win.isDestroyed() || win.webContents.isCrashed()) return Promise.resolve(false)
  const contents = win.webContents
  const request: ChatFlushRequest = { requestId: randomUUID(), reason }
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      ipcMain.removeListener(IPC.chatFlushAck, ack)
      contents.removeListener('destroyed', destroyed)
      resolve(ok)
    }
    const ack = (event: Electron.IpcMainEvent, payload: Partial<ChatFlushAck> | null) => {
      if (event.sender === contents && payload?.requestId === request.requestId && typeof payload.ok === 'boolean') {
        finish(payload.ok)
      }
    }
    const destroyed = () => finish(false)
    const timeout = setTimeout(destroyed, QUIT_FLUSH_TIMEOUT_MS)
    ipcMain.on(IPC.chatFlushAck, ack)
    contents.once('destroyed', destroyed)
    try { contents.send(IPC.chatFlushRequest, request) } catch { finish(false) }
  })
}

async function closeAgentPools(): Promise<void> {
  agyAcpPool.terminateAll()
  kiroAcpPool.terminateAll()
  codexAppServerPool.shutdownAll()
    claudeStreamPool.shutdownAll()
  await processRegistry?.drain()
}

async function coordinateShutdown(reason: ShutdownReason, win: BrowserWindow | null): ReturnType<typeof appUpdater.installAndRestart> {
  if (shutdownPending || quitApproved || blockCloseForTransfer(win)) return { ok: false }
  shutdownPending = true
  try {
    const n = orchestrator?.active().length ?? 0
    if (n > 0) {
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        message: t(reason === 'update' ? 'chat.updateActiveTitle' : 'chat.quitActiveTitle', { n }),
        detail: t('chat.quitActiveDetail'),
        buttons: [t('chat.quitKeepRunning'), t(reason === 'update' ? 'chat.updateStopAll' : 'chat.quitStopAll')],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      }
      const { response } = win && !win.isDestroyed()
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options)
      if (response !== 1 || blockCloseForTransfer(win)) return { ok: false }
    }

    sendsPaused = true
    let saved = false
    if (n > 0) {
      await requestChatFlush(win, reason)
      await orchestrator?.stopAllAndWait()
      await closeAgentPools()
      saved = await requestChatFlush(win, reason)
    }
    const decision = !saved && win ? await confirmChatClose(win, n > 0) : 'saved'
    if (decision === 'cancelled' || blockCloseForTransfer(win)) return { ok: false }
    const lastWindow = process.platform !== 'darwin' && BrowserWindow.getAllWindows().every((window) => window === win)
    const quitting = reason !== 'close' || n > 0 || decision === 'discarded' || lastWindow
    if (quitting && n === 0) await closeAgentPools()
    if (blockCloseForTransfer(win)) return { ok: false }
    if (reason === 'update') {
      // The installer launches its detached script before invoking app.quit().
      quitApproved = true
      const result = await appUpdater.installAndRestart()
      if (!result.ok) quitApproved = false
      return result
    }
    if (quitting) {
      quitApp()
    } else {
      win?.destroy()
    }
    return { ok: true }
  } catch (error) {
    quitApproved = false
    console.error('[shutdown] could not complete shutdown', error)
    return { ok: false }
  } finally {
    shutdownPending = false
    if (!quitApproved) sendsPaused = false
  }
}

function createWindow(editorWatcher: EditorFileWatcher, workspaceWatcher: WorkspaceSingleWatcher, onFirstShow?: () => void): void {
  const saved = loadWindowBounds()
  mainWindow = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    resizable: true,
    maximizable: true,
    minimizable: true,
    movable: true,
    backgroundColor: windowBackgroundColor(themeState().dark),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 20, y: 19 },
    ...(saved.fullScreen ? { fullscreen: true } : {}),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      // agents keep streaming while the window is hidden; don't throttle renderer timers
      backgroundThrottling: false,
      nodeIntegration: false,
      sandbox: false
    }
  })

  const win = mainWindow
  win.on('unresponsive', () => logCrash('unresponsive', { windowId: win.id }))
  applyWindowMaterial(win)
  const sendFullScreen = () => win.webContents.send(IPC.windowFullScreenChanged, win.isFullScreen())
  win.on('enter-full-screen', sendFullScreen)
  win.on('leave-full-screen', sendFullScreen)

  trackWindowBounds(mainWindow, saved)
  trackChatClose(mainWindow)

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (saved.maximized && !saved.fullScreen) mainWindow.maximize()
    mainWindow.show()
    if (saved.fullScreen && !mainWindow.isFullScreen()) mainWindow.setFullScreen(true)
    onFirstShow?.()
  })
  mainWindow.on('closed', () => {
    editorWatcher.unwatchAll()
    workspaceWatcher.unsubscribe()
    mainWindow = null
  })

  // Never navigate the app window; external links go to the default browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(async () => {
  if (isolatedData) app.setAppLogsPath(join(isolatedData, 'logs'))
  else if (process.platform === 'darwin') app.setAppLogsPath(join(app.getPath('home'), 'Library', 'Logs', 'AgentSwitch'))
  else app.setAppLogsPath()
  app.on('render-process-gone', (_event, _contents, details) => logCrash('render-process-gone', details))
  app.on('child-process-gone', (_event, details) => logCrash('child-process-gone', details))
  process.on('uncaughtExceptionMonitor', (error, origin) => logCrash(origin, error))
  process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason))
  let warned = false
  const memoryMonitor = setInterval(() => {
    const rss = process.memoryUsage.rss()
    const overLimit = rss > 512 * 1024 * 1024
    if (overLimit && !warned) logCrash('memory-warning', { rss })
    warned = overLimit
  }, 60_000)
  memoryMonitor.unref()
  if (process.platform === 'darwin' && !app.isPackaged) {
    const devIcon = join(__dirname, '../../build/icon.png')
    if (existsSync(devIcon)) app.dock?.setIcon(nativeImage.createFromPath(devIcon))
  }
  // Initialize the saved theme before creating the window so its background matches the renderer.
  initTheme()
  // UI language (system / pinned): the menu is rebuilt when it changes
  initI18n(() => buildMenu(() => mainWindow))
  buildMenu(() => mainWindow)
  let broadcastAll = (): void => {}
  await initShellEnv(join(app.getPath('userData'), 'shell-env.json'), () => broadcastAll())
  initProfiles()
  processRegistry = initProcessRegistry(app.getPath('userData'))
  await processRegistry.reapOrphans()
  void pruneStaleDispatchWorktrees().catch(() => {})
  // Isolated engine HOMEs used to keep their own electron / electron-builder download caches.
  setTimeout(() => {
    void pruneIsolatedHomeCaches(join(app.getPath('userData'), 'profiles')).catch(() => {})
  }, 20_000).unref()
  handleFileProtocol()
  const ipc = registerIpc(() => mainWindow, {
    sendsPaused: () => sendsPaused,
    installUpdate: () => {
      const update = appUpdater.getState()
      if (update.status !== 'ready' || !update.release || !update.stagedAppPath) {
        return Promise.resolve({ ok: false, error: 'Update is not ready to install' })
      }
      if (update.installRestriction) return Promise.resolve({ ok: false, restriction: update.installRestriction })
      if (!existsSync(update.stagedAppPath)) {
        return Promise.resolve({ ok: false, error: 'Prepared update bundle no longer exists' })
      }
      return coordinateShutdown('update', mainWindow)
    }
  })
  orchestrator = ipc.orchestrator
  const ptys = ipc.ptys
  broadcastAll = ipc.broadcastAll
  // A window can veto quitting while it still has unsaved chats.
  app.on('will-quit', () => {
    try {
      flushTranslationCache()
    } catch {
      console.warn('[extensions] Could not flush translation cache')
    }
    disposeCapabilityOAuthSessions()
    gitWindowManager.destroyAll()
    storeWindowManager.destroyAll()
    appUpdater.dispose()
    ipc.startupEngineSync.dispose()
    ipc.sentinel.stop()
    ipc.editorWatcher.unwatchAll()
    ipc.workspaceWatcher.unsubscribe()
    ipc.orchestrator.stopAll()
    permissions.cancelAll(() => true)
    ptys.killAll()
    clearInterval(memoryMonitor)
    agyAcpPool.shutdownAll()
    kiroAcpPool.shutdownAll()
    codexAppServerPool.shutdownAll()
    claudeStreamPool.shutdownAll()
    try {
      cleanupAllPersistentThreadHistory()
    } catch (error) {
      console.warn('[thread history] cleanup failed', error)
    }
  })

  createWindow(ipc.editorWatcher, ipc.workspaceWatcher, () => {
    ipc.startupEngineSync.scheduleStartupSync()
  })
  appUpdater.scheduleStartupCheck()
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow(ipc.editorWatcher, ipc.workspaceWatcher)
  })
})

app.on('before-quit', (event) => {
  if (quitApproved) {
    disposeCapabilityOAuthSessions()
    gitWindowManager.destroyAll()
    storeWindowManager.destroyAll()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
    return
  }
  event.preventDefault()
  void coordinateShutdown('quit', mainWindow)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !shutdownPending && !quitApproved) app.quit()
})
