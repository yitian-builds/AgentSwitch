import type { MouseEvent as ReactMouseEvent } from 'react'

export const INTERACTIVE_TITLEBAR_TARGET_SELECTOR =
  'button, a, input, select, textarea, label, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [contenteditable="true"], .no-drag, .as-no-drag'

let initialized = false

export function applyDocumentWindowZoomState(zoomed: boolean): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.windowZoomed = zoomed ? 'true' : 'false'
}

/**
 * Synchronizes the window zoomed state (`data-window-zoomed="true" | "false"`) on `<html>`
 * so CSS can switch `.drag / .as-drag-region` to `-webkit-app-region: no-drag` while zoomed
 * (working around Electron 45's `performWindowDragWithEvent:` swallowing double-clicks when maximized)
 * and allow deterministic DOM double-click restoration to pre-zoom bounds.
 */
export function initWindowZoomBridge(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  const sys = window.agentswitch?.sys
  if (!sys) return
  try {
    if (typeof sys.isWindowZoomed === 'function') {
      applyDocumentWindowZoomState(Boolean(sys.isWindowZoomed()))
    }
  } catch {
    applyDocumentWindowZoomState(false)
  }
  if (typeof sys.onWindowZoomStateChanged === 'function') {
    sys.onWindowZoomStateChanged((zoomed) => {
      applyDocumentWindowZoomState(Boolean(zoomed))
    })
  }
}

export function isInteractiveTitleBarTarget(target: EventTarget | null): boolean {
  if (!target || typeof Element === 'undefined' || !(target instanceof Element)) return false
  return Boolean(target.closest(INTERACTIVE_TITLEBAR_TARGET_SELECTOR))
}

export function handleTitleBarDoubleClick(event: ReactMouseEvent<HTMLElement>): void {
  if (event.button !== 0 || isInteractiveTitleBarTarget(event.target)) return
  const toggle = window.agentswitch?.sys?.toggleMaximizeWindow
  if (typeof toggle === 'function') {
    void toggle()
  }
}
