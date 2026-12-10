import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, OutputFileRef, Thread } from '@shared/chat'
import { ChatStore } from './chatStore'

let userData: string
let chats: string
let store: ChatStore

function thread(id: string, title = id): Thread {
  return {
    id, title, messages: [], participants: [], driver: { profileId: null, model: null },
    projectDir: null, workdir: null, activeTurn: null, pause: null, createdAt: 1, updatedAt: 1
  }
}

beforeEach(() => {
  userData = mkdtempSync('/tmp/agentswitch-chat-store-')
  chats = join(userData, 'chats')
  store = new ChatStore(userData)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(userData, { recursive: true, force: true })
})

describe('ChatStore', () => {
  it('writes only requested chats, keeps their order and deletes the matching file', async () => {
    const { session } = (await store.open(null, false, true))
    expect(existsSync(chats)).toBe(false)
    expect(await store.save(session, 1, {
      upserts: [thread('a'), thread('b')], deletes: [], index: { order: ['b', 'a'], activeId: 'a' }
    })).toBe(true)
    expect((await store.load()).threads.map((t) => t.id)).toEqual(['b', 'a'])
    const sibling = join(chats, 'b.json')
    utimesSync(sibling, 1, 1)
    expect(await store.save(session, 2, { upserts: [thread('a', 'Renamed')], deletes: [] })).toBe(true)
    expect(statSync(sibling).mtimeMs).toBe(1000)
    expect(JSON.parse(readFileSync(join(chats, 'index.json'), 'utf8')).summaries).toContainEqual(expect.objectContaining({ summary: expect.objectContaining({ title: 'Renamed' }) }))
    expect((await store.load()).threads.find((t) => t.id === 'a')?.title).toBe('Renamed')

    expect(await store.save(session, 3, { upserts: [], deletes: ['a'], index: { order: ['b'], activeId: 'b' } })).toBe(true)
    expect(readdirSync(chats).sort()).toEqual(['b.json', 'index.json'])
    expect(existsSync(join(userData, 'threads'))).toBe(false)
  })

  it('keeps a newer synchronous flush when a staged import batch overlaps it', async () => {
    const { session } = (await store.open(null, false, true))
    let checks = 0
    const staged = store.saveImportBatch(session, 1, { upserts: [thread('a', 'Imported')], deletes: [] }, () => {
      if (++checks === 2) {
        expect(readdirSync(chats).some((name) => name.endsWith('.tmp'))).toBe(true)
        expect(store.flush(session, 2, { upserts: [thread('a', 'Newer')], deletes: [] })).toBe(true)
      }
      return true
    })
    await expect(staged).resolves.toBe(true)
    expect(checks).toBe(2)
    expect((await store.load()).threads[0].title).toBe('Newer')
    expect(readdirSync(chats).sort()).toEqual(['a.json', 'index.json'])
  })

  it('discards staged import histories after the transfer has ended', async () => {
    const { session } = (await store.open(null, false, true))
    await expect(store.saveImportBatch(session, 1, { upserts: [thread('a')], deletes: [] }, () => false)).resolves.toBe(false)
    expect((await store.load()).threads).toEqual([])
    expect(existsSync(chats)).toBe(false)
  })

  it('rejects malformed save requests before writing or consuming a revision', async () => {
    const { session } = (await store.open(null, false, true))
    const changes = { upserts: [thread('good')], deletes: [] }
    expect(await store.save(String(session), 1, changes)).toBe(false)
    expect(await store.save(session, NaN, changes)).toBe(false)
    expect(await store.save(session, 1, { ...changes, deletes: [null] })).toBe(false)
    expect(await store.save(session, 1, { ...changes, upserts: [{ id: 'malformed' }] })).toBe(false)
    expect(await store.save(session, 1, { ...changes, index: { activeId: null, order: [1] } })).toBe(false)
    expect(existsSync(chats)).toBe(false)
    expect(await store.save(session, 1, changes)).toBe(true)
    expect((await store.load()).threads).toEqual([thread('good')])
  })

  it('restores a pending queue with its send parameters and removes it with the chat', async () => {
    const driver = { profileId: 'driver', name: 'Driver', kind: 'claude' as const, model: 'model' }
    const queued = {
      ...thread('queued'), queueHold: 'external' as const,
      queuedMessages: [{
        id: 'pending', text: 'Waiting', driver, mentions: [driver], participants: [driver.profileId],
        projectDir: '/tmp/project', attachments: [{ id: 'file', name: 'notes.txt', path: '/tmp/notes.txt', size: 14, isImage: false, thumb: null }]
      }]
    }
    const { session } = (await store.open(null, false, true))
    expect(await store.save(session, 1, { upserts: [queued], deletes: [] })).toBe(true)
    const reopened = new ChatStore(userData)
    const loaded = (await reopened.open(null, false, true))
    expect(loaded.threads).toEqual([queued])
    expect(await reopened.save(loaded.session, 1, { upserts: [], deletes: [queued.id] })).toBe(true)
    expect((await reopened.load()).threads).toEqual([])
  })

  it('restores a chat permission override and drops an unknown mode', async () => {
    const { session } = (await store.open(null, false, true))
    const kept = { ...thread('kept'), autoApprove: 'edits' as const }
    const bad = { ...thread('bad'), autoApprove: 'root' } as unknown as ReturnType<typeof thread>
    expect(await store.save(session, 1, { upserts: [kept, bad], deletes: [] })).toBe(true)
    const loaded = (await new ChatStore(userData).open(null, false, true)).threads
    expect(loaded.find((t) => t.id === 'kept')?.autoApprove).toBe('edits')
    expect(loaded.find((t) => t.id === 'bad')?.autoApprove).toBeUndefined()
  })

  it('restores valid portable metadata while ignoring malformed optional fields', async () => {
    const image: OutputFileRef = {
      path: '/original/project/figure.svg', name: 'figure.svg', source: 'workspace-file', relativePath: 'figure.svg',
      size: 100, mimeType: 'image/svg+xml', bundlePath: 'attachments/figure.svg',
      fallbackPath: '/app/attachments/figure.svg', skippedReason: 'missing', inlineOnly: true
    }
    const path = '/original/project/notes.txt'
    const notes = { path, name: 'notes.txt', source: 'workspace-file' }
    mkdirSync(chats, { recursive: true })
    writeFileSync(join(chats, 'portable.json'), JSON.stringify({
      ...thread('portable'),
      sourceProjectDir: '/original/project',
      sourceProjectName: 42,
      messages: [
        { role: 'assistant', content: 'Updated', agent: {}, outputs: [path], outputFiles: [image, null, {},
          { ...notes, bundlePath: ['invalid'], size: -1, skippedReason: 'other', inlineOnly: 'false' }] },
        { role: 'assistant', content: 'Legacy', agent: {}, outputs: [path], outputFiles: false }
      ]
    }))
    const [loaded] = (await store.load()).threads
    expect(loaded.sourceProjectDir).toBe('/original/project')
    expect(loaded).not.toHaveProperty('sourceProjectName')
    expect(loaded.messages[0]).toHaveProperty('outputs', [path])
    expect(loaded.messages[0]).toHaveProperty('outputFiles', [image, notes])
    expect(loaded.messages[1]).not.toHaveProperty('outputFiles')
  })

  it('skips damaged chats and stale index entries while recovering unindexed files', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { session } = (await store.open(null, false, true))
    await store.save(session, 1, {
      upserts: [thread('good'), thread('broken'), thread('invalid'), thread('unindexed')], deletes: [],
      index: { order: ['broken', 'invalid', 'good'], activeId: 'broken' }
    })
    writeFileSync(join(chats, 'broken.json'), '{"id":')
    writeFileSync(join(chats, 'invalid.json'), '{"id":"invalid","messages":null}')
    writeFileSync(join(chats, 'interrupted.json.tmp'), 'incomplete')
    expect((await store.load())).toEqual({ threads: [thread('unindexed'), thread('good')], activeId: 'unindexed' })
    expect(warn).toHaveBeenCalledTimes(2)
    rmSync(join(chats, 'index.json'))
    mkdirSync(join(chats, 'index.json'))
    expect((await store.open(null, false, true)).threads.map((t) => t.id).sort()).toEqual(['good', 'unindexed'])
    expect(warn).toHaveBeenCalledWith('[chatStore] ignoring an unreadable chat index')
  })

  it('safely stores IDs that would collide with paths, metadata or other IDs', async () => {
    const ids = ['index', '../outside', 'legacy-localstorage-backup', 'UPPER', 'upper', 'a'.repeat(300)]
    const { session } = (await store.open(null, false, true))
    expect(await store.save(session, 1, { upserts: ids.map((id) => thread(id)), deletes: [] })).toBe(true)
    expect(new Set((await store.load()).threads.map((t) => t.id))).toEqual(new Set(ids))
    expect(readdirSync(userData)).toEqual(['chats'])
  })

  it('keeps the latest flush when a queued write arrives late, and retries a failed rename', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { session } = (await store.open(null, false, true))
    await store.save(session, 2, { upserts: [thread('a', 'Flushed')], deletes: [] })
    await store.save(session, 1, { upserts: [thread('a', 'Stale')], deletes: [] })
    expect((await store.load()).threads[0].title).toBe('Flushed')

    mkdirSync(join(chats, 'blocked.json'))
    const changes = { upserts: [thread('blocked')], deletes: [] }
    expect(await store.save(session, 3, changes)).toBe(false)
    expect(readdirSync(chats).sort()).toEqual(['a.json', 'blocked.json', 'index.json'])
    rmSync(join(chats, 'blocked.json'), { recursive: true })
    expect(await store.save(session, 4, changes)).toBe(true)
    expect((await store.load()).threads).toContainEqual(thread('blocked'))
    expect((await store.open(null, false, true)).session).not.toBe(session)
    expect(await store.save(session, 5, changes)).toBe(false)
  })

  it('migrates once, verifies collisions, and preserves both existing chats and the original backup', async () => {
    const { session } = (await store.open(null, false, true))
    await store.save(session, 1, {
      upserts: [thread('existing', 'Disk copy')], deletes: [],
      index: { order: ['existing'], activeId: 'existing' }
    })
    const raw = JSON.stringify({
      activeId: 'new', threads: [
        thread('existing', 'Legacy copy'),
        { ...thread('new'), history: [], historyState: 'loading' },
        { ...thread('preview'), preview: true }
      ]
    }, null, 2)
    const backup = join(chats, 'legacy-localstorage-backup.json')
    const opened = (await store.open(raw, false, true))
    expect(opened).toMatchObject({
      activeId: 'existing', hasBackup: true, threads: [thread('existing', 'Disk copy'), thread('new')]
    })
    expect(readFileSync(backup, 'utf8')).toBe(raw)
    utimesSync(join(chats, 'new.json'), 1, 1)
    await store.open(raw, false, true)
    expect(statSync(join(chats, 'new.json')).mtimeMs).toBe(1000)
    await store.open(JSON.stringify({ threads: [thread('later')] }), false, true)
    expect(readFileSync(backup, 'utf8')).toBe(raw)
    expect((await store.open(JSON.stringify({ threads: [thread('agentmux')] }), true, true)).threads.map((t) => t.id)).not.toContain('agentmux')
  })

  it('skips one invalid legacy chat and saves two valid chats, including messages with missing optional fields', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const agent = { profileId: 'test', name: 'Test', kind: 'claude', model: null }
    const legacyUser = { role: 'user', id: 'message', turnId: 'turn', text: 'Hello', driver: agent, createdAt: 1 }
    const minimal = { id: 'minimal', title: 'Minimal', messages: [legacyUser] }
    const raw = JSON.stringify({ activeId: 'invalid', threads: [thread('first'), { id: 'invalid', messages: [] }, minimal] })
    const opened = (await store.open(raw, false, true))
    expect(opened).toMatchObject({
      migrationComplete: false, hasBackup: false, activeId: 'first',
      threads: [thread('first'), { ...thread('minimal', 'Minimal'), createdAt: 0, updatedAt: 0, messages: [{ ...legacyUser, attachments: [], mentions: [] }] }]
    })
    expect(readdirSync(chats).sort()).toEqual(['first.json', 'index.json', 'minimal.json'])
    expect(warn).toHaveBeenCalledWith('[chatStore] skipping legacy chat', 2, 'Error')
    expect((await store.open(raw, false, true)).migrationComplete).toBe(false)
  })

  it('returns existing chats while malformed legacy JSON remains pending', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { session } = (await store.open(null, false, true))
    await store.save(session, 1, { upserts: [thread('existing')], deletes: [] })
    expect((await store.open('{', false, true))).toMatchObject({
      migrationComplete: false, hasBackup: false, threads: [thread('existing')]
    })
    expect(existsSync(join(chats, 'legacy-localstorage-backup.json'))).toBe(false)
  })

  it('does not bring back a chat deleted while a partial migration is waiting to retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const raw = JSON.stringify({ threads: [thread('deleted'), thread('kept'), { id: 'invalid' }] })
    const { session } = (await store.open(raw, false, true))
    expect(await store.save(session, 1, {
      upserts: [], deletes: ['deleted'], index: { activeId: 'kept', order: ['kept'] }
    })).toBe(true)
    expect((await store.open(raw, false, true))).toMatchObject({ migrationComplete: false, threads: [thread('kept')] })
    expect(existsSync(join(chats, 'deleted.json'))).toBe(false)
  })

  it('retries a partial migration without overwriting files and backs up only after verification', async () => {
    const raw = JSON.stringify({ activeId: 'retry', threads: [thread('copied'), thread('retry')] })
    mkdirSync(chats)
    const blocked = join(chats, 'retry.json')
    writeFileSync(blocked, '{')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await store.open(raw, false, true))).toMatchObject({
      migrationComplete: false, hasBackup: false, threads: [thread('copied')]
    })
    expect(readFileSync(blocked, 'utf8')).toBe('{')
    expect(existsSync(join(chats, 'legacy-localstorage-backup.json'))).toBe(false)
    utimesSync(join(chats, 'copied.json'), 1, 1)
    rmSync(blocked)
    expect((await store.open(raw, false, true))).toMatchObject({
      activeId: 'copied', migrationComplete: true, hasBackup: true, threads: [thread('copied'), thread('retry')]
    })
    expect(statSync(join(chats, 'copied.json')).mtimeMs).toBe(1000)
  })

  it('persists and reloads system compact divider messages cleanly', async () => {
    const withCompact: Thread = {
      ...thread('compacted'),
      messages: [
        { role: 'system', id: 'sys-1', turnId: '', kind: 'compact', profileIds: ['claude-1'], createdAt: 1234 }
      ]
    }
    const { session } = (await store.open(null, false, true))
    expect(await store.save(session, 1, { upserts: [withCompact], deletes: [] })).toBe(true)
    const reloaded = (await new ChatStore(userData).open(null, false, true))
    expect(reloaded.threads).toEqual([withCompact])
  })
})

