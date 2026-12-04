import { createContext, type RefObject, type SetStateAction } from 'react'
import type { SlashTrigger } from './slashTrigger'

export const ComposerPopoverAnchorContext = createContext<RefObject<HTMLElement | null> | null>(null)

export const composerPopoverPosition = {
  placement: 'top-start',
  gap: 8,
  matchAnchorWidth: true,
  allowFlip: false
} as const

type SlashPopover = (
  | ({ mode: 'inline' } & SlashTrigger)
  | { mode: 'picker'; query: string; category?: 'skills' | 'mcp' }
) & { index: number; activePinKey?: string }

type ComposerPopovers = { slash: SlashPopover | null; gitOpen: boolean; addMenuOpen: boolean }
type PopoverAction =
  | { kind: 'slash'; next: SetStateAction<SlashPopover | null> }
  | { kind: 'git'; open: boolean }
  | { kind: 'add'; open: boolean }
  | { kind: 'reset' }

export const closedComposerPopovers: ComposerPopovers = { slash: null, gitOpen: false, addMenuOpen: false }

export function updateComposerPopovers(state: ComposerPopovers, action: PopoverAction): ComposerPopovers {
  switch (action.kind) {
    case 'slash': {
      const slash = typeof action.next === 'function' ? action.next(state.slash) : action.next
      if (slash === state.slash) return state
      return { ...state, slash, gitOpen: slash ? false : state.gitOpen }
    }
    case 'git':
      if (action.open) return { ...closedComposerPopovers, gitOpen: true }
      return state.gitOpen ? { ...state, gitOpen: false } : state
    case 'add':
      return { ...state, addMenuOpen: action.open, gitOpen: action.open ? false : state.gitOpen }
    case 'reset':
      return closedComposerPopovers
  }
}
