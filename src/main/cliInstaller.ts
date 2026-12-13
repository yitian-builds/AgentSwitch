import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { constants as fsConstants, existsSync, mkdirSync, rmSync } from 'node:fs'
import { access as fsAccess } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SlidingSpeedTracker,
  computeProgressMetrics,
  createIdleCliInstallState,
  isCliInstallActiveStage,
  type CliInstallAction,
  type CliInstallProgressState,
  type CliNetworkRoute,
  type CliProxySource
} from '@shared/cliInstall'
import type { CliUpdatedEvent, ProfileKind } from '@shared/types'
import {
  downloadWithDirectFirst,
  fetchTextWithDirectFirst,
  type CliInstallerNetworkDeps
} from './cliInstallDownload'
import {
  CliRouteError,
  buildDirectEnv,
  buildProxyEnv,
  classifyNetworkError,
  detectUserProxy,
  type NetworkFailure
} from './cliInstallProxy'
import { buildInstallSpec, installCommand, kindBinaryPath, missingInstallTool } from './profiles'
import { npmCacheDir, npmGlobalPrefix } from './runtime'
import { realHome, refreshRuntimePaths } from './shellEnv'

const PROGRESS_THROTTLE_MS = 120
const MAX_DETAIL_LOG_CHARS = 8_000
/**
 * Black-box CLI subprocesses (e.g. `claude update`, `agy update`, `kiro-cli update`, install scripts)
 * often download large binaries silently without emitting stdout/stderr progress bytes.
 * Never apply the 8-10s HTTP stream stall fuse here; allow a generous silent window + total cap.
 */
export const CLI_SUBPROCESS_SILENT_TIMEOUT_MS = 240_000
export const CLI_SUBPROCESS_TOTAL_TIMEOUT_MS = 600_000

export class CliPermissionError extends Error {
  readonly fixCommand: string
  readonly raw: string

  constructor(message: string, fixCommand: string, raw: string) {
    super(message)
    this.name = 'CliPermissionError'
    this.fixCommand = fixCommand
    this.raw = raw
  }
}

export class CliUpdateTimeoutError extends Error {
  readonly hadProgress: boolean
  readonly raw: string

  constructor(message: string, hadProgress: boolean, raw: string) {
    super(message)
    this.name = 'CliUpdateTimeoutError'
    this.hadProgress = hadProgress
    this.raw = raw
  }
}

export interface CliInstallStartOptions {
  /** Background auto-update mode: suppresses error/progress UI broadcasts and promotes cleanly if manual click arrives. */
  silent?: boolean
  /** Version recorded before running update so callers/UI can distinguish real version upgrades. */
  previousVersion?: string | null
}

export interface CliInstallerDeps {
  broadcastProgress: (state: CliInstallProgressState) => void
  broadcastState: () => void
  onCliUpdated: (kind: ProfileKind, meta: { source: CliInstallAction | 'auto'; previousVersion?: string | null; silent?: boolean }) => Promise<CliUpdatedEvent>
  network?: CliInstallerNetworkDeps
  tempRoot?: string
  /** Optional overrides primarily used by unit tests. */
  subprocessSilentTimeoutMs?: number
  subprocessTotalTimeoutMs?: number
  resolveNpmGlobalPrefix?: (env: Record<string, string>) => Promise<string | null>
  checkDirWritable?: (dir: string) => Promise<boolean>
  managedNpmPrefix?: () => string
  managedNpmCache?: () => string
  installCommand?: (kind: ProfileKind, update: boolean) => string
  missingInstallTool?: (kind: ProfileKind, update: boolean) => string | null
  buildInstallSpec?: (kind: ProfileKind, update: boolean, nonInteractive: boolean) => ReturnType<typeof buildInstallSpec>
  kindBinaryPath?: (kind: ProfileKind) => string | null
  refreshRuntimePaths?: () => void
  spawnCommand?: typeof spawn
}

interface ActiveJob {
  controller: AbortController
  killChild: (() => void) | null
  tempDir: string | null
  silent: boolean
  previousVersion?: string | null
  promise: Promise<CliInstallProgressState>
}

