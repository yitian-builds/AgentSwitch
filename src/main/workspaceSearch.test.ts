import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildRipgrepArgs,
  DEFAULT_SEARCH_EXCLUDES,
  MAX_PREVIEW_LENGTH,
  resolveSearchEngine,
  resolveUnpackedRgPath,
  RipgrepResultAccumulator,
  truncatePreviewLine,
  utf8ByteOffsetToUtf16Index,
  WorkspaceTextSearcher
} from './workspaceSearch'

describe('workspaceSearch: resolveUnpackedRgPath', () => {
  it('rewrites POSIX app.asar paths to app.asar.unpacked', () => {
    const raw = '/Applications/AgentSwitch.app/Contents/Resources/app.asar/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg'
    expect(resolveUnpackedRgPath(raw)).toBe(
      '/Applications/AgentSwitch.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg'
    )
  })

  it('rewrites Windows app.asar paths to app.asar.unpacked', () => {
    const raw = 'C:\\Program Files\\AgentSwitch\\resources\\app.asar\\node_modules\\@vscode\\ripgrep\\bin\\rg.exe'
    expect(resolveUnpackedRgPath(raw)).toBe(
      'C:\\Program Files\\AgentSwitch\\resources\\app.asar.unpacked\\node_modules\\@vscode\\ripgrep\\bin\\rg.exe'
    )
  })

  it('is idempotent when path already points to app.asar.unpacked', () => {
    const unpacked = '/Applications/AgentSwitch.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep/bin/rg'
    expect(resolveUnpackedRgPath(unpacked)).toBe(unpacked)
  })
})

describe('workspaceSearch: buildRipgrepArgs', () => {
  it('builds default args with --json, --max-filesize 2M, --fixed-strings, --ignore-case, and default excludes', () => {
    const args = buildRipgrepArgs({
      requestId: 1,
      workspaceDir: '/repo',
      query: 'hello'
    })
    expect(args).toContain('--json')
    expect(args).toContain('--max-filesize')
    expect(args[args.indexOf('--max-filesize') + 1]).toBe('2M')
    expect(args).toContain('--ignore-case')
    expect(args).toContain('--fixed-strings')
    expect(args).not.toContain('--word-regexp')
    for (const pattern of DEFAULT_SEARCH_EXCLUDES) {
      expect(args).toContain(`!${pattern}`)
    }
    expect(args.slice(-3)).toEqual(['--', 'hello', '.'])
  })

  it('honors caseSensitive, wholeWord, regex, includeGlobs, excludeGlobs, and useDefaultExcludes=false', () => {
    const args = buildRipgrepArgs({
      requestId: 2,
      workspaceDir: '/repo',
      query: 'foo\\d+',
      caseSensitive: true,
      wholeWord: true,
      regex: true,
      useDefaultExcludes: false,
      includeGlobs: '*.ts, src/**/*.tsx',
      excludeGlobs: '*.test.ts, !already-negated.js'
    })
    expect(args).toContain('--case-sensitive')
    expect(args).not.toContain('--ignore-case')
    expect(args).toContain('--word-regexp')
    expect(args).not.toContain('--fixed-strings')
    expect(args).toContain('--no-ignore')
    expect(args).not.toContain('!node_modules')
    expect(args).toContain('*.ts')
    expect(args).toContain('src/**/*.tsx')
    expect(args).toContain('!*.test.ts')
    expect(args).toContain('!already-negated.js')
  })
})

