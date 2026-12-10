import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatChanges, ChatSaveResult, MessageInput, OpenChats, Thread } from '@shared/chat'
import { REVIEW_NOTE_LIMITS, type ReviewNote } from '@shared/reviewNotes'
import type { AgentEvent, ChatEvent, ChatFlushAck, ChatFlushRequest, RunRequest } from '@shared/types'

vi.mock('./i18n', () => ({ t: (key: string) => key }))

const input: MessageInput = {
  text: '', attachments: [], driver: { profileId: 'test', name: 'Test', kind: 'claude', model: 'test-model' },
  mentions: [], participants: ['test'], projectDir: '/tmp/test-project'
}
const imported: Thread['imported'] = {
  key: 'history', profileId: 'test', kind: 'claude', nativeId: 'native', importedAt: 1, notice: null
}
const fixture: Thread = {
  id: 'thread', title: 'Test', projectDir: null, workdir: null, participants: ['test'],
  driver: { profileId: 'test', model: null }, messages: [], activeTurn: null, pause: null, createdAt: 1, updatedAt: 1
}

const api = {
  open: vi.fn<() => Promise<OpenChats>>(),
  loadThread: vi.fn(),
  onEvent: vi.fn<(callback: (event: ChatEvent) => void) => void>(),
  send: vi.fn<(request: RunRequest) => Promise<void>>(),
  active: vi.fn(),
  pendingPermissions: vi.fn(),
  resume: vi.fn(),
  stop: vi.fn(),
  stopStep: vi.fn(),
  deleteThread: vi.fn(),
  save: vi.fn<(session: number, revision: number, changes: ChatChanges) => Promise<ChatSaveResult | { ok: boolean; revision: number }>>(),
  flush: vi.fn<(session: number, revision: number, changes: ChatChanges) => boolean>(),
  onFlushRequest: vi.fn<(callback: (req: ChatFlushRequest) => void) => () => void>(),
  ackFlush: vi.fn<(ack: ChatFlushAck) => void>(),
  compactSessions: vi.fn(),
  rewindPlan: vi.fn(),
  rewind: vi.fn(),
  worktreeNameBranch: vi.fn()
}
const stat = vi.fn()
const buildRelay = vi.fn()
let chat: typeof import('./chat')
const emit = (event: ChatEvent) => api.onEvent.mock.calls[0][0](event)
const sent = () => api.send.mock.calls.map(([request]) => request.text)
const finish = (status: 'done' | 'error' | 'stopped' = 'done') => {
  const { threadId, turnId } = api.send.mock.lastCall![0]
  emit({ kind: 'turn-end', threadId, turnId, status })
}
const send = (text: string, id = fixture.id) => chat.send(id, { ...input, text })

async function open(thread: Thread = fixture) {
  api.open.mockResolvedValue({ threads: [thread], activeId: thread.id, session: 1, hasBackup: true, migrationComplete: true })
  api.loadThread.mockImplementation(async (id: string) => id === thread.id ? thread : null)
  chat = await import('./chat')
  await vi.waitFor(() => expect(api.pendingPermissions).toHaveBeenCalled())
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.useFakeTimers()
  api.send.mockResolvedValue(undefined)
  api.worktreeNameBranch.mockImplementation(async (_id: string, _dir: string, title: string) =>
    ({ path: '/wt/thread', branch: `agentswitch/${title.toLowerCase().replace(/\W+/g, '-')}-thread`, baseRef: 'main', baseCommit: 'abc', state: 'active', named: true }))
  api.active.mockResolvedValue([])
  api.pendingPermissions.mockResolvedValue([])
  api.save.mockResolvedValue({ ok: true, revision: 1 })
  api.flush.mockReturnValue(true)
  api.onFlushRequest.mockReturnValue(() => {})
  vi.stubGlobal('window', { addEventListener: vi.fn(), agentswitch: { chat: api, history: { stat }, relay: { buildThread: buildRelay } } })
  vi.stubGlobal('localStorage', { getItem: () => null })
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chat queue dispatch', () => {
  it('sends idle input immediately and drains only one queued message per successful turn', async () => {
    await open()
    await send('first')
    const firstTurn = api.send.mock.lastCall![0].turnId
    const attachment = { id: 'file', name: 'note.txt', path: '/tmp/note.txt', size: 8, isImage: false, thumb: null }
    await chat.send(fixture.id, { ...input, text: 'second', attachments: [attachment], mentions: [input.driver] })
    await send('third')
    chat.editQueuedMessage(fixture.id, 'absent', 'ignored')
    chat.updateThread(fixture.id, { projectDir: '/tmp/changed', driver: { profileId: 'new', model: null } })
    const other = chat.newThread({ projectDir: null, participants: [], driver: fixture.driver })
    await send('other', other)
    await send('other queued', other)
    expect(sent()).toEqual(['first', 'other'])

    emit({ kind: 'turn-end', threadId: fixture.id, turnId: firstTurn, status: 'done' })
    await Promise.resolve()
    expect(sent()).toEqual(['first', 'other', 'second'])
    expect(api.send.mock.lastCall![0]).toMatchObject({
      projectDir: input.projectDir, driver: { profileId: 'test', model: 'test-model' },
      mentions: [{ profileId: 'test', model: 'test-model' }], participants: ['test'],
      attachments: [{ name: attachment.name, path: attachment.path, isImage: false }]
    })
    emit({ kind: 'turn-end', threadId: fixture.id, turnId: firstTurn, status: 'done' })
    await Promise.resolve()
    expect(sent()).toEqual(['first', 'other', 'second'])
    finish()
    await Promise.resolve()
    expect(sent()).toEqual(['first', 'other', 'second', 'third'])
  })

  it.each(['error', 'stopped', 'pause', 'stop-race', 'send-rejected'] as const)('holds the queue after %s until a manual continuation', async (outcome) => {
    await open()
    if (outcome === 'send-rejected') api.send.mockRejectedValueOnce(new Error('rejected'))
    await send('first')
    await send('waiting')
    if (outcome === 'pause') {
      emit({ kind: 'paused', ...api.send.mock.lastCall![0], reason: 'review' })
      await chat.continueQueuedMessages(fixture.id, vi.fn())
      expect(sent()).toEqual(['first'])
      chat.resolvePause(fixture.id, 'skip')
      finish()
    } else if (outcome === 'stop-race') {
      chat.stop(fixture.id)
      finish()
    } else if (outcome !== 'send-rejected') {
      finish(outcome)
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual(['first'])
    await send('new direct message')
    finish()
    expect(sent()).toEqual(['first', 'new direct message'])
    await chat.continueQueuedMessages(fixture.id, vi.fn())
    expect(sent()).toEqual(['first', 'new direct message', 'waiting'])
  })

  it('checks an imported session even without loaded history and retains the head without a prompt', async () => {
    await open()
    await send('first')
    chat.patchThreadState(fixture.id, { imported })
    const confirmBusy = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    await chat.send(fixture.id, { ...input, text: 'waiting' }, confirmBusy)
    stat.mockResolvedValue({ mtimeMs: Date.now(), size: 100 })
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(stat).toHaveBeenCalledTimes(1)
    expect(confirmBusy).not.toHaveBeenCalled()
    expect(sent()).toEqual(['first'])

    await chat.continueQueuedMessages(fixture.id, confirmBusy)
    expect(confirmBusy).toHaveBeenCalledOnce()
    expect(sent()).toEqual(['first'])
    stat.mockResolvedValue({ mtimeMs: Date.now() - 5000, size: 100 })
    await chat.continueQueuedMessages(fixture.id, confirmBusy)
    expect(sent()).toEqual(['first', 'waiting'])
  })

  it('reattaches a live review pause and holds the queue after ending that turn', async () => {
    api.active.mockResolvedValue([{ threadId: fixture.id, turnId: 'review', running: [], pauseReason: 'waiting for review' }])
    const queuedMessages = [{ ...input, id: 'queue', text: 'waiting' }]
    await open({ ...fixture, activeTurn: 'review', queuedMessages })
    await chat.continueQueuedMessages(fixture.id, vi.fn())
    expect(sent()).toEqual([])
    chat.resolvePause(fixture.id, 'stop')
    expect(api.resume).toHaveBeenCalledWith(fixture.id, 'review', 'stop')
    emit({ kind: 'turn-end', threadId: fixture.id, turnId: 'review', status: 'stopped' })
    await chat.continueQueuedMessages(fixture.id, vi.fn())
    expect(sent()).toEqual(['waiting'])
  })

  it('does not restart an interrupted queue when a new direct turn finishes', async () => {
    await open({ ...fixture, activeTurn: 'lost', queuedMessages: [{ ...input, id: 'queue', text: 'waiting' }] })
    await send('first after restart')
    finish()
    expect(sent()).toEqual(['first after restart'])
    await chat.continueQueuedMessages(fixture.id, vi.fn())
    expect(sent()).toEqual(['first after restart', 'waiting'])
  })

  it('edits, removes and clears queued messages and discards the queue with its thread', async () => {
    await open({ ...fixture, queuedMessages: [{ ...input, id: 'edit', text: 'edit me' }, { ...input, id: 'remove', text: 'remove me' }] })
    chat.editQueuedMessage(fixture.id, 'edit', '  edited  ')
    chat.removeQueuedMessage(fixture.id, 'remove')
    await chat.continueQueuedMessages(fixture.id, vi.fn())
    expect(sent()).toEqual(['edited'])
    await send('clear me')
    chat.clearQueuedMessages(fixture.id)
    finish()
    await send('new turn')
    await chat.send(fixture.id, { ...input, text: 'handoff', handoffTo: input.driver })
    finish()
    expect(sent()).toEqual(['edited', 'new turn'])
    await send('last turn')
    await send('discard with chat')
    const deleting = chat.deleteThread(fixture.id)
    finish()
    await deleting
    expect(sent()).toEqual(['edited', 'new turn', 'last turn'])
  })
})

