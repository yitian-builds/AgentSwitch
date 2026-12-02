import { app, BrowserWindow, net, shell } from 'electron'
import { createHash } from 'node:crypto'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  canStartDownload,
  createInitialAppUpdateState,
  GITHUB_LATEST_RELEASE_API,
  GITHUB_RELEASES_PAGE_URL,
  inspectAppBundleLocation,
  isNewerStableVersion,
  normalizeVersionTag,
  parseExpectedChecksum,
  selectMacReleaseAsset,
  type AppInstallRestriction,
  type AppReleaseInfo,
  type AppUpdateErrorCode,
  type AppUpdateProgress,
  type AppUpdateState,
  type ExpectedChecksum,
  type GitHubReleaseAssetInput
} from '@shared/appUpdate'
import { IPC } from '@shared/types'

const execFile = promisify(execFileCb)

const CHECK_TIMEOUT_MS = 15_000
const STARTUP_CHECK_DELAY_MS = 6_000
const SILENT_CHECK_MIN_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
const PROGRESS_THROTTLE_MS = 120

export interface AppUpdaterDeps {
  currentVersion: () => string
  arch: () => string
  platform: () => string
  isPackaged: () => boolean
  exePath: () => string
  tempDir: () => string
  pid: () => number
  now: () => number
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  extractArchive: (archivePath: string, kind: 'zip' | 'dmg', extractDir: string) => Promise<string>
  launchInstallScript: (scriptPath: string) => void
  quitApp: () => void
  showInFolder: (filePath: string) => void
  broadcast: (state: AppUpdateState) => void
}

interface GitHubLatestReleasePayload {
  tag_name?: string
  name?: string
  body?: string
  draft?: boolean
  prerelease?: boolean
  published_at?: string | null
  html_url?: string
  assets?: GitHubReleaseAssetInput[]
}

function defaultBroadcast(state: AppUpdateState): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.updateStateChanged, state)
    }
  }
}

function findFirstAppBundle(dir: string): string | null {
  if (!existsSync(dir)) return null
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith('.app')) {
      return join(dir, entry.name)
    }
  }
  return null
}

