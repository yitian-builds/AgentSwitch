import { isProfileRateLimited } from '@shared/rateLimit'

import type { FileChange, ProfileKind, ProfileState } from '@shared/types'
import { t } from '../state/i18n'

export const overlayLayer = { popover: 'z-[60]', contextMenu: 'z-[70]', modal: 'z-[80]', drawer: 'z-[81]', dockedLogin: 'z-[82]', modalForeground: 'z-[85]', priority: 'z-[90]' } as const

export const MODAL_MOTION_MS = 150

export type ModalSize = 'sm' | 'md' | 'lg' | 'workbench'

export const MODAL_SIZE_CLASSES: Record<ModalSize, string> = {
  sm: 'as-modal-sm',
  md: 'as-modal-md',
  lg: 'as-modal-lg',
  workbench: 'as-modal-workbench'
}

export const POPOVER_WIDTH_CLASSES = {
  compact: 'as-popover-compact',
  detail: 'as-popover-detail',
  wide: 'as-popover-wide'
} as const

export const contextMenuWidth = 'as-menu-width'

export const popover = 'rounded-[12px] border border-(--as-border-strong) bg-elevated p-1.5 shadow-[var(--as-composer-shadow)]'
export const menuSurface = `${popover} no-drag fixed ${contextMenuWidth} as-menu-max-h overflow-y-auto overscroll-contain tabular-nums`
export const modalSurface = 'rounded-[16px] border border-(--as-border-strong) bg-elevated shadow-[0_24px_64px_rgba(0,0,0,0.22)] tabular-nums'
export const menuSepCls = 'mx-1.5 my-1 h-px bg-(--as-border-hairline)'
export const menuItemCls = (danger = false) =>
  `flex h-[32px] w-full min-w-0 items-center gap-2 rounded-[8px] px-2.5 text-left text-[13px] whitespace-nowrap transition-colors duration-[var(--motion-fast)] ease-[var(--ease-desktop)] disabled:opacity-45 ${danger
    ? 'text-danger enabled:hover:bg-danger-soft focus-visible:bg-danger-soft'
    : 'text-ink enabled:hover:bg-(--as-hover-bg) focus-visible:bg-(--as-hover-bg)'}`

export const desktopToolbarButton =
  'as-no-drag no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-md text-[12.5px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] aria-pressed:bg-black/[0.07] aria-expanded:bg-black/[0.07] dark:aria-pressed:bg-white/[0.10] dark:aria-expanded:bg-white/[0.10] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent'

export const underlineTab = (active: boolean) =>
  `as-no-drag no-drag flex h-full items-center gap-1 border-b-[1.5px] whitespace-nowrap text-[12px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent ${active
    ? 'border-ink-2 font-medium text-ink' : 'border-transparent text-ink-2 hover:text-ink'}`

export const gitFileStatusTone: Record<FileChange['status'], string> = {
  M: 'text-warn-muted',
  A: 'text-git-added',
  U: 'text-git-added',
  R: 'text-git-renamed',
  C: 'text-git-renamed',
  D: 'text-git-deleted'
}

export interface BadgeMeta {
  label: string
  /** pill background + text */
  cls: string
  /** small status dot */
  dot: string
}

/** Soft "macaron" status palette. */
export const TONE = {
  green: { cls: 'bg-ok-soft text-ok', dot: 'bg-green' },
  amber: { cls: 'bg-warn-soft text-warn', dot: 'bg-orange' },
  gray: { cls: 'bg-fill text-ink-2', dot: 'bg-muted-dot' },
  blue: { cls: 'bg-info-soft text-info', dot: 'bg-accent' },
  red: { cls: 'bg-danger-soft text-danger', dot: 'bg-red' }
} as const

export const ENGINE_TONE = {
  claude: { text: 'text-engine-claude', soft: 'bg-engine-claude-soft', color: 'var(--engine-claude)' },
  codex: { text: 'text-engine-codex', soft: 'bg-engine-codex-soft', color: 'var(--engine-codex)' },
  gemini: { text: 'text-engine-gemini', soft: 'bg-engine-gemini-soft', color: 'var(--engine-gemini)' },
  kiro: { text: 'text-engine-kiro', soft: 'bg-engine-kiro-soft', color: 'var(--engine-kiro)' },
  reasonix: { text: 'text-engine-reasonix', soft: 'bg-engine-reasonix-soft', color: 'var(--engine-reasonix)' }
} as const satisfies Record<ProfileKind, { text: string; soft: string; color: string }>

