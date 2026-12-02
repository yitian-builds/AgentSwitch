import { describe, expect, it } from 'vitest'
import type { AssistantMessage, Message, UserMessage } from '@shared/chat'
import {
  TURN_BOOKMARKS_STORAGE_KEY,
  cleanMarkdownExcerpt,
  clearThreadTurnBookmarks,
  computeTickWidth,
  extractConversationTurns,
  loadTurnBookmarks,
  toggleTurnBookmark,
  type StorageLike,
  type TurnExtractLabels
} from './turnNavigator'

const LABELS: TurnExtractLabels = {
  imageFallback: '[图片]',
  attachmentFallback: '[附件]',
  streamingFallback: '正在思考与生成…',
  emptyReplyFallback: '暂无回复内容'
}

const agent = { profileId: 'p1', name: 'Claude', kind: 'claude' as const, model: 'claude-sonnet' }

function makeUser(overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    role: 'user',
    id: 'u1',
    turnId: 't1',
    text: '第一行提问\n第二行补充',
    attachments: [],
    driver: agent,
    mentions: [],
    createdAt: 1000,
    ...overrides
  }
}

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    id: 'a1',
    turnId: 't1',
    agent,
    actualModel: null,
    dispatchedBy: null,
    status: 'done',
    content: '这是回复正文。',
    activity: [],
    thinking: null,
    usage: null,
    others: [],
    outputs: [],
    error: null,
    notices: [],
    review: false,
    retry: 0,
    verdict: null,
    startedAt: 1100,
    endedAt: 1200,
    ...overrides
  }
}

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    }
  }
}

describe('cleanMarkdownExcerpt', () => {
  it('strips headings, bold/italic, links, tables, HTML tags, and fenced code blocks', () => {
    const md = [
      '## 核心方案',
      '请参考 [官方文档](https://example.com/docs) 中的 **关键配置** 与 *注意事项*。',
      '```ts',
      'const secret = 42',
      '```',
      '| 指标 | 数值 |',
      '| --- | :---: |',
      '| 延迟 | `12ms`<br/>稳定 |'
    ].join('\n')

    const result = cleanMarkdownExcerpt(md, 200)
    expect(result).not.toContain('##')
    expect(result).not.toContain('https://example.com')
    expect(result).not.toContain('```')
    expect(result).not.toContain('---')
    expect(result).not.toContain('<br/>')
    expect(result).toContain('核心方案')
    expect(result).toContain('官方文档')
    expect(result).toContain('关键配置')
    expect(result).toContain('注意事项')
    expect(result).toContain('12ms')
    expect(result).toContain('稳定')
  })

  it('falls back to unfenced code content when reply consists solely of a code block', () => {
    const md = '```json\n{"ok": true}\n```'
    expect(cleanMarkdownExcerpt(md)).toBe('{"ok": true}')
  })

  it('truncates long text cleanly with ellipsis', () => {
    const longText = '这是一段很长的测试文本'.repeat(30)
    const out = cleanMarkdownExcerpt(longText, 50)
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(51)
  })
})

