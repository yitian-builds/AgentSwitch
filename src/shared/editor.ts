export type EditorEol = 'LF' | 'CRLF'

export type EditorErrorCode =
  | 'OUT_OF_BOUNDS'
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'NOT_A_FILE'
  | 'FILE_TOO_LARGE'
  | 'BINARY_FILE'
  | 'CONFLICT'
  | 'IO_ERROR'

type EditorFailure = { ok: false; code: EditorErrorCode; fsCode?: string; message: string }

export interface AdaptiveIoProfile {
  mode: 'fast' | 'conservative'
  debounceMs: number
  concurrency: number
}

export const IO_FAST_THRESHOLD_MS = 100
export const IO_SLOW_THRESHOLD_MS = 300
export const IO_FAST_DEBOUNCE_MS = 150
export const IO_FAST_CONCURRENCY = 4
export const IO_CONSERVATIVE_DEBOUNCE_MS = 500
export const IO_CONSERVATIVE_CONCURRENCY = 2
export const WORKSPACE_CACHE_ACTIVE_TAB_MAX_BYTES = 512 * 1024
export const WORKSPACE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export type EditorReadRequest = { path: string; workspaceDir?: string | null; allowLarge?: boolean }

export type EditorReadResult =
  | { ok: true; path: string; realPath: string; content: string; mtimeMs: number; size: number; eol: EditorEol; language: string }
  | (EditorFailure & { size?: number; realPath?: string })

export type EditorStatRequest = { path: string; workspaceDir?: string | null }

export type EditorStatResult =
  | {
      ok: true
      path: string
      realPath: string
      mtimeMs: number
      size: number
      tooLarge: boolean
      isBinary: boolean
      language: string
      ioProfile?: AdaptiveIoProfile
    }
  | (EditorFailure & { size?: number; realPath?: string })

export type EditorSaveRequest = {
  path: string
  workspaceDir?: string | null
  content: string
  expectedMtimeMs: number
  eol?: EditorEol
  force?: boolean
}

export type EditorSaveResult =
  | { ok: true; mtimeMs: number; size: number }
  | (EditorFailure & { currentMtimeMs?: number })

export type EditorWatchRequest = { path: string; workspaceDir?: string | null }
export type WorkspaceWatchRequest = { workspaceDir: string; generationId: number }
export type EditorActionResult = { ok: true } | EditorFailure

export interface EditorDirEntry {
  name: string
  path: string
  relPath: string
  isDirectory: boolean
}

export type EditorListDirRequest = {
  workspaceDir: string
  dirPath?: string | null
}

export type EditorListDirResult =
  | { ok: true; dirPath: string; entries: EditorDirEntry[]; truncated?: boolean; ioProfile?: AdaptiveIoProfile }
  | (EditorFailure & { realPath?: string })

export interface WorkspaceTreeCache {
  rootRealDir: string | null
  expandedDirs: string[]
  entriesByDir: Record<string, EditorDirEntry[]>
  updatedAt: number
}

export interface WorkspaceActiveTabCache {
  path: string
  realPath: string | null
  content: string
  mtimeMs: number
  size: number
  eol: EditorEol
  language: string
  cursor?: { line: number; col: number }
  scrollTop?: number
  updatedAt: number
}

export interface WorkspaceUnsavedDraftCache {
  content: string
  savedContent: string
  mtimeMs: number
  size: number
  eol: EditorEol
  language: string
  updatedAt: number
}

export interface WorkspaceFileSearchCacheItem {
  relPath: string
  name: string
  dir: string
}

export interface WorkspaceFileSearchCache {
  items: WorkspaceFileSearchCacheItem[]
  truncated: boolean
  updatedAt: number
}

export interface WorkspaceCacheSnapshot {
  projectDir: string
  tree: WorkspaceTreeCache | null
  activeTab: WorkspaceActiveTabCache | null
  unsavedDrafts: Record<string, WorkspaceUnsavedDraftCache>
}

export type EditorFileChangedEvent = {
  path: string
  realPath: string
  mtimeMs: number
  size: number
  deleted?: boolean
}

export type WorkspaceFsChangedEvent = {
  workspaceDir: string
  realWorkspaceDir: string
  generationId: number
  /** Relative POSIX paths (from workspace root) of changed files/entries; empty if unknown/coarse. */
  changedRelPaths: string[]
  /** Relative POSIX paths of affected parent directories ('' represents workspace root). */
  changedParentDirs: string[]
  /** True when the OS reported a coarse/overflow event without filenames. */
  coarse?: boolean
}