function verifyAppBundleStructure(appPath: string): void {
  const macosDir = join(appPath, 'Contents', 'MacOS')
  const infoPlist = join(appPath, 'Contents', 'Info.plist')
  if (!existsSync(infoPlist) || !existsSync(macosDir)) {
    throw new Error('Extracted app bundle is incomplete')
  }
  const binaries = readdirSync(macosDir).filter((name) => {
    try {
      const full = join(macosDir, name)
      const st = statSync(full)
      if (!st.isFile()) return false
      accessSync(full, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  })
  if (binaries.length === 0) {
    throw new Error('Extracted app bundle has no executable binary')
  }
}

async function defaultExtractArchive(archivePath: string, kind: 'zip' | 'dmg', extractDir: string): Promise<string> {
  rmSync(extractDir, { recursive: true, force: true })
  mkdirSync(extractDir, { recursive: true })

  if (kind === 'zip') {
    await execFile('/usr/bin/ditto', ['-x', '-k', archivePath, extractDir])
    const appPath = findFirstAppBundle(extractDir)
    if (!appPath) throw new Error('No .app bundle found inside zip archive')
    verifyAppBundleStructure(appPath)
    return appPath
  }

  // .dmg: mount read-only without Finder UI, copy .app via ditto, always detach
  const { stdout } = await execFile('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-plist', archivePath])
  const mountMatch = /<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/.exec(stdout)
  const mountPoint = mountMatch?.[1]
  if (!mountPoint) {
    throw new Error('Failed to locate mounted DMG volume')
  }
  try {
    const mountedApp = findFirstAppBundle(mountPoint)
    if (!mountedApp) throw new Error('No .app bundle found inside DMG image')
    const stagedApp = join(extractDir, mountedApp.split('/').pop() || 'AgentSwitch.app')
    await execFile('/usr/bin/ditto', [mountedApp, stagedApp])
    verifyAppBundleStructure(stagedApp)
    return stagedApp
  } finally {
    await execFile('/usr/bin/hdiutil', ['detach', mountPoint, '-force']).catch(() => {})
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildMacUpdateScript(opts: {
  oldPid: number
  appPath: string
  newAppPath: string
  tempRootDir: string
}): string {
  const backupPath = `${opts.appPath}.backup-${Date.now()}`
  const appParent = dirname(opts.appPath)

  // Embedded shell script that waits for the old process, backs up the old bundle,
  // atomically swaps in the verified new bundle (using osascript elevation if needed),
  // cleans up on success, or restores the backup and reopens the old version on failure.
  return `#!/bin/sh
set -u

OLD_PID=${shellQuote(String(opts.oldPid))}
APP_PATH=${shellQuote(opts.appPath)}
APP_PARENT=${shellQuote(appParent)}
NEW_APP=${shellQuote(opts.newAppPath)}
BACKUP_PATH=${shellQuote(backupPath)}
TEMP_ROOT=${shellQuote(opts.tempRootDir)}

# 1. Wait up to 30s for the previous instance to exit cleanly
ATTEMPTS=0
while kill -0 "$OLD_PID" 2>/dev/null; do
  ATTEMPTS=$((ATTEMPTS + 1))
  if [ "$ATTEMPTS" -ge 150 ]; then
    break
  fi
  sleep 0.2
done
sleep 0.3

# Remove quarantine attribute from staged app so macOS does not silently block launch
/usr/bin/xattr -dr com.apple.quarantine "$NEW_APP" 2>/dev/null || true

rollback_and_reopen() {
  if [ -d "$BACKUP_PATH" ] && [ ! -d "$APP_PATH" ]; then
    mv "$BACKUP_PATH" "$APP_PATH" 2>/dev/null || true
  fi
  if [ -d "$APP_PATH" ]; then
    /usr/bin/open -n "$APP_PATH" >/dev/null 2>&1 || true
  fi
  exit 1
}

# 2. Perform backup and replacement (elevate via macOS native prompt when target dir is not writable)
if [ -w "$APP_PARENT" ] && [ -w "$APP_PATH" ]; then
  mv "$APP_PATH" "$BACKUP_PATH" || rollback_and_reopen
  if /usr/bin/ditto "$NEW_APP" "$APP_PATH"; then
    /usr/bin/xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
    rm -rf "$BACKUP_PATH" "$TEMP_ROOT" 2>/dev/null || true
    /usr/bin/open -n "$APP_PATH" >/dev/null 2>&1 || true
    exit 0
  else
    rm -rf "$APP_PATH" 2>/dev/null || true
    rollback_and_reopen
  fi
else
  # Privileged atomic swap with built-in rollback inside the elevated shell
  PRIV_CMD="set -e; mv ${shellQuote(opts.appPath)} ${shellQuote(backupPath)}; if /usr/bin/ditto ${shellQuote(opts.newAppPath)} ${shellQuote(opts.appPath)}; then /usr/bin/xattr -dr com.apple.quarantine ${shellQuote(opts.appPath)} || true; rm -rf ${shellQuote(backupPath)}; else rm -rf ${shellQuote(opts.appPath)} || true; mv ${shellQuote(backupPath)} ${shellQuote(opts.appPath)} || true; exit 1; fi"
  ESC_PRIV_CMD=$(printf '%s' "$PRIV_CMD" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')
  if /usr/bin/osascript -e "do shell script \\"$ESC_PRIV_CMD\\" with administrator privileges"; then
    rm -rf "$TEMP_ROOT" 2>/dev/null || true
    /usr/bin/open -n "$APP_PATH" >/dev/null 2>&1 || true
    exit 0
  else
    rollback_and_reopen
  fi
fi
`
}

async function computeFileDigest(filePath: string, expected: ExpectedChecksum): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash(expected.algorithm)
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest(expected.encoding)))
  })
}

export class AppUpdater {
  private readonly deps: AppUpdaterDeps
  private state: AppUpdateState
  private lastSilentCheckAt = 0
  private startupTimer: NodeJS.Timeout | null = null
  private downloadAbort: AbortController | null = null
  private checkPromise: Promise<AppUpdateState> | null = null
  private downloadPromise: Promise<AppUpdateState> | null = null

