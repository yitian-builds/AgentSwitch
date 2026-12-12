import { Children, createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { useEscape } from '../lib/escStack'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'
import { stripMarks } from '@shared/markers'
import type { BundleSkipReason, OutputFileRef } from '@shared/chat'
import { deriveRelativePath, findMatchingOutputFile, joinPosixRelative, resolveMarkdownImagePath, resolveOutputFileCandidates } from '@shared/fileResolve'
import { createPortal } from 'react-dom'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { remarkBareUrlBoundary } from '../lib/remarkBareUrlBoundary'
import { baseName, fileUrl, isMediaPath, isVideoPath, localPath, upgradeFileUrl } from '../lib/fileUrl'
import type { MediaTarget } from '../lib/mediaGallery'
import { getCachedHighlightPlugin, getCachedMathPlugins, hasCodeFence, hasMathDelimiter, loadHighlightPlugin, loadMathPlugins, type MarkdownPluginList } from '../lib/markdownPlugins'
import { remarkSafeHtmlBreaks } from '../lib/markdownSafeBreaks'
import { MissingFile, useImageCandidate, type ImageCandidate } from './FilePreview'
import { IconCheck, IconCopy, IconFolder, IconPlay } from './icons'
import { useTheme } from '../state/theme'
import { t } from '../state/i18n'

let mermaidSeq = 0
let mermaidLib: Promise<typeof import('mermaid')['default']> | null = null
/** Loaded on first use (large); strict mode sanitises labels and disables click handlers. */
const loadMermaid = async (dark: boolean) => {
  const m = await (mermaidLib ??= import('mermaid').then((x) => x.default))
  // re-initialised per render: the theme follows the app's light / dark appearance
  m.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: dark ? 'dark' : 'neutral',
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
  })
  return m
}

/** Folder relative image paths resolve against (the thread's working dir) + real HOME for `~/`. */
export const MarkdownBase = createContext<{
  baseDir: string | null
  home: string | null
  projectDir?: string | null
  sourceProjectDir?: string | null
  outputFiles?: OutputFileRef[]
  onRebindProject?: () => void
  onOpenEditorFile?: (path: string) => void
  onOpenMedia?: (target: MediaTarget) => void
  revision?: number
}>({ baseDir: null, home: null })

/** Plain text of a rendered (highlighted) React subtree. */
function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf((node as ReactElement<{ children?: ReactNode }>).props.children)
  return ''
}

