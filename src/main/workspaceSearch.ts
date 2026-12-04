import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import {
  EDITOR_MAX_BYTES,
  isKnownBinaryPath,
  type WorkspaceSearchFileGroup,
  type WorkspaceSearchMatch,
  type WorkspaceSearchRequest,
  type WorkspaceSearchResponse,
  type WorkspaceSearchResult
} from '@shared/editor'
import { findOnPath, getBaseEnv } from './shellEnv'

export const DEFAULT_MAX_RESULTS = 2000
export const DEFAULT_MAX_MATCHES_PER_FILE = 100
export const MAX_PREVIEW_LENGTH = 200
export const MAX_SEARCH_FILE_SIZE_ARG = '2M'

export const DEFAULT_SEARCH_EXCLUDES: readonly string[] = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'target',
  'vendor',
  '.venv',
  '__pycache__',
  '.DS_Store',
  '*.min.js',
  '*.min.css',
  '*.map',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock'
]

const DEFAULT_EXCLUDE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'target',
  'vendor',
  '.venv',
  '__pycache__'
])

const DEFAULT_EXCLUDE_FILES = new Set([
  '.DS_Store',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock'
])

/**
 * Resolve Electron asar-packed binary paths to their unpacked counterparts.
 * When packaged with `asarUnpack`, binaries inside `app.asar` cannot be spawned
 * directly and must be invoked from `app.asar.unpacked`.
 */
export function resolveUnpackedRgPath(rawPath: string): string {
  if (!rawPath) return rawPath
  if (/app\.asar\.unpacked(?:[/\\]|$)/.test(rawPath)) return rawPath
  return rawPath.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1')
}

