import { describe, expect, it } from 'vitest'
import type { GitBranch } from '@shared/types'
import {
  buildLocalBranchMenuItems,
  buildRemoteBranchMenuItems,
  buildStashMenuItems,
  buildTagMenuItems,
  groupRemoteBranchTrees,
  shouldTriggerDoubleClickSwitch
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