describe('extractConversationTurns', () => {
  it('groups user+assistant messages into turns and skips system/handoff entries', () => {
    const messages: Message[] = [
      makeUser({ id: 'u1', turnId: 't1', text: '  \n  如何优化首屏加载？  \n更多细节' }),
      makeAssistant({ id: 'a1', turnId: 't1', content: '# 建议\n使用 **懒加载** 与代码分割。' }),
      { role: 'system', id: 's1', turnId: '', kind: 'compact', profileIds: ['p1'], createdAt: 1500 },
      makeUser({ id: 'u-handoff', turnId: 't-ho', kind: 'handoff', text: '生成交接文档' }),
      makeAssistant({ id: 'a-handoff', turnId: 't-ho', content: '交接完成' }),
      makeUser({
        id: 'u2',
        turnId: 't2',
        text: '',
        attachments: [{ id: 'att1', name: 'shot.png', path: '/tmp/shot.png', size: 100, isImage: true, thumb: null }]
      }),
      makeAssistant({ id: 'a2', turnId: 't2', status: 'streaming', content: '' })
    ]

    const turns = extractConversationTurns(messages, new Set(['t1']), LABELS)
    expect(turns).toHaveLength(2)

    expect(turns[0]).toEqual({
      turnId: 't1',
      anchorId: 'u1',
      index: 1,
      userTitle: '如何优化首屏加载？',
      assistantExcerpt: '建议 使用 懒加载 与代码分割。',
      isStreaming: false,
      isBookmarked: true
    })

    expect(turns[1]).toEqual({
      turnId: 't2',
      anchorId: 'u2',
      index: 2,
      userTitle: '[图片]',
      assistantExcerpt: '正在思考与生成…',
      isStreaming: true,
      isBookmarked: false
    })
  })

  it('uses attachment fallback for non-image file-only user messages and empty reply fallback', () => {
    const messages: Message[] = [
      makeUser({
        id: 'u1',
        turnId: 't1',
        text: '   ',
        attachments: [{ id: 'att1', name: 'report.pdf', path: '/tmp/report.pdf', size: 100, isImage: false, thumb: null }]
      }),
      makeAssistant({ id: 'a1', turnId: 't1', status: 'done', content: '' })
    ]

    const turns = extractConversationTurns(messages, new Set(), LABELS)
    expect(turns[0].userTitle).toBe('[附件]')
    expect(turns[0].assistantExcerpt).toBe('暂无回复内容')
  })
})

describe('computeTickWidth', () => {
  it('returns default resting width when unhovered', () => {
    expect(computeTickWidth(0, null)).toBe(8)
    expect(computeTickWidth(5, null)).toBe(8)
  })

  it('returns stepped fisheye widths for distances 0, 1, 2, 3, and >=4', () => {
    expect(computeTickWidth(4, 4)).toBe(24)
    expect(computeTickWidth(3, 4)).toBe(18)
    expect(computeTickWidth(5, 4)).toBe(18)
    expect(computeTickWidth(2, 4)).toBe(13)
    expect(computeTickWidth(6, 4)).toBe(13)
    expect(computeTickWidth(1, 4)).toBe(9)
    expect(computeTickWidth(7, 4)).toBe(9)
    expect(computeTickWidth(0, 4)).toBe(6)
    expect(computeTickWidth(9, 4)).toBe(6)
  })
})

describe('turn bookmark storage', () => {
  it('isolates bookmarks per thread, toggles cleanly, and cleans up deleted threads', () => {
    const storage = createMemoryStorage()

    expect(loadTurnBookmarks('thread-a', storage).size).toBe(0)

    const afterAddA = toggleTurnBookmark('thread-a', 'turn-1', storage)
    expect([...afterAddA]).toEqual(['turn-1'])

    toggleTurnBookmark('thread-a', 'turn-2', storage)
    toggleTurnBookmark('thread-b', 'turn-9', storage)

    expect([...loadTurnBookmarks('thread-a', storage)]).toEqual(['turn-1', 'turn-2'])
    expect([...loadTurnBookmarks('thread-b', storage)]).toEqual(['turn-9'])

    const afterRemoveA = toggleTurnBookmark('thread-a', 'turn-1', storage)
    expect([...afterRemoveA]).toEqual(['turn-2'])

    clearThreadTurnBookmarks('thread-a', storage)
    expect(loadTurnBookmarks('thread-a', storage).size).toBe(0)
    expect([...loadTurnBookmarks('thread-b', storage)]).toEqual(['turn-9'])
  })

  it('tolerates corrupt or non-object JSON in localStorage without throwing', () => {
    const storage = createMemoryStorage()
    storage.setItem(TURN_BOOKMARKS_STORAGE_KEY, '{broken json')
    expect(loadTurnBookmarks('thread-a', storage).size).toBe(0)

    storage.setItem(TURN_BOOKMARKS_STORAGE_KEY, '["not-an-object"]')
    expect(loadTurnBookmarks('thread-a', storage).size).toBe(0)

    // Subsequent toggle recovers cleanly
    const set = toggleTurnBookmark('thread-a', 'turn-1', storage)
    expect([...set]).toEqual(['turn-1'])
  })
})