describe('workspaceSearch: RipgrepResultAccumulator & preview truncation', () => {
  it('converts UTF-8 byte offsets accurately for CJK and emoji characters', () => {
    const line = 'const 标题 = "你好🚀foo";\n'
    const byteStart = Buffer.byteLength('const 标题 = "你好🚀', 'utf8')
    const byteEnd = byteStart + Buffer.byteLength('foo', 'utf8')
    const u16Start = utf8ByteOffsetToUtf16Index(line, byteStart)
    const u16End = utf8ByteOffsetToUtf16Index(line, byteEnd)
    expect(line.slice(u16Start, u16End)).toBe('foo')
  })

  it('parses rg --json streaming output into grouped file matches with accurate offsets', () => {
    const acc = new RipgrepResultAccumulator({ workspaceDir: '/repo' })
    const line1 = '  const 名称 = "targetValue";\n'
    const b1Start = Buffer.byteLength('  const 名称 = "', 'utf8')
    const b1End = b1Start + Buffer.byteLength('targetValue', 'utf8')

    acc.ingestJsonLine(JSON.stringify({ type: 'begin', data: { path: { text: './src/app.ts' } } }))
    acc.ingestJsonLine(JSON.stringify({
      type: 'match',
      data: {
        path: { text: './src/app.ts' },
        lines: { text: line1 },
        line_number: 12,
        submatches: [{ start: b1Start, end: b1End }]
      }
    }))
    acc.ingestJsonLine(JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'src/utils/helper.ts' },
        lines: { text: 'export const targetValue = 1\n' },
        line_number: 3,
        submatches: [{ start: 13, end: 24 }]
      }
    }))

    const snap = acc.snapshot()
    expect(snap.totalFiles).toBe(2)
    expect(snap.totalMatches).toBe(2)
    expect(snap.truncated).toBe(false)
    expect(snap.files[0].relPath).toBe('src/app.ts')
    expect(snap.files[0].name).toBe('app.ts')
    expect(snap.files[0].dir).toBe('src')
    const m0 = snap.files[0].matches[0]
    expect(m0.line).toBe(12)
    expect(m0.column).toBe(line1.indexOf('targetValue') + 1)
    expect(m0.preview.slice(m0.matchStart, m0.matchEnd)).toBe('targetValue')
  })

  it('truncates very long lines around the match to <= 200 characters', () => {
    const longPrefix = 'a'.repeat(300)
    const longSuffix = 'b'.repeat(300)
    const raw = `${longPrefix}NEEDLE${longSuffix}\n`
    const result = truncatePreviewLine(raw, 300, 306, MAX_PREVIEW_LENGTH)
    expect(result.preview.length).toBeLessThanOrEqual(MAX_PREVIEW_LENGTH)
    expect(result.preview.slice(result.matchStart, result.matchEnd)).toBe('NEEDLE')
    expect(result.preview.startsWith('…')).toBe(true)
    expect(result.preview.endsWith('…')).toBe(true)
  })

  it('enforces per-file and global match limits and marks truncated=true', () => {
    const acc = new RipgrepResultAccumulator({
      workspaceDir: '/repo',
      maxResults: 3,
      maxMatchesPerFile: 2
    })
    expect(acc.addMatch('a.ts', 1, 'hit', 0, 3)).toBe(true)
    expect(acc.addMatch('a.ts', 2, 'hit', 0, 3)).toBe(true)
    // 3rd match in a.ts hits per-file cap (2) -> skipped, truncated=true
    expect(acc.addMatch('a.ts', 3, 'hit', 0, 3)).toBe(true)
    // 1st match in b.ts hits global cap (3) -> returns false to signal stop
    expect(acc.addMatch('b.ts', 1, 'hit', 0, 3)).toBe(false)

    const snap = acc.snapshot()
    expect(snap.totalMatches).toBe(3)
    expect(snap.files[0].matches).toHaveLength(2)
    expect(snap.files[1].matches).toHaveLength(1)
    expect(snap.truncated).toBe(true)
  })
})

describe('workspaceSearch: abort, cancellation & requestId race protection', () => {
  it('cancels an earlier in-flight search when a newer search starts and discards stale results', async () => {
    let firstSignalAborted = false
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })

    const searcher = new WorkspaceTextSearcher(async (req, signal) => {
      if (req.requestId === 1) {
        signal.addEventListener('abort', () => {
          firstSignalAborted = true
        })
        await firstGate
        return {
          ok: true,
          requestId: req.requestId,
          engine: 'ripgrep',
          files: [],
          totalMatches: 99,
          totalFiles: 1,
          truncated: false
        }
      }
      return {
        ok: true,
        requestId: req.requestId,
        engine: 'ripgrep',
        files: [],
        totalMatches: 2,
        totalFiles: 1,
        truncated: false
      }
    })

    const p1 = searcher.search({ requestId: 1, workspaceDir: '/repo', query: 'slow' })
    const p2 = searcher.search({ requestId: 2, workspaceDir: '/repo', query: 'fast' })

    const r2 = await p2
    expect(firstSignalAborted).toBe(true)
    expect(r2.ok).toBe(true)
    if (r2.ok) {
      expect(r2.requestId).toBe(2)
      expect(r2.totalMatches).toBe(2)
      expect(r2.cancelled).toBeUndefined()
    }

    releaseFirst()
    const r1 = await p1
    expect(r1.ok).toBe(true)
    if (r1.ok) {
      expect(r1.cancelled).toBe(true)
      expect(r1.totalMatches).toBe(0)
    }
  })

  it('runs a real @vscode/ripgrep search on disk while respecting default excludes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentswitch-search-'))
    try {
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
      writeFileSync(join(dir, 'src', 'demo.ts'), 'export const greeting = "你好 AgentSwitch"\n')
      writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'const x = "AgentSwitch"\n')

      const engine = await resolveSearchEngine(dir)
      expect(engine.engine).toBe('ripgrep')

      const searcher = new WorkspaceTextSearcher()
      const res = await searcher.search({
        requestId: 10,
        workspaceDir: dir,
        query: 'AgentSwitch'
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.engine).toBe('ripgrep')
        expect(res.totalFiles).toBe(1)
        expect(res.totalMatches).toBe(1)
        expect(res.files[0].relPath).toBe('src/demo.ts')
        expect(res.files[0].matches[0].line).toBe(1)
        expect(res.files[0].matches[0].preview).toContain('AgentSwitch')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
