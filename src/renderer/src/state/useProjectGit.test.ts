import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitRepoChangedEvent } from '@shared/types'
import { useProjectGit } from './useProjectGit'
import { isProjectDirty, resetWorkspaceIoGateForTest } from './workspaceIoGate'

type Effect = () => void | (() => void)

// Exercise dependency changes and effect cleanup in the repository's Node test environment.
function createHookRenderer() {
  const values: unknown[] = []
  const effects = new Map<number, { deps: readonly unknown[]; cleanup?: Effect }>()
  const changed: { index: number; deps: readonly unknown[]; setup: Effect }[] = []
  let cursor = 0
  return {
    useRef<T>(initial: T): { current: T } {
      const index = cursor++
      values[index] ??= { current: initial }
      return values[index] as { current: T }
    },
    useState<T>(initial: T) {
      const ref = this.useRef(initial)
      return [ref.current, (value: T | ((previous: T) => T)) => {
        ref.current = typeof value === 'function' ? (value as (previous: T) => T)(ref.current) : value
      }] as const
    },
    useCallback<T>(callback: T, deps: readonly unknown[]): T {
      const ref = this.useRef({ callback, deps })
      if (deps.some((value, index) => !Object.is(value, ref.current.deps[index]))) ref.current = { callback, deps }
      return ref.current.callback
    },
    useEffect(setup: Effect, deps: readonly unknown[]) {
      const index = cursor++
      const previous = effects.get(index)
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        changed.push({ index, deps, setup })
      }
    },
    render<T>(hook: () => T): T {
      cursor = 0
      const value = hook()
      for (const { index } of changed) effects.get(index)?.cleanup?.()
      for (const { index, deps, setup } of changed) effects.set(index, { deps, cleanup: setup() || undefined })
      changed.length = 0
      return value
    },
    unmount() {
      for (const effect of effects.values()) effect.cleanup?.()
      effects.clear()
    }
  }
}

let renderer: ReturnType<typeof createHookRenderer>
const toast = vi.fn()
const refreshFiles = vi.fn()
const preferences = { showGitTools: true }
const status = vi.fn(async (_dir: string, _fresh: boolean) => ({ ok: true, repo: false }))
const watchRepo = vi.fn(async (_dir: string | null) => {})
let repoChanged: ((event: GitRepoChangedEvent) => void) | undefined
const unsubscribe = vi.fn(() => { repoChanged = undefined })
const onRepoChanged = vi.fn((listener: (event: GitRepoChangedEvent) => void) => {
  repoChanged = listener
  return unsubscribe
})

vi.mock('react', () => ({
  useRef: <T>(value: T) => renderer.useRef(value),
  useState: <T>(value: T) => renderer.useState(value),
  useCallback: <T>(callback: T, deps: readonly unknown[]) => renderer.useCallback(callback, deps),
  useEffect: (setup: Effect, deps: readonly unknown[]) => renderer.useEffect(setup, deps),
  useSyncExternalStore: <T>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot()
}))
vi.mock('./AppContext', () => ({ useAppActions: () => ({ toast }) }))
vi.mock('./settings', () => ({ getSettings: () => preferences, useSettings: () => preferences }))
vi.mock('./i18n', () => ({ t: (key: string) => key }))

const browserWindow = Object.assign(new EventTarget(), { agentswitch: { git: { status, watchRepo, onRepoChanged } } })
let focused = true
const documentState = Object.assign(new EventTarget(), {
  hidden: false,
  visibilityState: 'visible',
  hasFocus: () => focused
})
function focus(value: boolean) {
  focused = value
  browserWindow.dispatchEvent(new Event(value ? 'focus' : 'blur'))
}
function setVisible(value: boolean) {
  documentState.hidden = !value
  documentState.visibilityState = value ? 'visible' : 'hidden'
  documentState.dispatchEvent(new Event('visibilitychange'))
}
function render(dir: string | null = '/repo', active = true, forceEnable = false, agentRunning = false) {
  return renderer.render(() => useProjectGit(dir, null, agentRunning, refreshFiles, active, forceEnable))
}
function broadcast(dir: string) {
  repoChanged?.({ repoPath: dir })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('window', browserWindow)
  vi.stubGlobal('document', documentState)
  renderer = createHookRenderer()
  focused = true
  documentState.hidden = false
  documentState.visibilityState = 'visible'
  preferences.showGitTools = true
  resetWorkspaceIoGateForTest()
})
afterEach(() => {
  renderer.unmount()
  vi.unstubAllGlobals()
})

describe('useProjectGit external refresh', () => {
  it('keeps the subscription while hidden, replaces it on directory change and stops on disable or unmount', () => {
    render()
    setVisible(false)
    render('/repo', false)
    expect(watchRepo.mock.calls).toEqual([['/repo']])

    render('/other', false)
    preferences.showGitTools = false
    render('/other', false)
    expect(watchRepo.mock.calls).toEqual([['/repo'], [null], ['/other'], [null]])

    render('/other', false, true)
    renderer.unmount()
    expect(watchRepo.mock.calls.slice(-2)).toEqual([['/other'], [null]])
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('refreshes status and files for a matching broadcast and ignores unrelated worktrees', () => {
    render('/repo/subdir')
    status.mockClear()
    broadcast('/repo-other')
    expect(status).not.toHaveBeenCalled()
    expect(refreshFiles).not.toHaveBeenCalled()

    broadcast('/repo')
    expect(status).toHaveBeenCalledExactlyOnceWith('/repo/subdir', false)
    expect(refreshFiles).toHaveBeenCalledOnce()
    expect(isProjectDirty('/repo/subdir')).toBe(true)
    expect(render('/repo/subdir').revision).toBe(1)
  })

  it('flushes deferred broadcasts once when visibility, focus and agent completion coincide', () => {
    render('/repo', true, false, true)
    setVisible(false)
    render('/repo', false, false, true)
    status.mockClear()

    broadcast('/repo')
    broadcast('/repo')
    expect(status).not.toHaveBeenCalled()
    expect(refreshFiles).not.toHaveBeenCalled()

    setVisible(true)
    render()
    expect(status).toHaveBeenCalledExactlyOnceWith('/repo', true)
    expect(refreshFiles).toHaveBeenCalledOnce()
    expect(watchRepo).toHaveBeenCalledExactlyOnceWith('/repo')
  })

  it('does not reload on initial focus, then refreshes uncached status and files when focus returns after blur', () => {
    focused = false
    resetWorkspaceIoGateForTest()
    render()
    expect(status).toHaveBeenCalledExactlyOnceWith('/repo', false)

    focus(true)
    render()
    focus(false)
    render()
    expect(status).toHaveBeenCalledOnce()
    expect(refreshFiles).not.toHaveBeenCalled()

    status.mockClear()
    focus(true)
    render()
    expect(render().revision).toBe(1)
    expect(status).toHaveBeenCalledExactlyOnceWith('/repo', true)
    expect(refreshFiles).toHaveBeenCalledOnce()
  })
})
