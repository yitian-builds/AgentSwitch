import type { Options } from 'react-markdown'

export type MarkdownPluginList = NonNullable<Options['remarkPlugins']>
export type HighlightPlugin = typeof import('rehype-highlight')['default']

export interface MarkdownMathPlugins {
  remarkMath: typeof import('remark-math')['default']
  rehypeKatex: typeof import('rehype-katex')['default']
}

let cachedHighlight: HighlightPlugin | null = null
let highlightPromise: Promise<HighlightPlugin> | null = null

let cachedMath: MarkdownMathPlugins | null = null
let mathPromise: Promise<MarkdownMathPlugins> | null = null

/** True when Markdown text contains a fenced code block (``` or ~~~). */
export function hasCodeFence(text: string): boolean {
  return text.includes('```') || text.includes('~~~')
}

/** True when Markdown text may contain inline or block math delimiters ($). */
export function hasMathDelimiter(text: string): boolean {
  return text.includes('$')
}

export function getCachedHighlightPlugin(): HighlightPlugin | null {
  return cachedHighlight
}

export function loadHighlightPlugin(): Promise<HighlightPlugin> {
  if (cachedHighlight) return Promise.resolve(cachedHighlight)
  highlightPromise ??= import('rehype-highlight').then((mod) => {
    cachedHighlight = mod.default
    return cachedHighlight
  })
  return highlightPromise
}

export function getCachedMathPlugins(): MarkdownMathPlugins | null {
  return cachedMath
}

export function loadMathPlugins(): Promise<MarkdownMathPlugins> {
  if (cachedMath) return Promise.resolve(cachedMath)
  mathPromise ??= Promise.all([
    import('remark-math'),
    import('rehype-katex'),
    import('katex/dist/katex.min.css')
  ]).then(([mathMod, katexMod]) => {
    cachedMath = { remarkMath: mathMod.default, rehypeKatex: katexMod.default }
    return cachedMath
  })
  return mathPromise
}

/** Preload lazy syntax highlighting and math plugins (useful for SSR tests). */
export async function preloadMarkdownEnhancers(): Promise<void> {
  await Promise.all([loadHighlightPlugin(), loadMathPlugins()])
}
