import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenChats, Thread } from '@shared/chat'
import type { RunRequest } from '@shared/types'
import type { ReviewNote } from '@shared/reviewNotes'

vi.mock('./i18n', () => ({ t: (key: string) => key }))

const thread: Thread = {
  id: 'thread', title: 'Review', projectDir: '/repo', workdir: '/repo', participants: ['test'],
  driver: { profileId: 'test', model: null }, messages: [], activeTurn: null, pause: null, createdAt: 1, updatedAt: 1
}
const driver = { profileId: 'test', name: 'Test', kind: 'claude', model: null } as const
const note: ReviewNote = {
  id: 'note', path: 'src/file.ts', startLine: 1, endLine: 1, lineText: ['code'],
  body: 'Change this', createdAt: 1, source: 'local'
}
const api = {
  reviewNotesGet: vi.fn(),
  reviewNotesSet: vi.fn(),
  open: vi.fn<() => Promise<OpenChats>>(),
  active: vi.fn(),
  pendingPermissions: vi.fn(),
  onEvent: vi.fn(),
  onFlushRequest: vi.fn(),
  save: vi.fn(),
  send: vi.fn<(req: RunRequest) => Promise<void>>()
}
let notes: typeof import('./reviewNotes')

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  api.reviewNotesGet.mockResolvedValue({ attached: false, notes: [note] })
  api.reviewNotesSet.mockResolvedValue(undefined)
  api.open.mockResolvedValue({ threads: [thread], activeId: thread.id, session: 1, hasBackup: true, migrationComplete: true })
  api.active.mockResolvedValue([])
  api.pendingPermissions.mockResolvedValue([])
  api.onFlushRequest.mockReturnValue(() => {})
  api.save.mockResolvedValue({ ok: true, revision: 1 })
  vi.stubGlobal('window', { addEventListener: vi.fn(), agentswitch: { chat: api } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  notes = await import('./reviewNotes')
})

afterEach(() => {
  notes.resetReviewNotesForTest()
  vi.unstubAllGlobals()
})

describe('pending review notes', () => {
  it('attaches, takes, and restores notes without duplicating them', async () => {
    await notes.loadReviewNotes(thread.id)
    expect(notes.takeAttachedReviewNotes(thread.id)).toEqual([])
    notes.setReviewNotesAttached(thread.id, true)
    expect(notes.getReviewNotes(thread.id)).toEqual({ attached: true, notes: [note] })
    const taken = notes.takeAttachedReviewNotes(thread.id)
    expect(taken).toEqual([note])
    expect(notes.getReviewNotes(thread.id)).toEqual({ attached: false, notes: [] })
    notes.restoreReviewNotes(thread.id, taken)
    notes.restoreReviewNotes(thread.id, taken)
    expect(notes.getReviewNotes(thread.id)).toEqual({ attached: true, notes: [note] })
    expect(api.reviewNotesSet).toHaveBeenLastCalledWith(thread.id, { attached: true, notes: [note] })
  })

  it('waits for persisted notes before adding a new note', async () => {
    const draft = { path: note.path, startLine: 2, endLine: 2, lineText: ['next'], body: ' Second comment ' }
    await expect(notes.addReviewNote(thread.id, draft)).resolves.toBe(true)
    expect(notes.getReviewNotes(thread.id).notes).toEqual([note, expect.objectContaining({ body: 'Second comment', source: 'local' })])
  })

  it('does not resave a deleted thread when a pending send fails', async () => {
    await notes.loadReviewNotes(thread.id)
    notes.forgetReviewNotes(thread.id)
    notes.restoreReviewNotes(thread.id, [note])
    expect(notes.getReviewNotes(thread.id)).toEqual({ attached: false, notes: [] })
    expect(api.reviewNotesSet).not.toHaveBeenCalled()
  })

  it('returns notes to the composer when chat IPC rejects and clears the sent-note display', async () => {
    api.send.mockRejectedValueOnce(new Error('cannot start worktree'))
    const chat = await import('./chat')
    await vi.waitFor(() => expect(api.pendingPermissions).toHaveBeenCalled())
    await notes.loadReviewNotes(thread.id)
    notes.setReviewNotesAttached(thread.id, true)
    const reviewNotes = notes.takeAttachedReviewNotes(thread.id)

    await expect(chat.send(thread.id, {
      text: 'Please fix this', attachments: [], driver, mentions: [], participants: thread.participants,
      projectDir: thread.projectDir, reviewNotes
    })).resolves.toBe(true)

    await vi.waitFor(() => expect(notes.getReviewNotes(thread.id)).toEqual({ attached: true, notes: [note] }))
    expect(api.send.mock.lastCall?.[0].reviewNotes).toEqual([note])
    const user = chat.getThread(thread.id)?.messages.find((message) => message.role === 'user')
    expect(user).toBeDefined()
    expect(user?.reviewNotes).toBeUndefined()
  })

  it('attaches GitHub threads once per thread and reports when the note limit cuts them off', async () => {
    const { githubThreadToNote, REVIEW_NOTE_LIMITS } = await import('@shared/reviewNotes')
    const make = (id: string) => githubThreadToNote({ id, path: 'src/a.ts', startLine: 2, endLine: 2, lineText: ['b'], outdated: false,
      comments: [{ author: 'alice', body: 'fix', createdAt: '', url: 'https://github.com/o/r/pull/1' }] }, 1)
    expect(await notes.attachGithubNotes(thread.id, [make('T1'), make('T2')])).toBe(2)
    expect(await notes.attachGithubNotes(thread.id, [make('T1')])).toBe(0)
    const state = notes.getReviewNotes(thread.id)
    expect(state.attached).toBe(true)
    expect(state.notes.filter((n) => n.source === 'github').map((n) => n.id)).toEqual([make('T1').id, make('T2').id])
    const many = Array.from({ length: REVIEW_NOTE_LIMITS.maxNotes }, (_, i) => make(`M${i}`))
    expect(await notes.attachGithubNotes(thread.id, many)).toBe(-1)
    expect(notes.getReviewNotes(thread.id).notes).toHaveLength(REVIEW_NOTE_LIMITS.maxNotes)
  })

  it('attaches the same CI check of the same commit only once', async () => {
    const ci: ReviewNote = { id: 'ci-1', path: '.agentswitch/ci/test-abcdef0.log', startLine: 1, endLine: 1, lineText: [''],
      body: 'log', createdAt: 1, source: 'ci', ci: { name: 'test', link: 'https://github.com/o/r/actions/runs/1/job/2', log: true } }
    expect(await notes.attachReviewEvidence(thread.id, ci)).toBe(true)
    expect(await notes.attachReviewEvidence(thread.id, { ...ci, id: 'ci-2' })).toBe(true)
    expect(notes.getReviewNotes(thread.id).notes.filter((n) => n.source === 'ci')).toHaveLength(1)
    expect(await notes.attachReviewEvidence(thread.id, { ...ci, id: 'ci-3', ci: { ...ci.ci!, link: 'https://github.com/o/r/actions/runs/1/job/3' } })).toBe(true)
    expect(notes.getReviewNotes(thread.id).notes.filter((n) => n.source === 'ci')).toHaveLength(2)
  })
})
