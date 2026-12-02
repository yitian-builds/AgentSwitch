import { useLayoutEffect, type KeyboardEvent, type RefObject } from 'react'

const FOCUSABLE = 'a[href], button, input, select, textarea, [contenteditable="true"], [tabindex]'
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], dialog'

/** Traps Tab / Shift+Tab focus within the active modal dialog container. */
export function cycleDialogFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const panel = event.currentTarget
  if (!panel.contains(event.target as Node)) return
  const scope = (event.target as HTMLElement).closest<HTMLElement>(DIALOG_SELECTOR) ?? panel
  const stops = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      !element.closest('[inert]') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === 'visible' &&
      (element.closest(DIALOG_SELECTOR) ?? panel) === scope
  )
  const current = document.activeElement
  const next = event.shiftKey ? stops.at(-1) : stops[0]
  const edge = event.shiftKey ? stops[0] : stops.at(-1)
  if (current === edge || !stops.includes(current as HTMLElement)) {
    event.preventDefault()
    ;(next ?? scope).focus()
  }
}

/**
 * Moves focus into a modal dialog on open/mount (preserving any autofocused child inside it)
 * and restores focus to the previously focused element on close/unmount.
 */
export function useDialogFocus(panelRef: RefObject<HTMLElement | null>, active = true): void {
  useLayoutEffect(() => {
    if (!active) return
    const previous = document.activeElement
    const panel = panelRef.current
    if (panel) {
      const explicitTarget = panel.querySelector<HTMLElement>('[data-sheet-autofocus]')
      if (explicitTarget) {
        explicitTarget.focus({ preventScroll: true })
      } else if (!panel.contains(document.activeElement)) {
        const autoTarget = panel.querySelector<HTMLElement>('[autofocus]')
        ;(autoTarget ?? panel).focus({ preventScroll: true })
      }
    }
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [active, panelRef])
}
