import { describe, expect, it } from 'vitest'
import type { GitBranch } from '@shared/types'
import { filterBranches, getBranchCapabilities, isInvalidBranchName } from './gitBranches'

const sample: GitBranch[] = [
  { name: 'origin/main', remote: 'origin' },
  { name: 'feature/editor', remote: null },
  { name: 'main', remote: null },
  { name: 'origin/release/v1', remote: 'origin' },
  { name: 'fix/git-ui', remote: null }
]

describe('isInvalidBranchName', () => {
  it('accepts valid branch names and rejects invalid git ref names', () => {
    expect(isInvalidBranchName('feat/branch-manager')).toBe(false)
    expect(isInvalidBranchName('release/0.1.9')).toBe(false)
    expect(isInvalidBranchName('HEAD')).toBe(true)
    expect(isInvalidBranchName('-leading-dash')).toBe(true)
    expect(isInvalidBranchName('a..b')).toBe(true)
    expect(isInvalidBranchName('bad name')).toBe(true)
    expect(isInvalidBranchName('foo/.hidden')).toBe(true)
    expect(isInvalidBranchName('foo/bar.lock')).toBe(true)
  })
})

describe('filterBranches', () => {
  it('orders current branch first, then local branches, then remote branches', () => {
    const all = filterBranches(sample, '', 'all', 'fix/git-ui')
    expect(all.map((b) => b.name)).toEqual([
      'fix/git-ui',
      'feature/editor',
      'main',
      'origin/main',
      'origin/release/v1'
    ])
  })

  it('filters by local/remote scope and case-insensitive search query', () => {
    expect(filterBranches(sample, '', 'local', 'main').map((b) => b.name)).toEqual([
      'main',
      'feature/editor',
      'fix/git-ui'
    ])
    expect(filterBranches(sample, '', 'remote', 'main').map((b) => b.name)).toEqual([
      'origin/main',
      'origin/release/v1'
    ])
    expect(filterBranches(sample, 'RELEASE', 'all', 'main').map((b) => b.name)).toEqual([
      'origin/release/v1'
    ])
  })
})

describe('getBranchCapabilities', () => {
  const locals = new Set(['main', 'feature/editor'])

  it('allows rename and setUpstream on current branch, but forbids switch, merge, and delete', () => {
    expect(getBranchCapabilities({ name: 'main', remote: null }, 'main', locals)).toEqual({
      isCurrent: true,
      isLocal: true,
      localName: 'main',
      alreadyLocal: false,
      canSwitch: false,
      canMerge: false,
      canRename: true,
      canSetUpstream: true,
      canDelete: false
    })
  })

  it('allows all management actions on a non-current local branch', () => {
    expect(getBranchCapabilities({ name: 'feature/editor', remote: null }, 'main', locals)).toEqual({
      isCurrent: false,
      isLocal: true,
      localName: 'feature/editor',
      alreadyLocal: false,
      canSwitch: true,
      canMerge: true,
      canRename: true,
      canSetUpstream: true,
      canDelete: true
    })
  })

  it('allows switch, merge, and remote delete on a remote branch and flags alreadyLocal', () => {
    expect(getBranchCapabilities({ name: 'origin/main', remote: 'origin' }, 'feature/editor', locals)).toEqual({
      isCurrent: false,
      isLocal: false,
      localName: 'main',
      alreadyLocal: true,
      canSwitch: true,
      canMerge: true,
      canRename: false,
      canSetUpstream: false,
      canDelete: true
    })
  })
})
