import { describe, expect, it } from 'vitest'
import type { GitBranch } from '@shared/types'
import {
  buildLocalBranchMenuItems,
  buildRemoteBranchMenuItems,
  buildStashMenuItems,
  buildTagMenuItems,
  compareGitTagNamesDesc,
  GIT_TAGS_DEFAULT_COLLAPSE_THRESHOLD,
  groupRemoteBranchTrees,
  isGitTagsSectionExpanded,
  shouldTriggerDoubleClickSwitch,
  sortGitTagsDesc
} from './gitSidebar'

const itemIds = (items: ReturnType<typeof buildLocalBranchMenuItems>) =>
  items.filter((i) => i.kind === 'item').map((i) => i.id)

describe('SourceTree sidebar context menu permissions', () => {
  it('hides switch, merge, and delete for the currently checked-out local branch', () => {
    const items = buildLocalBranchMenuItems({ name: 'main', remote: null }, 'main')
    expect(itemIds(items)).toEqual(['createBranch', 'rename', 'setUpstream', 'copyName'])
  })

  it('includes switch, createBranch, merge, rename, setUpstream, copyName, and deleteLocal for non-current local branches', () => {
    const items = buildLocalBranchMenuItems({ name: 'feat/tree', remote: null }, 'main')
    expect(itemIds(items)).toEqual([
      'switch',
      'createBranch',
      'merge',
      'rename',
      'setUpstream',
      'copyName',
      'deleteLocal'
    ])
    expect(items.find((i) => i.kind === 'item' && i.id === 'deleteLocal')).toMatchObject({ destructive: true })
  })

  it('builds remote branch menu with checkoutRemote, createBranch, merge, copyName, and deleteRemote', () => {
    const items = buildRemoteBranchMenuItems('main')
    expect(itemIds(items)).toEqual(['checkoutRemote', 'createBranch', 'merge', 'copyName', 'deleteRemote'])
    expect(itemIds(buildRemoteBranchMenuItems(null))).toEqual(['checkoutRemote', 'createBranch', 'copyName', 'deleteRemote'])
  })

  it('builds tag menu with optional pushTag when remotes exist', () => {
    expect(itemIds(buildTagMenuItems(true))).toEqual(['checkoutTag', 'createBranchFromTag', 'copyName', 'pushTag', 'deleteTag'])
    expect(itemIds(buildTagMenuItems(false))).toEqual(['checkoutTag', 'createBranchFromTag', 'copyName', 'deleteTag'])
  })

  it('builds stash menu with apply, pop, and destructive drop', () => {
    const items = buildStashMenuItems()
    expect(itemIds(items)).toEqual(['stashApply', 'stashPop', 'stashDrop'])
    expect(items.find((i) => i.kind === 'item' && i.id === 'stashDrop')).toMatchObject({ destructive: true })
  })
})

describe('shouldTriggerDoubleClickSwitch', () => {
  it('blocks double-click on current branch or when disabled, and allows non-current local and remote branches', () => {
    expect(shouldTriggerDoubleClickSwitch({ name: 'main', remote: null }, 'main', false)).toBe(false)
    expect(shouldTriggerDoubleClickSwitch({ name: 'feat/a', remote: null }, 'main', true)).toBe(false)
    expect(shouldTriggerDoubleClickSwitch({ name: 'feat/a', remote: null }, 'main', false)).toBe(true)
    expect(shouldTriggerDoubleClickSwitch({ name: 'origin/main', remote: 'origin' }, 'main', false)).toBe(true)
  })
})

describe('groupRemoteBranchTrees', () => {
  it('groups remote branches by remote name and nests `/` prefixes while preserving full remote branch names', () => {
    const branches: GitBranch[] = [
      { name: 'origin/main', remote: 'origin' },
      { name: 'origin/feature/login', remote: 'origin' },
      { name: 'origin/feature/signup', remote: 'origin' },
      { name: 'upstream/release/v2', remote: 'upstream' }
    ]
    const groups = groupRemoteBranchTrees(branches, ['origin', 'upstream'], '')
    expect(groups.map((g) => g.remote)).toEqual(['origin', 'upstream'])
    expect(groups[0].tree.map((n) => (n.kind === 'branch' ? n.displayName : `${n.name}(${n.branchCount})`))).toEqual([
      'main',
      'feature(2)'
    ])
    const mainNode = groups[0].tree[0]
    expect(mainNode.kind === 'branch' && mainNode.branch.name).toBe('origin/main')
    const featureNode = groups[0].tree[1]
    if (featureNode.kind === 'folder' && featureNode.children[0].kind === 'branch') {
      expect(featureNode.children[0].branch.name).toBe('origin/feature/login')
    }
  })
})