it('builds a lightweight index and round-trips deferred legacy data through message patches', async () => {
  mkdirSync(chats)
  const legacyDetail = { tool: 'Write', diff: '内容'.repeat(6000) }
  const reply: AssistantMessage = {
    role: 'assistant', id: 'reply', turnId: 'turn', agent: { profileId: 'claude', name: 'Claude', kind: 'claude', model: null },
    actualModel: null, dispatchedBy: null, status: 'done', content: '完整对话正文',
    activity: [{ id: 'tool', type: 'write', target: 'file.txt', detail: legacyDetail }],
    others: [{ kind: 'legacy', payload: 'original'.repeat(1000) }],
    thinking: null, usage: null, outputs: [], error: null, notices: [], review: false, retry: 0,
    verdict: null, startedAt: 1, endedAt: 2
  }
  const withBody = { ...thread('body'), messages: [reply] }
  const other = { ...thread('other'), messages: [{ ...reply, content: 'queryable body' }] }
  writeFileSync(join(chats, 'body.json'), JSON.stringify(withBody))
  writeFileSync(join(chats, 'other.json'), JSON.stringify(other))
  writeFileSync(join(chats, 'index.json'), JSON.stringify({ order: ['other', 'body'], activeId: 'body' }))
  writeFileSync(join(chats, 'legacy-localstorage-backup.json'), JSON.stringify(thread('legacy')))
  writeFileSync(join(chats, '.hidden.json'), JSON.stringify(thread('hidden')))
  writeFileSync(join(chats, 'body.json.tmp'), 'incomplete')
  writeFileSync(join(chats, 'other.bak'), 'backup')

  const opened = await store.open(null, false)
  expect(opened.threads.map(({ id }) => id)).toEqual(['other', 'body'])
  expect(opened.threads[0]).toMatchObject({ messageCount: 1, messages: [] })
  const projected = opened.threads[1].messages[0] as AssistantMessage
  expect(projected).toMatchObject({
    content: reply.content, activity: [{ detailDeferred: true, detail: { tool: 'Write' } }],
    others: [{ kind: 'legacy', payload: '', payloadLength: 8000 }]
  })
  expect(await store.detail('body', 'reply', 0, 'activity')).toEqual(legacyDetail)
  expect(await store.detail('body', 'reply', 0, 'other')).toBe(reply.others[0].payload)
  const loadThread = vi.spyOn(store, 'loadThread')
  expect((await store.search('body', () => true)).sort()).toEqual(['body', 'other'])
  expect(loadThread.mock.calls.map(([id]) => id)).toEqual(['other'])
  expect(await store.search('other queryable', () => true)).toEqual(['other'])
  expect(await store.save(opened.session, 1, {
    upserts: [], deletes: [],
    patches: [{ fields: { id: 'body', title: 'Renamed' }, messages: [{ ...projected, status: 'stopped' }] }]
  })).toBe(true)
  const persisted = JSON.parse(readFileSync(join(chats, 'body.json'), 'utf8'))
  expect(persisted).toMatchObject({
    title: 'Renamed',
    messages: [{ status: 'stopped', activity: [{ detail: { tool: 'Write' }, blobRef: { bytes: expect.any(Number) } }],
      others: [{ payload: '', blobRef: { bytes: expect.any(Number) } }] }]
  })
  expect((await new ChatStore(userData).loadThread('body', true))?.messages).toEqual([{ ...reply, status: 'stopped' }])
  const index = JSON.parse(readFileSync(join(chats, 'index.json'), 'utf8'))
  expect(index.summaries.every(({ summary }: { summary: Thread }) => summary.messages.length === 0)).toBe(true)
  expect(readFileSync(join(chats, 'other.json'), 'utf8')).toBe(JSON.stringify(other))
})

