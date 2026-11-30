import type { GitBranch } from '@shared/types'

export type BranchFilterScope = 'all' | 'local' | 'remote'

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
