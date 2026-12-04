import { describe, expect, it } from 'vitest'
import type { GitBranch } from '@shared/types'
import {
  buildBranchTree,
  collectBranchFolderIds,
  filterBranches,
  getBranchCapabilities,
  isInvalidBranchName,
  splitBranchName
} from './gitBranches'

const sample: GitBranch[] = [
  { name: 'origin/main', remote: 'origin' },
  { name: 'feature/editor', remote: null },
  { name: 'main', remote: null },
  { name: 'origin/release/v1', remote: 'origin' },
  { name: 'fix/git-ui', remote: null }
]

describe('splitBranchName', () => {
  it.each([
    ['main', null, 'main'],
    ['feat/detector-caches-only', 'feat/', 'detector-caches-only'],
    ['origin/release/v1', 'origin/release/', 'v1']
  ])('splits %s at its last slash', (name, prefix, leaf) => {
    expect(splitBranchName(name)).toEqual({ prefix, leaf })
  })
})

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

describe('buildBranchTree', () => {
  it('keeps slash-less branches top-level and nests multi-level / prefixes with counts', () => {
    const branches: GitBranch[] = [
      { name: 'dev_portal', remote: null },
      { name: 'main', remote: null },
      { name: 'feature/login', remote: null },
      { name: 'feature/auth/oauth', remote: null },
      { name: '20260904_portal_v1.0.4/dev_comp_a', remote: null }
    ]
    const tree = buildBranchTree(branches, 'main', 'local')
    expect(tree.map((n) => (n.kind === 'branch' ? n.displayName : `${n.name}(${n.branchCount})`))).toEqual([
      'main',
      'dev_portal',
      '20260904_portal_v1.0.4(1)',
      'feature(2)'
    ])
    const feature = tree[3]
    expect(feature.kind).toBe('folder')
    if (feature.kind === 'folder') {
      expect(feature.children.map((c) => (c.kind === 'branch' ? c.displayName : `${c.name}(${c.branchCount})`))).toEqual([
        'login',
        'auth(1)'
      ])
    }
    expect(collectBranchFolderIds(tree)).toEqual([
      'local/20260904_portal_v1.0.4',
      'local/feature',
      'local/feature/auth'
    ])
  })

  it('supports search filtering before tree building so only matching folders are expanded', () => {
    const branches: GitBranch[] = [
      { name: 'main', remote: null },
      { name: 'feature/login', remote: null },
      { name: 'bugfix/login-crash', remote: null },
      { name: 'release/v2', remote: null }
    ]
    const matched = filterBranches(branches, 'login', 'local', 'main')
    const tree = buildBranchTree(matched, 'main', 'local')
    expect(collectBranchFolderIds(tree)).toEqual(['local/bugfix', 'local/feature'])
  })
})