describe('review note recovery after a turn ends', () => {
  const note: ReviewNote = {
    id: 'review-1', path: 'src/file.ts', startLine: 1, endLine: 1, lineText: ['code'],
    body: 'Change this', createdAt: 1, source: 'local'
  }
  let notes: typeof import('./reviewNotes')

  async function sendWithNotes(reviewNotes = [note]) {
    notes = await import('./reviewNotes')
    await notes.loadReviewNotes(fixture.id)
    notes.restoreReviewNotes(fixture.id, reviewNotes)
    await chat.send(fixture.id, { ...input, text: 'Review this', reviewNotes: notes.takeAttachedReviewNotes(fixture.id) })
    return addStep()
  }

  function addStep() {
    const { threadId, turnId } = api.send.mock.lastCall![0]
    const ids = { threadId, turnId, stepId: `step-${turnId}` }
    emit({ kind: 'step-add', ...ids, profileId: 'test', name: 'Test', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })
    emit({ kind: 'step-start', ...ids })
    return ids
  }

  const sentNoteMessage = (turnId: string) =>
    chat.getThread(fixture.id)?.messages.find((m) => m.role === 'user' && m.turnId === turnId)

  it('restores attached notes after a CLI startup error even if another turn produced output', async () => {
    await open()
    await send('Earlier turn')
    const earlier = addStep()
    emit({ kind: 'agent', ...earlier, event: { t: 'text', delta: 'Earlier answer' } })
    emit({ kind: 'step-end', ...earlier, status: 'done' })
    finish()

    const failed = await sendWithNotes()
    expect(api.send.mock.lastCall![0].reviewNotes).toEqual([note])
    expect(notes.getReviewNotes(fixture.id)).toEqual({ attached: false, notes: [] })
    emit({ kind: 'agent', ...failed, event: { t: 'error', message: 'CLI failed to start' } })
    emit({ kind: 'step-end', ...failed, status: 'error' })
    finish('error')

    expect(notes.getReviewNotes(fixture.id)).toEqual({ attached: true, notes: [note] })
    expect(sentNoteMessage(failed.turnId)).toMatchObject({ text: 'Review this' })
    expect(sentNoteMessage(failed.turnId)).not.toHaveProperty('reviewNotes')
    expect(notes.takeAttachedReviewNotes(fixture.id)).toEqual([note])
    finish('error')
    expect(notes.getReviewNotes(fixture.id)).toEqual({ attached: false, notes: [] })
  })

  const outputEvents: [string, AgentEvent][] = [
    ['assistant text', { t: 'text', delta: 'I updated the file.' }],
    ['a completed tool call without stdout', { t: 'activity', type: 'write', target: 'src/file.ts', status: 'done' }],
    ['streamed tool output', { t: 'activity', type: 'run', target: 'command', status: 'running', detail: { output: 'partial result' } }],
    ['a generated file', { t: 'output', path: '/tmp/test-project/result.txt' }]
  ]

  it.each(outputEvents)('keeps notes on the sent message when the failing turn produced %s', async (_label, event) => {
    await open()
    const ids = await sendWithNotes()
    emit({ kind: 'agent', ...ids, event })
    emit({ kind: 'agent', ...ids, event: { t: 'error', message: 'Failed later' } })
    emit({ kind: 'step-end', ...ids, status: 'error' })
    finish('error')

    expect(notes.getReviewNotes(fixture.id)).toEqual({ attached: false, notes: [] })
    expect(sentNoteMessage(ids.turnId)).toMatchObject({ reviewNotes: [note] })
  })

  it('keeps notes on the sent message when the user stops the turn', async () => {
    await open()
    const ids = await sendWithNotes()
    chat.stop(fixture.id)
    expect(api.stop).toHaveBeenCalledWith(fixture.id)
    emit({ kind: 'step-end', ...ids, status: 'stopped' })
    finish('stopped')

    expect(notes.getReviewNotes(fixture.id)).toEqual({ attached: false, notes: [] })
    expect(sentNoteMessage(ids.turnId)).toMatchObject({ reviewNotes: [note] })
  })

  it('merges notes created while the turn was running, deduplicates IDs, and honors the note limit', async () => {
    await open()
    const duplicate = { ...note, id: 'duplicate' }
    const ids = await sendWithNotes([note, duplicate])
    const pending = Array.from({ length: REVIEW_NOTE_LIMITS.maxNotes - 1 },
      (_, index) => ({ ...note, id: `pending-${index}` }))
    const edited = { ...duplicate, body: 'Newer text for the same note' }
    notes.restoreReviewNotes(fixture.id, [edited, ...pending])
    notes.setReviewNotesAttached(fixture.id, false)

    emit({ kind: 'step-end', ...ids, status: 'error' })
    finish('error')

    expect(notes.getReviewNotes(fixture.id)).toEqual({
      attached: true,
      notes: [note, edited, ...pending.slice(0, REVIEW_NOTE_LIMITS.maxNotes - 2)]
    })
    expect(sentNoteMessage(ids.turnId)).not.toHaveProperty('reviewNotes')
  })
})

