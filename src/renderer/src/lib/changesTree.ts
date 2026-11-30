import type { FileChange } from '@shared/types'

export type ChangesViewMode = 'tree' | 'list'

export interface StagedUnstagedSplit {
  staged: FileChange[]
  unstaged: FileChange[]
}

export type ChangesTreeNode =
  | { kind: 'file'; name: string; file: FileChange }
  | { kind: 'dir'; path: string; name: string; fileCount: number; files: FileChange[]; children: ChangesTreeNode[] }

/** Splits non-conflicted FileChanges into Staged and Unstaged (tracked unstaged + untracked) groups. */
export function splitStagedUnstaged(files: readonly FileChange[]): StagedUnstagedSplit {
  const staged: FileChange[] = []
  const unstaged: FileChange[] = []
  for (const file of files) {
    if (file.conflicted) continue
    if (file.stagedChange) {
      staged.push({ ...file, ...file.stagedChange })
    }
    if (file.unstagedChange) {
      unstaged.push({ ...file, ...file.unstagedChange })
    }
  }
  return { staged, unstaged }
}

interface MutableDir {
  name: string
  path: string
  dirs: Map<string, MutableDir>
  files: { name: string; file: FileChange }[]
}

function compactAndFinalize(dir: MutableDir): ChangesTreeNode[] {
  const subDirs: ChangesTreeNode[] = [...dir.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((sub) => {
      // Compact single-child directory chains (e.g. src -> renderer -> components => src/renderer/components).
      let current = sub
      const names = [sub.name]
      while (current.files.length === 0 && current.dirs.size === 1) {
        const onlyChild = current.dirs.values().next().value!
        names.push(onlyChild.name)
        current = onlyChild
      }
      const children = compactAndFinalize(current)
      const allFiles = collectDescendantFiles(children)
      return {
        kind: 'dir',
        path: current.path,
        name: names.join('/'),
        fileCount: allFiles.length,
        files: allFiles,
        children
      }
    })

  const fileNodes: ChangesTreeNode[] = dir.files
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ kind: 'file', name: entry.name, file: entry.file }))

  return [...subDirs, ...fileNodes]
}

function collectDescendantFiles(nodes: readonly ChangesTreeNode[]): FileChange[] {
  const out: FileChange[] = []
  for (const node of nodes) {
    if (node.kind === 'file') out.push(node.file)
    else out.push(...node.files)
  }
  return out
}

/** Builds a collapsible directory tree from FileChange relative paths with single-child path compaction. */
export function buildChangesTree(files: readonly FileChange[]): ChangesTreeNode[] {
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] }
  for (const file of files) {
    const parts = file.path.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push({ name: parts[0] ?? file.path, file })
      continue
    }
    let cursor = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      let next = cursor.dirs.get(seg)
      if (!next) {
        const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg
        next = { name: seg, path: nextPath, dirs: new Map(), files: [] }
        cursor.dirs.set(seg, next)
      }
      cursor = next
    }
    cursor.files.push({ name: parts[parts.length - 1], file })
  }
  return compactAndFinalize(root)
}