export const WORKSPACE_WATCH_DEBOUNCE_MS = IO_FAST_DEBOUNCE_MS
export const EDITOR_FORCE_MAX_BYTES = 10 * 1024 * 1024

export interface WorkspaceSearchRequest {
  requestId: number
  workspaceDir: string
  query: string
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
  useDefaultExcludes?: boolean
  includeGlobs?: string
  excludeGlobs?: string
  maxResults?: number
  maxMatchesPerFile?: number
}

export interface WorkspaceSearchMatch {
  line: number
  /** 1-based UTF-16 column in the original file line. */
  column: number
  /** Match length in UTF-16 code units. */
  length: number
  /** Safe truncated single-line preview text (<= 200 chars). */
  preview: string
  /** 0-based start offset of the match within `preview`. */
  matchStart: number
  /** 0-based end offset of the match within `preview`. */
  matchEnd: number
}

export interface WorkspaceSearchFileGroup {
  /** Absolute path on disk. */
  path: string
  /** Workspace-relative path with forward slashes. */
  relPath: string
  name: string
  dir: string
  matches: WorkspaceSearchMatch[]
}

export interface WorkspaceSearchResponse {
  ok: true
  requestId: number
  engine: 'ripgrep' | 'system-rg' | 'git-grep' | 'node'
  files: WorkspaceSearchFileGroup[]
  totalMatches: number
  totalFiles: number
  truncated: boolean
  cancelled?: boolean
}

export type WorkspaceSearchResult =
  | WorkspaceSearchResponse
  | { ok: false; requestId: number; error: string }

export const EDITOR_MAX_BYTES = 2 * 1024 * 1024

const LANGUAGES_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx',
  '.json': 'json', '.jsonc': 'json', '.md': 'markdown', '.mdx': 'markdown',
  '.markdown': 'markdown', '.css': 'css', '.scss': 'scss', '.sass': 'sass', '.less': 'less',
  '.html': 'html', '.htm': 'html', '.vue': 'vue', '.svelte': 'svelte',
  '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp', '.hxx': 'cpp',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.fish': 'shell',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.xml': 'xml', '.xsd': 'xml',
  '.plist': 'xml', '.svg': 'xml', '.ini': 'ini', '.cfg': 'ini', '.env': 'env',
  '.sql': 'sql', '.mk': 'makefile', '.rb': 'ruby', '.php': 'php', '.txt': 'plaintext'
}

const LANGUAGES_BY_FILENAME = new Map([
  ['.gitignore', 'plaintext'], ['.gitattributes', 'plaintext'], ['.dockerignore', 'plaintext'],
  ['.gitmodules', 'ini'], ['.editorconfig', 'ini'], ['.npmrc', 'ini'],
  ['.bashrc', 'shell'], ['.bash_profile', 'shell'], ['.zshrc', 'shell'], ['.zprofile', 'shell'],
  ['.env', 'env'], ['dockerfile', 'dockerfile'], ['containerfile', 'dockerfile'],
  ['makefile', 'makefile'], ['gnumakefile', 'makefile']
])

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns', '.tif', '.tiff',
  '.heic', '.heif', '.avif', '.psd', '.svgz',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.tbz', '.xz', '.txz', '.zst', '.7z', '.rar',
  '.jar', '.war', '.dmg', '.iso', '.apk', '.ipa',
  '.pdf', '.doc', '.docx', '.docm', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.pptm',
  '.odt', '.ods', '.odp', '.pages', '.numbers', '.key',
  '.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus', '.aif', '.aiff',
  '.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.wmv', '.mpeg', '.mpg',
  '.exe', '.dll', '.dylib', '.so', '.a', '.o', '.obj', '.node', '.class', '.wasm',
  '.bin', '.dat', '.pyc', '.db', '.sqlite', '.sqlite3',
  '.ttf', '.otf', '.woff', '.woff2', '.eot'
])

function fileName(filePath: string): string {
  return (filePath.split(/[/\\]/).pop() ?? '').toLowerCase()
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function detectEditorLanguage(filePath: string): string {
  const name = fileName(filePath)
  if (name.startsWith('.env.')) return 'env'
  if (name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return 'dockerfile'
  return LANGUAGES_BY_FILENAME.get(name) ?? LANGUAGES_BY_EXTENSION[extension(name)] ?? 'plaintext'
}

export function isKnownBinaryPath(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(extension(fileName(filePath)))
}

export function isPreviewableEditorImage(filePath: string): boolean {
  return /^\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(extension(fileName(filePath)))
}
