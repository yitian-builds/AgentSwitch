export type FileTypeCategory =
  | 'image'
  | 'media'
  | 'markdown'
  | 'document'
  | 'pdf'
  | 'code'
  | 'script'
  | 'config'
  | 'spreadsheet'
  | 'archive'
  | 'file'

export type FileTypeIconKind =
  | 'image'
  | 'media'
  | 'document'
  | 'pdf'
  | 'code'
  | 'terminal'
  | 'config'
  | 'table'
  | 'archive'
  | 'file'

export interface FileTypeMeta {
  category: FileTypeCategory
  /** Compact uppercase badge text for card preview (empty string for extensionless generic files). */
  label: string
  /** Semantic text color class tuned for both light and dark modes. */
  color: string
  icon: FileTypeIconKind
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico', 'avif', 'heic'])
const MEDIA_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'mp3', 'm4a', 'wav', 'aac', 'ogg', 'flac'])
const LOCK_FILES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'bun.lockb', 'composer.lock', 'pipfile.lock'])
const SLATE = 'text-slate-500 dark:text-slate-400'
const ROSE = 'text-rose-600 dark:text-rose-400'
const SKY = 'text-sky-700 dark:text-sky-400'
const MARKDOWN_EXTS = new Set(['md', 'mdx'])
const DOC_EXTS = new Set(['txt', 'rtf', 'doc', 'docx'])
const SHEET_EXTS = new Set(['csv', 'tsv', 'xlsx', 'xls'])
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar'])
const SCRIPT_EXTS = new Set(['sh', 'zsh', 'bash', 'fish', 'ps1'])

const CODE_EXT_COLORS: Record<string, string> = {
  ts: 'text-blue-600 dark:text-blue-400',
  tsx: 'text-blue-600 dark:text-blue-400',
  js: 'text-amber-600 dark:text-amber-400',
  jsx: 'text-amber-600 dark:text-amber-400',
  mjs: 'text-amber-600 dark:text-amber-400',
  cjs: 'text-amber-600 dark:text-amber-400',
  vue: 'text-emerald-600 dark:text-emerald-400',
  svelte: 'text-orange-600 dark:text-orange-400',
  html: 'text-orange-600 dark:text-orange-400',
  css: 'text-fuchsia-700 dark:text-fuchsia-400',
  scss: 'text-pink-700 dark:text-pink-400',
  sass: 'text-pink-700 dark:text-pink-400',
  less: 'text-indigo-600 dark:text-indigo-400',
  py: SKY,
  go: 'text-cyan-700 dark:text-cyan-400',
  rs: 'text-orange-800 dark:text-orange-400',
  java: 'text-amber-600 dark:text-amber-400',
  kt: 'text-purple-600 dark:text-purple-400',
  swift: 'text-orange-600 dark:text-orange-400',
  c: 'text-indigo-600 dark:text-indigo-400',
  cpp: 'text-indigo-600 dark:text-indigo-400',
  h: 'text-indigo-600 dark:text-indigo-400',
  rb: 'text-rose-600 dark:text-rose-400',
  php: 'text-indigo-600 dark:text-indigo-400'
}

const CONFIG_EXT_COLORS: Record<string, string> = {
  json: 'text-amber-600 dark:text-amber-400',
  jsonc: 'text-amber-600 dark:text-amber-400',
  yaml: 'text-amber-700 dark:text-amber-400',
  yml: 'text-amber-700 dark:text-amber-400',
  toml: 'text-purple-700 dark:text-purple-400',
  xml: 'text-cyan-600 dark:text-cyan-400',
  ini: SLATE,
  cfg: SLATE,
  conf: SLATE,
  env: SLATE
}

const MAX_FALLBACK_LABEL_LEN = 5

function extractBaseName(fileName: string): string {
  const trimmed = fileName.trim()
  if (!trimmed) return ''
  const parts = trimmed.split(/[/\\]/)
  return parts[parts.length - 1] ?? ''
}

function extractExtension(baseName: string): string {
  if (!baseName) return ''
  const dot = baseName.lastIndexOf('.')
  if (dot <= 0 || dot === baseName.length - 1) return ''
  return baseName.slice(dot + 1).toLowerCase()
}

