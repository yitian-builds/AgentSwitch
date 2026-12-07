import { describe, expect, it } from 'vitest'
import {
  IO_CONSERVATIVE_CONCURRENCY,
  IO_CONSERVATIVE_DEBOUNCE_MS,
  IO_FAST_CONCURRENCY,
  IO_FAST_DEBOUNCE_MS
} from '@shared/editor'
import { IoLatencyObserver, isExternalVolumeDir } from './ioLatency'

describe('IoLatencyObserver', () => {
  it('starts in fast mode and degrades to conservative mode after 2 consecutive slow ops (>300ms)', () => {
    const observer = new IoLatencyObserver()
    const proj = '/Users/dev/repo'

    expect(observer.getProfile(proj)).toEqual({
      mode: 'fast',
      debounceMs: IO_FAST_DEBOUNCE_MS,
      concurrency: IO_FAST_CONCURRENCY
    })

    // 1 slow op alone does not degrade yet.
    expect(observer.record(proj, 350).mode).toBe('fast')
    // A mid-range op resets the slow streak.
    expect(observer.record(proj, 200).mode).toBe('fast')
    expect(observer.record(proj, 380).mode).toBe('fast')
    // 2 consecutive slow ops trigger conservative mode.
    expect(observer.record(proj, 420)).toEqual({
      mode: 'conservative',
      debounceMs: IO_CONSERVATIVE_DEBOUNCE_MS,
      concurrency: IO_CONSERVATIVE_CONCURRENCY
    })
  })

  it('auto-recovers to fast mode after 3 consecutive fast ops (<=100ms)', () => {
    const observer = new IoLatencyObserver()
    const proj = '/Users/dev/repo'

    observer.record(proj, 350)
    observer.record(proj, 400)
    expect(observer.getProfile(proj).mode).toBe('conservative')

    expect(observer.record(proj, 40).mode).toBe('conservative')
    expect(observer.record(proj, 80).mode).toBe('conservative')
    expect(observer.record(proj, 100)).toEqual({
      mode: 'fast',
      debounceMs: IO_FAST_DEBOUNCE_MS,
      concurrency: IO_FAST_CONCURRENCY
    })
    // Keeps at most last 5 samples.
    expect(observer.getSamples(proj)).toHaveLength(5)
  })

  it('isolates latency modes per project', () => {
    const observer = new IoLatencyObserver()
    observer.record('/Volumes/SlowNAS/projA', 500)
    observer.record('/Volumes/SlowNAS/projA', 600)
    observer.record('/Users/dev/fastNVMe', 12)

    expect(observer.getProfile('/Volumes/SlowNAS/projA').mode).toBe('conservative')
    expect(observer.getProfile('/Users/dev/fastNVMe').mode).toBe('fast')
  })

  it('detects macOS external volume paths', () => {
    expect(isExternalVolumeDir('/Volumes/ExternalSSD/repo')).toBe(true)
    expect(isExternalVolumeDir('/Volumes/')).toBe(true)
    expect(isExternalVolumeDir('/Users/dev/Volumes/repo')).toBe(false)
    expect(isExternalVolumeDir('/VolumesX/repo')).toBe(false)
  })

  it('starts external volumes in conservative mode and needs a longer fast streak to upgrade', () => {
    const observer = new IoLatencyObserver()
    const proj = '/Volumes/ExternalSSD/repo'
    expect(observer.getProfile(proj)).toEqual({
      mode: 'conservative',
      debounceMs: IO_CONSERVATIVE_DEBOUNCE_MS,
      concurrency: IO_CONSERVATIVE_CONCURRENCY
    })
    for (let i = 0; i < 5; i++) expect(observer.record(proj, 20).mode).toBe('conservative')
    expect(observer.record(proj, 20).mode).toBe('fast')
    // Two slow ops still degrade it again.
    observer.record(proj, 500)
    expect(observer.record(proj, 500).mode).toBe('conservative')
  })
})