describe('chat native title updates', () => {
  const stepAdd = (threadId: string, turnId: string, stepId = 'step-1') =>
    emit({ kind: 'step-add', threadId, turnId, stepId, profileId: 'test', name: 'Gemini', profileKind: 'gemini', model: null, dispatchedBy: null, review: false, retry: 0, after: null })

  it('prefers the CLI-native title over a hidden title marker while still stripping markers', async () => {
    await open()
    await send('帮我排查一下 agy 的标题同步问题')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    stepAdd(threadId, turnId)
    emit({ kind: 'agent', threadId, turnId, stepId: 'step-1', event: { t: 'title', title: 'agy 原生会话标题' } })
    expect(chat.getThread(threadId)?.title).toBe('agy 原生会话标题')

    emit({ kind: 'agent', threadId, turnId, stepId: 'step-1', event: { t: 'text', delta: '查到了原因。\n<!-- agentswitch:title:标记标题 -->' } })
    emit({ kind: 'step-end', threadId, turnId, stepId: 'step-1', status: 'done' })
    finish()

    const th = chat.getThread(threadId)
    expect(th?.title).toBe('agy 原生会话标题')
    const reply = th?.messages.find((m) => m.role === 'assistant')
    expect(reply?.role === 'assistant' ? reply.content : '').toBe('查到了原因。')
  })

  it('falls back to the hidden title marker when no native title arrives and respects manual renames', async () => {
    await open()
    await send('第一条消息')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    stepAdd(threadId, turnId)
    emit({ kind: 'agent', threadId, turnId, stepId: 'step-1', event: { t: 'text', delta: '好的。\n<!-- agentswitch:title:标记兜底标题 -->' } })
    emit({ kind: 'step-end', threadId, turnId, stepId: 'step-1', status: 'done' })
    finish()
    expect(chat.getThread(threadId)?.title).toBe('标记兜底标题')

    const second = chat.newThread({ projectDir: null, participants: ['test'], driver: fixture.driver })
    await send('另一条消息', second)
    const req2 = api.send.mock.lastCall![0]
    stepAdd(req2.threadId, req2.turnId, 'step-2')
    chat.renameThread(second, '我手动改的标题')
    emit({ kind: 'agent', threadId: req2.threadId, turnId: req2.turnId, stepId: 'step-2', event: { t: 'title', title: '不该覆盖手动标题' } })
    expect(chat.getThread(second)?.title).toBe('我手动改的标题')
  })
})

describe('chat task summary', () => {
  const addReply = async (text: string) => {
    await send('继续检查')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    const ids = { threadId, turnId, stepId: `step-${turnId}` }
    emit({ kind: 'step-add', ...ids, profileId: 'test', name: 'Test', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })
    emit({ kind: 'agent', ...ids, event: { t: 'text', delta: text } })
    return ids
  }

  it('stores and persists progress separately from the completed reply', async () => {
    await open()
    const ids = await addReply('已找到原因。\n')
    const updatedAt = Date.now()
    emit({ kind: 'step-end', ...ids, status: 'done', marks: { title: null, next: null, task: '已定位原因，接下来修复' } })
    finish()
    const expected = { text: '已定位原因，接下来修复', updatedAt }
    expect(chat.getThread(ids.threadId)?.taskSummary).toEqual(expected)
    expect(chat.getThread(ids.threadId)?.messages.at(-1)).toMatchObject({ content: '已找到原因。' })
    await vi.advanceTimersByTimeAsync(900)
    expect(api.save.mock.lastCall?.[2].patches).toEqual([expect.objectContaining({
      fields: expect.objectContaining({ id: ids.threadId, taskSummary: expected })
    })])
    expect(sent()).toEqual(['继续检查'])
  })

  it('falls back to the first substantive sentence and preserves it after an incomplete step', async () => {
    await open()
    const ids = await addReply('## 总结\n- 已补回归测试。下一步全量验证。')
    emit({ kind: 'step-end', ...ids, status: 'done' })
    finish()
    const summary = chat.getThread(ids.threadId)?.taskSummary
    expect(summary?.text).toBe('已补回归测试。')

    const incomplete = await addReply('验证中。\n<!-- agentswitch:task:尚未完成 -->')
    emit({ kind: 'step-end', ...incomplete, status: 'stopped' })
    finish('stopped')
    expect(chat.getThread(ids.threadId)?.taskSummary).toEqual(summary)
    expect(chat.getThread(ids.threadId)?.messages.at(-1)).toMatchObject({ content: '验证中。' })
  })
})

