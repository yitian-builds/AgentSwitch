import { describe, expect, it } from 'vitest'
import { buildSingleHunkPatch, parseUnifiedDiffHunks } from './gitPatch'

const SAMPLE_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,4 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 20',
  ' const c = 3',
  '@@ -10,3 +10,4 @@ function run() {',
  '   start()',
  '+  log("running")',
  '   finish()',
  '\\ No newline at end of file'
].join('\n') + '\n'

describe('parseUnifiedDiffHunks', () => {
  it('parses file headers, multiple hunks, dual line numbers, and no-newline markers', () => {
    const parsed = parseUnifiedDiffHunks(SAMPLE_DIFF)
    expect(parsed.headerLines).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts'
    ])
    expect(parsed.hunks).toHaveLength(2)

    const [h1, h2] = parsed.hunks
    expect(h1).toMatchObject({ index: 0, oldStart: 1, oldCount: 4, newStart: 1, newCount: 4 })
    expect(h1.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual([
      ['context', 1, 1, 'const a = 1'],
      ['del', 2, null, 'const b = 2'],
      ['add', null, 2, 'const b = 20'],
      ['context', 3, 3, 'const c = 3']
    ])

    expect(h2).toMatchObject({ index: 1, oldStart: 10, oldCount: 3, newStart: 10, newCount: 4 })
    expect(h2.lines.at(-1)).toMatchObject({ kind: 'meta', raw: '\\ No newline at end of file' })
  })

  it('returns empty structure for empty diff text', () => {
    expect(parseUnifiedDiffHunks('')).toEqual({ headerLines: [], hunks: [] })
  })
})

describe('buildSingleHunkPatch', () => {
  it('constructs a valid standalone unified patch for a single selected hunk', () => {
    const parsed = parseUnifiedDiffHunks(SAMPLE_DIFF)
    const patch = buildSingleHunkPatch(parsed.headerLines, parsed.hunks[1])
    expect(patch).toBe(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -10,3 +10,4 @@ function run() {',
        '   start()',
        '+  log("running")',
        '   finish()',
        '\\ No newline at end of file',
        ''
      ].join('\n')
    )
  })

  it('returns empty string if required --- / +++ headers are missing', () => {
    const parsed = parseUnifiedDiffHunks(SAMPLE_DIFF)
    expect(buildSingleHunkPatch(['diff --git a/x b/x'], parsed.hunks[0])).toBe('')
  })
})