function interruptedFixture(id: string): Thread {
  const reply: AssistantMessage = {
    role: 'assistant', id: 'reply', turnId: 'turn', agent: { profileId: 'worker', name: 'Worker', kind: 'codex', model: null },
    actualModel: null, dispatchedBy: { profileId: 'driver', name: 'Driver', kind: 'codex', model: null }, status: 'streaming', content: 'Partial answer with searchable output',
    activity: [
      { id: 'running', type: 'write', target: 'a.txt', status: 'running', detail: { tool: 'Write', diff: '+partial' } },
      { id: 'finished', type: 'write', target: 'b.txt', status: 'done', detail: { tool: 'Write', diff: '+complete' } }
    ],
    others: [{ kind: 'stdout', payload: 'retained output' }],
    thinking: { text: 'Partial reasoning', startedAt: 1, endedAt: null, tokens: 2 },
    usage: null, outputs: ['/tmp/step-2.md'], error: null, notices: [], review: false, retry: 0,
    verdict: null, startedAt: 1, endedAt: null
  }
  return {
    ...thread(id), activeTurn: 'turn', pause: { turnId: 'turn', reason: 'legacy pause' },
    messages: [reply, { ...reply, id: 'queued', status: 'queued', activity: [] }]
  }
}

it('heals the selected history at startup and later heals an inactive history when opened', async () => {
  const selected = interruptedFixture('selected')
  const live = interruptedFixture('live')
  const { session } = await store.open(null, false)
  expect(await store.save(session, 1, {
    upserts: [selected, live], deletes: [], index: { order: ['selected', 'live'], activeId: 'selected' }
  })).toBe(true)

  const active = new Set(['live'])
  const reopened = new ChatStore(userData, (id) => active.has(id))
  const opened = await reopened.open(null, false)
  expect(opened.threads.find((item) => item.id === 'selected')).toMatchObject({
    activeTurn: null, pause: null, messages: [{ status: 'interrupted' }, { status: 'interrupted' }]
  })
  const stored = JSON.parse(readFileSync(join(chats, 'selected.json'), 'utf8')) as Thread
  const reply = selected.messages[0] as AssistantMessage
  expect(stored.messages).toEqual([
    { ...reply, status: 'interrupted', activity: [{ ...reply.activity[0], status: 'error' }, reply.activity[1]] },
    { ...selected.messages[1], status: 'interrupted' }
  ])
  const diskIndex = JSON.parse(readFileSync(join(chats, 'index.json'), 'utf8'))
  expect(diskIndex.summaries).toContainEqual(expect.objectContaining({
    summary: expect.objectContaining({ id: 'selected', activeTurn: null, pause: null })
  }))
  expect(await reopened.search('searchable output', () => true)).toContain('selected')
  expect(await reopened.loadThread('live', true)).toMatchObject({
    activeTurn: 'turn', messages: [{ status: 'streaming', activity: [{ status: 'running' }, { status: 'done' }] }, { status: 'queued' }]
  })
  expect(JSON.parse(readFileSync(join(chats, 'live.json'), 'utf8'))).toEqual(live)
  active.delete('live')
  expect(await reopened.loadThread('live', true)).toMatchObject({
    activeTurn: null, messages: [{ status: 'interrupted' }, { status: 'interrupted' }]
  })
})