describe('chat rewind, archive, and quote', () => {
  it('keeps the archived clipboard path and editable file token on rewind', async () => {
    await open()
    const staged = { id: 'clip', name: 'image.png', refLabel: 'image-2.png', source: 'chat-attachment' as const,
      isImage: true, path: '/tmp/staging/image.png', thumb: null, size: 10 }
    const text = 'Inspect #image-2.png in the middle'
    await chat.send(fixture.id, { ...input, text, attachments: [staged] })
    const { threadId, turnId, attachments } = api.send.mock.lastCall![0]
    expect(attachments[0]).toMatchObject({ path: staged.path, source: staged.source, refLabel: staged.refLabel })
    const archive = input.projectDir + '/.agentswitch/runs/' + turnId + '/attachments/image.png'
    emit({ kind: 'turn-start', threadId, turnId, cwd: input.projectDir!, archivedAttachments: [{ from: staged.path, to: archive }] })
    finish()
    const message = chat.getThread(fixture.id)!.messages.find((m) => m.role === 'user')!
    api.rewind.mockResolvedValueOnce({ kind: 'ok', restored: 0, skipped: 0, clearedSessions: true })
    const rewind = await chat.rewindThread(fixture.id, message.id, false)
    expect(rewind.message).toMatchObject({ text, attachments: [{ ...staged, path: archive }] })
  })

  it('sends the chat permission override with the next turn and clears it when following the account', async () => {
    await open()
    await send('inherit')
    expect(api.send.mock.lastCall![0].autoApprove).toBeUndefined()
    finish()

    chat.setThreadAutoApprove(fixture.id, 'full')
    expect(chat.getThread(fixture.id)?.autoApprove).toBe('full')
    await send('override')
    expect(api.send.mock.lastCall![0].autoApprove).toBe('full')
    finish()

    chat.setThreadAutoApprove(fixture.id, null)
    expect(chat.getThread(fixture.id)?.autoApprove).toBeUndefined()
    await send('back')
    expect(api.send.mock.lastCall![0].autoApprove).toBeUndefined()
  })

  it('validates before rewinding, preserves thread on backend failure, and truncates + returns original message on success', async () => {
    await open()
    const quote = { messageId: 'q1', role: 'assistant' as const, author: 'Claude', excerpt: 'quoted answer' }
    await chat.send(fixture.id, { ...input, text: 'turn one', quote })
    expect(api.send.mock.lastCall![0].quote).toEqual({ role: 'assistant', author: 'Claude', excerpt: 'quoted answer' })
    expect(api.send.mock.lastCall![0].text).toBe('turn one')
    const turn1 = api.send.mock.lastCall![0].turnId
    finish()

    await send('turn two')
    const turn2 = api.send.mock.lastCall![0].turnId
    const userMsgs = chat.getThread(fixture.id)!.messages.filter((m) => m.role === 'user')
    const msg1 = userMsgs[0]
    const msg2 = userMsgs[1]

    // Refuses while busy without calling api.rewind
    const busyRes = await chat.rewindThread(fixture.id, msg1.id, true)
    expect(busyRes.kind).toBe('busy')
    expect(api.rewind).not.toHaveBeenCalled()
    finish()

    // Backend failure does not truncate messages
    api.rewind.mockResolvedValueOnce({ kind: 'unavailable', reason: 'missing snapshot' })
    const failed = await chat.rewindThread(fixture.id, msg1.id, true)
    expect(failed.kind).toBe('unavailable')
    expect(chat.getThread(fixture.id)?.messages.filter((m) => m.role === 'user')).toHaveLength(2)

    // Backend success truncates from target message onward and returns original user message
    api.rewind.mockResolvedValueOnce({ kind: 'ok', restored: 2, skipped: 0, clearedSessions: true })
    const ok = await chat.rewindThread(fixture.id, msg2.id, true)
    expect(ok.kind).toBe('ok')
    expect(ok.message?.text).toBe('turn two')
    expect(chat.getThread(fixture.id)?.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(api.rewind).toHaveBeenLastCalledWith(fixture.id, [turn2], true, 'overwrite')
    expect(api.save).toHaveBeenCalled()

    // Rewinding first turn returns its quote
    api.rewind.mockResolvedValueOnce({ kind: 'ok', restored: 0, skipped: 0, clearedSessions: true })
    const okFirst = await chat.rewindThread(fixture.id, msg1.id, false)
    expect(okFirst.kind).toBe('ok')
    expect(okFirst.message?.quote).toEqual(quote)
    expect(chat.getThread(fixture.id)?.messages).toEqual([])
    expect(api.rewind).toHaveBeenLastCalledWith(fixture.id, [turn1], false, 'overwrite')
  })

  it('handles archive, unarchive, unpinning on archive, and auto-unarchive on send', async () => {
    await open({ ...fixture, pinned: true, unread: 'done' })
    chat.newThread({ projectDir: null, participants: ['test'], driver: fixture.driver })
    chat.selectThread(fixture.id)

    chat.archiveThread(fixture.id)
    const archived = chat.getThread(fixture.id)!
    expect(archived.archived).toBe(true)
    expect(typeof archived.archivedAt).toBe('number')
    expect(archived.pinned).toBe(false)
    expect(archived.unread).toBeNull()

    // Pinning an archived thread is a no-op
    chat.togglePin(fixture.id)
    expect(chat.getThread(fixture.id)?.pinned).toBe(false)

    // Sending in an archived thread automatically unarchives it
    await send('revive thread', fixture.id)
    finish()
    expect(chat.getThread(fixture.id)?.archived).toBe(false)
    expect(chat.getThread(fixture.id)?.archivedAt).toBeUndefined()

    // Explicit archive + unarchive roundtrip
    chat.archiveThread(fixture.id)
    expect(chat.getThread(fixture.id)?.archived).toBe(true)
    chat.unarchiveThread(fixture.id)
    expect(chat.getThread(fixture.id)?.archived).toBe(false)
  })

  it('inserts a system divider on compactContext success while preserving history and omitting it from transcript and markdown', async () => {
    await open()
    await send('first question')
    const turnId = api.send.mock.lastCall![0].turnId
    emit({ kind: 'step-add', threadId: fixture.id, turnId, stepId: 's1', profileId: 'test', name: 'Test', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })
    emit({ kind: 'step-start', threadId: fixture.id, turnId, stepId: 's1' })
    emit({ kind: 'agent', threadId: fixture.id, turnId, stepId: 's1', event: { t: 'text', delta: 'first answer' } })
    emit({ kind: 'step-end', threadId: fixture.id, turnId, stepId: 's1', status: 'done' })
    finish()

    // No bound session -> returns false and does not insert a divider
    api.compactSessions.mockResolvedValueOnce(false)
    await expect(chat.compactContext(fixture.id, ['test'], 's1', 1)).resolves.toBe(false)
    expect(chat.getThread(fixture.id)?.messages.some((m) => m.role === 'system')).toBe(false)

    // Bound session -> returns true, keeps all prior messages, appends system compact divider
    api.compactSessions.mockResolvedValueOnce(true)
    await expect(chat.compactContext(fixture.id, ['test'], 's1', 1)).resolves.toBe(true)
    const thread = chat.getThread(fixture.id)!
    expect(thread.messages).toHaveLength(3)
    expect(thread.messages[2]).toMatchObject({ role: 'system', kind: 'compact', profileIds: ['test'] })
    expect(api.compactSessions).toHaveBeenLastCalledWith(fixture.id, ['test'])

    // Markdown export omits system divider while keeping user + assistant content
    const md = chat.chatMarkdown(thread)
    expect(md).toContain('first question')
    expect(md).toContain('first answer')

    // Next turn transcript excludes the UI-only system divider
    await send('follow up')
    const sentTranscript = api.send.mock.lastCall![0].transcript
    expect(sentTranscript.map((e) => e.text)).toEqual(['first question', 'first answer'])
  })

  it('applyThreadImport includes idle, running, and rate_limited accounts and prefers healthy accounts for driver remapping', async () => {
    await open()
    const importedItem = {
      projectName: null,
      sourceProjectDir: null,
      driverKind: 'claude' as const,
      thread: {
        ...fixture,
        id: 'imported-1',
        driver: { profileId: 'missing-id', model: null },
        participants: ['missing-id']
      }
    }
    const res = chat.applyThreadImport(
      [importedItem],
      [
        { id: 'out', kind: 'claude', status: 'not_logged_in' },
        { id: 'limited', kind: 'claude', status: 'rate_limited' },
        { id: 'healthy', kind: 'claude', status: 'idle' }
      ],
      'replace'
    )
    expect(res).toEqual({ added: 1, replaced: 0 })
    const t = chat.getThread('imported-1')!
    expect(t.driver.profileId).toBe('healthy')
    expect(t.participants).toEqual(['limited', 'healthy'])
  })
})

describe('chat transfer import and project rebind', () => {
  it('rebinds an idle thread project, rewrites workspace files, preserves chat attachments, and rotates sessionScope', async () => {
    const importedThread: Thread = {
      ...fixture,
      id: 'imported-1',
      projectDir: null,
      workdir: null,
      sourceProjectDir: '/machine-a/ProjectX',
      sourceProjectName: 'ProjectX',
      sessionScope: 'scope-a',
      messages: [
        {
          role: 'user',
          id: 'u1',
          turnId: 't1',
          text: 'check these',
          createdAt: 1,
          driver: input.driver,
          mentions: [],
          attachments: [
            { id: 'att-chat', name: 'shot.png', path: '/machine-b/userData/attachments/abc.png', size: 10, isImage: true, thumb: null, source: 'chat-attachment' },
            { id: 'att-ws', name: 'spec.md', path: '/machine-a/ProjectX/docs/spec.md', size: 20, isImage: false, thumb: null, source: 'workspace-file', relativePath: 'docs/spec.md' }
          ]
        },
        {
          role: 'assistant',
          id: 'a1',
          turnId: 't1',
          agent: input.driver,
          actualModel: null,
          dispatchedBy: null,
          status: 'done',
          content: '![chart](assets/chart.png)',
          activity: [],
          thinking: null,
          usage: null,
          others: [],
          outputs: ['/machine-a/ProjectX/src/app.ts', '/machine-b/userData/attachments/priv.png'],
          outputFiles: [
            { path: '/machine-a/ProjectX/src/app.ts', name: 'app.ts', source: 'workspace-file', relativePath: 'src/app.ts' },
            { path: '/machine-a/ProjectX/assets/chart.png', name: 'chart.png', source: 'workspace-file', relativePath: 'assets/chart.png', fallbackPath: '/machine-b/userData/attachments/chart.png', inlineOnly: true },
            { path: '/machine-b/userData/attachments/priv.png', name: 'priv.png', source: 'chat-attachment' }
          ],
          error: null,
          notices: [],
          review: false,
          retry: 0,
          verdict: null,
          startedAt: 1,
          endedAt: 2
        }
      ]
    }
    await open(importedThread)

    expect(chat.rebindThreadProject('imported-1', '/machine-b/ProjectX')).toBe(true)
    const updated = chat.getThread('imported-1')!
    expect(updated.projectDir).toBe('/machine-b/ProjectX')
    expect(updated.workdir).toBe('/machine-b/ProjectX')
    expect(updated.sourceProjectDir).toBe('/machine-a/ProjectX')
    expect(updated.sessionScope).not.toBe('scope-a')

    const u = updated.messages[0]
    expect(u.role === 'user' ? u.attachments[0].path : null).toBe('/machine-b/userData/attachments/abc.png')
    expect(u.role === 'user' ? u.attachments[1].path : null).toBe('/machine-b/ProjectX/docs/spec.md')

    const a = updated.messages[1]
    expect(a.role === 'assistant' ? a.outputs : null).toEqual([
      '/machine-b/ProjectX/src/app.ts',
      '/machine-b/userData/attachments/priv.png'
    ])
    expect(a.role === 'assistant' ? a.outputFiles : null).toMatchObject([
      { path: '/machine-b/ProjectX/src/app.ts', sourcePath: '/machine-a/ProjectX/src/app.ts', relativePath: 'src/app.ts' },
      { path: '/machine-b/ProjectX/assets/chart.png', fallbackPath: '/machine-b/userData/attachments/chart.png', inlineOnly: true },
      { path: '/machine-b/userData/attachments/priv.png', source: 'chat-attachment' }
    ])

    // Refuses to rebind while a turn is active
    await send('busy turn', 'imported-1')
    expect(chat.rebindThreadProject('imported-1', '/machine-b/Other')).toBe(false)
    finish()
  })

  it('applies imported threads and keeps permission overrides local in replace and duplicate modes', async () => {
    await open({ ...fixture, autoApprove: 'cli' })
    const item = {
      thread: { ...fixture, title: 'From A', projectDir: '/machine-b/App', workdir: null, updatedAt: 99, autoApprove: 'full' as const },
      projectName: 'App',
      sourceProjectDir: '/machine-a/App',
      driverKind: 'claude' as const
    }
    const profiles = [{ id: 'test', kind: 'claude' as const, status: 'idle' }]
    const dup = chat.applyThreadImport([item], profiles, 'duplicate')
    expect(dup).toEqual({ added: 1, replaced: 0 })
    const added = chat.getThread(fixture.id)
    expect(added?.title).toBe('Test')

    const rep = chat.applyThreadImport([item], profiles, 'replace')
    expect(rep).toEqual({ added: 0, replaced: 1 })
    const replaced = chat.getThread(fixture.id)!
    expect(replaced.title).toBe('From A')
    expect(replaced.autoApprove).toBe('cli')
    expect(replaced.projectDir).toBe('/machine-b/App')
    expect(replaced.sourceProjectDir).toBe('/machine-a/App')
    expect(replaced.sourceProjectName).toBe('App')
    chat.applyThreadImport([{ ...item, thread: { ...item.thread, id: 'new-import' } }], profiles, 'replace')
    expect(chat.getThread('new-import')?.autoApprove).toBeUndefined()
  })

  it('asks for a worktree on the first send only, and adopts the one the turn reports', async () => {
    await open({ ...fixture, projectDir: '/tmp/test-project', worktreeRequest: { baseRef: 'main' } })
    await send('first')
    expect(api.send.mock.lastCall![0].worktree).toEqual({ baseRef: 'main' })
    const { threadId, turnId } = api.send.mock.lastCall![0]
    const worktree = { path: '/wt/thread', branch: 'agentswitch/first-thread', baseRef: 'main', baseCommit: 'abc', state: 'active' as const }
    emit({ kind: 'turn-start', threadId, turnId, cwd: '/wt/thread', worktree })
    expect(chat.getThread(fixture.id)).toMatchObject({ worktree, workdir: '/wt/thread' })
    expect(chat.getThread(fixture.id)?.worktreeRequest).toBeUndefined()
    emit({ kind: 'agent', threadId, turnId, stepId: 's1', event: { t: 'title', title: 'Add Notes' } } as ChatEvent)
    finish()
    // After the turn, the branch gets its final name from the chat title, once.
    await vi.waitFor(() => expect(chat.getThread(fixture.id)?.worktree).toMatchObject({ branch: 'agentswitch/add-notes-thread', named: true }))
    expect(api.worktreeNameBranch).toHaveBeenCalledTimes(1)
    expect(api.worktreeNameBranch.mock.lastCall![0]).toBe(fixture.id)
    expect(api.worktreeNameBranch.mock.lastCall![1]).toBe('/tmp/test-project')
    await send('second')
    finish()
    expect(api.worktreeNameBranch).toHaveBeenCalledTimes(1)
    await send('third')
    expect(api.send.mock.lastCall![0].worktree).toBeUndefined()
    // Later turns tell the main process which worktree to expect, so a lost folder is rebuilt, not skipped.
    expect(api.send.mock.lastCall![0].expectWorktree).toEqual({ branch: 'agentswitch/add-notes-thread', baseRef: 'main', baseCommit: 'abc' })
  })

  it('moves a started chat into a new worktree with fresh sessions, even after an earlier one was merged', async () => {
    const merged = { path: '/wt/thread', branch: 'agentswitch/old-thread', baseRef: 'main', baseCommit: 'abc', state: 'merged' as const }
    const earlier = { role: 'user', id: 'u0', turnId: 't0', text: 'hi', attachments: [], driver: input.driver, mentions: [], createdAt: 1 } as unknown as Thread['messages'][number]
    await open({ ...fixture, projectDir: '/repo', worktree: merged, sessionScope: 'old', messages: [earlier], worktreeRequest: { baseRef: null } })
    await send('now in a worktree')
    const req = api.send.mock.lastCall![0]
    expect(req.worktree).toEqual({ baseRef: null })
    expect(req.expectWorktree).toBeUndefined()
    expect(req.sessionScope).not.toBe('old')
    expect(chat.getThread(fixture.id)!.sessionScope).toBe(req.sessionScope)
  })

  it('returns to the main working tree with fresh sessions and moved file links after leaving a worktree', async () => {
    const worktree = { path: '/wt/thread', branch: 'agentswitch/x-thread', baseRef: 'main', baseCommit: 'abc', state: 'active' as const }
    const reply = {
      role: 'assistant', id: 'a1', turnId: 't0', stepId: 's1', agent: input.driver, dispatchedBy: null, task: null, status: 'done',
      content: 'done', activity: [], thinking: null, usage: null, others: [], outputs: ['/wt/thread/.agentswitch/outputs/t/chart.png', '/elsewhere/x.png'],
      outputFiles: [{ path: '/wt/thread/.agentswitch/outputs/t/chart.png', name: 'chart.png', source: 'workspace-file' }],
      error: null, notices: [], review: false, retry: 0, verdict: null, createdAt: 1
    } as unknown as Thread['messages'][number]
    await open({ ...fixture, projectDir: '/repo', workdir: '/wt/thread', worktree, sessionScope: 'old', messages: [reply] })
    chat.leaveThreadWorktree(fixture.id, 'merged')
    const thread = chat.getThread(fixture.id)!
    expect(thread.worktree?.state).toBe('merged')
    expect(thread.workdir).toBe('/repo')
    expect(thread.sessionScope).not.toBe('old')
    const moved = thread.messages[0] as Extract<Thread['messages'][number], { role: 'assistant' }>
    expect(moved.outputs).toEqual(['/repo/.agentswitch/outputs/t/chart.png', '/elsewhere/x.png'])
    expect(moved.outputFiles?.[0].path).toBe('/repo/.agentswitch/outputs/t/chart.png')
    // Leaving twice is a no-op.
    const scope = thread.sessionScope
    chat.leaveThreadWorktree(fixture.id, 'discarded')
    expect(chat.getThread(fixture.id)!.sessionScope).toBe(scope)
  })

  it('does not import a worktree or a pending worktree request from another machine', async () => {
    await open()
    const worktree = { path: '/a/wt', branch: 'agentswitch/x-1', baseRef: 'main', baseCommit: 'abc', state: 'active' as const }
    const item = {
      thread: { ...fixture, id: 'wt-import', projectDir: '/machine-b/App', worktree, worktreeRequest: { baseRef: null } },
      projectName: 'App', sourceProjectDir: '/machine-a/App', driverKind: 'claude' as const
    }
    chat.applyThreadImport([item], [{ id: 'test', kind: 'claude' as const, status: 'idle' }], 'replace')
    expect(chat.getThread('wt-import')?.worktree).toBeUndefined()
    expect(chat.getThread('wt-import')?.worktreeRequest).toBeUndefined()
  })

  it('tracks parallel batch metadata, attaches batch-merge reports, and forwards stopStep', async () => {
    await open(fixture)
    await send('run parallel tasks')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    emit({
      kind: 'step-add',
      threadId,
      turnId,
      stepId: 'p1',
      profileId: 'test',
      name: 'Claude',
      profileKind: 'claude',
      model: null,
      dispatchedBy: { profileId: 'lead', name: 'Lead', profileKind: 'codex' },
      batchId: 'batch-1',
      batchMode: 'parallel',
      access: 'write',
      files: ['src/a.ts'],
      worktreeIsolated: true,
      review: false,
      retry: 0,
      after: null
    })
    emit({ kind: 'step-start', threadId, turnId, stepId: 'p1', worktreeIsolated: true })
    chat.stopStep(threadId, 'p1')
    expect(api.stopStep).toHaveBeenCalledWith(threadId, 'p1')

    const report = {
      batchId: 'batch-1',
      mode: 'parallel' as const,
      isolated: true,
      appliedFiles: ['src/a.ts'],
      conflicts: []
    }
    emit({ kind: 'batch-merge', threadId, turnId, report })
    const msg = chat.getThread(threadId)?.messages.find((m) => m.id === 'p1')
    expect(msg).toMatchObject({
      batchId: 'batch-1',
      batchMode: 'parallel',
      access: 'write',
      files: ['src/a.ts'],
      worktreeIsolated: true,
      batchMerge: report
    })
  })
})

describe('immediate persistence, quit flush, and interrupted turn recovery', () => {
  const flushMicrotasks = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  it('persists critical lifecycle events immediately while keeping text delta debounced at 900ms', async () => {
    await open()
    api.save.mockClear()

    await send('critical lifecycle test')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    const stepId = 'step-crit'
    emit({ kind: 'step-add', threadId, turnId, stepId, profileId: 'test', name: 'Claude', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })

    // step-start triggers immediate save without advancing 900ms timer
    emit({ kind: 'step-start', threadId, turnId, stepId })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(1)

    // agent session event triggers immediate save without advancing 900ms timer
    emit({ kind: 'agent', threadId, turnId, stepId, event: { t: 'session', id: 'sess-1', model: 'claude-sonnet-4' } })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(2)

    // text delta stays debounced for 900ms
    emit({ kind: 'agent', threadId, turnId, stepId, event: { t: 'text', delta: 'streaming chunk' } })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(899)
    expect(api.save).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.save).toHaveBeenCalledTimes(3)

    // same-tick step-end + turn-end coalesce into a single immediate save with taskSummary
    emit({ kind: 'step-end', threadId, turnId, stepId, status: 'done', marks: { title: null, next: null, task: '已完成关键校验' } })
    emit({ kind: 'turn-end', threadId, turnId, status: 'done' })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(4)
    expect(api.save.mock.lastCall?.[2].patches).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({
          id: threadId,
          activeTurn: null,
          taskSummary: expect.objectContaining({ text: '已完成关键校验' })
        })
      })
    ])
  })

  it('queues an immediate follow-up save when a critical event arrives while a save is already in flight', async () => {
    await open()
    api.save.mockClear()

    let resolveFirst!: (val: { ok: boolean; revision: number }) => void
    api.save.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))

    await send('in-flight test')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    emit({ kind: 'step-add', threadId, turnId, stepId: 's1', profileId: 'test', name: 'Claude', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })
    emit({ kind: 'step-start', threadId, turnId, stepId: 's1' })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(1)

    // Critical events arrive while first save is still pending
    emit({ kind: 'agent', threadId, turnId, stepId: 's1', event: { t: 'text', delta: 'done text' } })
    emit({ kind: 'step-end', threadId, turnId, stepId: 's1', status: 'done' })
    emit({ kind: 'turn-end', threadId, turnId, status: 'done' })
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(1)

    // Once the first save settles, the follow-up save fires immediately (no 900ms wait)
    resolveFirst({ ok: true, revision: 1 })
    await flushMicrotasks()
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(2)
    expect(api.save.mock.lastCall?.[2].patches).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({ id: threadId, activeTurn: null })
      })
    ])
  })

  it('flushes pending changes on main flushRequest and replies with ackFlush', async () => {
    await open()
    api.save.mockClear()
    const onFlushCb = api.onFlushRequest.mock.calls[0]?.[0]
    expect(onFlushCb).toBeTypeOf('function')

    // Pending debounced text delta gets flushed immediately on quit request
    await send('before quit')
    const { threadId, turnId } = api.send.mock.lastCall![0]
    emit({ kind: 'step-add', threadId, turnId, stepId: 's1', profileId: 'test', name: 'Claude', profileKind: 'claude', model: null, dispatchedBy: null, review: false, retry: 0, after: null })
    emit({ kind: 'agent', threadId, turnId, stepId: 's1', event: { t: 'text', delta: 'unsaved delta' } })
    expect(api.save).not.toHaveBeenCalled()

    onFlushCb!({ requestId: 'req-1', reason: 'quit' })
    await vi.waitFor(() => expect(api.ackFlush).toHaveBeenCalledWith({ requestId: 'req-1', ok: true }))
    expect(api.save).toHaveBeenCalledTimes(1)

    // When there are no pending changes, ackFlush still replies ok: true immediately
    onFlushCb!({ requestId: 'req-2', reason: 'close' })
    await vi.waitFor(() => expect(api.ackFlush).toHaveBeenCalledWith({ requestId: 'req-2', ok: true }))
  })

  it('keeps interrupted threads unlocked for sending, preserves sessionScope, and persists dismissal', async () => {
    const interruptedThread: Thread = {
      ...fixture,
      sessionScope: 'keep-scope',
      activeTurn: null,
      messages: [
        { role: 'user', id: 'u1', turnId: 'turn-int', text: 'do work', attachments: [], driver: input.driver, mentions: [], createdAt: 10 },
        {
          role: 'assistant',
          id: 'a1',
          turnId: 'turn-int',
          agent: input.driver,
          actualModel: 'claude-sonnet-4',
          dispatchedBy: null,
          status: 'interrupted',
          content: 'partial output before crash',
          activity: [{ id: 'act-1', type: 'write', target: 'src/a.ts', status: 'error' }],
          thinking: { text: 'thought', tokens: 10, startedAt: 11, endedAt: 12 },
          usage: null,
          others: [],
          outputs: [],
          error: null,
          notices: [],
          review: false,
          retry: 0,
          verdict: null,
          startedAt: 11,
          endedAt: 15
        }
      ]
    }
    await open(interruptedThread)
    api.save.mockClear()

    const loaded = chat.getThread(fixture.id)!
    expect(chat.isThreadBusy(loaded)).toBe(false)

    chat.dismissInterruptedTurn(fixture.id, 'turn-int')
    expect(chat.getThread(fixture.id)?.interruptedDismissedTurnId).toBe('turn-int')
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledTimes(1)

    await send('resume task')
    expect(api.send).toHaveBeenCalledTimes(1)
    expect(api.send.mock.lastCall![0]).toMatchObject({
      text: 'resume task',
      sessionScope: 'keep-scope'
    })
  })

  it('heals orphaned streaming/queued replies to interrupted and running activities to error on reattach and lazy load', async () => {
    const orphanThread: Thread = {
      ...fixture,
      activeTurn: 'lost-turn',
      messages: [
        { role: 'user', id: 'u1', turnId: 'lost-turn', text: 'run', attachments: [], driver: input.driver, mentions: [], createdAt: 10 },
        {
          role: 'assistant',
          id: 'a-stream',
          turnId: 'lost-turn',
          agent: input.driver,
          actualModel: null,
          dispatchedBy: null,
          status: 'streaming',
          content: 'halfway answer',
          activity: [
            { id: 'act-done', type: 'read', target: 'src/a.ts', status: 'done' },
            { id: 'act-run', type: 'run', target: 'npm test', status: 'running' }
          ],
          thinking: { text: 'reasoning', tokens: null, startedAt: 11, endedAt: null },
          usage: null,
          others: [],
          outputs: ['/tmp/out.txt'],
          error: null,
          notices: [],
          review: false,
          retry: 0,
          verdict: null,
          startedAt: 11,
          endedAt: null
        },
        {
          role: 'assistant',
          id: 'a-queue',
          turnId: 'lost-turn',
          agent: input.driver,
          actualModel: null,
          dispatchedBy: input.driver,
          status: 'queued',
          content: '',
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
          startedAt: null,
          endedAt: null
        }
      ]
    }
    await open(orphanThread)

    const healed = chat.getThread(fixture.id)!
    expect(healed.activeTurn).toBeNull()
    expect(chat.isThreadBusy(healed)).toBe(false)
    const streamMsg = healed.messages[1]
    expect(streamMsg.role === 'assistant' ? streamMsg : null).toMatchObject({
      status: 'interrupted',
      content: 'halfway answer',
      outputs: ['/tmp/out.txt'],
      activity: [
        { id: 'act-done', status: 'done' },
        { id: 'act-run', status: 'error' }
      ]
    })
    expect(streamMsg.role === 'assistant' ? streamMsg.thinking?.endedAt : null).toBeTypeOf('number')

    const queueMsg = healed.messages[2]
    expect(queueMsg.role === 'assistant' ? queueMsg : null).toMatchObject({
      status: 'interrupted',
      startedAt: null,
      endedAt: null,
      dispatchedBy: input.driver
    })
  })
})

