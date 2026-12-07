interface ContainsLike {
  contains(other: unknown): boolean
}

/**
 * Whether a captured `scroll` event should dismiss an anchored menu.
 *
 * Only a scroll that actually moves the trigger (the trigger lives inside the scrolled element, or
 * the whole document scrolled) displaces the anchor. Scrolls elsewhere — e.g. the chat transcript
 * auto-following an SSE stream, or the menu's own list — must keep the menu open.
 */
export function scrollMovesAnchor(
  target: EventTarget | null,
  trigger: ContainsLike | null | undefined,
  menu: ContainsLike | null | undefined
): boolean {
  if (!target || !trigger) return false
  if (menu && ((target as unknown) === menu || menu.contains(target))) return false
  if (typeof Document !== 'undefined' && target instanceof Document) return true
  const scroller = target as Partial<ContainsLike>
  return typeof scroller.contains === 'function' && scroller.contains(trigger)
}