/** ```mermaid block rendered as SVG; falls back to the source while incomplete/invalid. */
function MermaidBlock({ source }: { source: string }) {
  const [svg, setSvg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [showSrc, setShowSrc] = useState(false)
  const [copied, setCopied] = useState(false)
  const { dark } = useTheme()
  useEffect(() => {
    let dead = false
    // debounce: while a reply streams the block is re-rendered on every token
    const t = setTimeout(async () => {
      try {
        const m = await loadMermaid(dark)
        await m.parse(source)
        const { svg } = await m.render(`mmd-${++mermaidSeq}`, source)
        if (!dead) {
          setSvg(svg)
          setErr(null)
        }
      } catch (e) {
        if (!dead) setErr(e instanceof Error ? e.message.split('\n')[0] : String(e))
      }
    }, 350)
    return () => {
      dead = true
      clearTimeout(t)
    }
  }, [source, dark])
  const copy = async () => {
    await window.agentswitch.sys.copy(source)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }
  const raw = showSrc || !svg
  return (
    <div className="md-code group">
      <div className="flex h-8 items-center gap-1 px-3.5 text-[12px] text-ink-3">
        <span className="flex-1 font-mono">mermaid{err && !svg ? t('md.renderFailed') : ''}</span>
        {svg && (
          <button onClick={() => setShowSrc((x) => !x)} className="rounded-md px-1.5 py-0.5 hover:bg-black/[0.05] hover:text-ink">
            {showSrc ? t('md.viewChart') : t('md.viewSource')}
          </button>
        )}
        <button onClick={() => void copy()} className="flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-black/[0.05] hover:text-ink">
          {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
          {copied ? t('common.copied') : t('common.copy')}
        </button>
      </div>
      {raw ? (
        <pre>
          <code>{source}</code>
          {err && !svg && <span className="mt-2 block font-sans text-[12px] text-warn">{err}</span>}
        </pre>
      ) : (
        <div className="md-mermaid" dangerouslySetInnerHTML={{ __html: svg! }} />
      )}
    </div>
  )
}

type MarkdownVariant = 'assistant' | 'user'

function CodeBlock({ children, variant = 'assistant' }: { children?: ReactNode; variant?: MarkdownVariant }) {
  const [copied, setCopied] = useState(false)
  const code = Children.toArray(children)[0] as ReactElement<{ className?: string; children?: ReactNode }> | undefined
  const lang = /language-([\w+-]+)/.exec(code?.props.className ?? '')?.[1] ?? ''
  const user = variant === 'user'
  if (lang === 'mermaid' && !user) return <MermaidBlock source={textOf(code?.props.children).replace(/\n$/, '')} />
  const copy = async () => {
    await window.agentswitch.sys.copy(textOf(code?.props.children).replace(/\n$/, ''))
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }
  return (
    <div className="md-code group">
      <div className="flex h-8 items-center justify-between px-3.5 text-[12px] text-ink-3">
        <span className="font-mono">{lang || 'text'}</span>
        <button type="button" onClick={() => void copy()} className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 ${user
          ? 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink focus-visible:outline-accent'
          : 'opacity-0 transition-opacity group-hover:opacity-100 hover:bg-black/[0.05] hover:text-ink'}`}>
          {copied ? <IconCheck size={13} className={user ? undefined : 'text-ok'} /> : <IconCopy size={13} />}
          {copied ? t('common.copied') : t('common.copy')}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

/** Inline preview with a large lightbox using the same candidate order. */
export function ZoomImage({
  src, fallbackSrc, alt, name, path, fallbackPath, fullPath, relativePath, skippedReason, onRebindProject, revision
}: {
  src?: string | null
  fallbackSrc?: string | null
  alt: string
  name?: string
  path?: string | null
  fallbackPath?: string | null
  fullPath?: string | null
  relativePath?: string
  skippedReason?: BundleSkipReason
  onRebindProject?: () => void
  revision?: number
}) {
  const { onOpenMedia } = useContext(MarkdownBase)
  const candidates: ImageCandidate[] = []
  if (src) candidates.push({ src, path })
  if (fallbackSrc && fallbackSrc !== src) candidates.push({ src: fallbackSrc, path: fallbackPath })
  const { candidate, imageKey, fail } = useImageCandidate(candidates, revision)
  const [open, setOpen] = useState(false)
  const lightboxRef = useRef<HTMLDivElement>(null)
  useEscape(() => setOpen(false), open && !!candidate)
  useDialogFocus(lightboxRef, open && !!candidate)
  const label = name || (path ? baseName(path) : alt) || t('md.imageBroken')
  if (!candidate) {
    return (
      <span className="md-figure md-figure-broken">
        <MissingFile name={label} relativePath={relativePath} path={fullPath ?? path ?? src} skippedReason={skippedReason}
          reason={!fullPath && !path && !relativePath ? t('md.imageBroken') : undefined} onRebindProject={onRebindProject} />
      </span>
    )
  }
  const reveal = () => { if (candidate.path) void window.agentswitch.sys.showInFolder(candidate.path) }
  const caption = alt || name || (path ? baseName(path) : '')
  const onError = () => {
    if (candidate === candidates.at(-1)) setOpen(false)
    fail()
  }
  return (
    <>
      <button type="button" className="md-figure text-left"
        onClick={(e) => {
          if ((e.metaKey || e.ctrlKey) && candidate.path) reveal()
          else if (onOpenMedia) onOpenMedia({ src: candidate.src, path: candidate.path, name: caption || label, kind: 'image' })
          else setOpen(true)
        }}
        title={t('md.clickZoom')} aria-label={caption || t('md.clickZoom')}
      >
        <img key={imageKey} src={candidate.src} alt={caption} loading="lazy" onError={onError} />
        {caption && <span className="md-caption">{caption}</span>}
      </button>
      {open && createPortal(
        <div
          ref={lightboxRef}
          role="dialog"
          aria-modal="true"
          aria-label={caption || t('md.clickZoom')}
          tabIndex={-1}
          onKeyDown={cycleDialogFocus}
          className="fixed inset-0 z-[80] flex cursor-zoom-out flex-col items-center justify-center gap-3 bg-(--scrim) outline-none"
          onClick={() => setOpen(false)}
        >
          <img key={imageKey} src={candidate.src} alt={caption} onError={onError} className="max-h-[78vh] max-w-[78vw] rounded-2xl shadow-[0_24px_80px_rgba(0,0,0,0.45)]" />
          {(caption || candidate.path) && (
            <div className="flex items-center gap-3 rounded-full bg-(--overlay-pill) px-3 py-1 text-[14px] font-medium text-white/90" onClick={(e) => e.stopPropagation()}>
              {caption && <span>{caption}</span>}
              {candidate.path && (
                <button type="button" className="flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1 text-[13px] hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                  onClick={(e) => { e.stopPropagation(); reveal() }}>
                  <IconFolder size={14} /> {t('common.showInFinder')}
                </button>
              )}
            </div>
          )}
        </div>,
        document.body
      )}
    </>
  )
}

export function OutputImage({ file, projectDir, alt, onRebindProject, revision }: {
  file: OutputFileRef
  projectDir: string | null
  alt?: string
  onRebindProject?: () => void
  revision?: number
}) {
  const [path, fallbackPath] = resolveOutputFileCandidates(file, projectDir)
  return <ZoomImage src={path && fileUrl(path)} fallbackSrc={fallbackPath && fileUrl(fallbackPath)}
    path={path} fallbackPath={fallbackPath} fullPath={file.path || file.sourcePath}
    name={file.name} alt={alt ?? file.name} relativePath={file.relativePath} skippedReason={file.skippedReason}
    onRebindProject={file.source === 'workspace-file' ? onRebindProject : undefined} revision={revision} />
}

export function OutputVideo({ file, projectDir }: {
  file: OutputFileRef
  projectDir: string | null
}) {
  const { onOpenMedia } = useContext(MarkdownBase)
  const [path] = resolveOutputFileCandidates(file, projectDir)
  const targetPath = path ?? file.path ?? file.sourcePath
  if (!targetPath) return null
  const src = fileUrl(targetPath)
  const label = file.name || baseName(targetPath)
  return (
    <button
      type="button"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) void window.agentswitch.sys.showInFolder(targetPath)
        else if (onOpenMedia) onOpenMedia({ src, path: targetPath, name: label, kind: 'video' })
        else void window.agentswitch.sys.openPath(targetPath)
      }}
      title={`${label}\n${t('att.clickPreview')}`}
      className="group relative my-2 inline-flex max-w-[340px] flex-col overflow-hidden rounded-xl border border-hairline bg-[#111214] text-left transition-colors hover:border-black/25 dark:hover:border-white/25"
    >
      <div className="relative flex aspect-video w-[280px] max-w-full items-center justify-center overflow-hidden bg-[#111214]">
        <video
          src={src}
          preload="metadata"
          muted
          playsInline
          className="pointer-events-none h-full w-full object-cover"
        />
        <span className="pointer-events-none absolute flex size-10 items-center justify-center rounded-full border border-white/20 bg-[#111214]/90 text-white transition-transform group-hover:scale-105">
          <IconPlay size={16} />
        </span>
      </div>
      <span className="flex h-7 w-full items-center gap-1.5 border-t border-white/10 bg-[#15171A] px-2.5 text-[11.5px] font-medium text-white/90">
        <span className="rounded border border-white/15 bg-[#1B1D21] px-1 py-0.5 font-mono text-[9.5px] uppercase text-white/75">VIDEO</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </span>
    </button>
  )
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: function Link({ href, children }) {
    const { baseDir, home, onOpenMedia } = useContext(MarkdownBase)
    const local = href ? localPath(href, baseDir, home) : null
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault()
          if (href && /^https?:\/\//.test(href)) void window.agentswitch.sys.openExternal(href)
          else if (local && isMediaPath(local) && onOpenMedia) {
            onOpenMedia({
              src: fileUrl(local),
              path: local,
              name: baseName(local),
              kind: isVideoPath(local) ? 'video' : 'image'
            })
          } else if (local) void window.agentswitch.sys.showInFolder(local)
        }}
        title={local ? `${local}\n${isMediaPath(local) ? t('att.clickPreview') : t('common.showInFinder')}` : href}
      >
        {children}
      </a>
    )
  },
  img: function Img({ src, alt }) {
    const { baseDir, home, projectDir = baseDir, sourceProjectDir, outputFiles, onRebindProject, revision } = useContext(MarkdownBase)
    if (typeof src !== 'string' || !src) return null
    const file = findMatchingOutputFile(src, baseDir, home, outputFiles, sourceProjectDir)
    if (file) return <OutputImage file={file} projectDir={projectDir} alt={alt ?? undefined} onRebindProject={onRebindProject} revision={revision} />
    const own = upgradeFileUrl(src)
    if (own) return <ZoomImage src={own} alt={alt ?? ''} />
    if (/^(https?:|data:image\/)/i.test(src)) return <ZoomImage src={src} alt={alt ?? ''} />

    const local = resolveMarkdownImagePath(src, baseDir, home)
    const previous = resolveMarkdownImagePath(src, sourceProjectDir, home)
    const relativePath = previous ? deriveRelativePath(previous, sourceProjectDir) : null
    if (relativePath) {
      const path = projectDir ? joinPosixRelative(projectDir, relativePath) : null
      return <ZoomImage src={path && fileUrl(path)} alt={alt ?? ''} path={path}
        name={baseName(relativePath)} fullPath={path ?? previous} relativePath={relativePath}
        onRebindProject={onRebindProject} revision={revision} />
    }
    if (local) return <ZoomImage src={fileUrl(local)} alt={alt ?? ''} path={local} name={baseName(local)} revision={revision} />
    return null
  },
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  )
}

/** Links allow file:// in addition to react-markdown's safe default; images allow inline data and local file URLs. */
const urlTransform = (url: string, key: string) =>
  (key === 'src' && /^(?:[a-z]:[\\/]|data:image\/(png|jpe?g|gif|webp)[;,]|file:\/\/|agentswitch-file:\/\/|agentmux-file:\/\/)/i.test(url)) ||
  (key === 'href' && /^file:\/\//i.test(url))
    ? url
    : defaultUrlTransform(url)

/** Driver's machine-readable dispatch block is shown as tags on the dispatched replies instead. */
const visible = (text: string) => stripMarks(text.replace(/```(?:agentswitch|agentmux):dispatch[\s\S]*?(```|$)/g, '')).trimEnd()

const readOnlyComponents: Components = {
  ...components,
  pre: ({ children }) => <pre className="whitespace-pre-wrap">{children}</pre>,
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>
}

interface TextNode {
  type: string
  value?: string
  children?: TextNode[]
  url?: string | null
  title?: string | null
  alt?: string | null
}

function remarkSoftBreaks() {
  return (tree: TextNode): void => {
    const visit = (node: TextNode): void => {
      if (node.type === 'code' || node.type === 'inlineCode' || !node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text' || !child.value?.includes('\n')) {
          visit(child)
          return [child]
        }
        return child.value.split(/\r?\n/).flatMap((value, i): TextNode[] => [
          ...(i ? [{ type: 'break' }] : []), ...(value ? [{ type: 'text', value }] : [])
        ])
      })
    }
    visit(tree)
  }
}

interface UserTokens {
  sentinel: string
  raw: readonly string[]
  render: (index: number) => ReactNode
}

function userTokenPattern(tokens: UserTokens): RegExp {
  return new RegExp(tokens.sentinel + '(\\d+)\uE001', 'g')
}

function restoreTokenText(value: string, tokens: UserTokens, pattern: RegExp): string {
  return value.replace(pattern, (marker, index) => tokens.raw[Number(index)] ?? marker)
}

/** Link destinations must be restored before Markdown serializes them as URLs. */
function remarkUserTokenAttributes(tokens?: UserTokens) {
  return (tree: TextNode): void => {
    if (!tokens?.sentinel) return
    const pattern = userTokenPattern(tokens)
    const visit = (node: TextNode): void => {
      for (const key of ['url', 'title', 'alt'] as const) {
        const value = node[key]
        if (value?.includes(tokens.sentinel)) node[key] = restoreTokenText(value, tokens, pattern)
      }
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}

interface HtmlNode {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HtmlNode[]
}

/** Restore protected text before highlighting. Code and links keep literal text and attributes. */
function rehypeUserTokens(tokens?: UserTokens) {
  return (tree: HtmlNode): void => {
    if (!tokens?.sentinel) return
    const pattern = userTokenPattern(tokens)
    const visit = (node: HtmlNode, literal = false): void => {
      const plain = literal || node.tagName === 'code' || node.tagName === 'pre' || node.tagName === 'a'
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type === 'raw' && child.value?.includes(tokens.sentinel)) {
          return [{ ...child, value: restoreTokenText(child.value, tokens, pattern) }]
        }
        if (child.type !== 'text' || !child.value?.includes(tokens.sentinel)) {
          visit(child, plain)
          return [child]
        }
        if (plain) return [{ ...child, value: restoreTokenText(child.value, tokens, pattern) }]
        const parts: HtmlNode[] = []
        let after = 0
        for (const match of child.value.matchAll(pattern)) {
          const index = Number(match[1])
          if (tokens.raw[index] === undefined) continue
          if (match.index > after) parts.push({ type: 'text', value: child.value.slice(after, match.index) })
          parts.push({ type: 'element', tagName: 'span', properties: { dataUserToken: match[1] }, children: [] })
          after = match.index + match[0].length
        }
        if (after < child.value.length) parts.push({ type: 'text', value: child.value.slice(after) })
        return parts
      })
    }
    visit(tree)
  }
}

const highlight = { detect: false, ignoreMissing: true, plainText: ['mermaid'] }
const mathOptions = { singleDollarTextMath: true }
const katexOptions = { throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' }

export const Markdown = memo(function Markdown({ text, readOnly = false, variant = 'assistant', userTokens }: {
  text: string
  readOnly?: boolean
  variant?: MarkdownVariant
  userTokens?: UserTokens
}) {
  const rendered = variant === 'user' || readOnly ? text : visible(text)
  const needsHighlight = hasCodeFence(rendered)
  const needsMath = variant !== 'user' && hasMathDelimiter(rendered)
  const [highlightPlugin, setHighlightPlugin] = useState(() => getCachedHighlightPlugin())
  const [mathPlugins, setMathPlugins] = useState(() => getCachedMathPlugins())

  useEffect(() => {
    if (!needsHighlight || highlightPlugin) return
    let cancelled = false
    void loadHighlightPlugin().then((plugin) => {
      if (!cancelled) setHighlightPlugin(() => plugin)
    })
    return () => { cancelled = true }
  }, [needsHighlight, highlightPlugin])

  useEffect(() => {
    if (!needsMath || mathPlugins) return
    let cancelled = false
    void loadMathPlugins().then((plugins) => {
      if (!cancelled) setMathPlugins(plugins)
    })
    return () => { cancelled = true }
  }, [needsMath, mathPlugins])

  const userRemarkPlugins = useMemo<MarkdownPluginList>(
    () => [remarkGfm, remarkBareUrlBoundary, remarkSafeHtmlBreaks, remarkSoftBreaks, [remarkUserTokenAttributes, userTokens]],
    [userTokens]
  )
  const userRehypePlugins = useMemo<MarkdownPluginList>(
    () => (needsHighlight && highlightPlugin ? [[rehypeUserTokens, userTokens], [highlightPlugin, highlight]] : [[rehypeUserTokens, userTokens]]),
    [userTokens, needsHighlight, highlightPlugin]
  )
  const assistantRemarkPlugins = useMemo<MarkdownPluginList>(
    () => (needsMath && mathPlugins ? [remarkGfm, remarkBareUrlBoundary, remarkSafeHtmlBreaks, [mathPlugins.remarkMath, mathOptions]] : [remarkGfm, remarkBareUrlBoundary, remarkSafeHtmlBreaks]),
    [needsMath, mathPlugins]
  )
  const assistantRehypePlugins = useMemo<MarkdownPluginList>(() => {
    const plugins: MarkdownPluginList = []
    if (needsMath && mathPlugins) plugins.push([mathPlugins.rehypeKatex, katexOptions])
    if (needsHighlight && highlightPlugin) plugins.push([highlightPlugin, highlight])
    return plugins
  }, [needsMath, mathPlugins, needsHighlight, highlightPlugin])

  if (variant === 'user') {
    const userComponents: Components = {
      ...(readOnly ? readOnlyComponents : components),
      ...(!readOnly && { pre: ({ children }) => <CodeBlock variant="user">{children}</CodeBlock> }),
      span: ({ node, children, ...props }) => {
        const index = node?.properties.dataUserToken
        return typeof index === 'string' ? userTokens?.render(Number(index)) : <span {...props}>{children}</span>
      }
    }
    return (
      <div className="md md-user">
        <ReactMarkdown remarkPlugins={userRemarkPlugins}
          rehypePlugins={userRehypePlugins}
          components={userComponents} urlTransform={urlTransform}>
          {rendered}
        </ReactMarkdown>
      </div>
    )
  }
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={assistantRemarkPlugins}
        rehypePlugins={assistantRehypePlugins}
        components={readOnly ? readOnlyComponents : components}
        urlTransform={urlTransform}
      >
        {rendered}
      </ReactMarkdown>
    </div>
  )
})
