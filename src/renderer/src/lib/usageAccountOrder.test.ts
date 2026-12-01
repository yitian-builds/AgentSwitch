import { describe, expect, it } from 'vitest'
import {
  USAGE_ACCOUNT_ORDER_KEY,
  clearUsageAccountOrder,
  hasCustomAccountOrder,
  loadUsageAccountOrder,
  moveAccountByDelta,
  normalizeAccountOrder,
  pruneAccountOrder,
  reorderAccountIds,
  saveUsageAccountOrder,
  sortAccountsByCustomOrder
} from './usageAccountOrder'

function createMemoryStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    }
  }
}

describe('sortAccountsByCustomOrder', () => {
  const accounts = [
    { id: 'claude-1', name: 'Claude' },
    { id: 'codex-1', name: 'Codex' },
    { id: 'gemini-1', name: 'Gemini' },
    { id: 'kiro-1', name: 'Kiro' }
  ]

  it('orders accounts according to savedOrder', () => {
    const sorted = sortAccountsByCustomOrder(accounts, ['kiro-1', 'gemini-1', 'claude-1', 'codex-1'])
    expect(sorted.map((a) => a.id)).toEqual(['kiro-1', 'gemini-1', 'claude-1', 'codex-1'])
  })

  it('appends newly added accounts in their original default order', () => {
    const sorted = sortAccountsByCustomOrder(accounts, ['gemini-1'])
    expect(sorted.map((a) => a.id)).toEqual(['gemini-1', 'claude-1', 'codex-1', 'kiro-1'])
  })

  it('ignores deleted/hidden account IDs and deduplicates invalid entries', () => {
    const sorted = sortAccountsByCustomOrder(accounts, [
      'deleted-account',
      'kiro-1',
      '',
      'kiro-1',
      'codex-1',
      'another-missing'
    ])
    expect(sorted.map((a) => a.id)).toEqual(['kiro-1', 'codex-1', 'claude-1', 'gemini-1'])
  })

  it('falls back cleanly to default order when savedOrder is empty', () => {
    const sorted = sortAccountsByCustomOrder(accounts, [])
    expect(sorted.map((a) => a.id)).toEqual(['claude-1', 'codex-1', 'gemini-1', 'kiro-1'])
    expect(sorted).not.toBe(accounts)
  })
})

describe('reorderAccountIds & moveAccountByDelta', () => {
  const order = ['a', 'b', 'c', 'd', 'e', 'f']

  it('moves an account forward and backward across rows', () => {
    expect(reorderAccountIds(order, 'a', 'e')).toEqual(['b', 'c', 'd', 'e', 'a', 'f'])
    expect(reorderAccountIds(order, 'f', 'b')).toEqual(['a', 'f', 'b', 'c', 'd', 'e'])
  })

  it('moves an account within the same row', () => {
    expect(reorderAccountIds(order, 'a', 'c')).toEqual(['b', 'c', 'a', 'd', 'e', 'f'])
    expect(reorderAccountIds(order, 'c', 'a')).toEqual(['c', 'a', 'b', 'd', 'e', 'f'])
  })

  it('returns an unchanged normalized list when dragging onto self or with invalid IDs', () => {
    expect(reorderAccountIds(order, 'c', 'c')).toEqual(order)
    expect(reorderAccountIds(order, 'missing', 'c')).toEqual(order)
    expect(reorderAccountIds(order, 'c', 'missing')).toEqual(order)
  })

  it('supports keyboard delta moves clamped at boundaries', () => {
    expect(moveAccountByDelta(order, 'c', -1)).toEqual(['a', 'c', 'b', 'd', 'e', 'f'])
    expect(moveAccountByDelta(order, 'c', 1)).toEqual(['a', 'b', 'd', 'c', 'e', 'f'])
    expect(moveAccountByDelta(order, 'a', -1)).toEqual(order)
    expect(moveAccountByDelta(order, 'f', 1)).toEqual(order)
    expect(moveAccountByDelta(order, 'e', -99)).toEqual(['e', 'a', 'b', 'c', 'd', 'f'])
    expect(moveAccountByDelta(order, 'b', 99)).toEqual(['a', 'c', 'd', 'e', 'f', 'b'])
  })
})

describe('persistence, pruning, and reset', () => {
  it('saves, loads, and clears custom order cleanly', () => {
    const storage = createMemoryStorage()
    saveUsageAccountOrder(['gemini-1', 'claude-1', 'gemini-1', ''], storage)
    expect(loadUsageAccountOrder(storage)).toEqual(['gemini-1', 'claude-1'])

    clearUsageAccountOrder(storage)
    expect(loadUsageAccountOrder(storage)).toEqual([])
    expect(storage.getItem(USAGE_ACCOUNT_ORDER_KEY)).toBeNull()
  })

  it('falls back to empty array on corrupt JSON or non-array payloads', () => {
    expect(loadUsageAccountOrder(createMemoryStorage({ [USAGE_ACCOUNT_ORDER_KEY]: '{broken' }))).toEqual([])
    expect(loadUsageAccountOrder(createMemoryStorage({ [USAGE_ACCOUNT_ORDER_KEY]: '{"a":1}' }))).toEqual([])
    expect(loadUsageAccountOrder(createMemoryStorage({ [USAGE_ACCOUNT_ORDER_KEY]: '123' }))).toEqual([])
    expect(normalizeAccountOrder([1, null, 'a', 'a', 'b'])).toEqual(['a', 'b'])
  })

  it('prunes deleted IDs and detects whether custom order differs from default', () => {
    const accounts = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(pruneAccountOrder(['deleted', 'c', 'a', 'c'], accounts)).toEqual(['c', 'a'])
    expect(hasCustomAccountOrder(accounts, [])).toBe(false)
    expect(hasCustomAccountOrder(accounts, ['a', 'b', 'c'])).toBe(false)
    expect(hasCustomAccountOrder(accounts, ['deleted', 'a', 'b', 'c'])).toBe(false)
    expect(hasCustomAccountOrder(accounts, ['c', 'a', 'b'])).toBe(true)
    expect(hasCustomAccountOrder([{ id: 'a' }], ['a'])).toBe(false)
  })
})