it('never publishes a repair over a newer synchronous renderer flush', async () => {
  let flushDuringLoad: (() => void) | undefined
  const healing = new ChatStore(userData, () => {
    const flush = flushDuringLoad
    flushDuringLoad = undefined
    flush?.()
    return false
  })
  const { session } = await healing.open(null, false)
  const stale = interruptedFixture('race')
  expect(await healing.save(session, 1, { upserts: [stale], deletes: [] })).toBe(true)
  const newest = { ...thread('race'), title: 'Newer revision' }
  flushDuringLoad = () => {
    expect(healing.flush(session, 2, { upserts: [newest], deletes: [] })).toBe(true)
  }
  expect(await healing.loadThread('race', true)).toEqual(newest)
  expect(JSON.parse(readFileSync(join(chats, 'race.json'), 'utf8'))).toEqual(newest)
})

describe('save failure reporting', () => {
  it('returns and logs the real code, message and thread id instead of a bare false', async () => {
    const log = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = new ChatStore(userData, undefined, log)
    const { session } = await logged.open(null, false, true)
    expect(await logged.save(session, 1, { upserts: [thread('t')], deletes: [] })).toBe(true)

    const conflict = await logged.saveDetailed(session, 2, { upserts: [], deletes: [], patches: [{ fields: { id: 't' }, order: ['ghost'] }] })
    expect(conflict).toMatchObject({ ok: false, code: 'E_PATCH_CONFLICT', threadId: 't' })
    expect(log).toHaveBeenLastCalledWith('chat save failed', expect.objectContaining({ code: 'E_PATCH_CONFLICT', threadId: 't', message: expect.stringContaining('ghost') }))

    expect(await logged.saveDetailed(session + 1, 3, { upserts: [], deletes: [] })).toMatchObject({ ok: false, code: 'E_STALE_SESSION' })
    expect(await logged.saveDetailed(session, 3, { upserts: [{ id: 'bad' }], deletes: [] })).toMatchObject({ ok: false, code: 'E_INVALID_CHANGES' })
    expect(logged.flushDetailed(session, 3, { upserts: [], deletes: [], patches: [{ fields: { id: 'missing' } }] }))
      .toMatchObject({ ok: false, code: 'E_PATCH_BASE_MISSING', threadId: 'missing' })
  })

  it.skipIf(process.getuid?.() === 0)('passes through filesystem errno codes such as EACCES', async () => {
    const log = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = new ChatStore(userData, undefined, log)
    const { session } = await logged.open(null, false, true)
    expect(await logged.save(session, 1, { upserts: [thread('t')], deletes: [] })).toBe(true)
    chmodSync(chats, 0o500)
    try {
      const result = await logged.saveDetailed(session, 2, { upserts: [thread('t', 'Renamed')], deletes: [] })
      expect(result).toMatchObject({ ok: false, code: 'EACCES', threadId: 't' })
      expect(logged.flushDetailed(session, 2, { upserts: [thread('t', 'Renamed')], deletes: [] })).toMatchObject({ ok: false, code: 'EACCES', threadId: 't' })
      expect(log).toHaveBeenCalledWith('chat flush failed', expect.objectContaining({ code: 'EACCES', threadId: 't' }))
    } finally {
      chmodSync(chats, 0o700)
    }
  })
})