describe('save failure reporting', () => {
  it('keeps the real error code from the main process and clears it after the next successful save', async () => {
    await open()
    api.save.mockResolvedValueOnce({ ok: false, code: 'E_PATCH_CONFLICT', message: 'patch references unavailable message u1', threadId: fixture.id })
    chat.updateThread(fixture.id, { projectDir: '/tmp/renamed' })
    await vi.advanceTimersByTimeAsync(900)
    expect(api.save).toHaveBeenCalledTimes(1)
    expect(chat.getChatStatus()).toBe('saveFailed')
    expect(chat.getChatSaveError()).toEqual({ code: 'E_PATCH_CONFLICT', threadId: fixture.id })

    // The failed batch is retried; success clears both the banner and the code.
    await vi.advanceTimersByTimeAsync(1500)
    expect(api.save).toHaveBeenCalledTimes(2)
    expect(chat.getChatStatus()).toBe('ready')
    expect(chat.getChatSaveError()).toBeNull()
  })

  it('reports an IPC rejection as E_IPC instead of a disk problem', async () => {
    await open()
    api.save.mockRejectedValueOnce(new Error('An object could not be cloned.'))
    chat.updateThread(fixture.id, { projectDir: '/tmp/renamed' })
    await vi.advanceTimersByTimeAsync(900)
    expect(chat.getChatSaveError()).toEqual({ code: 'E_IPC' })
  })

  it('accepts both result objects and legacy boolean replies', async () => {
    await open()
    expect(chat.normalizeSaveResult(true)).toEqual({ ok: true })
    expect(chat.normalizeSaveResult({ ok: true })).toEqual({ ok: true })
    expect(chat.normalizeSaveResult(false)).toMatchObject({ ok: false, code: 'UNKNOWN' })
    expect(chat.normalizeSaveResult({ ok: false, code: 'ENOSPC', message: 'no space' })).toEqual({ ok: false, code: 'ENOSPC', message: 'no space' })
  })
})

