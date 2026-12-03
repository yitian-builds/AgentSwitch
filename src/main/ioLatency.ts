import {
  IO_CONSERVATIVE_CONCURRENCY,
  IO_CONSERVATIVE_DEBOUNCE_MS,
  IO_FAST_CONCURRENCY,
  IO_FAST_DEBOUNCE_MS,
  IO_FAST_THRESHOLD_MS,
  IO_SLOW_THRESHOLD_MS,
  type AdaptiveIoProfile
} from '@shared/editor'

interface ProjectLatencyState {
  mode: 'fast' | 'conservative'
  samples: number[]
  consecutiveSlow: number
  consecutiveFast: number
}

const MAX_SAMPLES = 5
const SLOW_STREAK_TO_DEGRADE = 2
const FAST_STREAK_TO_RECOVER = 3

function normalizeKey(projectDir: string): string {
  return projectDir.replace(/\\/g, '/').replace(/\/+$/, '') || projectDir
}

function profileForMode(mode: 'fast' | 'conservative'): AdaptiveIoProfile {
  return mode === 'conservative'
    ? { mode: 'conservative', debounceMs: IO_CONSERVATIVE_DEBOUNCE_MS, concurrency: IO_CONSERVATIVE_CONCURRENCY }
    : { mode: 'fast', debounceMs: IO_FAST_DEBOUNCE_MS, concurrency: IO_FAST_CONCURRENCY }
}

/**
 * Per-project latency-adaptive I/O observer.
 * Records the last 5 `readdir` / `stat` durations and smoothly toggles between:
 * - Fast mode (default): debounce 150ms, concurrency 4
 * - Conservative mode (2 consecutive ops > 300ms): debounce 500ms, concurrency 2
 * - Auto-recovery (3 consecutive ops <= 100ms): back to Fast mode
 */
export class IoLatencyObserver {
  private readonly states = new Map<string, ProjectLatencyState>()

  getProfile(projectDir: string | null | undefined): AdaptiveIoProfile {
    if (!projectDir) return profileForMode('fast')
    const state = this.states.get(normalizeKey(projectDir))
    return profileForMode(state?.mode ?? 'fast')
  }

  record(projectDir: string | null | undefined, durationMs: number): AdaptiveIoProfile {
    if (!projectDir || !Number.isFinite(durationMs) || durationMs < 0) {
      return profileForMode('fast')
    }
    const key = normalizeKey(projectDir)
    let state = this.states.get(key)
    if (!state) {
      state = { mode: 'fast', samples: [], consecutiveSlow: 0, consecutiveFast: 0 }
      this.states.set(key, state)
    }

    state.samples.push(durationMs)
    if (state.samples.length > MAX_SAMPLES) state.samples.shift()

    if (durationMs > IO_SLOW_THRESHOLD_MS) {
      state.consecutiveSlow += 1
      state.consecutiveFast = 0
      if (state.mode === 'fast' && state.consecutiveSlow >= SLOW_STREAK_TO_DEGRADE) {
        state.mode = 'conservative'
        state.consecutiveSlow = 0
      }
    } else if (durationMs <= IO_FAST_THRESHOLD_MS) {
      state.consecutiveFast += 1
      state.consecutiveSlow = 0
      if (state.mode === 'conservative' && state.consecutiveFast >= FAST_STREAK_TO_RECOVER) {
        state.mode = 'fast'
        state.consecutiveFast = 0
      }
    } else {
      // Mid-range (100ms–300ms): breaks both streaks without forcing a mode flip.
      state.consecutiveSlow = 0
      state.consecutiveFast = 0
    }

    return profileForMode(state.mode)
  }

  getSamples(projectDir: string): readonly number[] {
    return this.states.get(normalizeKey(projectDir))?.samples ?? []
  }

  reset(projectDir?: string): void {
    if (projectDir) this.states.delete(normalizeKey(projectDir))
    else this.states.clear()
  }
}
