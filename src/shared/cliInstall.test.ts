import { describe, expect, it } from 'vitest'
import {
  computeProgressMetrics,
  createIdleCliInstallState,
  formatByteSize,
  formatTransferSpeed,
  isCliInstallActiveStage,
  SlidingSpeedTracker
} from './cliInstall'

describe('cliInstall — progress, speed & ETA pure functions', () => {
  it('clamps progress metrics to 0–100 and supports unknown totalBytes', () => {
    expect(computeProgressMetrics({ downloadedBytes: 500, totalBytes: 1000, bytesPerSecond: 250 })).toEqual({
      percent: 50,
      downloadedBytes: 500,
      totalBytes: 1000,
      bytesPerSecond: 250,
      etaSeconds: 2
    })

    expect(computeProgressMetrics({ downloadedBytes: 1500, totalBytes: 1000, bytesPerSecond: 500 }).percent).toBe(100)
    expect(computeProgressMetrics({ downloadedBytes: -20, totalBytes: 1000, bytesPerSecond: 0 }).percent).toBe(0)

    expect(computeProgressMetrics({ downloadedBytes: 4096, totalBytes: null, bytesPerSecond: 1024 })).toEqual({
      percent: null,
      downloadedBytes: 4096,
      totalBytes: null,
      bytesPerSecond: 1024,
      etaSeconds: null
    })
  })

  it('computes smoothed sliding-window speed and resets cleanly on cancel', () => {
    const tracker = new SlidingSpeedTracker(1000)
    tracker.record(1000, 1000)
    tracker.record(3000, 1500)
    expect(Math.round(tracker.getSpeed(1500))).toBe(8000)

    tracker.record(2000, 2200)
    expect(Math.round(tracker.getSpeed(2200))).toBe(Math.round((5000 * 1000) / 700))

    tracker.reset()
    expect(tracker.getTotalBytes()).toBe(0)
    expect(tracker.getSpeed(2500)).toBe(0)
  })

  it('formats byte sizes and transfer speeds cleanly', () => {
    expect(formatByteSize(0)).toBe('0 B')
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(1536)).toBe('1.5 KB')
    expect(formatByteSize(14.2 * 1024 * 1024)).toBe('14.2 MB')
    expect(formatTransferSpeed(0)).toBe('0 KB/s')
    expect(formatTransferSpeed(512 * 1024)).toBe('512 KB/s')
    expect(formatTransferSpeed(3.6 * 1024 * 1024)).toBe('3.6 MB/s')
  })

  it('recognizes active stages and idle defaults', () => {
    const idle = createIdleCliInstallState('claude', 'install', 100)
    expect(idle.stage).toBe('idle')
    expect(isCliInstallActiveStage('checking')).toBe(true)
    expect(isCliInstallActiveStage('downloading')).toBe(true)
    expect(isCliInstallActiveStage('installing')).toBe(true)
    expect(isCliInstallActiveStage('verifying')).toBe(true)
    expect(isCliInstallActiveStage('idle')).toBe(false)
    expect(isCliInstallActiveStage('success')).toBe(false)
    expect(isCliInstallActiveStage('error')).toBe(false)
    expect(isCliInstallActiveStage('cancelled')).toBe(false)
  })
})