export function splitGlobInput(raw?: string): string[] {
  if (!raw) return []
  return raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export function buildRipgrepArgs(req: WorkspaceSearchRequest): string[] {
  const maxPerFile = Math.max(1, req.maxMatchesPerFile ?? DEFAULT_MAX_MATCHES_PER_FILE)
  const args: string[] = [
    '--json',
    '--line-number',
    '--column',
    '--max-filesize',
    MAX_SEARCH_FILE_SIZE_ARG,
    '--max-count',
    String(maxPerFile)
  ]

  if (req.caseSensitive) args.push('--case-sensitive')
  else args.push('--ignore-case')

  if (req.wholeWord) args.push('--word-regexp')
  if (!req.regex) args.push('--fixed-strings')

  if (req.useDefaultExcludes !== false) {
    for (const pattern of DEFAULT_SEARCH_EXCLUDES) {
      args.push('--glob', `!${pattern}`)
    }
  } else {
    args.push('--no-ignore', '--glob', '!.git')
  }

  for (const glob of splitGlobInput(req.includeGlobs)) {
    args.push('--glob', glob)
  }

  for (const glob of splitGlobInput(req.excludeGlobs)) {
    args.push('--glob', glob.startsWith('!') ? glob : `!${glob}`)
  }

  args.push('--', req.query, '.')
  return args
}

/** Convert a UTF-8 byte offset (as emitted by ripgrep --json) to a JS UTF-16 index. */
export function utf8ByteOffsetToUtf16Index(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0
  const buf = Buffer.from(text, 'utf8')
  const clamped = Math.min(byteOffset, buf.length)
  return buf.subarray(0, clamped).toString('utf8').length
}

/**
 * Strip trailing line breaks and leading indentation for compact UI previews,
 * then center a window around the match if the line exceeds `maxLen` characters.
 */
export function truncatePreviewLine(
  rawLine: string,
  matchStart: number,
  matchEnd: number,
  maxLen = MAX_PREVIEW_LENGTH
): { preview: string; matchStart: number; matchEnd: number } {
  const stripped = rawLine.replace(/\r?\n$/, '')
  const leadingMatch = /^[ \t]+/.exec(stripped)
  const leadingTrim = leadingMatch ? leadingMatch[0].length : 0
  const trimmed = stripped.slice(leadingTrim)
  const relStart = Math.max(0, Math.min(trimmed.length, matchStart - leadingTrim))
  const relEnd = Math.max(relStart, Math.min(trimmed.length, matchEnd - leadingTrim))

  if (trimmed.length <= maxLen) {
    return { preview: trimmed, matchStart: relStart, matchEnd: relEnd }
  }

  const matchLen = relEnd - relStart
  const contextBudget = Math.max(20, maxLen - Math.min(matchLen, Math.floor(maxLen * 0.6)))
  const leftContext = Math.floor(contextBudget * 0.35)
  let sliceStart = Math.max(0, relStart - leftContext)
  let sliceEnd = sliceStart + maxLen

  if (sliceEnd > trimmed.length) {
    sliceEnd = trimmed.length
    sliceStart = Math.max(0, sliceEnd - maxLen)
  }

  const hasPrefix = sliceStart > 0
  const hasSuffix = sliceEnd < trimmed.length
  const prefix = hasPrefix ? '…' : ''
  const suffix = hasSuffix ? '…' : ''
  const innerBudget = Math.max(1, maxLen - prefix.length - suffix.length)
  const adjustedEnd = Math.min(trimmed.length, sliceStart + innerBudget)
  const preview = prefix + trimmed.slice(sliceStart, adjustedEnd) + suffix

  const nextStart = Math.max(
    prefix.length,
    Math.min(preview.length - suffix.length, relStart - sliceStart + prefix.length)
  )
  const nextEnd = Math.max(
    nextStart,
    Math.min(preview.length - suffix.length, relEnd - sliceStart + prefix.length)
  )

  return { preview, matchStart: nextStart, matchEnd: nextEnd }
}

function toPosixRelative(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function makeFileGroup(workspaceDir: string, relPath: string): WorkspaceSearchFileGroup {
  const posixRel = toPosixRelative(relPath)
  const slash = posixRel.lastIndexOf('/')
  const name = slash >= 0 ? posixRel.slice(slash + 1) : posixRel
  const dir = slash >= 0 ? posixRel.slice(0, slash) : ''
  return {
    path: resolve(workspaceDir, posixRel),
    relPath: posixRel,
    name,
    dir,
    matches: []
  }
}

export interface AccumulatorOptions {
  workspaceDir: string
  maxResults?: number
  maxMatchesPerFile?: number
}

export class RipgrepResultAccumulator {
  private readonly workspaceDir: string
  private readonly maxResults: number
  private readonly maxMatchesPerFile: number
  private readonly byRelPath = new Map<string, WorkspaceSearchFileGroup>()
  private totalMatches = 0
  private truncated = false

  constructor(options: AccumulatorOptions) {
    this.workspaceDir = options.workspaceDir
    this.maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_RESULTS)
    this.maxMatchesPerFile = Math.max(1, options.maxMatchesPerFile ?? DEFAULT_MAX_MATCHES_PER_FILE)
  }

  isAtGlobalLimit(): boolean {
    return this.totalMatches >= this.maxResults
  }

  addMatch(
    relPath: string,
    line: number,
    lineText: string,
    utf16Start: number,
    utf16End: number
  ): boolean {
    if (this.totalMatches >= this.maxResults) {
      this.truncated = true
      return false
    }
    const posixRel = toPosixRelative(relPath)
    let group = this.byRelPath.get(posixRel)
    if (!group) {
      group = makeFileGroup(this.workspaceDir, posixRel)
      this.byRelPath.set(posixRel, group)
    }
    if (group.matches.length >= this.maxMatchesPerFile) {
      this.truncated = true
      return true
    }

    const previewInfo = truncatePreviewLine(lineText, utf16Start, utf16End, MAX_PREVIEW_LENGTH)
    const match: WorkspaceSearchMatch = {
      line,
      column: utf16Start + 1,
      length: Math.max(1, utf16End - utf16Start),
      preview: previewInfo.preview,
      matchStart: previewInfo.matchStart,
      matchEnd: previewInfo.matchEnd
    }
    group.matches.push(match)
    this.totalMatches += 1
    return this.totalMatches < this.maxResults
  }

  /**
   * Parse a single NDJSON line emitted by `rg --json`.
   * Returns `false` when the global match cap has been reached so the caller can terminate `rg` early.
   */
  ingestJsonLine(rawLine: string): boolean {
    const trimmed = rawLine.trim()
    if (!trimmed) return !this.isAtGlobalLimit()
    let parsed: {
      type?: string
      data?: {
        path?: { text?: string }
        lines?: { text?: string }
        line_number?: number
        submatches?: Array<{ start?: number; end?: number }>
      }
    }
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return !this.isAtGlobalLimit()
    }
    if (parsed.type !== 'match' || !parsed.data) return !this.isAtGlobalLimit()
    const relPath = parsed.data.path?.text
    const lineText = parsed.data.lines?.text
    const lineNumber = parsed.data.line_number
    const submatches = parsed.data.submatches
    if (typeof relPath !== 'string' || typeof lineText !== 'string' || typeof lineNumber !== 'number') {
      return !this.isAtGlobalLimit()
    }
    if (!Array.isArray(submatches) || submatches.length === 0) {
      return this.addMatch(relPath, lineNumber, lineText, 0, 0)
    }
    for (const sub of submatches) {
      const startUtf16 = utf8ByteOffsetToUtf16Index(lineText, sub.start ?? 0)
      const endUtf16 = utf8ByteOffsetToUtf16Index(lineText, sub.end ?? (sub.start ?? 0))
      const keepGoing = this.addMatch(relPath, lineNumber, lineText, startUtf16, endUtf16)
      if (!keepGoing) return false
    }
    return true
  }

  snapshot(): {
    files: WorkspaceSearchFileGroup[]
    totalMatches: number
    totalFiles: number
    truncated: boolean
  } {
    const files = Array.from(this.byRelPath.values())
    return {
      files,
      totalMatches: this.totalMatches,
      totalFiles: files.length,
      truncated: this.truncated
    }
  }
}

