import { describe, expect, it } from 'vitest'
import {
  applyRevertHunkToText,
  computeGitDiff,
  findAdjacentHunk
} from './editorGitDiff'

describe('computeGitDiff', () => {
  it('returns empty summary when file is unchanged, non-repo, or binary/too-large', () => {
    const text = 'line 1\nline 2\nline 3\n'
    expect(computeGitDiff(text, text, 'modified')).toEqual({ hunks: [], addedCount: 0, deletedCount: 0 })
    expect(computeGitDiff(null, text, 'not-a-repo')).toEqual({ hunks: [], addedCount: 0, deletedCount: 0 })
    expect(computeGitDiff(null, text, 'binary-or-too-large')).toEqual({ hunks: [], addedCount: 0, deletedCount: 0 })
  })

  it('normalizes CRLF line endings so unchanged CRLF files produce no false diffs', () => {
    expect(computeGitDiff('a\r\nb\r\n', 'a\nb\n', 'modified')).toEqual({ hunks: [], addedCount: 0, deletedCount: 0 })
  })

  it('marks all lines as added for an untracked file', () => {
    const res = computeGitDiff('', 'alpha\nbeta\ngamma', 'untracked')
    expect(res.addedCount).toBe(3)
    expect(res.deletedCount).toBe(0)
    expect(res.hunks).toHaveLength(1)
    expect(res.hunks[0]).toMatchObject({
      type: 'added',
      startLine: 1,
      endLine: 3,
      oldLines: [],
      newLines: ['alpha', 'beta', 'gamma']
    })
  })

  it('detects pure added, pure deleted, and modified hunks accurately', () => {
    const head = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n') + '\n'
    const curr = ['a', 'b-mod', 'c', 'added-1', 'added-2', 'd', 'f'].join('\n') + '\n'
    const res = computeGitDiff(head, curr, 'modified')

    expect(res.hunks).toHaveLength(3)
    expect(res.hunks[0]).toMatchObject({ type: 'modified', startLine: 2, endLine: 2, oldLines: ['b'], newLines: ['b-mod'] })
    expect(res.hunks[1]).toMatchObject({ type: 'added', startLine: 4, endLine: 5, oldLines: [], newLines: ['added-1', 'added-2'] })
    expect(res.hunks[2]).toMatchObject({ type: 'deleted', startLine: 6, endLine: 6, deletedAtTop: false, oldLines: ['e'], newLines: [] })
    expect(res.addedCount).toBe(3)
    expect(res.deletedCount).toBe(2)
  })

  it('marks top-of-file deletions with deletedAtTop=true at line 1', () => {
    const head = ['header', 'body-1', 'body-2'].join('\n') + '\n'
    const curr = ['body-1', 'body-2'].join('\n') + '\n'
    const res = computeGitDiff(head, curr, 'modified')
    expect(res.hunks).toHaveLength(1)
    expect(res.hunks[0]).toMatchObject({
      type: 'deleted',
      startLine: 1,
      endLine: 1,
      deletedAtTop: true,
      oldLines: ['header']
    })
  })
})

describe('findAdjacentHunk', () => {
  const hunks = [
    { id: '1', type: 'modified' as const, startLine: 3, endLine: 4, oldLines: ['x'], newLines: ['y'] },
    { id: '2', type: 'added' as const, startLine: 10, endLine: 12, oldLines: [], newLines: ['a', 'b', 'c'] },
    { id: '3', type: 'deleted' as const, startLine: 20, endLine: 20, oldLines: ['old'], newLines: [] }
  ]

  it('returns null when there are no hunks', () => {
    expect(findAdjacentHunk([], 5, 'next')).toBeNull()
    expect(findAdjacentHunk([], 5, 'prev')).toBeNull()
  })

  it('jumps forward and wraps around to the first hunk', () => {
    expect(findAdjacentHunk(hunks, 1, 'next')?.id).toBe('1')
    expect(findAdjacentHunk(hunks, 3, 'next')?.id).toBe('2')
    expect(findAdjacentHunk(hunks, 15, 'next')?.id).toBe('3')
    expect(findAdjacentHunk(hunks, 20, 'next')?.id).toBe('1')
  })

  it('jumps backward and wraps around to the last hunk', () => {
    expect(findAdjacentHunk(hunks, 25, 'prev')?.id).toBe('3')
    expect(findAdjacentHunk(hunks, 20, 'prev')?.id).toBe('2')
    expect(findAdjacentHunk(hunks, 10, 'prev')?.id).toBe('1')
    expect(findAdjacentHunk(hunks, 3, 'prev')?.id).toBe('3')
    expect(findAdjacentHunk(hunks, 1, 'prev')?.id).toBe('3')
  })
})

describe('applyRevertHunkToText', () => {
  it('reverts a modified hunk back to HEAD lines exactly', () => {
    const head = ['one', 'two', 'three', 'four'].join('\n') + '\n'
    const curr = ['one', 'TWO-A', 'TWO-B', 'four'].join('\n') + '\n'
    const { hunks } = computeGitDiff(head, curr, 'modified')
    expect(hunks).toHaveLength(1)
    expect(applyRevertHunkToText(curr, hunks[0])).toBe(head)
  })

  it('reverts an added hunk in the middle and at the end of a file', () => {
    const head = ['a', 'b', 'c'].join('\n') + '\n'
    const currMid = ['a', 'inserted-1', 'inserted-2', 'b', 'c'].join('\n') + '\n'
    const midDiff = computeGitDiff(head, currMid, 'modified')
    expect(applyRevertHunkToText(currMid, midDiff.hunks[0])).toBe(head)

    const headNoTrail = ['a', 'b'].join('\n')
    const currEnd = ['a', 'b', 'c', 'd'].join('\n')
    const endDiff = computeGitDiff(headNoTrail, currEnd, 'modified')
    expect(applyRevertHunkToText(currEnd, endDiff.hunks[0])).toBe(headNoTrail)
  })

  it('reverts a deleted hunk in the middle and at the top of a file', () => {
    const head = ['first', 'second', 'third', 'fourth'].join('\n') + '\n'
    const currMid = ['first', 'fourth'].join('\n') + '\n'
    const midDiff = computeGitDiff(head, currMid, 'modified')
    expect(applyRevertHunkToText(currMid, midDiff.hunks[0])).toBe(head)

    const currTop = ['second', 'third', 'fourth'].join('\n') + '\n'
    const topDiff = computeGitDiff(head, currTop, 'modified')
    expect(applyRevertHunkToText(currTop, topDiff.hunks[0])).toBe(head)
  })
})
