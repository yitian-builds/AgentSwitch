import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { git } from './gitOps'
import { GIT_META_DEBOUNCE_MS, GitMetaWatcher, isGitMetaChange, resolveGitMeta } from './gitMetaWatcher'

function setup() {
  vi.useFakeTimers()
  const subscriptions: {
    path: string
    recursive?: boolean
    emit: (event: string, filename: string | Buffer | null) => void
    close: ReturnType<typeof vi.fn>
  }[] = []
  const onChange = vi.fn()
  const resolve = vi.fn(async (root: string) => ({
    root, gitDir: join(root, '.git'), commonDir: join(root, '.git')
  }))
  const watcher = new GitMetaWatcher(onChange, {
    resolve,
    watch: (path, options, emit) => {
      const close = vi.fn()
      subscriptions.push({ path, recursive: options.recursive, emit, close })
      return Object.assign(new EventEmitter(), { close }) as unknown as FSWatcher
    }
  })
  return { watcher, onChange, resolve, subscriptions }
}

afterEach(() => vi.useRealTimers())

describe('isGitMetaChange', () => {
  it('accepts metadata and refs while ignoring unrelated files and lock files', () => {
    for (const name of ['HEAD', 'index', 'packed-refs', 'ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD',
      'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD']) {
      expect(isGitMetaChange(name, false)).toBe(true)
    }
    expect(isGitMetaChange(Buffer.from('HEAD'), false)).toBe(true)
    expect(isGitMetaChange('config', false)).toBe(false)
    expect(isGitMetaChange('refs/heads/main', false)).toBe(false)
    expect(isGitMetaChange('heads/main', true)).toBe(true)
    expect(isGitMetaChange('index.lock', false)).toBe(false)
    expect(isGitMetaChange('heads/main.lock', true)).toBe(false)
    expect(isGitMetaChange(null, false)).toBe(true)
  })
})

describe('GitMetaWatcher', () => {
  it('debounces metadata events and broadcasts once for a worktree watched by two windows', async () => {
    const { watcher, subscriptions, onChange } = setup()
    await watcher.watch(1, '/repo')
    await watcher.watch(2, '/repo')
    const [metadata, refs, secondMetadata] = subscriptions
    metadata.emit('rename', 'index.lock')
    refs.emit('rename', 'heads/topic.lock')
    vi.advanceTimersByTime(GIT_META_DEBOUNCE_MS)
    expect(onChange).not.toHaveBeenCalled()

    metadata.emit('rename', 'index')
    vi.advanceTimersByTime(100)
    refs.emit('rename', 'remotes/origin/main')
    secondMetadata.emit('rename', 'FETCH_HEAD')
    vi.advanceTimersByTime(GIT_META_DEBOUNCE_MS - 1)
    expect(onChange).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onChange).toHaveBeenCalledExactlyOnceWith('/repo')
    watcher.unwatchAll()
  })

  it('watches both the common metadata and refs for a linked worktree', async () => {
    const { watcher, subscriptions, onChange, resolve } = setup()
    resolve.mockResolvedValueOnce({ root: '/linked', gitDir: '/repo/.git/worktrees/linked', commonDir: '/repo/.git' })
    await watcher.watch(1, '/linked')
    expect(subscriptions.map(({ path, recursive }) => [path, recursive])).toEqual([
      ['/repo/.git/worktrees/linked', false],
      ['/repo/.git', false],
      ['/repo/.git/refs', true]
    ])
    subscriptions[1].emit('rename', 'packed-refs')
    subscriptions[2].emit('rename', 'remotes/origin/main')
    vi.advanceTimersByTime(GIT_META_DEBOUNCE_MS)
    expect(onChange).toHaveBeenCalledExactlyOnceWith('/linked')
    watcher.unwatchAll()
  })

  it('resolves a real linked worktree from a nested folder', async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'agentswitch-git-meta-')))
    const root = join(temp, 'repo')
    const linked = join(temp, 'linked')
    try {
      await git(temp, ['init', root])
      await git(root, ['-c', 'user.name=Git Watcher Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '-m', 'Initial'])
      await git(root, ['worktree', 'add', '--detach', linked])
      const nested = join(linked, 'nested')
      await mkdir(nested)
      expect(await resolveGitMeta(nested)).toEqual({
        root: linked,
        gitDir: join(root, '.git/worktrees/linked'),
        commonDir: join(root, '.git')
      })
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('closes replaced subscriptions, cancels timers and ignores a late resolution after unwatch', async () => {
    const { watcher, subscriptions, onChange, resolve } = setup()
    await watcher.watch(1, '/old')
    const old = [...subscriptions]
    old[0].emit('change', 'index')
    await watcher.watch(1, '/new')
    for (const entry of old) expect(entry.close).toHaveBeenCalledOnce()
    old[1].emit('change', 'heads/main')
    subscriptions[2].emit('change', 'index')
    await watcher.watch(1, null)
    for (const entry of subscriptions) expect(entry.close).toHaveBeenCalledOnce()
    vi.runAllTimers()
    expect(onChange).not.toHaveBeenCalled()

    const pending = watcher.watch(1, '/pending')
    watcher.unwatch(1)
    await pending
    expect(resolve).toHaveBeenLastCalledWith('/pending')
    expect(subscriptions).toHaveLength(4)
  })

  it('suppresses queued and late echoes of internal writes only for the affected worktree', async () => {
    const { watcher, subscriptions, onChange } = setup()
    await watcher.watch(1, '/repo')
    await watcher.watch(2, '/other')
    const [metadata, refs, otherMetadata] = subscriptions
    metadata.emit('rename', 'index')
    watcher.noteInternalWrite('/repo')
    vi.advanceTimersByTime(100)
    refs.emit('rename', 'heads/main')
    otherMetadata.emit('rename', 'HEAD')
    vi.advanceTimersByTime(500)
    expect(onChange).toHaveBeenCalledExactlyOnceWith('/other')

    metadata.emit('rename', 'index')
    vi.advanceTimersByTime(GIT_META_DEBOUNCE_MS)
    expect(onChange.mock.calls).toEqual([['/other'], ['/repo']])
    watcher.unwatchAll()
  })
})