export interface SearchEngineCandidate {
  engine: WorkspaceSearchResponse['engine']
  binary: string
}

let cachedBundledRgPath: string | null | undefined

async function loadBundledRgPath(): Promise<string | null> {
  if (cachedBundledRgPath !== undefined) return cachedBundledRgPath
  try {
    const ripgrepPkg = '@vscode/ripgrep'
    const mod = (await import(ripgrepPkg)) as { rgPath?: string }
    if (typeof mod?.rgPath === 'string' && mod.rgPath) {
      const resolved = resolveUnpackedRgPath(mod.rgPath)
      if (existsSync(resolved)) {
        cachedBundledRgPath = resolved
        return resolved
      }
    }
  } catch {
    /* optional or missing in some environments; fall back cleanly */
  }
  cachedBundledRgPath = null
  return null
}

export async function resolveSearchEngine(workspaceDir: string): Promise<SearchEngineCandidate> {
  const bundled = await loadBundledRgPath()
  if (bundled) return { engine: 'ripgrep', binary: bundled }
  const systemRg = findOnPath('rg')
  if (systemRg) return { engine: 'system-rg', binary: systemRg }
  const gitBin = findOnPath('git')
  if (gitBin && existsSync(join(workspaceDir, '.git'))) {
    return { engine: 'git-grep', binary: gitBin }
  }
  return { engine: 'node', binary: '' }
}

function safeSpawnEnv(): NodeJS.ProcessEnv {
  try {
    return getBaseEnv()
  } catch {
    return { ...process.env }
  }
}

function killChildProcess(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }, 500)
  timer.unref()
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`(?:^|/)${escaped}$`, 'i')
}

function compileQueryRegex(req: WorkspaceSearchRequest): RegExp {
  const flags = req.caseSensitive ? 'g' : 'gi'
  let source = req.regex ? req.query : req.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (req.wholeWord) source = `\\b(?:${source})\\b`
  return new RegExp(source, flags)
}

function isDefaultExcludedName(name: string, isDir: boolean): boolean {
  if (isDir) return DEFAULT_EXCLUDE_DIRS.has(name)
  if (DEFAULT_EXCLUDE_FILES.has(name)) return true
  return name.endsWith('.min.js') || name.endsWith('.min.css') || name.endsWith('.map')
}

