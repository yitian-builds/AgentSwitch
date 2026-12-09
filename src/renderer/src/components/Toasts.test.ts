import { describe, expect, it, vi } from 'vitest'

vi.mock('../state/AppContext', () => ({ useAppActions: () => ({}), useToasts: () => [] }))
vi.mock('../state/i18n', () => ({ t: (key: string) => key }))
const { topmostModalHost } = await import('./Toasts')

const d = (name: string) => ({ name }) as unknown as HTMLDialogElement

describe('toast modal host', () => {
  it('keeps the most recently opened modal last, whatever the DOM order', () => {
    const [a, b, c] = [d('a'), d('b'), d('c')]
    expect(topmostModalHost([], [a])).toEqual([a])
    // b opened after a, even though DOM order lists it first
    expect(topmostModalHost([a], [b, a])).toEqual([a, b])
    expect(topmostModalHost([a, b], [c, b, a]).at(-1)).toBe(c)
  })
  it('drops closed modals and falls back to none', () => {
    const [a, b] = [d('a'), d('b')]
    expect(topmostModalHost([a, b], [a])).toEqual([a])
    expect(topmostModalHost([a], [])).toEqual([])
  })
})
