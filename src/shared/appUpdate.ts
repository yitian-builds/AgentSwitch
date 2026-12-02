import yaml from 'js-yaml'

export const GITHUB_RELEASE_OWNER = 'xiaozhenyangCode'
export const GITHUB_RELEASE_REPO = 'AgentSwitch'
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_RELEASE_OWNER}/${GITHUB_RELEASE_REPO}/releases/latest`
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_RELEASE_OWNER}/${GITHUB_RELEASE_REPO}/releases/latest`

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'extracting'
  | 'ready'
  | 'error'

export type AppInstallRestriction =
  | 'dev-mode'
  | 'read-only-volume'
  | 'app-translocation'
  | 'unsupported-platform'

export type AppUpdateErrorCode =
  | 'network'
  | 'no-asset'
  | 'checksum'
  | 'extract'
  | 'install'
  | 'unknown'

export interface AppUpdateProgress {
  percent: number
  transferredBytes: number
  totalBytes: number
  bytesPerSecond: number
}

export interface AppReleaseAsset {
  name: string
  downloadUrl: string
  size: number
  kind: 'zip' | 'dmg'
}

export interface AppReleaseInfo {
  version: string
  tagName: string
  name: string
  releaseNotes: string
  publishedAt: string | null
  htmlUrl: string
  asset: AppReleaseAsset
  checksumUrl: string | null
  checksumKind: 'latest-mac-yml' | 'sha256' | null
}

export interface AppUpdateState {
  status: AppUpdateStatus
  currentVersion: string
  checkedAt: number | null
  release: AppReleaseInfo | null
  progress: AppUpdateProgress | null
  downloadedFilePath: string | null
  stagedAppPath: string | null
  installRestriction: AppInstallRestriction | null
  error: string | null
  errorCode: AppUpdateErrorCode | null
}

export interface GitHubReleaseAssetInput {
  name: string
  browser_download_url: string
  size?: number
}

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

export interface ExpectedChecksum {
  algorithm: 'sha256' | 'sha512'
  digest: string
  encoding: 'hex' | 'base64'
}

export interface AppBundleLocation {
  appBundlePath: string | null
  restriction: AppInstallRestriction | null
}

export function createInitialAppUpdateState(
  currentVersion: string,
  installRestriction: AppInstallRestriction | null = null
): AppUpdateState {
  return {
    status: 'idle',
    currentVersion: normalizeVersionTag(currentVersion),
    checkedAt: null,
    release: null,
    progress: null,
    downloadedFilePath: null,
    stagedAppPath: null,
    installRestriction,
    error: null,
    errorCode: null
  }
}

export function normalizeVersionTag(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = normalizeVersionTag(raw)
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null
  }
}

/**
 * Compares two SemVer strings (stripping leading `v`).
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 * Follows SemVer 2.0.0: a stable version has higher precedence than a prerelease of the same core version.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease === pb.prerelease) return 0
  if (pa.prerelease === null) return 1
  if (pb.prerelease === null) return -1

  const partsA = pa.prerelease.split('.')
  const partsB = pb.prerelease.split('.')
  const len = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < len; i++) {
    const idA = partsA[i]
    const idB = partsB[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) {
      const diff = Number(idA) - Number(idB)
      if (diff !== 0) return diff
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else if (idA !== idB) {
      return idA < idB ? -1 : 1
    }
  }
  return 0
}

/**
 * Returns true only when candidateTag is a valid stable (non-draft, non-prerelease) SemVer
 * strictly greater than currentVersion.
 */
export function isNewerStableVersion(
  candidateTag: string,
  currentVersion: string,
  flags?: { draft?: boolean; prerelease?: boolean }
): boolean {
  if (flags?.draft || flags?.prerelease) return false
  const parsed = parseSemver(candidateTag)
  if (!parsed || parsed.prerelease !== null) return false
  if (!parseSemver(currentVersion)) return false
  return compareSemver(candidateTag, currentVersion) > 0
}

const ARM64_RE = /(?:^|[-_.])(arm64|aarch64)(?:$|[-_.])/i
const X64_RE = /(?:^|[-_.])(x64|x86_64|amd64|intel)(?:$|[-_.])/i
const UNIVERSAL_RE = /(?:^|[-_.])universal(?:$|[-_.])/i
const NON_MAC_RE = /(?:^|[-_.])(win|win32|win64|windows|linux|ubuntu|debian|fedora|appimage|nsis|setup)(?:$|[-_.])/i
const MAC_HINT_RE = /(?:^|[-_.])(mac|macos|darwin|osx)(?:$|[-_.])/i