async function runRipgrepSearch(
  binary: string,
  engine: 'ripgrep' | 'system-rg',
  req: WorkspaceSearchRequest,
  signal: AbortSignal,
  registerChild: (child: ChildProcess | null) => void
): Promise<WorkspaceSearchResult> {
  const args = buildRipgrepArgs(req)
  const acc = new RipgrepResultAccumulator({
    workspaceDir: req.workspaceDir,
    maxResults: req.maxResults,
    maxMatchesPerFile: req.maxMatchesPerFile
  })

  return new Promise<WorkspaceSearchResult>((resolvePromise) => {
    if (signal.aborted) {
      resolvePromise({
        ok: true,
        requestId: req.requestId,
        engine,
        files: [],
        totalMatches: 0,
        totalFiles: 0,
        truncated: false,
        cancelled: true
      })
      return
    }

    const child = spawn(binary, args, {
      cwd: req.workspaceDir,
      env: safeSpawnEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    registerChild(child)

    let stdoutBuffer = ''
    let stderrText = ''
    let stoppedForLimit = false
    let settled = false

    const finish = (result: WorkspaceSearchResult) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      registerChild(null)
      resolvePromise(result)
    }

    const onAbort = () => {
      killChildProcess(child)
      finish({
        ok: true,
        requestId: req.requestId,
        engine,
        files: [],
        totalMatches: 0,
        totalFiles: 0,
        truncated: false,
        cancelled: true
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (signal.aborted || stoppedForLimit) return
      stdoutBuffer += chunk
      let nl = stdoutBuffer.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl)
        stdoutBuffer = stdoutBuffer.slice(nl + 1)
        const keepGoing = acc.ingestJsonLine(line)
        if (!keepGoing) {
          stoppedForLimit = true
          killChildProcess(child)
          break
        }
        nl = stdoutBuffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < 4096) stderrText += chunk
    })

    child.on('error', (err) => {
      if (signal.aborted) {
        onAbort()
        return
      }
      finish({ ok: false, requestId: req.requestId, error: err.message })
    })

    child.on('close', (code) => {
      if (signal.aborted) {
        onAbort()
        return
      }
      if (!stoppedForLimit && stdoutBuffer.trim()) {
        acc.ingestJsonLine(stdoutBuffer)
      }
      // ripgrep exit codes: 0 = matches found, 1 = no matches, 2 = error (e.g. invalid regex)
      if (!stoppedForLimit && code === 2) {
        const snap = acc.snapshot()
        if (snap.totalMatches === 0 && stderrText.trim()) {
          finish({ ok: false, requestId: req.requestId, error: stderrText.trim() })
          return
        }
      }
      const snap = acc.snapshot()
      finish({
        ok: true,
        requestId: req.requestId,
        engine,
        files: snap.files,
        totalMatches: snap.totalMatches,
        totalFiles: snap.totalFiles,
        truncated: snap.truncated || stoppedForLimit
      })
    })
  })
}

