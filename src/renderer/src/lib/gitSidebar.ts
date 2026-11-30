import type { GitBranch } from '@shared/types'
import { buildBranchTree, type BranchTreeNode } from './gitBranches'

export type GitSidebarActionId =
  | 'switch'
  | 'checkoutRemote'
  | 'createBranch'
  | 'merge'
  | 'rename'
  | 'setUpstream'
  | 'copyName'
  | 'deleteLocal'
  | 'deleteRemote'
  | 'checkoutTag'
  | 'createBranchFromTag'
  | 'pushTag'
  | 'deleteTag'
  | 'editRemote'
  | 'removeRemote'
  | 'stashApply'
  | 'stashPop'
  | 'stashDrop'

export type GitSidebarMenuItem =
  | { kind: 'item'; id: GitSidebarActionId; destructive?: boolean }
  | { kind: 'divider' }

/** Builds SourceTree-style context menu items for a local branch based on whether it is currently checked out. */
export function buildLocalBranchMenuItems(
  branch: Pick<GitBranch, 'name' | 'remote'>,
  currentBranch: string | null
): GitSidebarMenuItem[] {
  const isCurrent = branch.remote === null && branch.name === currentBranch
  const items: GitSidebarMenuItem[] = []
  if (!isCurrent) items.push({ kind: 'item', id: 'switch' })
  items.push({ kind: 'item', id: 'createBranch' })
  if (!isCurrent && currentBranch) items.push({ kind: 'item', id: 'merge' })
  items.push(
    { kind: 'divider' },
    { kind: 'item', id: 'rename' },
    { kind: 'item', id: 'setUpstream' },
    { kind: 'divider' },
    { kind: 'item', id: 'copyName' }
  )
  if (!isCurrent) items.push({ kind: 'item', id: 'deleteLocal', destructive: true })
  return items
}

/** Builds context menu items for a remote-tracking branch. */
export function buildRemoteBranchMenuItems(currentBranch: string | null): GitSidebarMenuItem[] {
  const items: GitSidebarMenuItem[] = [
    { kind: 'item', id: 'checkoutRemote' },
    { kind: 'item', id: 'createBranch' }
  ]
  if (currentBranch) items.push({ kind: 'item', id: 'merge' })
  items.push(
    { kind: 'divider' },
    { kind: 'item', id: 'copyName' },
    { kind: 'item', id: 'deleteRemote', destructive: true }
  )
  return items
}

/** Builds context menu items for a Git tag. */
export function buildTagMenuItems(hasRemotes: boolean): GitSidebarMenuItem[] {
  const items: GitSidebarMenuItem[] = [
    { kind: 'item', id: 'checkoutTag' },
    { kind: 'item', id: 'createBranchFromTag' },
    { kind: 'divider' },
    { kind: 'item', id: 'copyName' }
  ]
  if (hasRemotes) items.push({ kind: 'item', id: 'pushTag' })
  items.push({ kind: 'item', id: 'deleteTag', destructive: true })
  return items
}

/** Builds context menu items for a Git stash entry. */
export function buildStashMenuItems(): GitSidebarMenuItem[] {
  return [
    { kind: 'item', id: 'stashApply' },
    { kind: 'item', id: 'stashPop' },
    { kind: 'divider' },
    { kind: 'item', id: 'stashDrop', destructive: true }
  ]
}

/** Returns true if double-clicking this branch row should trigger a branch switch / remote checkout. */
export function shouldTriggerDoubleClickSwitch(
  branch: Pick<GitBranch, 'name' | 'remote'>,
  currentBranch: string | null,
  disabled: boolean
): boolean {
  if (disabled) return false
  if (branch.remote === null && branch.name === currentBranch) return false
  return true
}

export interface RemoteBranchGroup {
  remote: string
  branches: GitBranch[]
  tree: BranchTreeNode[]
}

/**
 * Groups remote branches by remote name (e.g. `origin`) and builds a `/` prefix tree inside each
 * remote using branch names stripped of their `<remote>/` prefix for clean display.
 */
export function groupRemoteBranchTrees(
  branches: readonly GitBranch[],
  remoteNames: readonly string[],
  query: string
): RemoteBranchGroup[] {
  const q = query.trim().toLowerCase()
  const byRemote = new Map<string, GitBranch[]>()
  for (const name of remoteNames) byRemote.set(name, [])
  for (const branch of branches) {
    if (branch.remote === null) continue
    if (q && !branch.name.toLowerCase().includes(q)) continue
    const list = byRemote.get(branch.remote) ?? []
    list.push(branch)
    byRemote.set(branch.remote, list)
  }

  const out: RemoteBranchGroup[] = []
  for (const [remote, list] of byRemote) {
    if (q && list.length === 0) continue
    const stripped = list.map((b) => ({
      ...b,
      name: b.name.startsWith(remote + '/') ? b.name.slice(remote.length + 1) : b.name
    }))
    const tree = restoreRemoteFullNames(buildBranchTree(stripped, null, `remote:${remote}`), remote)
    out.push({ remote, branches: list, tree })
  }
  return out
}

function restoreRemoteFullNames(nodes: BranchTreeNode[], remote: string): BranchTreeNode[] {
  return nodes.map((node) => {
    if (node.kind === 'folder') {
      return { ...node, children: restoreRemoteFullNames(node.children, remote) }
    }
    const fullName = node.branch.name.startsWith(remote + '/')
      ? node.branch.name
      : `${remote}/${node.branch.name}`
    return { ...node, branch: { ...node.branch, name: fullName } }
  })
}