describe('sortGitTagsDesc and compareGitTagNamesDesc', () => {
  it('sorts semantic version tags in descending natural order (v0.1.14 before v0.1.10 before v0.1.9 and v0.1.2)', () => {
    const unordered = [
      { name: 'v0.1.0', timestamp: 100 },
      { name: 'v0.1.1', timestamp: 101 },
      { name: 'v0.1.10', timestamp: 110 },
      { name: 'v0.1.11', timestamp: 111 },
      { name: 'v0.1.12', timestamp: 112 },
      { name: 'v0.1.13', timestamp: 113 },
      { name: 'v0.1.14', timestamp: 114 },
      { name: 'v0.1.2', timestamp: 102 },
      { name: 'v0.1.9', timestamp: 109 }
    ]
    const sortedNames = sortGitTagsDesc(unordered).map((tag) => tag.name)
    expect(sortedNames).toEqual([
      'v0.1.14',
      'v0.1.13',
      'v0.1.12',
      'v0.1.11',
      'v0.1.10',
      'v0.1.9',
      'v0.1.2',
      'v0.1.1',
      'v0.1.0'
    ])
  })

  it('orders final release tags ahead of pre-release tags with the same major.minor.patch and keeps non-semver tags deterministically sorted', () => {
    expect(compareGitTagNamesDesc('v1.0.0', 'v1.0.0-rc.2')).toBeLessThan(0)
    expect(compareGitTagNamesDesc('v1.0.0-rc.2', 'v1.0.0-rc.1')).toBeLessThan(0)
    const mixed = [
      { name: 'archive-2024', timestamp: 0 },
      { name: 'v0.2.0', timestamp: 0 },
      { name: 'archive-2025', timestamp: 0 },
      { name: 'v0.1.9', timestamp: 0 }
    ]
    expect(sortGitTagsDesc(mixed).map((tag) => tag.name)).toEqual([
      'v0.2.0',
      'v0.1.9',
      'archive-2025',
      'archive-2024'
    ])
  })
})

describe('isGitTagsSectionExpanded', () => {
  it('defaults to collapsed when total tag count exceeds 5 and expanded when 5 or fewer', () => {
    expect(GIT_TAGS_DEFAULT_COLLAPSE_THRESHOLD).toBe(5)
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 15,
        searching: false,
        matchedTagCount: 15,
        userOverrideExpanded: null
      })
    ).toBe(false)
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 5,
        searching: false,
        matchedTagCount: 5,
        userOverrideExpanded: null
      })
    ).toBe(true)
  })

  it('temporarily auto-expands when a search filter matches tags and restores collapsed state when cleared', () => {
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 15,
        searching: true,
        matchedTagCount: 2,
        userOverrideExpanded: null
      })
    ).toBe(true)
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 15,
        searching: true,
        matchedTagCount: 0,
        userOverrideExpanded: null
      })
    ).toBe(false)
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 15,
        searching: false,
        matchedTagCount: 15,
        userOverrideExpanded: null
      })
    ).toBe(false)
  })

  it('respects explicit user toggle when no search query is active', () => {
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 15,
        searching: false,
        matchedTagCount: 15,
        userOverrideExpanded: true
      })
    ).toBe(true)
    expect(
      isGitTagsSectionExpanded({
        totalTagCount: 3,
        searching: false,
        matchedTagCount: 3,
        userOverrideExpanded: false
      })
    ).toBe(false)
  })
})

describe('matchesRepoChangedPath & parseGitWindowParams', () => {
  it('matches exact repo path, trailing slashes, and subdirectory project paths', async () => {
    const { matchesRepoChangedPath } = await import('./gitSidebar')
    expect(matchesRepoChangedPath('/Users/yitian/Project/AgentSwitch', '/Users/yitian/Project/AgentSwitch/', null)).toBe(true)
    expect(matchesRepoChangedPath('/Users/yitian/Project/AgentSwitch', '/Users/yitian/Project/AgentSwitch/packages/ui', null)).toBe(true)
    expect(matchesRepoChangedPath('/Users/yitian/Project/AgentSwitch', '/Users/yitian/Project/Other', '/Users/yitian/Project/AgentSwitch')).toBe(true)
    expect(matchesRepoChangedPath('/Users/yitian/Project/AgentSwitch', '/Users/yitian/Project/AgentSwitchPro', null)).toBe(false)
    expect(matchesRepoChangedPath('', '/Users/yitian/Project/AgentSwitch', null)).toBe(false)
  })

  it('parses standalone Git window URL search params for repoPath and initialView', async () => {
    const { parseGitWindowParams } = await import('./gitSidebar')
    expect(parseGitWindowParams('?window=git&repo=%2FUsers%2Fyitian%2FProject%2FAgentSwitch&tab=history')).toEqual({
      repoPath: '/Users/yitian/Project/AgentSwitch',
      initialView: 'history'
    })
    expect(parseGitWindowParams('?window=git&repo=%2FUsers%2Fyitian%2FProject%2FAgentSwitch&tab=status')).toEqual({
      repoPath: '/Users/yitian/Project/AgentSwitch',
      initialView: 'working-copy'
    })
  })
})