async function runGitGrepSearch(
  gitBinary: string,
  req: WorkspaceSearchRequest,
  signal: AbortSignal,
  registerChild: (child: ChildProcess | null) => void
): Promise<WorkspaceSearchResult> {
  const args = ['grep', '-n', '-I', '--column', '--no-color']
  if (!req.caseSensitive) args.push('-i')
  if (req.wholeWord) args.push('-w')
  if (req.regex) args.push('-E')
  else args.push('-F')
  args.push('--', req.query)

  const acc = new RipgrepResultAccumulator({
    workspaceDir: req.workspaceDir,
    maxResults: req.maxResults,
    maxMatchesPerFile: req.maxMatchesPerFile
  })
  const regex = compileQueryRegex(req)
  const includeRes = splitGlobInput(req.includeGlobs).map(globToRegExp)
  const excludeRes = splitGlobInput(req.excludeGlobs).map((g) => globToRegExp(g.replace(/^!/, '')))

  return new Promise<WorkspaceSearchResult>((resolvePromise) => {
    if (signal.aborted) {
      resolvePromise({
        ok: true,
        requestId: req.requestId,
        engine: 'git-grep',
        files: [],
        totalMatches: 0,
        totalFiles: 0,
        truncated: false,
        cancelled: true
      })
      return
    }

    const child = spawn(gitBinary, args, {
      cwd: req.workspaceDir,
      env: safeSpawnEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    registerChild(child)

    let stdoutBuffer = ''
    let stderrText = ''
    let stoppedForLimit = false
    let settled = false

    const finish = (result: WorkspaceSearchResult) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      registerChild(null)
      resolvePromise(result)
    }

    const onAbort = () => {
      killChildProcess(child)
      finish({
        ok: true,
        requestId: req.requestId,
        engine: 'git-grep',
        files: [],
        totalMatches: 0,
        totalFiles: 0,
        truncated: false,
        cancelled: true
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const processLine = (line: string): boolean => {
      // format: relPath:lineNum:colNum:content
      const m = /^([^:]+):(\d+):(\d+):(.*)$/.exec(line)
      if (!m) return true
      const relPath = toPosixRelative(m[1])
      if (includeRes.length && !includeRes.some((r) => r.test(relPath))) return true
      if (excludeRes.some((r) => r.test(relPath))) return true
      const lineNum = Number(m[2])
      const content = m[4]
      regex.lastIndex = 0
      let found = false
      let match: RegExpExecArray | null
      while ((match = regex.exec(content)) !== null) {
        found = true
        const start = match.index
        const end = start + Math.max(1, match[0].length)
        if (!acc.addMatch(relPath, lineNum, content, start, end)) return false
        if (match[0].length === 0) regex.lastIndex += 1
      }
      if (!found) {
        const col0 = Math.max(0, Number(m[3]) - 1)
        if (!acc.addMatch(relPath, lineNum, content, col0, col0 + Math.max(1, req.query.length))) {
          return false
        }
      }
      return true
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (signal.aborted || stoppedForLimit) return
      stdoutBuffer += chunk
      let nl = stdoutBuffer.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl)
        stdoutBuffer = stdoutBuffer.slice(nl + 1)
        if (!processLine(line)) {
          stoppedForLimit = true
          killChildProcess(child)
          break
        }
        nl = stdoutBuffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length < 4096) stderrText += chunk
    })

    child.on('error', (err) => {
      if (signal.aborted) {
        onAbort()
        return
      }
      finish({ ok: false, requestId: req.requestId, error: err.message })
    })

    child.on('close', (code) => {
      if (signal.aborted) {
        onAbort()
        return
      }
      if (!stoppedForLimit && stdoutBuffer.trim()) processLine(stdoutBuffer)
      if (!stoppedForLimit && code && code > 1 && stderrText.trim()) {
        finish({ ok: false, requestId: req.requestId, error: stderrText.trim() })
        return
      }
      const snap = acc.snapshot()
      finish({
        ok: true,
        requestId: req.requestId,
        engine: 'git-grep',
        files: snap.files,
        totalMatches: snap.totalMatches,
        totalFiles: snap.totalFiles,
        truncated: snap.truncated || stoppedForLimit
      })
    })
  })
}

async function runNodeFallbackSearch(
  req: WorkspaceSearchRequest,
  signal: AbortSignal
): Promise<WorkspaceSearchResult> {
  let regex: RegExp
  try {
    regex = compileQueryRegex(req)
  } catch (err) {
    return {
      ok: false,
      requestId: req.requestId,
      error: err instanceof Error ? err.message : String(err)
    }
  }

  const acc = new RipgrepResultAccumulator({
    workspaceDir: req.workspaceDir,
    maxResults: req.maxResults,
    maxMatchesPerFile: req.maxMatchesPerFile
  })
  const useDefaultExcludes = req.useDefaultExcludes !== false
  const includeRes = splitGlobInput(req.includeGlobs).map(globToRegExp)
  const excludeRes = splitGlobInput(req.excludeGlobs).map((g) => globToRegExp(g.replace(/^!/, '')))

  const walk = async (dir: string): Promise<void> => {
    if (signal.aborted || acc.isAtGlobalLimit()) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (signal.aborted || acc.isAtGlobalLimit()) return
      if (entry.name === '.git') continue
      if (useDefaultExcludes && isDefaultExcludedName(entry.name, entry.isDirectory())) continue
      const fullPath = join(dir, entry.name)
      const relPath = relative(req.workspaceDir, fullPath).split(sep).join('/')

      if (entry.isDirectory()) {
        if (excludeRes.some((r) => r.test(relPath))) continue
        await walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      if (isKnownBinaryPath(fullPath)) continue
      if (includeRes.length && !includeRes.some((r) => r.test(relPath))) continue
      if (excludeRes.some((r) => r.test(relPath))) continue

      let st
      try {
        st = await stat(fullPath)
      } catch {
        continue
      }
      if (st.size === 0 || st.size > EDITOR_MAX_BYTES) continue

      let content: string
      try {
        const fh = await open(fullPath, 'r')
        try {
          const buf = Buffer.alloc(st.size)
          const { bytesRead } = await fh.read(buf, 0, st.size, 0)
          const head = buf.subarray(0, Math.min(bytesRead, 8000))
          if (head.includes(0)) continue // binary file
          content = buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          await fh.close()
        }
      } catch {
        continue
      }

      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (signal.aborted || acc.isAtGlobalLimit()) return
        const line = lines[i]
        regex.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = regex.exec(line)) !== null) {
          const keepGoing = acc.addMatch(relPath, i + 1, line, m.index, m.index + Math.max(1, m[0].length))
          if (!keepGoing) return
          if (m[0].length === 0) regex.lastIndex += 1
        }
      }
    }
  }

  await walk(req.workspaceDir)
  if (signal.aborted) {
    return {
      ok: true,
      requestId: req.requestId,
      engine: 'node',
      files: [],
      totalMatches: 0,
      totalFiles: 0,
      truncated: false,
      cancelled: true
    }
  }
  const snap = acc.snapshot()
  return {
    ok: true,
    requestId: req.requestId,
    engine: 'node',
    files: snap.files,
    totalMatches: snap.totalMatches,
    totalFiles: snap.totalFiles,
    truncated: snap.truncated
  }
}

