import type { ProfileKind } from './types'

export type CliInstallAction = 'install' | 'update'

export type CliInstallStage =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'verifying'
  | 'success'
  | 'error'
  | 'cancelled'

export type CliNetworkRoute = 'direct' | 'proxy'

export type CliProxySource = 'app' | 'system' | 'env' | 'npmrc'

export type CliInstallErrorCode =
  | 'no_proxy_available'
  | 'dual_route_failed'
  | 'direct_failed'
  | 'permission_denied'
  | 'update_timeout'
  | 'install_failed'
  | 'missing_tool'
  | 'unknown'

export interface CliInstallProgressState {
  kind: ProfileKind
  action: CliInstallAction
  stage: CliInstallStage
  route: CliNetworkRoute | null
  proxySource: CliProxySource | null
  fallbackReason: string | null
  targetVersion: string | null
  installedVersion: string | null
  /** 0–100 when totalBytes is known and > 0; null for indeterminate progress. */
  percent: number | null
  downloadedBytes: number
  totalBytes: number | null
  /** Smoothed download speed in bytes/sec (sliding window). */
  bytesPerSecond: number
  /** Estimated remaining time in seconds, or null when unavailable. */
  etaSeconds: number | null
  errorCode: CliInstallErrorCode | null
  errorMessage: string | null
  /** Copyable terminal fix command shown for recoverable errors such as EACCES. */
  fixCommand: string | null
  directError: string | null
  proxyError: string | null
  noProxyDetected: boolean
  detailLog: string | null
  updatedAt: number
}

export function createIdleCliInstallState(
  kind: ProfileKind,
  action: CliInstallAction = 'install',
  now = Date.now()
): CliInstallProgressState {
  return {
    kind,
    action,
    stage: 'idle',
    route: null,
    proxySource: null,
    fallbackReason: null,
    targetVersion: null,
    installedVersion: null,
    percent: null,
    downloadedBytes: 0,
    totalBytes: null,
    bytesPerSecond: 0,
    etaSeconds: null,
    errorCode: null,
    errorMessage: null,
    fixCommand: null,
    directError: null,
    proxyError: null,
    noProxyDetected: false,
    detailLog: null,
    updatedAt: now
  }
}

export function isCliInstallActiveStage(stage: CliInstallStage): boolean {
  return stage === 'checking' || stage === 'downloading' || stage === 'installing' || stage === 'verifying'
}

export interface ProgressMetrics {
  percent: number | null
  downloadedBytes: number
  totalBytes: number | null
  bytesPerSecond: number
  etaSeconds: number | null
}

/** Pure progress & ETA calculation with strict 0–100 clamping and unknown-total support. */
export function computeProgressMetrics(input: {
  downloadedBytes: number
  totalBytes: number | null
  bytesPerSecond: number
}): ProgressMetrics {
  const downloadedBytes = Number.isFinite(input.downloadedBytes) && input.downloadedBytes > 0 ? Math.floor(input.downloadedBytes) : 0
  const totalBytes =
    input.totalBytes !== null && Number.isFinite(input.totalBytes) && input.totalBytes > 0
      ? Math.floor(input.totalBytes)
      : null
  const bytesPerSecond = Number.isFinite(input.bytesPerSecond) && input.bytesPerSecond > 0 ? input.bytesPerSecond : 0

  if (totalBytes === null) {
    return { percent: null, downloadedBytes, totalBytes: null, bytesPerSecond, etaSeconds: null }
  }

  const rawPct = (downloadedBytes / totalBytes) * 100
  const percent = Math.max(0, Math.min(100, Math.round(rawPct)))
  const remainingBytes = Math.max(0, totalBytes - downloadedBytes)
  const etaSeconds =
    remainingBytes === 0
      ? 0
      : bytesPerSecond > 0
        ? Math.max(1, Math.ceil(remainingBytes / bytesPerSecond))
        : null

  return { percent, downloadedBytes, totalBytes, bytesPerSecond, etaSeconds }
}

interface SpeedSample {
  at: number
  bytes: number
}

/**
 * Sliding-window average transfer speed tracker (default 1.2s window)
 * to keep UI speed readouts smooth without erratic spikes.
 */
export class SlidingSpeedTracker {
  private readonly windowMs: number
  private samples: SpeedSample[] = []
  private totalBytes = 0

  constructor(windowMs = 1200) {
    this.windowMs = Math.max(200, windowMs)
  }

  record(deltaBytes: number, now: number): number {
    if (Number.isFinite(deltaBytes) && deltaBytes > 0) {
      this.totalBytes += deltaBytes
      this.samples.push({ at: now, bytes: deltaBytes })
    }
    this.prune(now)
    return this.getSpeed(now)
  }

  getSpeed(now: number): number {
    this.prune(now)
    if (this.samples.length === 0) return 0
    const sum = this.samples.reduce((acc, s) => acc + s.bytes, 0)
    if (sum <= 0) return 0
    const oldest = this.samples[0].at
    const spanMs = Math.max(250, now - oldest)
    return (sum * 1000) / spanMs
  }

  getTotalBytes(): number {
    return this.totalBytes
  }

  reset(): void {
    this.samples = []
    this.totalBytes = 0
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs
    while (this.samples.length > 0 && this.samples[0].at < cutoff) {
      this.samples.shift()
    }
  }
}

/** Formats byte counts into compact human-readable strings (e.g. `14.2 MB`, `512 KB`). */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(2)} GB`
}

/** Formats transfer rate in bytes/sec as `KB/s` or `MB/s`. */
export function formatTransferSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KB/s'
  const kb = bytesPerSecond / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB/s`
  const mb = kb / 1024
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB/s`
}
