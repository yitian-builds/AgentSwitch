export const USAGE_ACCOUNT_ORDER_KEY = 'agentswitch.usageAccountOrder'

type StorageRead = Pick<Storage, 'getItem'>
type StorageWrite = Pick<Storage, 'setItem' | 'removeItem'>

/** Deduplicate and keep only non-empty string IDs in their first-seen order. */
export function normalizeAccountOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function loadUsageAccountOrder(
  storage: StorageRead | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(USAGE_ACCOUNT_ORDER_KEY)
    if (!raw) return []
    return normalizeAccountOrder(JSON.parse(raw))
  } catch {
    return []
  }
}

export function saveUsageAccountOrder(
  order: readonly string[],
  storage: StorageWrite | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): void {
  if (!storage) return
  try {
    const clean = normalizeAccountOrder(order)
    if (!clean.length) storage.removeItem(USAGE_ACCOUNT_ORDER_KEY)
    else storage.setItem(USAGE_ACCOUNT_ORDER_KEY, JSON.stringify(clean))
  } catch {
    /* ignore storage quota or privacy-mode errors */
  }
}

export function clearUsageAccountOrder(
  storage: Pick<Storage, 'removeItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): void {
  if (!storage) return
  try {
    storage.removeItem(USAGE_ACCOUNT_ORDER_KEY)
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Sort accounts by saved custom ID order.
 * - Unknown/deleted IDs in `savedOrder` are ignored.
 * - New accounts not present in `savedOrder` are appended in their original order.
 */
export function sortAccountsByCustomOrder<T extends { id: string }>(
  accounts: readonly T[],
  savedOrder: readonly string[]
): T[] {
  if (!accounts.length) return []
  const cleanOrder = normalizeAccountOrder(savedOrder)
  if (!cleanOrder.length) return [...accounts]

  const byId = new Map<string, T>()
  for (const account of accounts) {
    if (!byId.has(account.id)) byId.set(account.id, account)
  }

  const placed = new Set<string>()
  const result: T[] = []
  for (const id of cleanOrder) {
    const account = byId.get(id)
    if (!account || placed.has(id)) continue
    placed.add(id)
    result.push(account)
  }
  for (const account of accounts) {
    if (placed.has(account.id)) continue
    placed.add(account.id)
    result.push(account)
  }
  return result
}

/** Remove stale IDs that no longer exist in `accounts`, preserving order and uniqueness. */
export function pruneAccountOrder(
  savedOrder: readonly string[],
  accounts: readonly { id: string }[]
): string[] {
  const valid = new Set(accounts.map((a) => a.id))
  return normalizeAccountOrder(savedOrder).filter((id) => valid.has(id))
}

/** Move `fromId` to the position currently occupied by `toId`. Returns a new array. */
export function reorderAccountIds(
  currentOrder: readonly string[],
  fromId: string,
  toId: string
): string[] {
  const ids = normalizeAccountOrder(currentOrder)
  const fromIdx = ids.indexOf(fromId)
  const toIdx = ids.indexOf(toId)
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return ids
  const next = [...ids]
  const [moved] = next.splice(fromIdx, 1)
  next.splice(toIdx, 0, moved)
  return next
}

/** Move `id` by `delta` slots (e.g. -1, +1, or to start/end), clamped within bounds. */
export function moveAccountByDelta(
  currentOrder: readonly string[],
  id: string,
  delta: number
): string[] {
  const ids = normalizeAccountOrder(currentOrder)
  const fromIdx = ids.indexOf(id)
  if (fromIdx === -1 || !Number.isFinite(delta) || delta === 0) return ids
  const targetIdx = Math.max(0, Math.min(ids.length - 1, fromIdx + Math.trunc(delta)))
  if (targetIdx === fromIdx) return ids
  return reorderAccountIds(ids, id, ids[targetIdx])
}

/** True when `savedOrder` actually changes the rendered order relative to `defaultAccounts`. */
export function hasCustomAccountOrder(
  defaultAccounts: readonly { id: string }[],
  savedOrder: readonly string[]
): boolean {
  if (defaultAccounts.length <= 1) return false
  const clean = normalizeAccountOrder(savedOrder)
  if (!clean.length) return false
  const sorted = sortAccountsByCustomOrder(defaultAccounts, clean)
  for (let i = 0; i < defaultAccounts.length; i++) {
    if (sorted[i].id !== defaultAccounts[i].id) return true
  }
  return false
}