it('prepares a local handoff and attaches it to the next user message without sending an AI handoff turn', async () => {
  await open()
  const relay = { packetPath: '.agentswitch/handoffs/relay-example.json', summary: 'Example' }
  buildRelay.mockResolvedValue({ path: '/fixture/.agentswitch/handoffs/relay-example.md', ref: relay })
  await chat.exportHandoff(fixture.id, input.driver, true, 'context-doctor')
  expect(buildRelay).toHaveBeenCalledWith(fixture.id, { profileId: input.driver.profileId, model: input.driver.model }, 'context-doctor')
  expect(api.send).not.toHaveBeenCalled()
  // The pending handoff is exercised through the chat's regular send API.
  await chat.flushChatsForExport()
  const writes = api.save.mock.calls.flatMap(([, , changes]) => changes.upserts)
  const generated = writes.find((thread) => thread.id !== fixture.id && thread.handoff?.relay)
  expect(generated?.handoff?.relay).toEqual(relay)
  await send('Continue', generated!.id)
  expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ mode: 'chat', handoffDoc: '/fixture/.agentswitch/handoffs/relay-example.md' }))
  await chat.flushChatsForExport()
  const saved = api.save.mock.calls.flatMap(([, , changes]) => (changes.patches ?? [])).flatMap((patch) => patch.messages ?? [])
  expect(saved).toContainEqual(expect.objectContaining({ role: 'user', relay }))
})

