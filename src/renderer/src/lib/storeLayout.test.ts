import { describe, expect, it } from 'vitest'
import {
  clampStoreDetailWidth,
  clampStoreSidebarWidth,
  maxStoreDetailWidth,
  maxStoreSidebarWidth,
  readStoredPaneWidth,
  STORE_DETAIL_DEFAULT,
  STORE_DETAIL_MIN,
  STORE_SIDEBAR_DEFAULT,
  STORE_SIDEBAR_MIN,
  STORE_SIDEBAR_STORAGE_KEY,
  writeStoredPaneWidth
} from './storeLayout'

describe('storeLayout pane width clamping & persistence', () => {
  it('clamps left sidebar width between 180px and min(420, floor(windowWidth * 0.34))', () => {
    expect(maxStoreSidebarWidth(1280)).toBe(420)
    expect(maxStoreSidebarWidth(1000)).toBe(340)
    expect(clampStoreSidebarWidth(120, 1280)).toBe(STORE_SIDEBAR_MIN)
    expect(clampStoreSidebarWidth(500, 1280)).toBe(420)
    expect(clampStoreSidebarWidth(390, 1000)).toBe(340)
    expect(clampStoreSidebarWidth(260, 1280)).toBe(260)
  })

  it('clamps discover detail width between 360px and min(720, windowWidth - sidebarWidth - 380)', () => {
    // 1280 - 224 - 380 = 676
    expect(maxStoreDetailWidth(1280, 224)).toBe(676)
    // 1600 - 224 - 380 = 996 -> capped at 720
    expect(maxStoreDetailWidth(1600, 224)).toBe(720)
    // Narrow window 1020 with 260 sidebar -> 1020 - 260 - 380 = 380
    expect(maxStoreDetailWidth(1020, 260)).toBe(380)

    expect(clampStoreDetailWidth(200, 1280, 224)).toBe(STORE_DETAIL_MIN)
    expect(clampStoreDetailWidth(700, 1280, 224)).toBe(676)
    expect(clampStoreDetailWidth(520, 1020, 260)).toBe(380)
  })

  it('persists and restores shared sidebar width across tab switches and supports reset to default', () => {
    const map = new Map<string, string>()
    const memStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v) }
    }

    expect(readStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT, memStorage)).toBe(224)

    writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, 312.4, memStorage)
    expect(readStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT, memStorage)).toBe(312)

    // Double-click reset restores exact default 224 / 440
    writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT, memStorage)
    expect(readStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT, memStorage)).toBe(224)
    expect(STORE_DETAIL_DEFAULT).toBe(440)
  })
})