function isMacArchive(name: string): 'zip' | 'dmg' | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.blockmap') || lower.endsWith('.sig') || lower.endsWith('.asc')) return null
  if (NON_MAC_RE.test(lower)) return null
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.dmg')) return 'dmg'
  return null
}

function scoreAssetForArch(name: string, kind: 'zip' | 'dmg', arch: string): number {
  const lower = name.toLowerCase()
  const isArm = ARM64_RE.test(lower)
  const isX64 = X64_RE.test(lower)
  const isUniversal = UNIVERSAL_RE.test(lower)

  // Strictly reject wrong architecture
  if (arch === 'arm64' && isX64 && !isUniversal) return -1
  if (arch === 'x64' && isArm && !isUniversal) return -1
  if (arch !== 'arm64' && arch !== 'x64') return -1

  // Base priority: .zip strongly preferred over .dmg
  let score = kind === 'zip' ? 100 : 50

  if (arch === 'arm64') {
    if (isArm) score += 30
    else if (isUniversal) score += 20
    else return -1 // arm64 requires explicit arm64 or universal tag
  } else {
    // x64: explicit x64 > universal > electron-builder default mac zip/dmg without arch suffix
    if (isX64) score += 30
    else if (isUniversal) score += 20
    else if (MAC_HINT_RE.test(lower) || kind === 'dmg') score += 10
    else return -1
  }

  if (MAC_HINT_RE.test(lower)) score += 5
  return score
}

/**
 * Selects the best macOS release asset for the current CPU architecture (`arm64` / `x64`),
 * preferring `.zip` over `.dmg`, and locates any matching checksum metadata file.
 */
export function selectMacReleaseAsset(
  assets: readonly GitHubReleaseAssetInput[],
  arch: string
): {
  asset: AppReleaseAsset | null
  checksumUrl: string | null
  checksumKind: 'latest-mac-yml' | 'sha256' | null
} {
  let best: { asset: AppReleaseAsset; score: number } | null = null

  for (const item of assets) {
    if (!item?.name || !item.browser_download_url) continue
    const kind = isMacArchive(item.name)
    if (!kind) continue
    const score = scoreAssetForArch(item.name, kind, arch)
    if (score < 0) continue
    if (!best || score > best.score) {
      best = {
        score,
        asset: {
          name: item.name,
          downloadUrl: item.browser_download_url,
          size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
          kind
        }
      }
    }
  }

  if (!best) return { asset: null, checksumUrl: null, checksumKind: null }

  const selectedNameLower = best.asset.name.toLowerCase()
  const exactSha256 = assets.find((a) => {
    const n = a.name.toLowerCase()
    return n === `${selectedNameLower}.sha256` || n === `${selectedNameLower}.sha256sum`
  })
  if (exactSha256?.browser_download_url) {
    return { asset: best.asset, checksumUrl: exactSha256.browser_download_url, checksumKind: 'sha256' }
  }

  const genericSha256 = assets.find((a) => {
    const n = a.name.toLowerCase()
    return n === 'sha256sums' || n === 'sha256sums.txt' || n.endsWith('.sha256') || n.endsWith('.sha256sum')
  })
  if (genericSha256?.browser_download_url) {
    return { asset: best.asset, checksumUrl: genericSha256.browser_download_url, checksumKind: 'sha256' }
  }

  const latestMacYml = assets.find((a) => {
    const n = a.name.toLowerCase()
    return n === 'latest-mac.yml' || n === `latest-mac-${arch}.yml`
  })
  if (latestMacYml?.browser_download_url) {
    return { asset: best.asset, checksumUrl: latestMacYml.browser_download_url, checksumKind: 'latest-mac-yml' }
  }

  return { asset: best.asset, checksumUrl: null, checksumKind: null }
}

/**
 * Extracts the expected digest for `assetName` from a `.sha256` file or electron-builder `latest-mac.yml`.
 */