const contextTone = { text: 'text-cap-context', soft: 'bg-cap-context-soft' }
export const EXT_CAPABILITY_TONE = {
  skills: { text: 'text-cap-skills', soft: 'bg-cap-skills-soft' },
  agents: { text: 'text-cap-agents', soft: 'bg-cap-agents-soft' },
  plugins: { text: 'text-cap-plugins', soft: 'bg-cap-plugins-soft' },
  mcp: { text: 'text-cap-mcp', soft: 'bg-cap-mcp-soft' },
  context: contextTone,
  rules: contextTone,
  hooks: contextTone
} as const

/** User-facing status of an account (profile). */
export function accountBadge(p: ProfileState): BadgeMeta {
  if (p.sessionMode === 'login') return { label: t('status.loggingIn'), ...TONE.blue }
  if (isProfileRateLimited(p)) return { label: t('status.rateLimited'), ...TONE.red }
  switch (p.status) {
    case 'uninstalled':
      return { label: t('status.uninstalled'), ...TONE.gray }
    case 'not_logged_in':
      return { label: t('status.notLoggedIn'), ...TONE.amber }
    case 'rate_limited':
    case 'idle':
      return { label: t('status.ready'), ...TONE.green }
    case 'running':
      return { label: t('status.running'), ...TONE.blue }
  }
}

export const KIND_META: Record<ProfileKind, { name: string; cli: string; vendor: string; letter: string; color: string }> = {
  claude: { name: 'Claude', cli: 'Claude Code', vendor: 'Anthropic', letter: 'C', color: '#d97757' },
  gemini: { name: 'Gemini', cli: 'Gemini (agy)', vendor: 'Google', letter: 'G', color: '#3186ff' },
  codex: { name: 'Codex', cli: 'Codex CLI', vendor: 'OpenAI', letter: 'X', color: '#10a37f' },
  kiro: { name: 'Kiro', cli: 'Kiro CLI', vendor: 'Kiro', letter: 'K', color: '#9333ea' },
  reasonix: { name: 'Reasonix', cli: 'reasonix', vendor: 'DeepSeek', letter: 'R', color: '#4f46e5' }
}

export { isReady, isSignedIn } from './profileReadiness'

/* ---- buttons ---------------------------------------------------------------- */

const base =
  'inline-flex shrink-0 items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-desktop)] motion-safe:active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-45'
const solid = 'bg-(--as-primary-btn-bg) text-(--as-primary-btn-fg) hover:opacity-90'
const secondary = 'border border-(--as-border-strong) bg-transparent text-ink hover:bg-(--as-hover-bg)'

export const btnPrimary = `${base} h-9 rounded-[8px] px-4 text-[14px] ${solid}`
export const btnDanger = `${base} h-9 rounded-[8px] bg-(--as-danger-btn-bg) px-4 text-[14px] text-white hover:opacity-90 focus-visible:outline-danger`
export const btnSecondary = `${base} h-9 rounded-[8px] px-4 text-[14px] ${secondary}`
export const btnRow = `${base} h-8 rounded-[8px] px-3.5 text-[13px] ${secondary}`
export const btnRowPrimary = `${base} h-8 rounded-[8px] px-3.5 text-[13px] ${solid}`
export const btnLink = `${base} text-[13px] text-accent hover:text-accent-hover`
export const btnGhost = `${base} h-8 rounded-[8px] px-2.5 text-[13px] text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink`

export const inputCls =
  'h-9 w-full min-w-0 rounded-[8px] border border-(--as-border-hairline) bg-surface-2 px-3 text-[14px] text-ink placeholder:text-ink-3 outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--ease-desktop)] select-text focus:border-(--as-border-strong) focus:bg-elevated focus-visible:ring-1 focus-visible:ring-accent'