it('chains Context Doctor actions into a local context-doctor relay without any model call', async () => {
  await open()
  const relay = { packetPath: '.agentswitch/handoffs/relay-doctor.json', summary: 'Doctor' }
  buildRelay.mockResolvedValue({ path: '/fixture/.agentswitch/handoffs/relay-doctor.md', ref: relay })

  // trim-tool-logs: refuses without a bound session, then compacts the same thread and attaches the relay to it.
  api.compactSessions.mockResolvedValueOnce(false)
  await expect(chat.applyContextRelay(fixture.id, input.driver, true, 'reply', 4)).resolves.toBe(false)
  expect(buildRelay).not.toHaveBeenCalled()
  api.compactSessions.mockResolvedValueOnce(true)
  await expect(chat.applyContextRelay(fixture.id, input.driver, true, 'reply', 4)).resolves.toBe(true)
  expect(api.compactSessions).toHaveBeenLastCalledWith(fixture.id, [input.driver.profileId])
  expect(buildRelay).toHaveBeenLastCalledWith(fixture.id, { profileId: input.driver.profileId, model: input.driver.model }, 'context-doctor')
  expect(chat.getThread(fixture.id)?.handoff).toMatchObject({ path: '/fixture/.agentswitch/handoffs/relay-doctor.md', relay })

  // relay-new-thread: no compaction, a fresh chat carries the relay instead.
  const compactions = api.compactSessions.mock.calls.length
  await expect(chat.applyContextRelay(fixture.id, input.driver, false, 'reply', 4)).resolves.toBe(true)
  expect(api.compactSessions.mock.calls.length).toBe(compactions)
  await chat.flushChatsForExport()
  const fresh = api.save.mock.calls.flatMap(([, , changes]) => changes.upserts).find((thread) => thread.id !== fixture.id && thread.handoff?.relay)
  expect(fresh?.handoff?.relay).toEqual(relay)
  expect(api.send).not.toHaveBeenCalled()
})

it('opens a routine chat in the background and sends its prompt under the scheduler turn', async () => {
  await open()
  const driver = { profileId: 'test', kind: 'claude' as const, name: 'Test', model: 'test-model' }
  const req = { requestId: 'r1', threadId: 'routine-thread', turnId: 'routine-turn', projectDir: '/tmp/project', title: 'Routine · Nightly', prompt: 'Run checks', driver }
  expect(chat.launchRoutineThread(req)).toBe(true)
  expect(chat.getThread('routine-thread')).toMatchObject({ title: 'Routine · Nightly', titleLocked: true, activeTurn: 'routine-turn' })
  expect(chat.getThread(fixture.id)).toBeDefined()
  await Promise.resolve()
  expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({
    threadId: 'routine-thread', turnId: 'routine-turn', text: 'Run checks', projectDir: '/tmp/project', driver: { profileId: 'test', model: 'test-model' }
  }))
  // The same routine run never opens a second chat.
  expect(chat.launchRoutineThread(req)).toBe(false)
})
