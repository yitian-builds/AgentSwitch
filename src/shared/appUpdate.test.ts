import { describe, expect, it } from 'vitest'
import {
  canStartDownload,
  compareSemver,
  createInitialAppUpdateState,
  formatBytes,
  formatTransferSpeed,
  inspectAppBundleLocation,
  isNewerStableVersion,
  parseExpectedChecksum,
  selectMacReleaseAsset,
  shouldAutoTriggerDownload,
  type AppReleaseInfo,
  type GitHubReleaseAssetInput
} from './appUpdate'

const dl = (name: string) => `https://releases.local/${name}`

describe('SemVer comparison and stable release filtering', () => {
  it('compares standard, prefixed, and multi-digit versions accurately', () => {
    expect(compareSemver('v0.1.12', '0.1.11')).toBeGreaterThan(0)
    expect(compareSemver('0.2.0', '0.1.19')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(compareSemver('v0.1.11', '0.1.11')).toBe(0)
    expect(compareSemver('0.1.10', '0.1.11')).toBeLessThan(0)
    expect(compareSemver('0.1.12', '0.1.12-beta.1')).toBeGreaterThan(0)
  })

  it('filters out draft and prerelease versions', () => {
    expect(isNewerStableVersion('v0.1.12', '0.1.11')).toBe(true)
    expect(isNewerStableVersion('v0.1.12', '0.1.11', { draft: true })).toBe(false)
    expect(isNewerStableVersion('v0.1.12', '0.1.11', { prerelease: true })).toBe(false)
    expect(isNewerStableVersion('v0.1.12-rc.1', '0.1.11')).toBe(false)
    expect(isNewerStableVersion('v0.1.11', '0.1.11')).toBe(false)
    expect(isNewerStableVersion('v0.1.10', '0.1.11')).toBe(false)
  })
})

describe('selectMacReleaseAsset', () => {
  const sampleAssets: GitHubReleaseAssetInput[] = [
    { name: 'AgentSwitch-0.1.12-arm64-mac.zip', browser_download_url: dl('AgentSwitch-0.1.12-arm64-mac.zip'), size: 80_000_000 },
    { name: 'AgentSwitch-0.1.12-arm64-mac.zip.blockmap', browser_download_url: dl('AgentSwitch-0.1.12-arm64-mac.zip.blockmap'), size: 100_000 },
    { name: 'AgentSwitch-arm64.dmg', browser_download_url: dl('AgentSwitch-arm64.dmg'), size: 85_000_000 },
    { name: 'AgentSwitch-0.1.12-x64-mac.zip', browser_download_url: dl('AgentSwitch-0.1.12-x64-mac.zip'), size: 82_000_000 },
    { name: 'AgentSwitch-x64.dmg', browser_download_url: dl('AgentSwitch-x64.dmg'), size: 87_000_000 },
    { name: 'AgentSwitch-0.1.12-win-x64.zip', browser_download_url: dl('AgentSwitch-0.1.12-win-x64.zip'), size: 90_000_000 },
    { name: 'latest-mac.yml', browser_download_url: dl('latest-mac.yml'), size: 500 }
  ]

  it('prefers .zip over .dmg for matching arm64 architecture and locates latest-mac.yml', () => {
    const res = selectMacReleaseAsset(sampleAssets, 'arm64')
    expect(res.asset?.name).toBe('AgentSwitch-0.1.12-arm64-mac.zip')
    expect(res.asset?.kind).toBe('zip')
    expect(res.checksumKind).toBe('latest-mac-yml')
    expect(res.checksumUrl).toBe(dl('latest-mac.yml'))
  })

  it('matches x64 .zip and excludes arm64 / Windows artifacts', () => {
    const res = selectMacReleaseAsset(sampleAssets, 'x64')
    expect(res.asset?.name).toBe('AgentSwitch-0.1.12-x64-mac.zip')
    expect(res.asset?.kind).toBe('zip')
  })

  it('falls back to .dmg when no matching .zip is published and prefers exact .sha256 file', () => {
    const dmgOnly: GitHubReleaseAssetInput[] = [
      { name: 'AgentSwitch-arm64.dmg', browser_download_url: dl('AgentSwitch-arm64.dmg'), size: 85_000_000 },
      { name: 'AgentSwitch-arm64.dmg.sha256', browser_download_url: dl('AgentSwitch-arm64.dmg.sha256'), size: 96 },
      { name: 'AgentSwitch-x64.dmg', browser_download_url: dl('AgentSwitch-x64.dmg'), size: 87_000_000 }
    ]
    const res = selectMacReleaseAsset(dmgOnly, 'arm64')
    expect(res.asset?.name).toBe('AgentSwitch-arm64.dmg')
    expect(res.asset?.kind).toBe('dmg')
    expect(res.checksumKind).toBe('sha256')
    expect(res.checksumUrl).toBe(dl('AgentSwitch-arm64.dmg.sha256'))
  })

  it('returns null when only incompatible architecture or non-installer files exist', () => {
    const incompatible: GitHubReleaseAssetInput[] = [
      { name: 'AgentSwitch-x64.dmg', browser_download_url: dl('AgentSwitch-x64.dmg'), size: 87_000_000 },
      { name: 'AgentSwitch-0.1.12-arm64-mac.zip.blockmap', browser_download_url: dl('AgentSwitch-0.1.12-arm64-mac.zip.blockmap'), size: 120 }
    ]
    expect(selectMacReleaseAsset(incompatible, 'arm64').asset).toBeNull()
  })
})

describe('parseExpectedChecksum', () => {
  it('parses sha256sum lines matching the selected asset name', () => {
    const hash = 'a'.repeat(64)
    const other = 'b'.repeat(64)
    const text = `${other}  AgentSwitch-x64.dmg\n${hash}  AgentSwitch-arm64.dmg\n`
    expect(parseExpectedChecksum(text, 'AgentSwitch-arm64.dmg', 'sha256')).toEqual({
      algorithm: 'sha256',
      digest: hash,
      encoding: 'hex'
    })
  })

  it('parses electron-builder latest-mac.yml sha512 and sha256 entries', () => {
    const yml = [
      'version: 0.1.12',
      'files:',
      '  - url: AgentSwitch-0.1.12-arm64-mac.zip',
      '    sha512: ABC123base64==',
      '  - url: AgentSwitch-arm64.dmg',
      `    sha256: ${'c'.repeat(64)}`
    ].join('\n')
    expect(parseExpectedChecksum(yml, 'AgentSwitch-0.1.12-arm64-mac.zip', 'latest-mac-yml')).toEqual({
      algorithm: 'sha512',
      digest: 'ABC123base64==',
      encoding: 'base64'
    })
    expect(parseExpectedChecksum(yml, 'AgentSwitch-arm64.dmg', 'latest-mac-yml')).toEqual({
      algorithm: 'sha256',
      digest: 'c'.repeat(64),
      encoding: 'hex'
    })
  })
})

describe('inspectAppBundleLocation', () => {
  const mk = (parts: string[]) => '/' + parts.join('/')

  it('detects dev mode, read-only volume, App Translocation, and standard install paths', () => {
    expect(inspectAppBundleLocation({
      platform: 'darwin',
      isPackaged: false,
      exePath: mk(['dev', 'Electron.app', 'Contents', 'MacOS', 'Electron'])
    })).toEqual({ appBundlePath: null, restriction: 'dev-mode' })

    expect(inspectAppBundleLocation({
      platform: 'darwin',
      isPackaged: true,
      exePath: mk(['Volumes', 'AgentSwitch 0.1.11', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'])
    })).toEqual({
      appBundlePath: mk(['Volumes', 'AgentSwitch 0.1.11', 'AgentSwitch.app']),
      restriction: 'read-only-volume'
    })

    const translocated = mk(['tmp', 'AppTranslocation', '1234-5678', 'd', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'])
    expect(inspectAppBundleLocation({
      platform: 'darwin',
      isPackaged: true,
      exePath: translocated
    })).toEqual({
      appBundlePath: mk(['tmp', 'AppTranslocation', '1234-5678', 'd', 'AgentSwitch.app']),
      restriction: 'app-translocation'
    })

    expect(inspectAppBundleLocation({
      platform: 'darwin',
      isPackaged: true,
      exePath: mk(['Applications', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'])
    })).toEqual({
      appBundlePath: mk(['Applications', 'AgentSwitch.app']),
      restriction: null
    })
  })
})

describe('update state guards and formatters', () => {
  const release: AppReleaseInfo = {
    version: '0.1.12',
    tagName: 'v0.1.12',
    name: 'v0.1.12',
    releaseNotes: 'Bug fixes',
    publishedAt: '2026-12-01T00:00:00Z',
    htmlUrl: 'https://releases.local/v0.1.12',
    asset: {
      name: 'AgentSwitch-0.1.12-arm64-mac.zip',
      downloadUrl: dl('AgentSwitch-0.1.12-arm64-mac.zip'),
      size: 88_000_000,
      kind: 'zip'
    },
    checksumUrl: null,
    checksumKind: null
  }

  it('prevents concurrent downloads and controls sidebar auto-download trigger', () => {
    const base = createInitialAppUpdateState('0.1.11')
    expect(canStartDownload(base)).toBe(false)
    expect(shouldAutoTriggerDownload(base, true)).toBe(false)

    const available = { ...base, status: 'available' as const, release }
    expect(canStartDownload(available)).toBe(true)
    expect(shouldAutoTriggerDownload(available, true)).toBe(true)
    expect(shouldAutoTriggerDownload(available, false)).toBe(false)

    const downloading = { ...available, status: 'downloading' as const }
    expect(canStartDownload(downloading)).toBe(false)
    expect(shouldAutoTriggerDownload(downloading, true)).toBe(false)

    const ready = { ...available, status: 'ready' as const }
    expect(canStartDownload(ready)).toBe(false)
    expect(shouldAutoTriggerDownload(ready, true)).toBe(false)
  })

  it('formats byte counts and transfer speed cleanly', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(42.3 * 1024 * 1024)).toBe('42.3 MB')
    expect(formatTransferSpeed(6.4 * 1024 * 1024)).toBe('6.4 MB/s')
  })
})
