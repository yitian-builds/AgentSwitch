export const STORE_SIDEBAR_STORAGE_KEY = 'agentswitch.store.sidebarWidth'
export const STORE_DETAIL_STORAGE_KEY = 'agentswitch.store.detailWidth'

export const STORE_SIDEBAR_DEFAULT = 224
export const STORE_SIDEBAR_MIN = 180
export const STORE_SIDEBAR_MAX_CAP = 420
export const STORE_SIDEBAR_MAX_RATIO = 0.34

export const STORE_DETAIL_DEFAULT = 440
export const STORE_DETAIL_MIN = 360
export const STORE_DETAIL_MAX_CAP = 720
export const STORE_MIDDLE_MIN = 380

export function maxStoreSidebarWidth(windowWidth: number): number {
  const safeWindow = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 1280
  return Math.max(STORE_SIDEBAR_MIN, Math.min(STORE_SIDEBAR_MAX_CAP, Math.floor(safeWindow * STORE_SIDEBAR_MAX_RATIO)))
}

export function clampStoreSidebarWidth(width: number, windowWidth: number): number {
  const max = maxStoreSidebarWidth(windowWidth)
  if (!Number.isFinite(width)) return Math.min(max, STORE_SIDEBAR_DEFAULT)
  return Math.max(STORE_SIDEBAR_MIN, Math.min(max, Math.round(width)))
}

export function maxStoreDetailWidth(windowWidth: number, sidebarWidth: number): number {
  const safeWindow = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 1280
  const safeSidebar = Number.isFinite(sidebarWidth) ? sidebarWidth : STORE_SIDEBAR_DEFAULT
  return Math.max(
    STORE_DETAIL_MIN,
    Math.min(STORE_DETAIL_MAX_CAP, Math.floor(safeWindow - safeSidebar - STORE_MIDDLE_MIN))
  )
}

export function clampStoreDetailWidth(width: number, windowWidth: number, sidebarWidth: number): number {
  const max = maxStoreDetailWidth(windowWidth, sidebarWidth)
  if (!Number.isFinite(width)) return Math.min(max, STORE_DETAIL_DEFAULT)
  return Math.max(STORE_DETAIL_MIN, Math.min(max, Math.round(width)))
}

export function readStoredPaneWidth(
  key: string,
  fallback: number,
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): number {
  if (!storage) return fallback
  try {
    const raw = storage.getItem(key)
    if (!raw) return fallback
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  } catch {
    return fallback
  }
}

export function writeStoredPaneWidth(
  key: string,
  width: number,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): void {
  if (!storage || !Number.isFinite(width)) return
  try {
    storage.setItem(key, String(Math.round(width)))
  } catch {
    /* ignore storage quota / private mode errors */
  }
}
