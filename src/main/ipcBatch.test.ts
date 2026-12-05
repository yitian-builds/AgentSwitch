import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent } from '@shared/types'
import { capChatProcessEvent, createIpcBatch, isChatDelta, mergeChatDelta, mergePtyData } from './ipcBatch'

afterEach(() => vi.useRealTimers())

describe('stream IPC batches', () => {
  it('combines PTY output per session and preserves scrollback sequence numbers', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const pty = createIpcBatch(send, mergePtyData, (event) => event.sessionId)
    pty.push({ sessionId: 'first', data: 'abc', seq: 13 })
    pty.push({ sessionId: 'second', data: 'x', seq: 1 })
    pty.push({ sessionId: 'first', data: 'de', seq: 15 })
    expect(send).not.toHaveBeenCalled()
    pty.flush('first')
    expect(send).toHaveBeenLastCalledWith({ sessionId: 'first', data: 'abcde', seq: 15 })
    vi.advanceTimersByTime(50)
    expect(send.mock.calls.map(([event]) => event)).toEqual([
      { sessionId: 'first', data: 'abcde', seq: 15 }, { sessionId: 'second', data: 'x', seq: 1 }
    ])
  })

  it('flushes the batch before control events and retains the last thinking estimate', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const batch = createIpcBatch(send, mergeChatDelta, (event) => event.threadId)
    const ids = { threadId: 'chat', turnId: 'turn', stepId: 'step' }
    const events: ChatEvent[] = [
      { kind: 'agent', ...ids, event: { t: 'thinking', delta: 'one', tokens: 8 } },
      { kind: 'agent', ...ids, event: { t: 'thinking', delta: ' two' } },
      { kind: 'step-end', ...ids, status: 'done' }
    ]
    for (const event of events) batch.push(event, isChatDelta(event))
    expect(send.mock.calls.map(([event]) => event)).toEqual([
      { kind: 'agent', ...ids, event: { t: 'thinking', delta: 'one two', tokens: 8 } },
      events[2]
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps UTF-8 detail and diagnostic payloads within their byte limits without clipping replies', () => {
    const ids = { threadId: 'a', turnId: 'b', stepId: 'c' }
    const text = '中文🙂'.repeat(3000)
    const activity = capChatProcessEvent({ kind: 'agent', ...ids, event: { t: 'activity', type: 'write', target: 'file', detail: { diff: text } } })
    const maybeDiff = activity?.kind === 'agent' && activity.event.t === 'activity' ? activity.event.detail?.diff : undefined
    expect(Buffer.byteLength(maybeDiff ?? '')).toBeLessThanOrEqual(4096)
    expect(maybeDiff).toMatch(/\[truncated\]$/)
    expect(maybeDiff).not.toContain('\uFFFD')
    const other = capChatProcessEvent({ kind: 'agent', ...ids, event: { t: 'other_event', kind: 'adapter-error', payload: text } })
    if (other?.kind !== 'agent' || other.event.t !== 'other_event') throw new Error('expected diagnostic')
    expect(Buffer.byteLength(other.event.payload)).toBeLessThanOrEqual(2048)
    expect(capChatProcessEvent({ kind: 'agent', ...ids, event: { t: 'other_event', kind: 'unparsed', payload: text } })).toBeNull()
    const reply: ChatEvent = { kind: 'agent', ...ids, event: { t: 'text', delta: text } }
    expect(capChatProcessEvent(reply)).toBe(reply)
  })

  it('isolates streaming deltas by threadId:stepId so parallel steps never flush or overwrite each other', () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const batch = createIpcBatch(send, mergeChatDelta, (event) =>
      'stepId' in event && event.stepId ? `${event.threadId}:${event.stepId}` : event.threadId
    )
    const stepA: ChatEvent = { kind: 'agent', threadId: 't1', turnId: 'u1', stepId: 'step-a', event: { t: 'text', delta: 'Hello ' } }
    const stepB: ChatEvent = { kind: 'agent', threadId: 't1', turnId: 'u1', stepId: 'step-b', event: { t: 'text', delta: 'World ' } }
    const stepA2: ChatEvent = { kind: 'agent', threadId: 't1', turnId: 'u1', stepId: 'step-a', event: { t: 'text', delta: 'from A' } }
    const stepB2: ChatEvent = { kind: 'agent', threadId: 't1', turnId: 'u1', stepId: 'step-b', event: { t: 'text', delta: 'from B' } }

    batch.push(stepA, true)
    batch.push(stepB, true)
    batch.push(stepA2, true)
    batch.push(stepB2, true)
    expect(send).not.toHaveBeenCalled()

    const endA: ChatEvent = { kind: 'step-end', threadId: 't1', turnId: 'u1', stepId: 'step-a', status: 'done' }
    batch.push(endA, false)
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      { kind: 'agent', threadId: 't1', turnId: 'u1', stepId: 'step-a', event: { t: 'text', delta: 'Hello from A' } },
      endA
    ])

    batch.flushPrefix('t1:')
    expect(send).toHaveBeenLastCalledWith({
      kind: 'agent',
      threadId: 't1',
      turnId: 'u1',
      stepId: 'step-b',
      event: { t: 'text', delta: 'World from B' }
    })
  })
})
