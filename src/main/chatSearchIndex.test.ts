import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StoredThread } from '@shared/chat'
import {
  ChatSearchIndex,
  buildSearchSnippet,
  cleanSearchableText,
  extractIndexableMessages,
  isSearchableChatFile
} from './chatSearchIndex'
import { ChatStore } from './chatStore'

function makeThread(
  id: string,
  title: string,
  updatedAt: number,
  messages: StoredThread['messages'],
  projectDir: string | null = '/repo/app'
): StoredThread {
  return {
    id,
    title,
    projectDir,
    workdir: projectDir,
    participants: ['claude-1'],
    driver: { profileId: 'claude-1', model: null },
    messages,
    activeTurn: null,
    pause: null,
    createdAt: 1_000,
    updatedAt
  }
}

describe('chatSearchIndex', () => {
  let root = ''
  let chatsDir = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agentswitch-chat-search-'))
    chatsDir = join(root, 'chats')
  })

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('excludes backup, index, .bak, and .tmp files from full-text indexing', () => {
    expect(isSearchableChatFile('index.json')).toBe(false)
    expect(isSearchableChatFile('legacy-localstorage-backup.json')).toBe(false)
    expect(isSearchableChatFile('thread-1.json.bak')).toBe(false)
    expect(isSearchableChatFile('thread-1.json.tmp')).toBe(false)
    expect(isSearchableChatFile('thread-1.json')).toBe(true)
  })

  it('strips hidden markers, base64 data URIs, and giant activity/others payloads from indexed messages', () => {
    const cleaned = cleanSearchableText(
      'Here is the screenshot data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==\n<!-- agentswitch:{"title":"HiddenMarkerToken"} -->'
    )
    expect(cleaned).not.toContain('HiddenMarkerToken')
    expect(cleaned).not.toContain('iVBORw0KGgo')
    expect(cleaned).toContain('[data]')

    const extracted = extractIndexableMessages([
      {
        role: 'user',
        id: 'u-1',
        turnId: 't-1',
        text: '请排查 SQLite 锁冲突原因',
        attachments: [],
        driver: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
        mentions: [],
        createdAt: 1_500
      },
      {
        role: 'assistant',
        id: 'a-1',
        turnId: 't-1',
        agent: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
        actualModel: null,
        dispatchedBy: null,
        status: 'done',
        content: '原因是 WAL 模式下并发写入未设置 busy_timeout。',
        activity: [
          {
            id: 'act-1',
            type: 'run',
            target: 'sqlite3',
            status: 'done',
            detail: {
              input: 'SECRET_ACTIVITY_INPUT_SHOULD_NEVER_BE_INDEXED',
              output: 'SECRET_ACTIVITY_OUTPUT_SHOULD_NEVER_BE_INDEXED',
              diff: 'SECRET_ACTIVITY_DIFF_SHOULD_NEVER_BE_INDEXED'
            }
          }
        ],
        thinking: { text: 'SECRET_THINKING_SHOULD_NOT_BE_INDEXED', tokens: 50, startedAt: 1_500, endedAt: 1_600, timed: true },
        usage: null,
        others: [{ kind: 'raw', payload: 'SECRET_OTHER_PAYLOAD_SHOULD_NEVER_BE_INDEXED' }],
        outputs: [],
        error: null,
        notices: [],
        review: false,
        retry: 0,
        verdict: null,
        startedAt: 1_500,
        endedAt: 1_800
      }
    ])

    expect(extracted).toHaveLength(2)
    const dump = JSON.stringify(extracted)
    expect(dump).not.toContain('SECRET_ACTIVITY_')
    expect(dump).not.toContain('SECRET_OTHER_PAYLOAD_')
    expect(dump).not.toContain('SECRET_THINKING_')
    expect(extracted[1]?.text).toContain('busy_timeout')
  })

  it('supports multi-keyword AND matching, title-first ranking, and compact snippet offsets', () => {
    const index = new ChatSearchIndex()

    index.indexThread(
      makeThread('msg-only', '日常调试记录', 5_000, [
        {
          role: 'user',
          id: 'u-10',
          turnId: 't-10',
          text: '为什么 Electron 独立窗口在 macOS 全屏切换时会出现红绿灯偏移？',
          attachments: [],
          driver: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
          mentions: [],
          createdAt: 4_500
        },
        {
          role: 'assistant',
          id: 'a-10',
          turnId: 't-10',
          agent: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
          actualModel: null,
          dispatchedBy: null,
          status: 'done',
          content: '在 Electron hiddenInset 模式下，需要监听 fullscreen 事件动态收起红绿灯安全区。',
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
          startedAt: 4_600,
          endedAt: 4_900
        }
      ]),
      'msg-only.json'
    )

    index.indexThread(
      makeThread('title-hit', 'Electron 红绿灯安全区修复', 3_000, [
        {
          role: 'user',
          id: 'u-20',
          turnId: 't-20',
          text: '检查顶栏内边距',
          attachments: [],
          driver: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
          mentions: [],
          createdAt: 2_900
        }
      ]),
      'title-hit.json'
    )

    const hits = index.search({ query: 'electron 红绿灯', limit: 20 })
    expect(hits.map((h) => h.chatId)).toEqual(['title-hit', 'msg-only'])
    expect(hits[0]?.titleMatch).toBe(true)
    expect(hits[1]?.titleMatch).toBe(false)
    expect(hits[1]?.matchCount).toBe(2)
    expect(hits[1]?.bestMatch?.messageId).toBe('a-10')
    expect(hits[1]?.bestMatch?.role).toBe('assistant')

    const best = hits[1]!.bestMatch!
    const highlightedSlice = best.snippet.slice(best.matchStart, best.matchEnd).toLowerCase()
    expect(['electron', '红绿灯']).toContain(highlightedSlice)

    // Unmatched multi-keyword AND query should return empty
    expect(index.search({ query: 'electron 不存在的关键词' })).toEqual([])
  })

  it('caches by mtimeMs and incrementally updates via ChatStore on save/rename/delete without re-reading unchanged files', async () => {
    const store = new ChatStore(root)
    const t1 = makeThread('chat-alpha', 'Alpha 架构讨论', 1_000, [
      {
        role: 'user',
        id: 'm-alpha-1',
        turnId: 'turn-1',
        text: '如何设计轻量全文检索索引？',
        attachments: [],
        driver: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
        mentions: [],
        createdAt: 900
      }
    ])
    const t2 = makeThread('chat-beta', 'Beta 性能优化', 2_000, [
      {
        role: 'assistant',
        id: 'm-beta-1',
        turnId: 'turn-2',
        agent: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
        actualModel: null,
        dispatchedBy: null,
        status: 'done',
        content: '使用 mtimeMs 增量缓存避免重复读取 148MB 历史目录。',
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
        startedAt: 1_800,
        endedAt: 1_950
      }
    ])

    const opened = await store.open(JSON.stringify({ threads: [t1, t2], activeId: 'chat-alpha' }), false)
    // Write noisy backup and .tmp files that must be ignored
    await writeFile(join(chatsDir, 'legacy-localstorage-backup.json'), JSON.stringify({ huge: '148MB_NOISE_TOKEN' }))
    await writeFile(join(chatsDir, 'chat-alpha.json.bak'), JSON.stringify({ huge: 'BAK_NOISE_TOKEN' }))
    await writeFile(join(chatsDir, 'chat-alpha.json.tmp'), JSON.stringify({ huge: 'TMP_NOISE_TOKEN' }))

    const hits1 = await store.searchMessages({ query: '148MB 增量缓存' })
    expect(hits1).toHaveLength(1)
    expect(hits1[0]?.chatId).toBe('chat-beta')
    expect(hits1[0]?.bestMatch?.messageId).toBe('m-beta-1')

    // Noise tokens from backup/.bak/.tmp must never match
    expect(await store.searchMessages({ query: '148MB_NOISE_TOKEN' })).toEqual([])
    expect(await store.searchMessages({ query: 'BAK_NOISE_TOKEN' })).toEqual([])
    expect(await store.searchMessages({ query: 'TMP_NOISE_TOKEN' })).toEqual([])

    // Live incremental update when a thread is updated via store.save
    const updatedAlpha: StoredThread = {
      ...t1,
      title: 'Alpha 架构定稿',
      updatedAt: 3_000,
      messages: [
        ...t1.messages,
        {
          role: 'assistant',
          id: 'm-alpha-2',
          turnId: 'turn-1',
          agent: { profileId: 'claude-1', name: 'Claude', kind: 'claude', model: null },
          actualModel: null,
          dispatchedBy: null,
          status: 'done',
          content: '新增了平滑居中跳转与 1.8 秒高亮反馈。',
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
          startedAt: 2_800,
          endedAt: 2_950
        }
      ]
    }
    await store.save(opened.session, 1, {
      upserts: [updatedAlpha],
      deletes: [],
      index: {
        order: ['chat-alpha', 'chat-beta'],
        activeId: 'chat-alpha'
      }
    })

    const hits2 = await store.searchMessages({ query: '平滑居中跳转' })
    expect(hits2).toHaveLength(1)
    expect(hits2[0]?.chatId).toBe('chat-alpha')
    expect(hits2[0]?.title).toBe('Alpha 架构定稿')
    expect(hits2[0]?.bestMatch?.messageId).toBe('m-alpha-2')

    // Deleting a thread via store.save(deletes) removes it from the in-memory search index immediately
    await store.save(opened.session, 2, {
      upserts: [],
      deletes: ['chat-beta'],
      index: {
        order: ['chat-alpha'],
        activeId: 'chat-alpha'
      }
    })
    expect(await store.searchMessages({ query: '148MB 增量缓存' })).toEqual([])
  })

  it('builds compact snippets with accurate matchStart and matchEnd indices', () => {
    const longText = '前缀说明文字'.repeat(12) + '关键的目标检索词出现在这里' + '后续补充说明文字'.repeat(12)
    const { snippet, matchStart, matchEnd } = buildSearchSnippet(
      longText,
      longText.toLowerCase(),
      ['目标检索词']
    )
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet.slice(matchStart, matchEnd)).toBe('目标检索词')
  })
})