/** Extract npm package spec from commands like `npm install -g @openai/codex@latest` or `npm i -g reasonix`. */
export function parseNpmGlobalPackage(cmd: string): { pkgName: string; tag: string } | null {
  const m = /^\s*npm\s+(?:install|i)\s+(?:--global|-g)\s+([^\s]+)\s*$/i.exec(cmd)
  if (!m) return null
  const raw = m[1].replace(/^['"]|['"]$/g, '')
  if (!raw || raw.startsWith('-') || raw.startsWith('http://') || raw.startsWith('https://')) return null
  // Handle scoped packages like @openai/codex@latest
  const atIdx = raw.startsWith('@') ? raw.indexOf('@', 1) : raw.indexOf('@')
  if (atIdx > 0) {
    return { pkgName: raw.slice(0, atIdx), tag: raw.slice(atIdx + 1) || 'latest' }
  }
  return { pkgName: raw, tag: 'latest' }
}

/** Extract installer script URL from `curl -fsSL <url> | bash` commands. */
export function parseCurlPipeScriptUrl(cmd: string): string | null {
  const m = /^\s*curl\s+[^\n|]*?(https?:\/\/[^\s'"]+)[^\n|]*\|\s*(?:ba)?sh\b/i.exec(cmd)
  return m ? m[1] : null
}

/** Parse progress percentage or version hints from CLI installer stdout/stderr chunks. */
export function parseOutputHints(text: string): { percent?: number; version?: string } {
  const out: { percent?: number; version?: string } = {}
  const pctMatches = [...text.matchAll(/\b(\d{1,3})(?:\.\d+)?%/g)]
  if (pctMatches.length > 0) {
    const last = Number(pctMatches[pctMatches.length - 1][1])
    if (Number.isFinite(last) && last >= 0 && last <= 100) out.percent = last
  }
  const verMatch = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(text)
  if (verMatch) out.version = verMatch[1]
  return out
}

/** True when a black-box CLI subprocess has already emitted progress indicating network connectivity. */
export function hasSubprocessProgressOutput(output: string): boolean {
  return /(?:Checking for updates|Updating\s+(?:to|from)|Downloading|Fetching|Installing|Extracting|Unpacking|Migrating|\b\d{1,3}%\b)/i.test(
    output
  )
}

/** True when installer output or error text indicates filesystem permission denial (EACCES / EPERM). */
export function isPermissionDeniedOutput(output: string): boolean {
  return /(?:EACCES|EPERM|permission denied)/i.test(output)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildPermissionFixCommand(targetArg: string, managedPrefix: string): string {
  const quoted = shellQuote(managedPrefix)
  return `mkdir -p ${quoted} && npm install -g --prefix ${quoted} ${targetArg}`
}

async function defaultCheckWritable(targetPath: string): Promise<boolean> {
  let cursor = targetPath
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  try {
    await fsAccess(cursor, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Verifies that the active global npm prefix's `lib/node_modules`, target package (and scope dir),
 * and `bin/` directory are writable by the current user before running `npm install -g`.
 */
export async function checkNpmGlobalPrefixWritable(
  prefix: string,
  pkgName: string,
  checkWritable: (dir: string) => Promise<boolean> = defaultCheckWritable
): Promise<boolean> {
  const nodeModulesDir = join(prefix, 'lib', 'node_modules')
  const binDir = join(prefix, 'bin')
  const targets = [nodeModulesDir, binDir]

  const parts = pkgName.split('/').filter(Boolean)
  if (parts.length === 2 && parts[0].startsWith('@')) {
    const scopeDir = join(nodeModulesDir, parts[0])
    if (existsSync(scopeDir)) targets.push(scopeDir)
  }
  const pkgDir = join(nodeModulesDir, ...parts)
  if (existsSync(pkgDir)) targets.push(pkgDir)

  for (const dir of targets) {
    if (!(await checkWritable(dir))) return false
  }
  return true
}

async function resolveCurrentNpmPrefix(env: Record<string, string>): Promise<string | null> {
  if (env.npm_config_prefix?.trim()) return env.npm_config_prefix.trim()
  return new Promise((resolve) => {
    execFile('npm', ['prefix', '-g'], { env, timeout: 5_000 }, (err, stdout) => {
      if (err) return resolve(null)
      const trimmed = stdout?.trim()
      resolve(trimmed || null)
    })
  })
}

function looksLikeNetworkFailure(output: string): boolean {
  return /(?:timed?\s*out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET|network|could not resolve|failed to connect|SSL|TLS|certificate|unable to access|fetch failed|502|503|504|curl:\s*\((?:6|7|28|35|52|56|60)\))/i.test(
    output
  )
}

function appendLog(prev: string, chunk: string): string {
  const combined = prev + chunk
  return combined.length > MAX_DETAIL_LOG_CHARS ? combined.slice(-MAX_DETAIL_LOG_CHARS) : combined
}

function findPlatformOptionalDep(
  optionalDeps: Record<string, string> | undefined,
  platform = process.platform,
  arch = process.arch
): { name: string; version: string } | null {
  if (!optionalDeps) return null
  const needles = [
    `${platform}-${arch}`,
    platform === 'darwin' ? `macos-${arch}` : null
  ].filter((x): x is string => !!x)
  for (const [name, version] of Object.entries(optionalDeps)) {
    const lower = name.toLowerCase()
    if (needles.some((n) => lower.includes(n))) {
      return { name, version }
    }
  }
  return null
}

export class CliInstallerManager {
  private readonly deps: CliInstallerDeps
  private readonly states = new Map<ProfileKind, CliInstallProgressState>()
  private readonly jobs = new Map<ProfileKind, ActiveJob>()
  private readonly lastEmitAt = new Map<ProfileKind, number>()
  private readonly pendingEmitTimers = new Map<ProfileKind, NodeJS.Timeout>()

  constructor(deps: CliInstallerDeps) {
    this.deps = deps
  }

  isInstalling(kind: ProfileKind): boolean {
    const job = this.jobs.get(kind)
    if (job?.silent) return false
    const st = this.states.get(kind)
    return !!st && isCliInstallActiveStage(st.stage)
  }

  hasActiveJob(kind: ProfileKind): boolean {
    return this.jobs.has(kind)
  }

  getAllStates(): Partial<Record<ProfileKind, CliInstallProgressState>> {
    const out: Partial<Record<ProfileKind, CliInstallProgressState>> = {}
    for (const [k, v] of this.states.entries()) {
      if (this.jobs.get(k)?.silent) continue
      out[k] = v
    }
    return out
  }

  getState(kind: ProfileKind): CliInstallProgressState {
    return this.states.get(kind) ?? createIdleCliInstallState(kind)
  }

  cancel(kind: ProfileKind): void {
    const job = this.jobs.get(kind)
    if (!job) return
    const wasSilent = job.silent
    job.controller.abort()
    try { job.killChild?.() } catch { /* ignore */ }
    this.cleanupTempDir(job.tempDir)
    this.jobs.delete(kind)
    if (wasSilent) return
    const prev = this.getState(kind)
    this.publish(
      {
        ...createIdleCliInstallState(kind, prev.action),
        stage: 'cancelled',
        updatedAt: Date.now()
      },
      true
    )
    this.deps.broadcastState()
  }

  start(kind: ProfileKind, update = false, options: CliInstallStartOptions = {}): Promise<CliInstallProgressState> {
    const action: CliInstallAction = update ? 'update' : 'install'
    const silent = options.silent === true
    const existing = this.jobs.get(kind)
    if (existing) {
      if (silent) {
        // Background auto-update never cancels or duplicates an already running job.
        return existing.promise
      }
      if (existing.silent) {
        // User manually triggered install/update while background sync is in flight: promote to visible UI.
        existing.silent = false
        this.publish(this.getState(kind), true)
        this.deps.broadcastState()
        return existing.promise
      }
      this.cancel(kind)
    }

    const controller = new AbortController()
    const tempDir = join(this.deps.tempRoot ?? tmpdir(), `agentswitch-cli-${kind}-${Date.now()}`)
    mkdirSync(tempDir, { recursive: true })
    const job: ActiveJob = {
      controller,
      killChild: null,
      tempDir,
      silent,
      previousVersion: options.previousVersion,
      promise: Promise.resolve(createIdleCliInstallState(kind, action))
    }
    this.jobs.set(kind, job)

    const initial: CliInstallProgressState = {
      ...createIdleCliInstallState(kind, action),
      stage: 'checking',
      route: 'direct',
      updatedAt: Date.now()
    }
    this.publish(initial, true, job.silent)
    if (!job.silent) this.deps.broadcastState()

    const promise = this.execute(kind, action, job).finally(() => {
      const wasSilent = job.silent
      if (this.jobs.get(kind) === job) {
        this.jobs.delete(kind)
      }
      this.cleanupTempDir(job.tempDir)
      if (!wasSilent) this.deps.broadcastState()
    })
    job.promise = promise
    return promise
  }

  private cleanupTempDir(dir: string | null): void {
    if (!dir) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  private publish(next: CliInstallProgressState, immediate = false, silentOverride?: boolean): void {
    const silent = silentOverride ?? this.jobs.get(next.kind)?.silent ?? false
    if (!silent) {
      this.states.set(next.kind, next)
    }
    if (silent) return
    const now = Date.now()
    const prevTimer = this.pendingEmitTimers.get(next.kind)

    if (immediate) {
      if (prevTimer) {
        clearTimeout(prevTimer)
        this.pendingEmitTimers.delete(next.kind)
      }
      this.lastEmitAt.set(next.kind, now)
      this.deps.broadcastProgress(next)
      return
    }

    const last = this.lastEmitAt.get(next.kind) ?? 0
    const elapsed = now - last
    if (elapsed >= PROGRESS_THROTTLE_MS) {
      if (prevTimer) {
        clearTimeout(prevTimer)
        this.pendingEmitTimers.delete(next.kind)
      }
      this.lastEmitAt.set(next.kind, now)
      this.deps.broadcastProgress(next)
      return
    }

    if (!prevTimer) {
      const timer = setTimeout(() => {
        this.pendingEmitTimers.delete(next.kind)
        const latest = this.states.get(next.kind)
        if (latest && !this.jobs.get(next.kind)?.silent) {
          this.lastEmitAt.set(next.kind, Date.now())
          this.deps.broadcastProgress(latest)
        }
      }, PROGRESS_THROTTLE_MS - elapsed)
      this.pendingEmitTimers.set(next.kind, timer)
    }
  }

  private patch(kind: ProfileKind, partial: Partial<CliInstallProgressState>, immediate = false): void {
    const prev = this.getState(kind)
    this.publish({ ...prev, ...partial, updatedAt: Date.now() }, immediate)
  }

  private async execute(kind: ProfileKind, action: CliInstallAction, job: ActiveJob): Promise<CliInstallProgressState> {
    const { signal } = job.controller
    let detailLog = ''
    const log = (line: string) => {
      detailLog = appendLog(detailLog, line)
    }

    const getInstallCommand = this.deps.installCommand ?? installCommand
    const getMissingTool = this.deps.missingInstallTool ?? missingInstallTool
    const getBinaryPath = this.deps.kindBinaryPath ?? kindBinaryPath
    const doRefreshRuntimePaths = this.deps.refreshRuntimePaths ?? refreshRuntimePaths

    try {
      const missing = getMissingTool(kind, action === 'update')
      if (missing) {
        const errState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          errorCode: 'missing_tool',
          errorMessage: `Missing required tool: ${missing}`,
          fixCommand: null,
          detailLog: `Required tool "${missing}" was not found on PATH for command: ${getInstallCommand(kind, action === 'update')}`,
          updatedAt: Date.now()
        }
        this.publish(errState, true)
        return errState
      }

      const cmd = getInstallCommand(kind, action === 'update')
      const npmPkg = parseNpmGlobalPackage(cmd)
      const curlScriptUrl = parseCurlPipeScriptUrl(cmd)

      if (npmPkg) {
        await this.runNpmPackageInstall(kind, action, npmPkg, job, log)
      } else if (curlScriptUrl) {
        await this.runScriptInstall(kind, action, curlScriptUrl, job, log)
      } else {
        await this.runDirectThenProxyCommand(kind, action, cmd, job, log)
      }

      if (signal.aborted) {
        const cancelled: CliInstallProgressState = {
          ...createIdleCliInstallState(kind, action),
          stage: 'cancelled',
          updatedAt: Date.now()
        }
        this.publish(cancelled, true)
        return cancelled
      }

      // Stage 4: Verify binary & refresh version
      this.patch(kind, { stage: 'verifying', percent: 100, bytesPerSecond: 0, etaSeconds: 0, detailLog }, true)
      doRefreshRuntimePaths()
      const updated = await this.deps.onCliUpdated(kind, {
        source: job.silent ? 'auto' : action,
        ...(job.previousVersion !== undefined ? { previousVersion: job.previousVersion } : {}),
        ...(job.silent ? { silent: true } : {})
      })
      const verifiedPath = updated.binaryPath ?? getBinaryPath(kind)
      if (!verifiedPath) {
        throw new Error('Installation finished, but the CLI executable was not found on PATH')
      }

      const doneState: CliInstallProgressState = {
        ...this.getState(kind),
        stage: 'success',
        installedVersion: updated.version ?? this.getState(kind).targetVersion,
        percent: 100,
        bytesPerSecond: 0,
        etaSeconds: 0,
        errorCode: null,
        errorMessage: null,
        fixCommand: null,
        detailLog,
        updatedAt: Date.now()
      }
      this.publish(doneState, true)
      return doneState
    } catch (err) {
      if (signal.aborted || (err instanceof CliRouteError && err.code === 'aborted')) {
        const cancelled: CliInstallProgressState = {
          ...createIdleCliInstallState(kind, action),
          stage: 'cancelled',
          updatedAt: Date.now()
        }
        this.publish(cancelled, true)
        return cancelled
      }

      if (err instanceof CliPermissionError) {
        const errorState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          bytesPerSecond: 0,
          etaSeconds: null,
          errorCode: 'permission_denied',
          errorMessage: err.message,
          fixCommand: err.fixCommand,
          directError: null,
          proxyError: null,
          noProxyDetected: false,
          detailLog: appendLog(detailLog, `\n[permission-error] ${err.raw}\n`),
          updatedAt: Date.now()
        }
        this.publish(errorState, true)
        return errorState
      }

      if (err instanceof CliUpdateTimeoutError) {
        const errorState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          bytesPerSecond: 0,
          etaSeconds: null,
          errorCode: 'update_timeout',
          errorMessage: 'Update download timed out; please retry or check your network speed',
          fixCommand: null,
          directError: null,
          proxyError: null,
          noProxyDetected: false,
          detailLog: appendLog(detailLog, `\n[update-timeout] ${err.raw || err.message}\n`),
          updatedAt: Date.now()
        }
        this.publish(errorState, true)
        return errorState
      }

      if (err instanceof CliRouteError) {
        const errorState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          bytesPerSecond: 0,
          etaSeconds: null,
          errorCode: err.code === 'no_proxy_available' ? 'no_proxy_available' : 'dual_route_failed',
          errorMessage: err.message,
          fixCommand: null,
          directError: err.directError.message,
          proxyError: err.proxyError?.message ?? null,
          noProxyDetected: err.noProxyDetected,
          detailLog: appendLog(detailLog, `\n[route-error] ${err.message}\n`),
          updatedAt: Date.now()
        }
        this.publish(errorState, true)
        return errorState
      }

      const failure = classifyNetworkError(err)
      const isPermission = failure.code === 'permission' || isPermissionDeniedOutput(detailLog)
      const errorState: CliInstallProgressState = {
        ...this.getState(kind),
        stage: 'error',
        bytesPerSecond: 0,
        etaSeconds: null,
        errorCode: isPermission ? 'permission_denied' : 'install_failed',
        errorMessage: failure.message,
        fixCommand: null,
        detailLog: appendLog(detailLog, `\n[error] ${failure.raw}\n`),
        updatedAt: Date.now()
      }
      this.publish(errorState, true)
      return errorState
    }
  }

  /**
   * npm-based CLI install/update:
   * 1. Query registry metadata (direct-first -> proxy fallback) to resolve target version & tarball URL(s)
   * 2. Stream-download core tarball + matching platform binary optionalDependency tarball with live bytes & sliding-window speed
   * 3. Pre-check global npm prefix write permissions; if not writable, switch to user-writable managed prefix
   * 4. Run local `npm install -g` using the winning route's isolated env
   */
  private async runNpmPackageInstall(
    kind: ProfileKind,
    action: CliInstallAction,
    pkg: { pkgName: string; tag: string },
    job: ActiveJob,
    log: (s: string) => void
  ): Promise<void> {
    const registry = 'https://registry.npmjs.org'
    const encodedName = pkg.pkgName.replace('/', '%2F')
    const metaUrl = `${registry}/${encodedName}/${encodeURIComponent(pkg.tag)}`
    log(`[checking] ${metaUrl}\n`)

    const metaRes = await fetchTextWithDirectFirst({
      url: metaUrl,
      signal: job.controller.signal,
      deps: this.deps.network,
      onRouteStart: (route, proxySource, fallbackReason) => {
        this.patch(kind, { stage: 'checking', route, proxySource, fallbackReason }, true)
      }
    })

    const meta = JSON.parse(metaRes.text) as {
      version?: string
      dist?: { tarball?: string }
      optionalDependencies?: Record<string, string>
    }
    const targetVersion = meta.version ?? null
    const mainTarball = meta.dist?.tarball
    if (!mainTarball) {
      throw new Error(`Registry metadata for ${pkg.pkgName} did not contain a tarball URL`)
    }

    const downloads: { label: string; url: string; dest: string }[] = [
      { label: pkg.pkgName, url: mainTarball, dest: join(job.tempDir!, 'main.tgz') }
    ]

    // Also fetch matching platform binary optionalDependency (e.g. @openai/codex-darwin-arm64) so progress covers the real payload
    const optDep = findPlatformOptionalDep(meta.optionalDependencies)
    if (optDep) {
      try {
        const optEncoded = optDep.name.replace('/', '%2F')
        const optMetaUrl = `${registry}/${optEncoded}/${encodeURIComponent(optDep.version.replace(/^[\^~]/, ''))}`
        const optRes = await fetchTextWithDirectFirst({
          url: optMetaUrl,
          signal: job.controller.signal,
          deps: this.deps.network
        })
        const optMeta = JSON.parse(optRes.text) as { dist?: { tarball?: string } }
        if (optMeta.dist?.tarball) {
          downloads.push({ label: optDep.name, url: optMeta.dist.tarball, dest: join(job.tempDir!, 'platform.tgz') })
        }
      } catch {
        /* optional binary metadata fetch is best-effort */
      }
    }

    this.patch(
      kind,
      {
        stage: 'downloading',
        targetVersion,
        route: metaRes.route,
        proxySource: metaRes.proxySource,
        fallbackReason: metaRes.fallbackReason,
        downloadedBytes: 0,
        totalBytes: null,
        percent: null
      },
      true
    )

    const tracker = new SlidingSpeedTracker(1200)
    let completedBytesBeforeCurrent = 0
    let winningRoute: CliNetworkRoute = metaRes.route
    let winningProxyUrl: string | null = metaRes.proxyUrl
    let winningProxySource: CliProxySource | null = metaRes.proxySource
    let winningFallback: string | null = metaRes.fallbackReason

    for (const item of downloads) {
      log(`[downloading] ${item.url}\n`)
      let currentFileTotal: number | null = null
      const dlRes = await downloadWithDirectFirst({
        url: item.url,
        destPath: item.dest,
        signal: job.controller.signal,
        deps: this.deps.network,
        onRouteStart: (route, proxySource, fallbackReason) => {
          tracker.reset()
          this.patch(kind, { stage: 'downloading', route, proxySource, fallbackReason }, true)
        },
        callbacks: {
          onHeaders: (total) => {
            currentFileTotal = total
            const combinedTotal = total !== null ? completedBytesBeforeCurrent + total : null
            this.patch(
              kind,
              computeProgressMetrics({
                downloadedBytes: completedBytesBeforeCurrent,
                totalBytes: combinedTotal,
                bytesPerSecond: 0
              }),
              true
            )
          },
          onChunk: (delta, fileDownloaded, total) => {
            if (total !== null) currentFileTotal = total
            const now = Date.now()
            const bps = tracker.record(delta, now)
            const totalDownloaded = completedBytesBeforeCurrent + fileDownloaded
            const combinedTotal = currentFileTotal !== null ? completedBytesBeforeCurrent + currentFileTotal : null
            this.patch(
              kind,
              computeProgressMetrics({
                downloadedBytes: totalDownloaded,
                totalBytes: combinedTotal,
                bytesPerSecond: bps
              }),
              false
            )
          }
        }
      })
      completedBytesBeforeCurrent += dlRes.downloadedBytes
      winningRoute = dlRes.route
      winningProxyUrl = dlRes.proxyUrl
      winningProxySource = dlRes.proxySource
      winningFallback = dlRes.fallbackReason ?? winningFallback
      log(`[downloaded] ${item.label} (${dlRes.downloadedBytes} bytes via ${dlRes.route})\n`)
    }

    // Stage 3: Pre-check global npm write permission & install locally with the winning route's env
    this.patch(
      kind,
      {
        stage: 'installing',
        route: winningRoute,
        proxySource: winningProxySource,
        fallbackReason: winningFallback,
        percent: 100,
        bytesPerSecond: 0,
        etaSeconds: null
      },
      true
    )

    const getSpec = this.deps.buildInstallSpec ?? buildInstallSpec
    const spec = getSpec(kind, action === 'update', true)
    const targetArg = targetVersion ? `${pkg.pkgName}@${targetVersion}` : `${pkg.pkgName}@${pkg.tag}`
    let env = winningRoute === 'proxy' && winningProxyUrl ? buildProxyEnv(spec.env, winningProxyUrl) : buildDirectEnv(spec.env)

    const activePrefix = await (this.deps.resolveNpmGlobalPrefix ?? resolveCurrentNpmPrefix)(env)
    const prefixWritable = activePrefix
      ? await checkNpmGlobalPrefixWritable(activePrefix, pkg.pkgName, this.deps.checkDirWritable)
      : false

    const managedPrefix = this.deps.managedNpmPrefix?.() ?? npmGlobalPrefix() ?? join(realHome, '.agentswitch', 'npm-global')
    const managedCache = this.deps.managedNpmCache?.() ?? npmCacheDir() ?? join(realHome, '.agentswitch', 'npm-cache')

    let installCmd: string
    if (!prefixWritable) {
      const managedBin = join(managedPrefix, 'bin')
      mkdirSync(managedBin, { recursive: true })
      mkdirSync(join(managedPrefix, 'lib', 'node_modules'), { recursive: true })
      mkdirSync(managedCache, { recursive: true })
      env = {
        ...env,
        npm_config_prefix: managedPrefix,
        npm_config_cache: managedCache,
        PATH: [managedBin, env.PATH].filter(Boolean).join(':')
      }
      installCmd = `npm install -g --prefix ${shellQuote(managedPrefix)} ${targetArg}`
      log(
        `[npm-prefix] Global npm prefix (${activePrefix ?? 'unknown'}) is not writable; switching to managed prefix ${managedPrefix}\n`
      )
    } else {
      installCmd = `npm install -g ${targetArg}`
    }

    let npmOutput = ''
    try {
      await this.runShellCommand({ shell: spec.shell, args: ['-fc', installCmd], cwd: spec.cwd, env }, job, (text) => {
        npmOutput = appendLog(npmOutput, text)
        log(text)
      })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      if (isPermissionDeniedOutput(rawMsg) || isPermissionDeniedOutput(npmOutput)) {
        throw new CliPermissionError(
          'Missing write permission for the global npm directory',
          buildPermissionFixCommand(targetArg, managedPrefix),
          npmOutput.trim() || rawMsg
        )
      }
      throw err
    }
  }

  /**
   * Script-based CLI install (`curl -fsSL <url> | bash`):
   * 1. Stream-download the installer script via direct-first -> proxy fallback
   * 2. Execute the local script under the winning route's env, parsing live progress hints;
   *    if direct execution fails due to network errors, automatically retry under detected proxy.
   */
  private async runScriptInstall(
    kind: ProfileKind,
    action: CliInstallAction,
    scriptUrl: string,
    job: ActiveJob,
    log: (s: string) => void
  ): Promise<void> {
    const scriptPath = join(job.tempDir!, 'install.sh')
    log(`[downloading-script] ${scriptUrl}\n`)
    const tracker = new SlidingSpeedTracker(1200)

    const dl = await downloadWithDirectFirst({
      url: scriptUrl,
      destPath: scriptPath,
      signal: job.controller.signal,
      deps: this.deps.network,
      onRouteStart: (route, proxySource, fallbackReason) => {
        tracker.reset()
        this.patch(kind, { stage: 'downloading', route, proxySource, fallbackReason }, true)
      },
      callbacks: {
        onChunk: (delta, downloaded, total) => {
          const bps = tracker.record(delta, Date.now())
          this.patch(kind, computeProgressMetrics({ downloadedBytes: downloaded, totalBytes: total, bytesPerSecond: bps }), false)
        }
      }
    })
    log(`[script-ready] ${dl.downloadedBytes} bytes via ${dl.route}\n`)

    const getSpec = this.deps.buildInstallSpec ?? buildInstallSpec
    const spec = getSpec(kind, action === 'update', true)
    const silentTimeoutMs = this.deps.subprocessSilentTimeoutMs ?? CLI_SUBPROCESS_SILENT_TIMEOUT_MS
    const totalTimeoutMs = this.deps.subprocessTotalTimeoutMs ?? CLI_SUBPROCESS_TOTAL_TIMEOUT_MS

    const runWithRoute = async (route: CliNetworkRoute, proxyUrl: string | null) => {
      const env = route === 'proxy' && proxyUrl ? buildProxyEnv(spec.env, proxyUrl) : buildDirectEnv(spec.env)
      this.patch(kind, { stage: 'downloading', route, percent: null, bytesPerSecond: 0, etaSeconds: null }, true)
      let output = ''
      await this.runShellCommand(
        { shell: '/bin/bash', args: [scriptPath], cwd: spec.cwd, env },
        job,
        (chunk) => {
          output += chunk
          log(chunk)
          const hints = parseOutputHints(chunk)
          if (hints.percent !== undefined || hints.version) {
            this.patch(kind, {
              ...(hints.percent !== undefined ? { percent: hints.percent } : {}),
              ...(hints.version ? { targetVersion: hints.version } : {})
            })
          }
        },
        { silentTimeoutMs, totalTimeoutMs }
      )
      return output
    }

    if (dl.route === 'proxy' && dl.proxyUrl) {
      await runWithRoute('proxy', dl.proxyUrl)
      return
    }

    try {
      await runWithRoute('direct', null)
    } catch (directErr) {
      if (job.controller.signal.aborted || directErr instanceof CliUpdateTimeoutError) throw directErr
      const directFailure = classifyNetworkError(directErr)
      const proxy = await detectUserProxy(scriptUrl, this.deps.network)
      if (!proxy) {
        throw new CliRouteError({
          code: 'no_proxy_available',
          message: `${directFailure.message}; no system or app proxy detected`,
          directError: directFailure,
          noProxyDetected: true
        })
      }
      this.patch(kind, { stage: 'downloading', route: 'proxy', proxySource: proxy.source, fallbackReason: directFailure.message }, true)
      try {
        await runWithRoute('proxy', proxy.url)
      } catch (proxyErr) {
        if (proxyErr instanceof CliUpdateTimeoutError) throw proxyErr
        const proxyFailure = classifyNetworkError(proxyErr)
        throw new CliRouteError({
          code: 'dual_route_failed',
          message: `Direct: ${directFailure.message}; Proxy: ${proxyFailure.message}`,
          directError: directFailure,
          proxyError: proxyFailure,
          proxySource: proxy.source
        })
      }
    }
  }

  /**
   * Native CLI updater (`claude update`, `agy update`, `kiro-cli update`, or custom command):
   * Strict direct-first env -> on network failure/timeout auto-detect proxy & retry -> structured dual-route error.
   * Uses generous silent & total timeouts because black-box CLIs do not stream byte progress to stdout.
   */
  private async runDirectThenProxyCommand(
    kind: ProfileKind,
    action: CliInstallAction,
    cmd: string,
    job: ActiveJob,
    log: (s: string) => void
  ): Promise<void> {
    const getSpec = this.deps.buildInstallSpec ?? buildInstallSpec
    const spec = getSpec(kind, action === 'update', true)
    const silentTimeoutMs = this.deps.subprocessSilentTimeoutMs ?? CLI_SUBPROCESS_SILENT_TIMEOUT_MS
    const totalTimeoutMs = this.deps.subprocessTotalTimeoutMs ?? CLI_SUBPROCESS_TOTAL_TIMEOUT_MS
    const probeUrl =
      kind === 'claude'
        ? 'https://claude.ai'
        : kind === 'gemini'
          ? 'https://antigravity.google'
          : kind === 'kiro'
            ? 'https://cli.kiro.dev'
            : 'https://registry.npmjs.org'

    const execOnce = async (route: CliNetworkRoute, proxyUrl: string | null): Promise<void> => {
      const env = route === 'proxy' && proxyUrl ? buildProxyEnv(spec.env, proxyUrl) : buildDirectEnv(spec.env)
      log(`[exec:${route}] ${cmd}\n`)
      await this.runShellCommand(
        { shell: spec.shell, args: spec.args, cwd: spec.cwd, env },
        job,
        (chunk) => {
          log(chunk)
          const hints = parseOutputHints(chunk)
          const nextStage = /install|extract|unpack|link/i.test(chunk) ? 'installing' : 'downloading'
          this.patch(kind, {
            stage: nextStage,
            ...(hints.percent !== undefined ? { percent: hints.percent } : {}),
            ...(hints.version ? { targetVersion: hints.version } : {})
          })
        },
        { silentTimeoutMs, totalTimeoutMs }
      )
    }

    this.patch(kind, { stage: 'downloading', route: 'direct', proxySource: null, fallbackReason: null }, true)
    try {
      await execOnce('direct', null)
    } catch (directErr) {
      if (job.controller.signal.aborted || directErr instanceof CliUpdateTimeoutError) throw directErr
      const rawMsg = directErr instanceof Error ? directErr.message : String(directErr)
      const directFailure: NetworkFailure = classifyNetworkError(directErr)
      if (!looksLikeNetworkFailure(rawMsg) && directFailure.code === 'unknown') {
        throw directErr
      }

      const proxy = await detectUserProxy(probeUrl, this.deps.network)
      if (!proxy) {
        throw new CliRouteError({
          code: 'no_proxy_available',
          message: `${directFailure.message}; no system or app proxy detected`,
          directError: directFailure,
          noProxyDetected: true
        })
      }

      this.patch(
        kind,
        { stage: 'downloading', route: 'proxy', proxySource: proxy.source, fallbackReason: directFailure.message },
        true
      )
      try {
        await execOnce('proxy', proxy.url)
      } catch (proxyErr) {
        if (proxyErr instanceof CliUpdateTimeoutError) throw proxyErr
        const proxyFailure = classifyNetworkError(proxyErr)
        throw new CliRouteError({
          code: 'dual_route_failed',
          message: `Direct: ${directFailure.message}; Proxy: ${proxyFailure.message}`,
          directError: directFailure,
          proxyError: proxyFailure,
          proxySource: proxy.source
        })
      }
    }
  }

  private runShellCommand(
    spec: { shell: string; args: string[]; cwd: string; env: Record<string, string> },
    job: ActiveJob,
    onChunk: (text: string) => void,
    timeouts?: { silentTimeoutMs?: number; totalTimeoutMs?: number }
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (job.controller.signal.aborted) return reject(new Error('ERR_ABORTED'))
      const spawnFn = this.deps.spawnCommand ?? spawn
      const child: ChildProcess = spawnFn(spec.shell, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      let settled = false
      let outputTail = ''
      let sawProgress = false
      let silentTimer: NodeJS.Timeout | null = null
      let totalTimer: NodeJS.Timeout | null = null

      const cleanup = () => {
        if (silentTimer) clearTimeout(silentTimer)
        if (totalTimer) clearTimeout(totalTimer)
        silentTimer = null
        totalTimer = null
        job.killChild = null
        job.controller.signal.removeEventListener('abort', onAbort)
      }

      const kill = () => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
      job.killChild = kill

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        kill()
        reject(err)
      }

      const handleTimeout = () => {
        if (sawProgress) {
          fail(
            new CliUpdateTimeoutError(
              'SUBPROCESS_UPDATE_TIMEOUT: Update download timed out; please retry or check your network speed',
              true,
              outputTail
            )
          )
        } else {
          fail(new Error('CONNECT_TIMEOUT: installer produced no output'))
        }
      }

      const armSilent = () => {
        if (!timeouts?.silentTimeoutMs) return
        if (silentTimer) clearTimeout(silentTimer)
        silentTimer = setTimeout(handleTimeout, timeouts.silentTimeoutMs)
      }
      armSilent()

      if (timeouts?.totalTimeoutMs) {
        totalTimer = setTimeout(handleTimeout, timeouts.totalTimeoutMs)
      }

      const onAbort = () => fail(new Error('ERR_ABORTED'))
      job.controller.signal.addEventListener('abort', onAbort, { once: true })

      const handleData = (buf: Buffer) => {
        if (settled) return
        armSilent()
        const text = buf.toString('utf8')
        outputTail = appendLog(outputTail, text)
        if (!sawProgress && hasSubprocessProgressOutput(outputTail)) {
          sawProgress = true
        }
        onChunk(text)
      }

      child.stdout?.on('data', handleData)
      child.stderr?.on('data', handleData)
      child.on('error', (err) => fail(err))
      child.on('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        if (code === 0) return resolve()
        const tailLines = outputTail.trim().split('\n').slice(-4).join('\n')
        reject(new Error(tailLines || `Command exited with code ${code ?? 'unknown'}`))
      })
    })
  }
}
