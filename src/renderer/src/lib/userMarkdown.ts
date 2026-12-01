import type { AgentRef, UserMessage } from '@shared/chat'
import { scanFileReferences, type FileReferenceSpan } from '@shared/fileReferences'
import { kiroMentions, maskCode } from '@shared/mentions'

type UserMarkdownToken =
  | ({ kind: 'file' } & FileReferenceSpan)
  | { kind: 'mention'; start: number; end: number; raw: string; agent: AgentRef }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Protect attachment labels that contain Markdown syntax before parsing the message. */
export function prepareUserMarkdown({ text, mentions, attachments }: Pick<UserMessage, 'text' | 'mentions' | 'attachments'>) {
  const files = scanFileReferences(text, attachments)
  const tokens: UserMarkdownToken[] = files.map((file) => ({ ...file, kind: 'file' }))
  if (mentions.length && text.includes('@')) {
    const names = mentions.map((a) => a.name).filter(Boolean).sort((a, b) => b.length - a.length)
    if (names.length) {
      const re = new RegExp('@(' + names.map(escapeRe).join('|') + ')(?:\\(([^)\\s]+)\\))?', 'g')
      for (const match of maskCode(text).matchAll(re)) {
        const start = match.index
        const end = start + match[0].length
        if (files.some((file) => file.start < end && file.end > start)) continue
        const agent = mentions.find((a) => a.name === match[1])!
        tokens.push({ kind: 'mention', start, end, raw: text.slice(start, end), agent: { ...agent, model: match[2] ?? agent.model } })
      }
    }
  }
  const kiro = mentions.find((agent) => agent.kind === 'kiro')
  if (kiro) {
    for (const match of kiroMentions(maskCode(text))) {
      const start = match.index!
      const end = start + match[0].length
      if (!tokens.some((token) => token.start < end && token.end > start)) {
        tokens.push({ kind: 'mention', start, end, raw: match[0], agent: { ...kiro, model: match[1] ?? kiro.model } })
      }
    }
  }
  tokens.sort((a, b) => a.start - b.start)
  if (!tokens.length) return { text, sentinel: '', tokens }

  const decoded = text.replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex, decimal) => {
    const code = Number.parseInt(hex ?? decimal, hex ? 16 : 10)
    return code <= 0x10FFFF ? String.fromCodePoint(code) : entity
  })
  let sentinel = '\uE000as'
  while (text.includes(sentinel) || decoded.includes(sentinel)) sentinel += 'x'
  let markdown = ''
  let after = 0
  tokens.forEach(({ start, end }, index) => {
    markdown += text.slice(after, start) + sentinel + index + '\uE001'
    after = end
  })
  return { text: markdown + text.slice(after), sentinel, tokens }
}
