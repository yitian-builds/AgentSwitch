import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { refreshRuntimePaths } from './shellEnv'

const PROGRESS_THROTTLE_MS = 120
const MAX_DETAIL_LOG_CHARS = 8_000
const DIRECT_CMD_IDLE_TIMEOUT_MS = 12_000

export interface CliInstallerDeps {
  broadcastProgress: (state: CliInstallProgressState) => void
  broadcastState: () => void
  onCliUpdated: (kind: ProfileKind, meta: { source: CliInstallAction }) => Promise<CliUpdatedEvent>
  network?: CliInstallerNetworkDeps
  tempRoot?: string
}

interface ActiveJob {
  controller: AbortController
  killChild: (() => void) | null
  tempDir: string | null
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
    const st = this.states.get(kind)
    return !!st && isCliInstallActiveStage(st.stage)
  }

  getAllStates(): Partial<Record<ProfileKind, CliInstallProgressState>> {
    const out: Partial<Record<ProfileKind, CliInstallProgressState>> = {}
    for (const [k, v] of this.states.entries()) out[k] = v
    return out
  }

  getState(kind: ProfileKind): CliInstallProgressState {
    return this.states.get(kind) ?? createIdleCliInstallState(kind)
  }

  cancel(kind: ProfileKind): void {
    const job = this.jobs.get(kind)
    if (!job) return
    job.controller.abort()
    try { job.killChild?.() } catch { /* ignore */ }
    this.cleanupTempDir(job.tempDir)
    this.jobs.delete(kind)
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

  start(kind: ProfileKind, update = false): Promise<CliInstallProgressState> {
    const action: CliInstallAction = update ? 'update' : 'install'
    if (this.jobs.has(kind)) {
      this.cancel(kind)
    }

    const controller = new AbortController()
    const tempDir = join(this.deps.tempRoot ?? tmpdir(), `agentswitch-cli-${kind}-${Date.now()}`)
    mkdirSync(tempDir, { recursive: true })
    const job: ActiveJob = { controller, killChild: null, tempDir }
    this.jobs.set(kind, job)

    const initial: CliInstallProgressState = {
      ...createIdleCliInstallState(kind, action),
      stage: 'checking',
      route: 'direct',
      updatedAt: Date.now()
    }
    this.publish(initial, true)
    this.deps.broadcastState()

    return this.execute(kind, action, job).finally(() => {
      if (this.jobs.get(kind) === job) {
        this.jobs.delete(kind)
      }
      this.cleanupTempDir(job.tempDir)
      this.deps.broadcastState()
    })
  }

  private cleanupTempDir(dir: string | null): void {
    if (!dir) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  private publish(next: CliInstallProgressState, immediate = false): void {
    this.states.set(next.kind, next)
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
        if (latest) {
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

    try {
      const missing = missingInstallTool(kind, action === 'update')
      if (missing) {
        const errState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          errorCode: 'missing_tool',
          errorMessage: `Missing required tool: ${missing}`,
          detailLog: `Required tool "${missing}" was not found on PATH for command: ${installCommand(kind, action === 'update')}`,
          updatedAt: Date.now()
        }
        this.publish(errState, true)
        return errState
      }

      const cmd = installCommand(kind, action === 'update')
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
      refreshRuntimePaths()
      const updated = await this.deps.onCliUpdated(kind, { source: action })
      const verifiedPath = updated.binaryPath ?? kindBinaryPath(kind)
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

      if (err instanceof CliRouteError) {
        const errorState: CliInstallProgressState = {
          ...this.getState(kind),
          stage: 'error',
          bytesPerSecond: 0,
          etaSeconds: null,
          errorCode: err.code === 'no_proxy_available' ? 'no_proxy_available' : 'dual_route_failed',
          errorMessage: err.message,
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
      const errorState: CliInstallProgressState = {
        ...this.getState(kind),
        stage: 'error',
        bytesPerSecond: 0,
        etaSeconds: null,
        errorCode: 'install_failed',
        errorMessage: failure.message,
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
   * 3. Run local `npm install -g` using the winning route's isolated env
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

    // Stage 3: Install locally with the winning route's env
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

    const spec = buildInstallSpec(kind, action === 'update', true)
    const targetArg = targetVersion ? `${pkg.pkgName}@${targetVersion}` : `${pkg.pkgName}@${pkg.tag}`
    const installCmd = `npm install -g ${targetArg}`
    const env = winningRoute === 'proxy' && winningProxyUrl ? buildProxyEnv(spec.env, winningProxyUrl) : buildDirectEnv(spec.env)
    await this.runShellCommand({ shell: spec.shell, args: ['-fc', installCmd], cwd: spec.cwd, env }, job, (text) => log(text))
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

    const spec = buildInstallSpec(kind, action === 'update', true)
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
        route === 'direct' ? DIRECT_CMD_IDLE_TIMEOUT_MS : undefined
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
      if (job.controller.signal.aborted) throw directErr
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
   */
  private async runDirectThenProxyCommand(
    kind: ProfileKind,
    action: CliInstallAction,
    cmd: string,
    job: ActiveJob,
    log: (s: string) => void
  ): Promise<void> {
    const spec = buildInstallSpec(kind, action === 'update', true)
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
        route === 'direct' ? DIRECT_CMD_IDLE_TIMEOUT_MS : undefined
      )
    }

    this.patch(kind, { stage: 'downloading', route: 'direct', proxySource: null, fallbackReason: null }, true)
    try {
      await execOnce('direct', null)
    } catch (directErr) {
      if (job.controller.signal.aborted) throw directErr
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
    idleTimeoutMs?: number
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (job.controller.signal.aborted) return reject(new Error('ERR_ABORTED'))
      const child: ChildProcess = spawn(spec.shell, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      let settled = false
      let outputTail = ''
      let idleTimer: NodeJS.Timeout | null = null

      const cleanup = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = null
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

      const armIdle = () => {
        if (!idleTimeoutMs) return
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => fail(new Error('CONNECT_TIMEOUT: installer produced no output')), idleTimeoutMs)
      }
      armIdle()

      const onAbort = () => fail(new Error('ERR_ABORTED'))
      job.controller.signal.addEventListener('abort', onAbort, { once: true })

      const handleData = (buf: Buffer) => {
        if (settled) return
        armIdle()
        const text = buf.toString('utf8')
        outputTail = appendLog(outputTail, text)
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