export function parseExpectedChecksum(
  content: string,
  assetName: string,
  kind: 'latest-mac-yml' | 'sha256'
): ExpectedChecksum | null {
  const target = assetName.trim()
  const targetLower = target.toLowerCase()

  if (kind === 'sha256') {
    const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    let fallbackHash: string | null = null
    for (const line of lines) {
      const m = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/i.exec(line)
      if (!m) continue
      const hex = m[1].toLowerCase()
      const filePart = m[2]?.trim()
      if (!filePart) {
        if (!fallbackHash) fallbackHash = hex
        continue
      }
      const base = filePart.split('/').pop()?.toLowerCase()
      if (filePart.toLowerCase() === targetLower || base === targetLower) {
        return { algorithm: 'sha256', digest: hex, encoding: 'hex' }
      }
    }
    if (fallbackHash && lines.length === 1) {
      return { algorithm: 'sha256', digest: fallbackHash, encoding: 'hex' }
    }
    return null
  }

  try {
    const parsed = yaml.load(content) as {
      path?: string
      sha256?: string
      sha512?: string
      files?: Array<{ url?: string; path?: string; sha256?: string; sha512?: string }>
    } | null
    if (!parsed || typeof parsed !== 'object') return null

    const candidates: Array<{ name?: string; sha256?: string; sha512?: string }> = []
    if (Array.isArray(parsed.files)) {
      for (const f of parsed.files) {
        if (f && typeof f === 'object') {
          candidates.push({ name: f.url ?? f.path, sha256: f.sha256, sha512: f.sha512 })
        }
      }
    }
    if (parsed.path) {
      candidates.push({ name: parsed.path, sha256: parsed.sha256, sha512: parsed.sha512 })
    }

    for (const item of candidates) {
      if (!item.name) continue
      const base = item.name.split('/').pop()?.toLowerCase()
      if (item.name.toLowerCase() !== targetLower && base !== targetLower) continue
      if (typeof item.sha256 === 'string' && item.sha256.trim()) {
        const val = item.sha256.trim()
        return {
          algorithm: 'sha256',
          digest: val,
          encoding: /^[0-9a-f]{64}$/i.test(val) ? 'hex' : 'base64'
        }
      }
      if (typeof item.sha512 === 'string' && item.sha512.trim()) {
        const val = item.sha512.trim()
        return {
          algorithm: 'sha512',
          digest: val,
          encoding: /^[0-9a-f]{128}$/i.test(val) ? 'hex' : 'base64'
        }
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Locates the enclosing `.app` bundle from `app.getPath('exe')` and checks whether in-place replacement is safe.
 */
export function inspectAppBundleLocation(opts: {
  platform: string
  isPackaged: boolean
  exePath: string
}): AppBundleLocation {
  if (opts.platform !== 'darwin') {
    return { appBundlePath: null, restriction: 'unsupported-platform' }
  }
  if (!opts.isPackaged) {
    return { appBundlePath: null, restriction: 'dev-mode' }
  }

  const normalized = opts.exePath.replace(/\\/g, '/')
  const match = /^(.+?\.app)(?:\/Contents\/MacOS\/[^/]+)?$/i.exec(normalized)
  const appBundlePath = match ? match[1] : null

  if (normalized.includes('/AppTranslocation/')) {
    return { appBundlePath, restriction: 'app-translocation' }
  }
  if (appBundlePath && /^\/Volumes\//i.test(appBundlePath)) {
    return { appBundlePath, restriction: 'read-only-volume' }
  }
  if (!appBundlePath) {
    return { appBundlePath: null, restriction: 'dev-mode' }
  }
  return { appBundlePath, restriction: null }
}

/**
 * Guard: prevents duplicate concurrent downloads when already downloading, extracting, or ready.
 */
export function canStartDownload(state: AppUpdateState): boolean {
  if (state.status === 'downloading' || state.status === 'extracting' || state.status === 'ready') {
    return false
  }
  return state.release !== null
}

/**
 * Guard for the sidebar-to-About auto-download flow: triggers download only when an update is available
 * (or previously errored with release metadata) and not already in flight or ready.
 */
export function shouldAutoTriggerDownload(state: AppUpdateState, autoDownloadRequested: boolean): boolean {
  if (!autoDownloadRequested) return false
  return (state.status === 'available' || state.status === 'error') && state.release !== null
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx++
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : 1
  return `${value.toFixed(decimals)} ${units[idx]}`
}

export function formatTransferSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 B/s'
  return `${formatBytes(bytesPerSecond)}/s`
}
