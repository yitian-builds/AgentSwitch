import type { GitBranch, GitTag } from '@shared/types'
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

export const GIT_TAGS_DEFAULT_COLLAPSE_THRESHOLD = 5

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

interface ParsedSemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemVerTag(name: string): ParsedSemVer | null {
  const match = /^[vV]?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(name.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    prerelease: match[4] ? match[4].split('.') : []
  }
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  // According to SemVer, a normal version has higher precedence than a pre-release version.
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const idA = a[i]
    const idB = b[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    if (idA === idB) continue
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) return Number(idA) - Number(idB)
    if (numA) return -1
    if (numB) return 1
    return idA.localeCompare(idB)
  }
  return 0
}

/**
 * Compares two Git tag names in descending SemVer / natural numeric order so latest releases
 * (e.g. `v0.1.14`, `v0.1.13`, ..., `v0.1.10`, `v0.1.9`, ..., `v0.1.2`) appear at the top.
 */
export function compareGitTagNamesDesc(a: string, b: string): number {
  if (a === b) return 0
  const semA = parseSemVerTag(a)
  const semB = parseSemVerTag(b)
  if (semA && semB) {
    if (semA.major !== semB.major) return semB.major - semA.major
    if (semA.minor !== semB.minor) return semB.minor - semA.minor
    if (semA.patch !== semB.patch) return semB.patch - semA.patch
    const pre = comparePrerelease(semB.prerelease, semA.prerelease)
    if (pre !== 0) return pre
  } else if (semA && !semB) {
    return -1
  } else if (!semA && semB) {
    return 1
  }
  return naturalCollator.compare(b, a)
}

/**
 * Sorts Git tags in descending SemVer / natural version order, falling back to tag timestamp
 * and natural numeric comparison for non-version tags.
 */
export function sortGitTagsDesc<T extends Pick<GitTag, 'name' | 'timestamp'>>(tags: readonly T[]): T[] {
  return [...tags].sort((a, b) => {
    const semA = parseSemVerTag(a.name)
    const semB = parseSemVerTag(b.name)
    if (semA || semB) {
      return compareGitTagNamesDesc(a.name, b.name)
    }
    if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) {
      return b.timestamp - a.timestamp
    }
    return compareGitTagNamesDesc(a.name, b.name)
  })
}

/**
 * Determines whether the `tags` sidebar section should be expanded:
 * - Always expanded while a non-empty filter query has matching tags.
 * - If the user explicitly toggled the section, respects `userOverrideExpanded`.
 * - Otherwise auto-collapses when `totalTagCount > 5`.
 */
export function isGitTagsSectionExpanded({
  totalTagCount,
  searching,
  matchedTagCount,
  userOverrideExpanded
}: {
  totalTagCount: number
  searching: boolean
  matchedTagCount: number
  userOverrideExpanded: boolean | null
}): boolean {
  if (searching) return matchedTagCount > 0
  if (userOverrideExpanded !== null) return userOverrideExpanded
  return totalTagCount <= GIT_TAGS_DEFAULT_COLLAPSE_THRESHOLD
}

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

/**
 * Checks whether a broadcast `git:repo-changed` path matches the current project directory
 * or resolved repository root path (handling trailing slashes and subdirectories).
 */
export function matchesRepoChangedPath(
  changedRepoPath: string,
  currentDir: string | null,
  currentRepoPath: string | null
): boolean {
  const normChanged = changedRepoPath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normChanged) return false
  for (const candidate of [currentRepoPath, currentDir]) {
    if (!candidate) continue
    const normCandidate = candidate.replace(/\\/g, '/').replace(/\/+$/, '')
    if (
      normCandidate === normChanged ||
      normCandidate.startsWith(normChanged + '/') ||
      normChanged.startsWith(normCandidate + '/')
    ) {
      return true
    }
  }
  return false
}

/**
 * Parses URL search parameters for standalone Git workbench windows (`?window=git&repo=...&tab=history|status`).
 */
export type GitWorkbenchViewMode = 'working-copy' | 'history'

export function parseGitWindowParams(search: string): {
  repoPath: string
  initialView: GitWorkbenchViewMode
} {
  const params = new URLSearchParams(search)
  const repoPath = (params.get('repo') ?? '').trim()
  const tab = params.get('tab')
  const initialView: GitWorkbenchViewMode = tab === 'status' ? 'working-copy' : 'history'
  return { repoPath, initialView }
}
