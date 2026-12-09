interface Point { offset?: number }

interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
  position?: { start: Point; end: Point }
}

/**
 * CJK scripts and full-width / general punctuation. Private-use characters stay allowed because
 * user-message @model / #file sentinels use them; Latin letters stay allowed (`/wiki/Café`).
 */
const CUT = /[\u2000-\u206F\u2E80-\u303F\u3040-\u30FF\u3100-\u31FF\u3200-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{3FFFF}]/u
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', '*', '_', '~', "'", '"'])
const VALID = /^(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s/?#]*[a-z\d]/i

const count = (s: string, c: string) => s.split(c).length - 1

function trimTail(head: string): string {
  let end = head.length
  let extraClosers: number | undefined
  while (end > 0) {
    const last = head[end - 1]
    if (!TRAILING.has(last)) {
      if (last !== ')') break
      extraClosers ??= count(head, ')') - count(head, '(')
      if (extraClosers <= 0) break
      extraClosers--
    }
    end--
  }
  return head.slice(0, end)
}

/** Require a source span matching the label. GFM fallback links without positions are left unchanged. */
function isBareAutolink(node: MdNode): node is MdNode & { url: string; children: [MdNode & { value: string }] } {
  if (node.type !== 'link' || node.children?.length !== 1) return false
  const [child] = node.children
  const value = child.value
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  return child.type === 'text' && typeof value === 'string' && typeof node.url === 'string' &&
    (node.url === value || node.url === 'http://' + value) && !/^mailto:/i.test(node.url) &&
    start !== undefined && end !== undefined && end - start === value.length
}

/**
 * GFM autolink literals swallow CJK text glued to a URL (`会话https://a.com/你好`). Split the link at the
 * first CJK character or full-width punctuation and return the rest as plain text. Known limitation: a
 * second URL inside the returned tail is not re-linked.
 */
export function remarkBareUrlBoundary() {
  return (tree: MdNode): void => {
    const visit = (node: MdNode): void => {
      if (node.type === 'code' || node.type === 'inlineCode' || !node.children) return
      node.children = node.children.flatMap((child): MdNode[] => {
        if (!isBareAutolink(child)) {
          visit(child)
          return [child]
        }
        const value = child.children[0].value
        const idx = value.search(CUT)
        if (idx < 0) return [child]
        const head = trimTail(value.slice(0, idx))
        if (!VALID.test(head)) return [child]
        const { position: _position, ...link } = child
        return [
          { ...link, url: child.url === value ? head : 'http://' + head, children: [{ type: 'text', value: head }] },
          { type: 'text', value: value.slice(head.length) }
        ]
      })
    }
    visit(tree)
  }
}
