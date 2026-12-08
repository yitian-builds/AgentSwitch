import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionEvent } from '@shared/types'
import { PermissionRegistry } from './permissions'

function request(registry: PermissionRegistry, id: string, kind: PermissionEvent['kind'] = 'approval', withOptions = true) {
  const event: PermissionEvent = {
    t: 'permission', requestId: id, kind, title: 'Test', expiresAt: Date.now() + 100,
    options: withOptions ? [{ id: 'yes', label: 'Yes', role: 'allow_once' }, { id: 'no', label: 'No', role: 'reject_once' }] : []
  }
  const ref = { threadId: 'thread', turnId: 'turn', stepId: id }
  const resolve = vi.fn()
  const emit = vi.fn()
  registry.register({ ref, event, resolve, emit, turn: Symbol(id), connection: {} })
  return { ref, event, resolve, emit }
}

describe('ACP permission registry', () => {
  afterEach(() => vi.useRealTimers())

  it('validates option IDs, settles once and removes the request from the pending snapshot', () => {
    const registry = new PermissionRegistry()
    const { ref, event, resolve, emit } = request(registry, 'abc')
    expect(registry.pending()).toEqual([{ ...ref, event }])
    expect(registry.reply('other', 'yes', 'user')).toBe(false)
    expect(registry.reply('abc', 'bogus', 'user')).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    expect(registry.reply('abc', 'yes', 'user')).toBe(true)
    expect(registry.reply('abc', null, 'user')).toBe(false)
    expect(registry.pending()).toEqual([])
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(emit).toHaveBeenCalledExactlyOnceWith({ t: 'permission_resolved', requestId: 'abc', outcome: 'selected', optionId: 'yes', label: 'Yes', by: 'user' })
  })

  it('cancels only the scoped requests and supports explicit user cancellation', () => {
    const registry = new PermissionRegistry()
    const first = request(registry, 'first')
    const second = request(registry, 'second')
    registry.cancelAll((entry) => entry.ref?.stepId === 'first', 'cancelled')
    expect(first.resolve).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: 'cancelled' } })
    expect(first.emit).toHaveBeenCalledExactlyOnceWith({ t: 'permission_resolved', requestId: 'first', outcome: 'cancelled', by: 'auto' })
    expect(second.resolve).not.toHaveBeenCalled()
    expect(registry.reply('second', null, 'user')).toBe(true)
    expect(second.emit).toHaveBeenCalledExactlyOnceWith({ t: 'permission_resolved', requestId: 'second', outcome: 'cancelled', by: 'user' })
  })

  it('rejects expired approvals, cancels questions and falls back to cancellation without reject_once', () => {
    vi.useFakeTimers()
    const registry = new PermissionRegistry()
    const a = request(registry, 'approval')
    const q = request(registry, 'question', 'question')
    const noChoice = request(registry, 'approval-without-reject', 'approval', false)
    vi.advanceTimersByTime(99)
    expect(registry.pending()).toHaveLength(3)
    vi.advanceTimersByTime(1)
    expect(registry.pending()).toHaveLength(0)
    expect(a.resolve).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(a.emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'timeout', by: 'auto', optionId: 'no' }))
    for (const item of [q, noChoice]) {
      expect(item.resolve).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: 'cancelled' } })
      expect(item.emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'timeout', by: 'auto' }))
    }
  })

  it('refuses a reply after the deadline even if the timer has not fired', () => {
    vi.useFakeTimers()
    const registry = new PermissionRegistry()
    const { event, resolve } = request(registry, 'late')
    vi.setSystemTime(event.expiresAt + 1)
    expect(registry.reply('late', 'yes', 'user')).toBe(false)
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: 'selected', optionId: 'no' } })
  })
})

describe('structured permission replies', () => {
  const questions: PermissionEvent['questions'] = [
    { id: 'q0', question: 'One?', multiSelect: false, allowOther: false, options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }] },
    { id: 'q1', question: 'Many?', multiSelect: true, allowOther: true, options: [{ id: 'c', label: 'Charlie' }, { id: 'd', label: 'Delta' }] }
  ]

  function interaction(event: Partial<PermissionEvent>) {
    const registry = new PermissionRegistry()
    const resolveAnswer = vi.fn()
    const emit = vi.fn()
    registry.register({
      event: { t: 'permission', requestId: 'r', kind: 'question', questions, title: 'Test', expiresAt: Date.now() + 5000, options: [], ...event },
      resolveAnswer, emit, turn: Symbol(), connection: {},
      ref: { threadId: 't', turnId: 'turn', stepId: 's' }
    })
    return { registry, resolveAnswer, emit }
  }

  it('keeps invalid selections pending and accepts a single winner', () => {
    const { registry, resolveAnswer, emit } = interaction({})
    const valid = { q0: { optionIds: ['a'] }, q1: { optionIds: ['c', 'd'] } }
    for (const answers of [
      { q0: valid.q0 },
      { ...valid, wrong: valid.q0 },
      { ...valid, q0: { optionIds: ['a', 'b'] } },
      { ...valid, q0: { optionIds: ['c'] } },
      { ...valid, q1: { optionIds: ['c', 'c'] } },
      { ...valid, q0: { optionIds: [], other: 'Forbidden' } },
      { ...valid, q1: { optionIds: [] } },
      { ...valid, q1: { optionIds: ['c'], other: 'Both' } },
      { ...valid, q1: { optionIds: [], other: 'x'.repeat(2001) } }
    ]) {
      expect(registry.answer('r', { kind: 'answers', answers }, 'user')).toEqual({ ok: false, code: 'invalid_answer' })
      expect(registry.pending()).toHaveLength(1)
    }
    expect(registry.reply('r', null, 'user')).toBe(false)
    const answer = { kind: 'answers', answers: valid }
    expect(registry.answer('r', answer, 'user')).toEqual({ ok: true })
    expect(registry.answer('r', answer, 'user')).toEqual({ ok: false, code: 'already_resolved' })
    expect(resolveAnswer).toHaveBeenCalledExactlyOnceWith(answer)
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      label: 'Alpha · Charlie, Delta', answers: [{ questionId: 'q0', labels: ['Alpha'] }, { questionId: 'q1', labels: ['Charlie', 'Delta'] }]
    }))
  })

  it('validates plan feedback and keeps the response body out of the resolution', () => {
    const { registry, resolveAnswer, emit } = interaction({ kind: 'plan', plan: { markdown: '# Plan' }, questions: undefined })
    expect(registry.answer('r', { kind: 'plan', decision: 'revise', feedback: 'x'.repeat(8001) }, 'user'))
      .toMatchObject({ ok: false, code: 'invalid_answer' })
    expect(registry.answer('r', { kind: 'plan', decision: 'approve', feedback: 'unexpected' }, 'user'))
      .toMatchObject({ ok: false, code: 'invalid_answer' })
    expect(registry.answer('r', { kind: 'plan', decision: 'revise', feedback: '  use a fixture  ' }, 'user')).toEqual({ ok: true })
    expect(resolveAnswer).toHaveBeenCalledExactlyOnceWith({ kind: 'plan', decision: 'revise', feedback: 'use a fixture' })
    expect(emit).toHaveBeenCalledExactlyOnceWith({ t: 'permission_resolved', requestId: 'r', outcome: 'selected', planDecision: 'revise', by: 'user' })
  })
})
