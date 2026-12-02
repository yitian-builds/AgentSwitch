import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { remarkSafeHtmlBreaks } from './markdownSafeBreaks'

function renderMd(markdown: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, remarkSafeHtmlBreaks],
      children: markdown
    })
  )
}

describe('remarkSafeHtmlBreaks', () => {
  it('renders <br>, <br/>, <br /> inside GFM table cells as real line breaks', () => {
    const md = [
      '| 项目 | 说明 |',
      '| --- | --- |',
      '| A | 第一行<br>第二行<br/>第三行<br />第四行 |'
    ].join('\n')
    const html = renderMd(md)
    expect(html.replace(/<br\/>\n/g, '<br/>')).toContain('<td>第一行<br/>第二行<br/>第三行<br/>第四行</td>')
    expect(html).not.toContain('&lt;br')
  })

  it('preserves literal <br> inside inline code and fenced code blocks', () => {
    const md = [
      'Inline `<br>` and `<br />` stay literal.',
      '',
      '```html',
      '<div>line1<br>line2</div>',
      '```'
    ].join('\n')
    const html = renderMd(md)
    expect(html).toContain('<code>&lt;br&gt;</code>')
    expect(html).toContain('<code>&lt;br /&gt;</code>')
    expect(html).toContain('&lt;div&gt;line1&lt;br&gt;line2&lt;/div&gt;')
    expect(html).not.toContain('<code><br/></code>')
  })

  it('keeps malicious raw HTML inert and escaped without executing scripts or event handlers', () => {
    const md = [
      '| Col |',
      '| --- |',
      '| <script>alert(1)</script> <img src="x" onerror="alert(2)"> <iframe src="https://evil.example"></iframe> |'
    ].join('\n')
    const html = renderMd(md)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img ')
    expect(html).not.toContain('<iframe ')
    expect(html).not.toContain('onerror="alert(2)"')
  })
})