  constructor(overrides: Partial<AppUpdaterDeps> = {}) {
    this.deps = {
      currentVersion: () => app?.getVersion?.() ?? '0.0.0',
      arch: () => process.arch,
      platform: () => process.platform,
      isPackaged: () => app?.isPackaged ?? false,
      exePath: () => app?.getPath?.('exe') ?? '',
      tempDir: () => app?.getPath?.('temp') ?? '',
      pid: () => process.pid,
      now: () => Date.now(),
      fetch: (url, init) => net.fetch(url, init),
      extractArchive: defaultExtractArchive,
      launchInstallScript: (scriptPath) => {
        const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' })
        child.unref()
      },
      quitApp: () => app.quit(),
      showInFolder: (filePath) => shell.showItemInFolder(filePath),
      broadcast: defaultBroadcast,
      ...overrides
    }
    const location = inspectAppBundleLocation({
      platform: this.deps.platform(),
      isPackaged: this.deps.isPackaged(),
      exePath: this.deps.exePath()
    })
    this.state = createInitialAppUpdateState(this.deps.currentVersion(), location.restriction)
  }

  getState(): AppUpdateState {
    return this.state
  }

  private setState(patch: Partial<AppUpdateState>): AppUpdateState {
    this.state = { ...this.state, ...patch }
    this.deps.broadcast(this.state)
    return this.state
  }

