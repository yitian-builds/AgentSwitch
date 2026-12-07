import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pruneIsolatedHomeCaches, sharedToolCacheEnv } from './profileCaches'

const roots: string[] = []
const tempRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentswitch-profile-caches-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('sharedToolCacheEnv', () => {
  it('points an isolated HOME at the real HOME caches on macOS', () => {
    expect(sharedToolCacheEnv('/data/profiles/gemini-1/home', '/Users/me', {}, 'darwin')).toEqual({
      ELECTRON_CACHE: '/Users/me/Library/Caches/electron',
      ELECTRON_BUILDER_CACHE: '/Users/me/Library/Caches/electron-builder'
    })
  })

  it('leaves the real HOME, other platforms and explicit settings alone', () => {
    expect(sharedToolCacheEnv('/Users/me', '/Users/me', {}, 'darwin')).toEqual({})
    expect(sharedToolCacheEnv(undefined, '/Users/me', {}, 'darwin')).toEqual({})
    expect(sharedToolCacheEnv('/iso', '/Users/me', {}, 'linux')).toEqual({})
    expect(sharedToolCacheEnv('/iso', '/Users/me', { ELECTRON_CACHE: '/custom' }, 'darwin')).toEqual({
      ELECTRON_BUILDER_CACHE: '/Users/me/Library/Caches/electron-builder'
    })
  })
})

describe('pruneIsolatedHomeCaches', () => {
  it('removes duplicated electron caches under isolated profile HOMEs only', async () => {
    const root = tempRoot()
    const gemini = join(root, 'gemini-a', 'home', 'Library', 'Caches')
    const kiro = join(root, 'kiro-b', 'Library', 'Caches')
    for (const dir of [join(gemini, 'electron'), join(gemini, 'electron-builder'), join(kiro, 'electron'), join(gemini, 'other-tool')]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'blob.zip'), 'x')
    }
    const removed = await pruneIsolatedHomeCaches(root)
    expect(removed.sort()).toEqual([join(gemini, 'electron'), join(gemini, 'electron-builder'), join(kiro, 'electron')].sort())
    expect(existsSync(join(gemini, 'other-tool', 'blob.zip'))).toBe(true)
  })

  it('never follows a symlinked cache directory', async () => {
    const root = tempRoot()
    const outside = join(tempRoot(), 'real-electron')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.zip'), 'x')
    const caches = join(root, 'gemini-a', 'home', 'Library', 'Caches')
    mkdirSync(caches, { recursive: true })
    symlinkSync(outside, join(caches, 'electron'))
    expect(await pruneIsolatedHomeCaches(root)).toEqual([])
    expect(existsSync(join(outside, 'keep.zip'))).toBe(true)
  })

  it('tolerates a missing profiles root', async () => {
    expect(await pruneIsolatedHomeCaches(join(tempRoot(), 'missing'))).toEqual([])
  })
})
