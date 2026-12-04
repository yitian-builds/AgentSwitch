import type { GitBranch } from '@shared/types'

export type BranchFilterScope = 'all' | 'local' | 'remote'
export type BranchViewMode = 'tree' | 'flat'

export function splitBranchName(name: string): { prefix: string | null; leaf: string } {
  const start = name.lastIndexOf('/') + 1
  return { prefix: start ? name.slice(0, start) : null, leaf: name.slice(start) }
}

export function isInvalidBranchName(name: string): boolean {
  return (
    name === 'HEAD' ||
    /^-|[\s\x00-\x1f\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(name) ||
    name.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  )
}

export interface BranchCapabilities {
  isCurrent: boolean
  isLocal: boolean
  localName: string
  alreadyLocal: boolean
  canSwitch: boolean
  canMerge: boolean
  canRename: boolean
  canSetUpstream: boolean
  canDelete: boolean
}

export type BranchTreeNode =
  | { kind: 'branch'; branch: GitBranch; displayName: string }
  | { kind: 'folder'; id: string; name: string; branchCount: number; children: BranchTreeNode[] }

/** Filters branches by scope and search query, ordering current branch first, then local, then remote. */
export function filterBranches(
  branches: readonly GitBranch[],
  query: string,
  scope: BranchFilterScope,
  currentBranch: string | null
): GitBranch[] {
  const q = query.trim().toLowerCase()
  const filtered = branches.filter((b) => {
    if (scope === 'local' && b.remote !== null) return false
    if (scope === 'remote' && b.remote === null) return false
    if (q && !b.name.toLowerCase().includes(q)) return false
    return true
  })
  return filtered.sort((a, b) => {
    const aCur = a.remote === null && a.name === currentBranch ? 0 : 1
    const bCur = b.remote === null && b.name === currentBranch ? 0 : 1
    if (aCur !== bCur) return aCur - bCur
    const aKind = a.remote === null ? 0 : 1
    const bKind = b.remote === null ? 0 : 1
    if (aKind !== bKind) return aKind - bKind
    return a.name.localeCompare(b.name)
  })
}

/** Resolves allowed management actions for a branch row in the Branch Manager. */
export function getBranchCapabilities(
  branch: GitBranch,
  currentBranch: string | null,
  localNames: ReadonlySet<string>
): BranchCapabilities {
  const isLocal = branch.remote === null
  const localName = isLocal ? branch.name : branch.name.slice(branch.remote!.length + 1)
  const isCurrent = isLocal && branch.name === currentBranch
  const alreadyLocal = !isLocal && localNames.has(localName)
  return {
    isCurrent,
    isLocal,
    localName,
    alreadyLocal,
    canSwitch: !isCurrent,
    canMerge: !isCurrent && !!currentBranch,
    canRename: isLocal,
    canSetUpstream: isLocal,
    canDelete: !isCurrent
  }
}

interface MutableFolder {
  id: string
  name: string
  folders: Map<string, MutableFolder>
  branches: { branch: GitBranch; displayName: string }[]
}

function finalizeFolder(folder: MutableFolder, currentBranch: string | null): BranchTreeNode[] {
  const flatBranches: BranchTreeNode[] = folder.branches
    .sort((a, b) => {
      const aCur = a.branch.remote === null && a.branch.name === currentBranch ? 0 : 1
      const bCur = b.branch.remote === null && b.branch.name === currentBranch ? 0 : 1
      if (aCur !== bCur) return aCur - bCur
      return a.displayName.localeCompare(b.displayName)
    })
    .map((entry) => ({ kind: 'branch', branch: entry.branch, displayName: entry.displayName }))

  const subFolders: BranchTreeNode[] = [...folder.folders.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((sub) => {
      const children = finalizeFolder(sub, currentBranch)
      const branchCount = countTreeBranches(children)
      return { kind: 'folder', id: sub.id, name: sub.name, branchCount, children }
    })

  return [...flatBranches, ...subFolders]
}

function countTreeBranches(nodes: readonly BranchTreeNode[]): number {
  let count = 0
  for (const node of nodes) {
    count += node.kind === 'branch' ? 1 : node.branchCount
  }
  return count
}

/**
 * Builds a collapsible `/` prefix directory tree for a list of branches (e.g. local or remote group).
 * Branches without `/` remain at the top level; branches with `/` nest under prefix folders.
 */
export function buildBranchTree(
  branches: readonly GitBranch[],
  currentBranch: string | null,
  idPrefix = ''
): BranchTreeNode[] {
  const root: MutableFolder = { id: idPrefix, name: '', folders: new Map(), branches: [] }
  for (const branch of branches) {
    const segments = branch.name.split('/').filter(Boolean)
    if (segments.length <= 1) {
      root.branches.push({ branch, displayName: branch.name })
      continue
    }
    let cursor = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      let next = cursor.folders.get(seg)
      if (!next) {
        const nextId = cursor.id ? `${cursor.id}/${seg}` : seg
        next = { id: nextId, name: seg, folders: new Map(), branches: [] }
        cursor.folders.set(seg, next)
      }
      cursor = next
    }
    cursor.branches.push({ branch, displayName: segments[segments.length - 1] })
  }
  return finalizeFolder(root, currentBranch)
}

/** Collects all folder IDs in a branch tree (used to auto-expand matching folders during search). */
export function collectBranchFolderIds(nodes: readonly BranchTreeNode[]): string[] {
  const ids: string[] = []
  const visit = (items: readonly BranchTreeNode[]) => {
    for (const item of items) {
      if (item.kind === 'folder') {
        ids.push(item.id)
        visit(item.children)
      }
    }
  }
  visit(nodes)
  return ids
}
