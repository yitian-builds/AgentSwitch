import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentRef, Attachment } from '@shared/chat'
import { preloadMarkdownEnhancers } from '../lib/markdownPlugins'
import { prepareUserMarkdown } from '../lib/userMarkdown'
import { Markdown } from './Markdown'

vi.mock('../state/i18n', () => ({ t: (key: string) => key }))
vi.mock('../state/theme', () => ({ useTheme: () => ({ dark: false }) }))

const file: Attachment = { id: 'file', name: 'my file.ts', path: null, size: 0, isImage: false, thumb: null }
const agent: AgentRef = { profileId: 'codex', kind: 'codex', name: 'Codex', model: null }
const user = (text: string) => renderToStaticMarkup(createElement(Markdown, { text, variant: 'user' }))

describe('user message Markdown', () => {
  beforeAll(async () => {
    await preloadMarkdownEnhancers()
  })
  it('renders headings, formatting, lists, task items, code, dividers, quotes, tables and links', () => {
    const html = user([
      '# Title', '## Section', '### Details', '- **bold** and *italic* with `inline()`', '- [x] done',
      '', '1. First', '2. Second', '', '---', '', '> Quote', '', '| Name | Value |', '| --- | --- |', '| foo | bar |',
      '', '[Docs](https://example.test/docs)', '', '```js', 'const n = 42', '```'
    ].join('\n'))
    for (const item of [
      'class="md md-user"', '<h1>Title</h1>', '<h2>Section</h2>', '<h3>Details</h3>', '<strong>bold</strong>',
      '<em>italic</em>', '<code>inline()</code>', '<li class="task-list-item">', '<ol>', '<hr/>', '<blockquote>',
      'class="md-table"', '<th>Name</th>', '<td>bar</td>', 'href="https://example.test/docs"',
      'hljs language-js', '<span class="hljs-keyword">const</span>', 'common.copy'
    ]) expect(html).toContain(item)
  })

  it('preserves soft and hard breaks with LF or CRLF and keeps block boundaries', () => {
    const html = user('first\r\nsecond  \r\nthird\n\n## Heading\n\n- one\n- two\n\n```\na\nb\n```')
    expect(html).toMatch(/<p>first<br\/>\n?second<br\/>\n?third<\/p>/)
    expect(html).toContain('<h2>Heading</h2>')
    expect(html).toMatch(/<li>one<\/li>\n<li>two<\/li>/)
    expect(html).toContain('<code>a\nb\n</code>')
  })

  it('keeps inline references, skill commands and literal code while retaining the original source', () => {
    const text = [
      'See #`my file.ts`:1-5 and **@Codex(gpt-5)**. Use /game-feel or $godot-physics for $100 - $200.',
      '', 'Inline ``#`my file.ts`:1-5 @Codex`` stays as code.', '',
      '```text', '#`my file.ts`:1-5 @Codex', '```', '',
      '    #`my file.ts`:1-5 @Codex', '', '> ```text', '> #`my file.ts`:1-5 @Codex', '> ```'
    ].join('\n')
    const msg = Object.freeze({ text, attachments: [file], mentions: [agent] })
    const prepared = prepareUserMarkdown(msg)
    const render = vi.fn((index: number) => {
      const token = prepared.tokens[index]
      return token.kind === 'file'
        ? createElement('button', { type: 'button' }, token.raw)
        : createElement('span', { className: 'mention' }, token.raw)
    })
    const html = renderToStaticMarkup(createElement(Markdown, {
      variant: 'user', text: prepared.text,
      userTokens: { sentinel: prepared.sentinel, raw: prepared.tokens.map((token) => token.raw), render }
    }))
    expect(html).toContain('<button type="button">#`my file.ts`:1-5</button>')
    expect(html).toContain('<strong><span class="mention">@Codex(gpt-5)</span></strong>')
    expect(html).toContain('/game-feel or $godot-physics for $100 - $200')
    expect(html).toContain('<code>#`my file.ts`:1-5 @Codex</code>')
    expect(html.match(/#`my file\.ts`:1-5 @Codex\n<\/code>/g)).toHaveLength(3)
    expect(html).not.toContain(prepared.sentinel)
    expect(html).not.toContain('katex')
    expect(render).toHaveBeenCalledTimes(2)
    expect(prepared.tokens[0]).toMatchObject({ lineRange: { startLine: 1, endLine: 5 } })
    expect(prepared.tokens[1]).toMatchObject({ agent: { model: 'gpt-5' } })
    expect(msg.text).toBe(text)
  })

  it('keeps explicit link labels and destinations as text and avoids collisions with typed markers', () => {
    const text = '\uE000as0\uE001 &#57344;asx0&#57345; [@Codex](https://example.test/@Codex) @Codex'
    const prepared = prepareUserMarkdown({ text, attachments: [], mentions: [agent] })
    const render = vi.fn(() => createElement('span', null, 'Mention'))
    const html = renderToStaticMarkup(createElement(Markdown, {
      variant: 'user', text: prepared.text,
      userTokens: { sentinel: prepared.sentinel, raw: prepared.tokens.map((token) => token.raw), render }
    }))
    expect(html).toContain('\uE000as0\uE001 \uE000asx0\uE001')
    expect(html).toContain('href="https://example.test/@Codex"')
    expect(html).toContain('>@Codex</a>')
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('escapes raw HTML, blocks unsafe link schemes and preserves pasted Markdown source', () => {
    const html = user([
      '<script>alert(1)</script>', '', '<img src="bad" onerror="alert(2)">', '', '<!-- keep comment -->', '', '[unsafe](javascript:alert%283%29)',
      '', '```agentswitch:dispatch', 'preserved dispatch', '```', '', '```mermaid', 'graph TD; A-->B', '```'
    ].join('\n'))
    expect(html).not.toMatch(/<script|<img|javascript:/)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=')
    expect(html).toContain('&lt;!-- keep comment --&gt;')
    expect(html).toContain('preserved dispatch')
    expect(html).toContain('language-mermaid')
    expect(html).toContain('graph TD; A--&gt;B')
    expect(html).not.toContain('<svg id="mmd-')
  })

  it('keeps the shared renderer memoized for unchanged message props', () => {
    expect(Markdown.$$typeof).toBe(Symbol.for('react.memo'))
  })

  it('keeps assistant math and read-only documentation rendering', () => {
    const text = '$x^2$\n\n[docs](https://example.test)\n\n```agentswitch:dispatch\nprivate\n```'
    const assistant = renderToStaticMarkup(createElement(Markdown, { text }))
    expect(assistant).toContain('class="katex"')
    expect(assistant).not.toContain('private')
    const readOnly = renderToStaticMarkup(createElement(Markdown, { text, readOnly: true }))
    expect(readOnly).toContain('class="katex"')
    expect(readOnly).toContain('private')
    expect(readOnly).not.toContain('<a href=')
    expect(readOnly).not.toContain('common.copy')
  })
})