function matchSpecialFile(lowerBase: string): FileTypeMeta | null {
  if (lowerBase === '.gitignore' || lowerBase === '.gitattributes' || lowerBase === '.gitmodules') {
    return { category: 'config', label: 'GIT', color: SLATE, icon: 'config' }
  }
  if (lowerBase === '.npmrc' || lowerBase === '.nvmrc') {
    return { category: 'config', label: 'NPM', color: SLATE, icon: 'config' }
  }
  if (lowerBase === '.eslintrc' || lowerBase.startsWith('.eslintrc.')) {
    return { category: 'config', label: 'LINT', color: SLATE, icon: 'config' }
  }
  if (lowerBase === '.env' || lowerBase.startsWith('.env.')) {
    return { category: 'config', label: 'ENV', color: SLATE, icon: 'config' }
  }
  if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.')) {
    return { category: 'config', label: 'DOCKER', color: SLATE, icon: 'config' }
  }
  if (lowerBase === 'makefile' || lowerBase === 'gnumakefile') {
    return { category: 'script', label: 'MAKE', color: 'text-emerald-700 dark:text-emerald-400', icon: 'terminal' }
  }
  if (lowerBase === '.editorconfig' || lowerBase === '.prettierrc' || lowerBase.startsWith('.prettierrc.') || lowerBase.startsWith('tailwind.config.')) {
    return { category: 'config', label: 'CFG', color: SLATE, icon: 'config' }
  }
  return null
}

/** Resolves semantic category, badge label, color, and icon key from filename and optional MIME type. */
export function resolveFileTypeMeta(fileName: string, mimeType?: string): FileTypeMeta {
  const base = extractBaseName(fileName)
  const lowerBase = base.toLowerCase()
  const ext = extractExtension(base)
  const mime = (mimeType ?? '').trim().toLowerCase()

  const special = matchSpecialFile(lowerBase)
  if (special) return special
  if (ext === 'lock' || LOCK_FILES.has(lowerBase)) {
    return { category: 'config', label: 'LOCK', color: SLATE, icon: 'config' }
  }

  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) {
    return {
      category: 'image',
      label: ext ? ext.slice(0, MAX_FALLBACK_LABEL_LEN).toUpperCase() : 'IMG',
      color: ROSE,
      icon: 'image'
    }
  }

  if (MEDIA_EXTS.has(ext) || /^(audio|video)\//.test(mime)) {
    return { category: 'media', label: ext ? ext.toUpperCase() : 'MEDIA', color: ROSE, icon: 'media' }
  }

  if (ext === 'pdf' || mime === 'application/pdf') {
    return {
      category: 'pdf',
      label: 'PDF',
      color: 'text-red-600 dark:text-red-400',
      icon: 'pdf'
    }
  }

  if (MARKDOWN_EXTS.has(ext)) {
    return {
      category: 'markdown',
      label: ext.toUpperCase(),
      color: SKY,
      icon: 'document'
    }
  }

  if (DOC_EXTS.has(ext)) {
    return {
      category: 'document',
      label: ext.toUpperCase(),
      color: SKY,
      icon: 'document'
    }
  }

  if (Object.hasOwn(CODE_EXT_COLORS, ext)) {
    return {
      category: 'code',
      label: ext.toUpperCase(),
      color: CODE_EXT_COLORS[ext],
      icon: 'code'
    }
  }

  if (SCRIPT_EXTS.has(ext)) {
    return {
      category: 'script',
      label: ext.toUpperCase(),
      color: 'text-emerald-600 dark:text-emerald-400',
      icon: 'terminal'
    }
  }

  if (Object.hasOwn(CONFIG_EXT_COLORS, ext)) {
    return {
      category: 'config',
      label: ext.toUpperCase(),
      color: CONFIG_EXT_COLORS[ext],
      icon: 'config'
    }
  }

  if (SHEET_EXTS.has(ext)) {
    return {
      category: 'spreadsheet',
      label: ext.toUpperCase(),
      color: 'text-emerald-600 dark:text-emerald-400',
      icon: 'table'
    }
  }

  if (ARCHIVE_EXTS.has(ext)) {
    return {
      category: 'archive',
      label: ext.toUpperCase(),
      color: 'text-stone-600 dark:text-stone-400',
      icon: 'archive'
    }
  }

  if (ext) {
    return {
      category: 'file',
      label: ext.slice(0, MAX_FALLBACK_LABEL_LEN).toUpperCase(),
      color: 'text-ink-2',
      icon: 'file'
    }
  }

  return {
    category: 'file',
    label: '',
    color: 'text-ink-2',
    icon: 'file'
  }
}


export function resolveFolderIconMeta(expanded: boolean) {
  return expanded
    ? { icon: 'folder-open', color: SKY } as const
    : { icon: 'folder', color: 'text-slate-600 dark:text-slate-400' } as const
}
