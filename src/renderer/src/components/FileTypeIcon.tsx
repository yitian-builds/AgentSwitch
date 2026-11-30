import { resolveFolderIconMeta, type FileTypeMeta } from '../lib/fileTypeMeta'
import { IconFile, IconFolder, IconFolderOpen, IconTerminal } from './icons'

export function FolderIcon({ expanded = false, size = 14 }: { expanded?: boolean; size?: number }) {
  const { icon, color } = resolveFolderIconMeta(expanded)
  const Glyph = icon === 'folder-open' ? IconFolderOpen : IconFolder
  return <Glyph size={size} className={`shrink-0 ${color}`} aria-hidden />
}

export function FileTypeIcon({ meta, size = 14, className = '' }: { meta: FileTypeMeta; size?: number; className?: string }) {
  const classes = `shrink-0 ${meta.color} ${className}`
  const svgProps = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: classes,
    'aria-hidden': true as const
  }
  switch (meta.icon) {
    case 'image':
      return (
        <svg {...svgProps}>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="9" cy="9.5" r="1.5" />
          <path d="m21 15.5-5-5L6 20" />
        </svg>
      )
    case 'media':
      return (
        <svg {...svgProps}>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <path d="M10 8.5v7l5-3.5z" />
        </svg>
      )
    case 'document':
      return (
        <svg {...svgProps}>
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
          <path d="M14 3v5h5M9 13h6M9 17h4" />
        </svg>
      )
    case 'pdf':
      return (
        <svg {...svgProps}>
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
          <path d="M14 3v5h5M8.5 16v-4h1.8a1.3 1.3 0 0 1 0 2.6H8.5" />
        </svg>
      )
    case 'code':
      return (
        <svg {...svgProps}>
          <path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 6l-3 12" />
        </svg>
      )
    case 'terminal':
      return <IconTerminal size={size} className={classes} aria-hidden="true" />
    case 'config':
      return (
        <svg {...svgProps}>
          <path d="M8 4H7a2 2 0 0 0-2 2v3.5a2 2 0 0 1-1.5 2 2 2 0 0 1 1.5 2V17a2 2 0 0 0 2 2h1" />
          <path d="M16 4h1a2 2 0 0 1 2 2v3.5a2 2 0 0 0 1.5 2 2 2 0 0 0-1.5 2V17a2 2 0 0 1-2 2h-1" />
        </svg>
      )
    case 'table':
      return (
        <svg {...svgProps}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 10h18M9 4v16" />
        </svg>
      )
    case 'archive':
      return (
        <svg {...svgProps}>
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path d="M12 4v10M10 8h2M12 11h2M10 14h4" />
        </svg>
      )
    default:
      return <IconFile size={size} className={classes} aria-hidden="true" />
  }
}