export type EngineExecutor = (
  req: WorkspaceSearchRequest,
  signal: AbortSignal,
  registerChild: (child: ChildProcess | null) => void
) => Promise<WorkspaceSearchResult>

/**
 * Manages a single active workspace text search at a time:
 * starting a new search cancels any in-flight child process, and stale results
 * from superseded requestIds are discarded.
 */
export class WorkspaceTextSearcher {
  private latestRequestId = 0
  private activeAbort: AbortController | null = null
  private activeChild: ChildProcess | null = null
  private readonly customExecutor?: EngineExecutor

  constructor(customExecutor?: EngineExecutor) {
    this.customExecutor = customExecutor
  }

  cancel(): void {
    this.latestRequestId += 1
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    if (this.activeChild) {
      killChildProcess(this.activeChild)
      this.activeChild = null
    }
  }

  async search(req: WorkspaceSearchRequest): Promise<WorkspaceSearchResult> {
    if (!req || typeof req.workspaceDir !== 'string' || !req.workspaceDir.trim()) {
      return { ok: false, requestId: req?.requestId ?? 0, error: 'Missing workspace directory' }
    }
    const query = typeof req.query === 'string' ? req.query : ''
    if (!query.length) {
      this.cancel()
      return {
        ok: true,
        requestId: req.requestId,
        engine: 'ripgrep',
        files: [],
        totalMatches: 0,
        totalFiles: 0,
        truncated: false
      }
    }

    // Cancel previous in-flight search immediately.
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    if (this.activeChild) {
      killChildProcess(this.activeChild)
      this.activeChild = null
    }

    const requestId = Number.isFinite(req.requestId) ? req.requestId : this.latestRequestId + 1
    this.latestRequestId = Math.max(this.latestRequestId + 1, requestId)
    const token = this.latestRequestId

    const controller = new AbortController()
    this.activeAbort = controller

    const registerChild = (child: ChildProcess | null) => {
      if (this.activeAbort === controller) {
        this.activeChild = child
      } else if (child) {
        killChildProcess(child)
      }
    }

    try {
      let result: WorkspaceSearchResult
      if (this.customExecutor) {
        result = await this.customExecutor({ ...req, requestId }, controller.signal, registerChild)
      } else {
        const candidate = await resolveSearchEngine(req.workspaceDir)
        if (candidate.engine === 'ripgrep' || candidate.engine === 'system-rg') {
          result = await runRipgrepSearch(candidate.binary, candidate.engine, { ...req, requestId }, controller.signal, registerChild)
        } else if (candidate.engine === 'git-grep') {
          result = await runGitGrepSearch(candidate.binary, { ...req, requestId }, controller.signal, registerChild)
        } else {
          result = await runNodeFallbackSearch({ ...req, requestId }, controller.signal)
        }
      }

      if (token !== this.latestRequestId || controller.signal.aborted) {
        return {
          ok: true,
          requestId,
          engine: result.ok ? result.engine : 'ripgrep',
          files: [],
          totalMatches: 0,
          totalFiles: 0,
          truncated: false,
          cancelled: true
        }
      }
      return result
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null
        this.activeChild = null
      }
    }
  }
}

export function workspaceDirName(workspaceDir: string): string {
  return basename(workspaceDir) || dirname(workspaceDir)
}