  scheduleStartupCheck(delayMs = STARTUP_CHECK_DELAY_MS): void {
    if (this.startupTimer) return
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void this.checkForUpdates({ silent: true, force: false })
    }, delayMs)
    this.startupTimer.unref?.()
  }

  dispose(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    this.downloadAbort?.abort()
    this.downloadAbort = null
  }

  async checkForUpdates(opts?: { silent?: boolean; force?: boolean }): Promise<AppUpdateState> {
    const silent = opts?.silent === true
    const force = opts?.force === true

    if (this.checkPromise) return this.checkPromise
    if (this.state.status === 'downloading' || this.state.status === 'extracting' || this.state.status === 'ready') {
      return this.state
    }

    const now = this.deps.now()
    if (silent && !force && this.lastSilentCheckAt > 0 && now - this.lastSilentCheckAt < SILENT_CHECK_MIN_INTERVAL_MS) {
      return this.state
    }

    const prevState = this.state
    const location = inspectAppBundleLocation({
      platform: this.deps.platform(),
      isPackaged: this.deps.isPackaged(),
      exePath: this.deps.exePath()
    })

    if (!silent) {
      this.setState({
        status: 'checking',
        installRestriction: location.restriction,
        error: null,
        errorCode: null
      })
    }

    const run = (async (): Promise<AppUpdateState> => {
      try {
        const res = await this.deps.fetch(GITHUB_LATEST_RELEASE_API, {
          headers: {
            'User-Agent': `AgentSwitch/${this.deps.currentVersion()}`,
            Accept: 'application/vnd.github+json'
          },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
        })
        if (!res.ok) {
          throw new Error(`GitHub API HTTP ${res.status}`)
        }
        const payload = (await res.json()) as GitHubLatestReleasePayload
        const checkedAt = this.deps.now()
        this.lastSilentCheckAt = checkedAt

        const tagName = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
        const currentVersion = normalizeVersionTag(this.deps.currentVersion())
        const newer = isNewerStableVersion(tagName, currentVersion, {
          draft: payload.draft,
          prerelease: payload.prerelease
        })

        if (!newer) {
          return this.setState({
            status: 'up-to-date',
            currentVersion,
            checkedAt,
            release: null,
            progress: null,
            installRestriction: location.restriction,
            error: null,
            errorCode: null
          })
        }

        const assets = Array.isArray(payload.assets) ? payload.assets : []
        const selected = selectMacReleaseAsset(assets, this.deps.arch())
        if (!selected.asset) {
          if (silent) return prevState
          return this.setState({
            status: 'error',
            currentVersion,
            checkedAt,
            release: null,
            installRestriction: location.restriction,
            error: `No compatible macOS (${this.deps.arch()}) installer found in ${tagName}`,
            errorCode: 'no-asset'
          })
        }

        const release: AppReleaseInfo = {
          version: normalizeVersionTag(tagName),
          tagName,
          name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : tagName,
          releaseNotes: typeof payload.body === 'string' ? payload.body.trim() : '',
          publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
          htmlUrl: typeof payload.html_url === 'string' && payload.html_url ? payload.html_url : GITHUB_RELEASES_PAGE_URL,
          asset: selected.asset,
          checksumUrl: selected.checksumUrl,
          checksumKind: selected.checksumKind
        }

        return this.setState({
          status: 'available',
          currentVersion,
          checkedAt,
          release,
          progress: null,
          downloadedFilePath: null,
          stagedAppPath: null,
          installRestriction: location.restriction,
          error: null,
          errorCode: null
        })
      } catch (err) {
        if (silent) {
          return prevState
        }
        return this.setState({
          status: 'error',
          checkedAt: this.deps.now(),
          installRestriction: location.restriction,
          error: err instanceof Error ? err.message : String(err),
          errorCode: 'network'
        })
      } finally {
        this.checkPromise = null
      }
    })()

    this.checkPromise = run
    return run
  }

  async downloadUpdate(): Promise<AppUpdateState> {
    if (this.downloadPromise) return this.downloadPromise
    if (this.state.status === 'downloading' || this.state.status === 'extracting' || this.state.status === 'ready') {
      return this.state
    }

    if (!canStartDownload(this.state)) {
      const checked = await this.checkForUpdates({ silent: false, force: true })
      if (!canStartDownload(checked)) return checked
    }

    const release = this.state.release
    if (!release) return this.state

    const controller = new AbortController()
    this.downloadAbort = controller

    const run = (async (): Promise<AppUpdateState> => {
      const versionDir = join(this.deps.tempDir(), 'agentswitch-update', release.version)
      const archivePath = join(versionDir, release.asset.name)
      const extractDir = join(versionDir, 'extracted')

      mkdirSync(versionDir, { recursive: true })
      rmSync(archivePath, { force: true })

      this.setState({
        status: 'downloading',
        progress: {
          percent: 0,
          transferredBytes: 0,
          totalBytes: release.asset.size,
          bytesPerSecond: 0
        },
        downloadedFilePath: null,
        stagedAppPath: null,
        error: null,
        errorCode: null
      })

      try {
        const res = await this.deps.fetch(release.asset.downloadUrl, {
          headers: { 'User-Agent': `AgentSwitch/${this.deps.currentVersion()}` },
          signal: controller.signal
        })
        if (!res.ok || !res.body) {
          throw new Error(`Download failed (HTTP ${res.status})`)
        }

        const headerLen = Number(res.headers.get('content-length') || 0)
        const totalBytes = headerLen > 0 ? headerLen : release.asset.size

        const writer = createWriteStream(archivePath)
        const reader = res.body.getReader()
        let transferredBytes = 0
        const startedAt = this.deps.now()
        let lastEmitAt = startedAt

        const emitProgress = (forceEmit = false): void => {
          const now = this.deps.now()
          if (!forceEmit && now - lastEmitAt < PROGRESS_THROTTLE_MS) return
          lastEmitAt = now
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000)
          const bytesPerSecond = Math.round(transferredBytes / elapsedSec)
          const percent = totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100)) : 0
          const progress: AppUpdateProgress = {
            percent,
            transferredBytes,
            totalBytes,
            bytesPerSecond
          }
          this.setState({ progress })
        }

        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              transferredBytes += value.byteLength
              await new Promise<void>((resolve, reject) => {
                writer.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()))
              })
              emitProgress(false)
            }
          }
          await new Promise<void>((resolve, reject) => {
            writer.end((err?: Error | null) => (err ? reject(err) : resolve()))
          })
          emitProgress(true)
        } catch (streamErr) {
          writer.destroy()
          rmSync(archivePath, { force: true })
          throw streamErr
        }

        if (controller.signal.aborted) {
          rmSync(archivePath, { force: true })
          return this.setState({
            status: 'available',
            progress: null,
            error: null,
            errorCode: null
          })
        }

        // Transition to extracting & checksum verification
        this.setState({
          status: 'extracting',
          downloadedFilePath: archivePath,
          progress: {
            percent: 100,
            transferredBytes,
            totalBytes: totalBytes || transferredBytes,
            bytesPerSecond: 0
          }
        })

        if (release.checksumUrl && release.checksumKind) {
          let expected: ExpectedChecksum | null = null
          try {
            const sumRes = await this.deps.fetch(release.checksumUrl, {
              headers: { 'User-Agent': `AgentSwitch/${this.deps.currentVersion()}` },
              signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
            })
            if (sumRes.ok) {
              const sumText = await sumRes.text()
              expected = parseExpectedChecksum(sumText, release.asset.name, release.checksumKind)
            }
          } catch {
            // Checksum metadata fetch failure is non-fatal if file wasn't provided cleanly
          }

          if (expected) {
            const actual = await computeFileDigest(archivePath, expected)
            const matched = expected.encoding === 'hex'
              ? actual.toLowerCase() === expected.digest.toLowerCase()
              : actual === expected.digest
            if (!matched) {
              rmSync(versionDir, { recursive: true, force: true })
              return this.failDownload('Checksum verification failed', 'checksum')
            }
          }
        }

        const stagedAppPath = await this.deps.extractArchive(archivePath, release.asset.kind, extractDir)

        const location = inspectAppBundleLocation({
          platform: this.deps.platform(),
          isPackaged: this.deps.isPackaged(),
          exePath: this.deps.exePath()
        })

        return this.setState({
          status: 'ready',
          downloadedFilePath: archivePath,
          stagedAppPath,
          installRestriction: location.restriction,
          error: null,
          errorCode: null
        })
      } catch (err) {
        if (controller.signal.aborted) {
          rmSync(archivePath, { force: true })
          return this.setState({
            status: 'available',
            progress: null,
            downloadedFilePath: null,
            stagedAppPath: null,
            error: null,
            errorCode: null
          })
        }
        const message = err instanceof Error ? err.message : String(err)
        const errorCode: AppUpdateErrorCode = this.state.status === 'extracting' ? 'extract' : 'network'
        return this.failDownload(message, errorCode)
      } finally {
        if (this.downloadAbort === controller) this.downloadAbort = null
        this.downloadPromise = null
      }
    })()

    this.downloadPromise = run
    return run
  }

  private failDownload(message: string, errorCode: AppUpdateErrorCode): AppUpdateState {
    return this.setState({
      status: 'error',
      progress: null,
      error: message,
      errorCode
    })
  }

  cancelDownload(): AppUpdateState {
    if (this.state.status !== 'downloading') return this.state
    this.downloadAbort?.abort()
    this.downloadAbort = null
    return this.setState({
      status: 'available',
      progress: null,
      downloadedFilePath: null,
      stagedAppPath: null,
      error: null,
      errorCode: null
    })
  }

  async installAndRestart(): Promise<{ ok: boolean; restriction?: AppInstallRestriction; error?: string }> {
    if (this.state.status !== 'ready' || !this.state.stagedAppPath || !this.state.release) {
      return { ok: false, error: 'Update is not ready to install' }
    }

    const location = inspectAppBundleLocation({
      platform: this.deps.platform(),
      isPackaged: this.deps.isPackaged(),
      exePath: this.deps.exePath()
    })
    if (location.restriction || !location.appBundlePath) {
      this.setState({ installRestriction: location.restriction })
      return { ok: false, restriction: location.restriction ?? 'dev-mode' }
    }

    if (!existsSync(this.state.stagedAppPath)) {
      this.setState({
        status: 'error',
        error: 'Prepared update bundle no longer exists',
        errorCode: 'install'
      })
      return { ok: false, error: 'Prepared update bundle no longer exists' }
    }

    try {
      const tempRootDir = join(this.deps.tempDir(), 'agentswitch-update', this.state.release.version)
      const scriptPath = join(tempRootDir, 'apply-update.sh')
      const script = buildMacUpdateScript({
        oldPid: this.deps.pid(),
        appPath: location.appBundlePath,
        newAppPath: this.state.stagedAppPath,
        tempRootDir
      })
      writeFileSync(scriptPath, script, { mode: 0o700 })
      this.deps.launchInstallScript(scriptPath)
      this.deps.quitApp()
      return { ok: true }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      this.setState({
        status: 'error',
        error,
        errorCode: 'install'
      })
      return { ok: false, error }
    }
  }

  revealDownloadedInstaller(): boolean {
    const filePath = this.state.downloadedFilePath
    if (!filePath || !existsSync(filePath)) return false
    this.deps.showInFolder(filePath)
    return true
  }
}

export const appUpdater = new AppUpdater()
