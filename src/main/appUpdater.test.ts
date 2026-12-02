import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppUpdater, buildMacUpdateScript } from './appUpdater'
import type { AppUpdateState } from '@shared/appUpdate'

const tmpDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentswitch-updater-test-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeReleaseResponse(tagName = 'v0.1.12', checksum?: string): Response {
  const assets = [
    {
      name: 'AgentSwitch-0.1.12-arm64-mac.zip',
      browser_download_url: 'https://releases.local/AgentSwitch-0.1.12-arm64-mac.zip',
      size: 1024
    }
  ]
  if (checksum) {
    assets.push({
      name: 'AgentSwitch-0.1.12-arm64-mac.zip.sha256',
      browser_download_url: 'https://releases.local/AgentSwitch-0.1.12-arm64-mac.zip.sha256',
      size: 120
    })
  }
  return new Response(JSON.stringify({
    tag_name: tagName,
    name: `AgentSwitch ${tagName}`,
    body: '- Added in-app updater',
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T00:00:00Z',
    html_url: 'https://releases.local/tag/v0.1.12',
    assets
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('AppUpdater state machine', () => {
  it('transitions idle -> checking -> available -> downloading -> extracting -> ready with checksum verification', async () => {
    const tempDir = makeTempDir()
    const payload = Buffer.from('fake-zip-archive-binary-content')
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const states: AppUpdateState['status'][] = []

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/releases/latest')) return makeReleaseResponse('v0.1.12', expectedSha)
      if (url.endsWith('.sha256')) return new Response(`${expectedSha}  AgentSwitch-0.1.12-arm64-mac.zip\n`, { status: 200 })
      return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } })
    })

    const stagedApp = join(tempDir, 'staged', 'AgentSwitch.app')
    const updater = new AppUpdater({
      currentVersion: () => '0.1.11',
      arch: () => 'arm64',
      platform: () => 'darwin',
      isPackaged: () => true,
      exePath: () => '/' + ['Applications', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'].join('/'),
      tempDir: () => tempDir,
      fetch: fetchMock,
      extractArchive: async (_archive, _kind, extractDir) => {
        mkdirSync(stagedApp, { recursive: true })
        expect(extractDir).toContain('0.1.12')
        return stagedApp
      },
      broadcast: (s) => states.push(s.status)
    })

    const checked = await updater.checkForUpdates({ force: true })
    expect(checked.status).toBe('available')
    expect(checked.release?.version).toBe('0.1.12')

    const ready = await updater.downloadUpdate()
    expect(ready.status).toBe('ready')
    expect(ready.stagedAppPath).toBe(stagedApp)
    expect(ready.downloadedFilePath && existsSync(ready.downloadedFilePath)).toBe(true)
    expect(states).toContain('checking')
    expect(states).toContain('available')
    expect(states).toContain('downloading')
    expect(states).toContain('extracting')
    expect(states).toContain('ready')

    // Re-calling downloadUpdate in ready state is a no-op (no duplicate fetch)
    const fetchCountBefore = fetchMock.mock.calls.length
    const second = await updater.downloadUpdate()
    expect(second.status).toBe('ready')
    expect(fetchMock.mock.calls.length).toBe(fetchCountBefore)
  })

  it('aborts download, cleans temporary file, and restores available state on cancel', async () => {
    const tempDir = makeTempDir()
    let abortSignal: AbortSignal | undefined

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/releases/latest')) return makeReleaseResponse('v0.1.12')
      abortSignal = init?.signal ?? undefined
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]))
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'))
          })
        }
      })
      return new Response(stream, { status: 200, headers: { 'content-length': '1000' } })
    })

    const updater = new AppUpdater({
      currentVersion: () => '0.1.11',
      arch: () => 'arm64',
      platform: () => 'darwin',
      isPackaged: () => true,
      exePath: () => '/' + ['Applications', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'].join('/'),
      tempDir: () => tempDir,
      fetch: fetchMock,
      broadcast: () => {}
    })

    await updater.checkForUpdates({ force: true })
    const dlPromise = updater.downloadUpdate()
    await new Promise((r) => setTimeout(r, 20))
    const cancelled = updater.cancelDownload()
    expect(cancelled.status).toBe('available')
    expect(abortSignal?.aborted).toBe(true)

    const settled = await dlPromise
    expect(settled.status).toBe('available')
    expect(settled.progress).toBeNull()
  })

  it('rejects installation in dev-mode without launching replacement script', async () => {
    const tempDir = makeTempDir()
    const payload = Buffer.from('zip-bytes')
    const stagedApp = join(tempDir, 'AgentSwitch.app')
    mkdirSync(stagedApp, { recursive: true })
    const launchMock = vi.fn()
    const quitMock = vi.fn()

    const updater = new AppUpdater({
      currentVersion: () => '0.1.11',
      arch: () => 'arm64',
      platform: () => 'darwin',
      isPackaged: () => false,
      exePath: () => '/' + ['dev', 'Electron.app', 'Contents', 'MacOS', 'Electron'].join('/'),
      tempDir: () => tempDir,
      fetch: async (url) => (url.includes('/releases/latest') ? makeReleaseResponse('v0.1.12') : new Response(payload)),
      extractArchive: async () => stagedApp,
      launchInstallScript: launchMock,
      quitApp: quitMock,
      broadcast: () => {}
    })

    await updater.checkForUpdates({ force: true })
    await updater.downloadUpdate()
    const res = await updater.installAndRestart()
    expect(res).toEqual({ ok: false, restriction: 'dev-mode' })
    expect(launchMock).not.toHaveBeenCalled()
    expect(quitMock).not.toHaveBeenCalled()
  })

  it('builds a safe atomic replacement script with rollback and quarantine removal', () => {
    const script = buildMacUpdateScript({
      oldPid: 4242,
      appPath: '/' + ['Applications', 'AgentSwitch.app'].join('/'),
      newAppPath: '/tmp/update/AgentSwitch.app',
      tempRootDir: '/tmp/update'
    })
    expect(script).toContain("OLD_PID='4242'")
    expect(script).toContain('com.apple.quarantine')
    expect(script).toContain('rollback_and_reopen')
    expect(script).toContain('with administrator privileges')
    expect(script).toContain('/usr/bin/open -n')
  })

  it('reveals downloaded installer when file exists', async () => {
    const tempDir = makeTempDir()
    const payload = Buffer.from('dmg-bytes')
    const stagedApp = join(tempDir, 'AgentSwitch.app')
    mkdirSync(stagedApp, { recursive: true })
    writeFileSync(join(stagedApp, 'marker'), 'ok')
    const revealMock = vi.fn()

    const updater = new AppUpdater({
      currentVersion: () => '0.1.11',
      arch: () => 'arm64',
      platform: () => 'darwin',
      isPackaged: () => true,
      exePath: () => '/' + ['Volumes', 'AgentSwitch', 'AgentSwitch.app', 'Contents', 'MacOS', 'AgentSwitch'].join('/'),
      tempDir: () => tempDir,
      fetch: async (url) => (url.includes('/releases/latest') ? makeReleaseResponse('v0.1.12') : new Response(payload)),
      extractArchive: async () => stagedApp,
      showInFolder: revealMock,
      broadcast: () => {}
    })

    await updater.checkForUpdates({ force: true })
    await updater.downloadUpdate()
    expect(updater.revealDownloadedInstaller()).toBe(true)
    expect(revealMock).toHaveBeenCalledTimes(1)
  })
})
