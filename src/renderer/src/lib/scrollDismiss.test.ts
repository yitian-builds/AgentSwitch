import { describe, expect, it } from 'vitest'
import { scrollMovesAnchor } from './scrollDismiss'

const node = (children: object[] = []) => {
  const self = { contains: (other: unknown): boolean => other === self || children.some((c) => (c as { contains(o: unknown): boolean }).contains(other)) }
  return self
}

describe('scrollMovesAnchor', () => {
  const trigger = node()
  const menuItem = node()
  const menu = node([menuItem])
  const sheet = node([trigger])
  const chatTranscript = node()

  it('keeps the menu open when an unrelated pane (streaming chat) scrolls', () => {
    expect(scrollMovesAnchor(chatTranscript as unknown as EventTarget, trigger, menu)).toBe(false)
  })

  it('keeps the menu open when the menu itself scrolls', () => {
    expect(scrollMovesAnchor(menu as unknown as EventTarget, trigger, menu)).toBe(false)
    expect(scrollMovesAnchor(menuItem as unknown as EventTarget, trigger, menu)).toBe(false)
  })

  it('closes when the container holding the trigger scrolls', () => {
    expect(scrollMovesAnchor(sheet as unknown as EventTarget, trigger, menu)).toBe(true)
  })

  it('ignores missing targets or triggers', () => {
    expect(scrollMovesAnchor(null, trigger, menu)).toBe(false)
    expect(scrollMovesAnchor(sheet as unknown as EventTarget, null, menu)).toBe(false)
  })
})
