import { describe, expect, it } from 'vitest'
import {
  getCachedHighlightPlugin,
  getCachedMathPlugins,
  hasCodeFence,
  hasMathDelimiter,
  loadHighlightPlugin,
  loadMathPlugins
} from './markdownPlugins'

describe('markdownPlugins lazy loaders', () => {
  it('detects fenced code blocks and math delimiters accurately', () => {
    expect(hasCodeFence('plain text with `inline` code')).toBe(false)
    expect(hasCodeFence('```ts\nconst x = 1\n```')).toBe(true)
    expect(hasCodeFence('~~~bash\necho hi\n~~~')).toBe(true)
    expect(hasMathDelimiter('plain text without math')).toBe(false)
    expect(hasMathDelimiter('inline $x^2$ math')).toBe(true)
  })

  // The first import transforms the plugin graph. This test checks cache behavior, not import speed.
  it('loads and caches syntax highlighting and math plugins on demand', async () => {
    const [hl1, hl2] = await Promise.all([loadHighlightPlugin(), loadHighlightPlugin()])
    expect(typeof hl1).toBe('function')
    expect(hl1).toBe(hl2)
    expect(getCachedHighlightPlugin()).toBe(hl1)

    const [math1, math2] = await Promise.all([loadMathPlugins(), loadMathPlugins()])
    expect(typeof math1.remarkMath).toBe('function')
    expect(typeof math1.rehypeKatex).toBe('function')
    expect(math1).toBe(math2)
    expect(getCachedMathPlugins()).toBe(math1)
  }, 30_000)
})
