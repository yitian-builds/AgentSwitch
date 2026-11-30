import { describe, expect, it } from 'vitest'
import type { FileChange } from '@shared/types'
import { buildChangesTree, splitStagedUnstaged } from './changesTree'

function makeChange(path: string, overrides: Partial<FileChange> = {}): FileChange {
  return {
    path,
    abs: `/repo/${path}`,
    status: 'M',
    added: 2,
    removed: 1,
    diff: '',
    ...overrides
  }
}

describe('splitStagedUnstaged', () => {
  it('separates staged, unstaged, and untracked files while skipping conflicted entries', () => {
    const files: FileChange[] = [
      makeChange('src/a.ts', {
        stagedChange: { status: 'M', added: 5, removed: 1, diff: 'staged' },
        unstagedChange: { status: 'M', added: 2, removed: 0, diff: 'unstaged' }
      }),
      makeChange('src/new.ts', {
        status: 'U',
        unstagedChange: { status: 'U', added: 10, removed: 0, diff: 'untracked' }
      }),
      makeChange('src/staged-only.ts', {
        stagedChange: { status: 'A', added: 4, removed: 0, diff: 'added' }
      }),
      makeChange('src/conflict.ts', {
        conflicted: true,
        unstagedChange: { status: 'M', added: 1, removed: 1, diff: 'conflict' }
      })
    ]

    const split = splitStagedUnstaged(files)
    expect(split.staged.map((f) => f.path)).toEqual(['src/a.ts', 'src/staged-only.ts'])
    expect(split.unstaged.map((f) => f.path)).toEqual(['src/a.ts', 'src/new.ts'])
    expect(split.staged[0].added).toBe(5)
    expect(split.unstaged[0].added).toBe(2)
    expect(split.unstaged[1].status).toBe('U')
  })
})

describe('buildChangesTree', () => {
  it('compacts consecutive single-child directories and collects all descendant files', () => {
    const files = [
      makeChange('README.md'),
      makeChange('src/renderer/components/ChangesPanel.tsx'),
      makeChange('src/renderer/components/GitBranchMenu.tsx'),
      makeChange('src/main/gitOps.ts')
    ]

    const tree = buildChangesTree(files)
    expect(tree.map((n) => (n.kind === 'dir' ? `${n.name}(${n.fileCount})` : n.name))).toEqual([
      'src(3)',
      'README.md'
    ])

    const srcDir = tree[0]
    expect(srcDir.kind).toBe('dir')
    if (srcDir.kind === 'dir') {
      expect(srcDir.children.map((c) => (c.kind === 'dir' ? `${c.name}(${c.fileCount})` : c.name))).toEqual([
        'main(1)',
        'renderer/components(2)'
      ])
      const compDir = srcDir.children[1]
      expect(compDir.kind).toBe('dir')
      if (compDir.kind === 'dir') {
        expect(compDir.path).toBe('src/renderer/components')
        expect(compDir.files.map((f) => f.path)).toEqual([
          'src/renderer/components/ChangesPanel.tsx',
          'src/renderer/components/GitBranchMenu.tsx'
        ])
      }
    }
  })
})
