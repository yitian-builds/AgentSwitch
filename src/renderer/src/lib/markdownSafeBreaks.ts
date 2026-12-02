interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
}

const STANDALONE_BR_RE = /^<br\s*\/?>$/i
const INLINE_BR_SPLIT_RE = /(<br\s*\/?>)/gi

/**
 * Controlled remark plugin that converts literal `<br>`, `<br/>`, `<br />`
 * into mdast `break` nodes (which render as React `<br />`), while:
 * - Never enabling raw HTML (`rehype-raw`), so `<script>`, `<iframe>`, `onerror`, etc. remain inert/escaped.
 * - Skipping `code` and `inlineCode` nodes so `` `<br>` `` and fenced blocks keep literal text.
 */
export function remarkSafeHtmlBreaks() {
  return (tree: MdastNode): void => {
    const visit = (node: MdastNode): void => {
      if (node.type === 'code' || node.type === 'inlineCode' || !node.children) return
      node.children = node.children.flatMap((child): MdastNode[] => {
        if (child.type === 'html' && typeof child.value === 'string' && STANDALONE_BR_RE.test(child.value.trim())) {
          return [{ type: 'break' }]
        }
        if (child.type === 'text' && typeof child.value === 'string' && /<br\s*\/?>/i.test(child.value)) {
          const parts = child.value.split(INLINE_BR_SPLIT_RE)
          const out: MdastNode[] = []
          for (const part of parts) {
            if (!part) continue
            if (STANDALONE_BR_RE.test(part)) out.push({ type: 'break' })
            else out.push({ type: 'text', value: part })
          }
          return out
        }
        visit(child)
        return [child]
      })
    }
    visit(tree)
  }
}
