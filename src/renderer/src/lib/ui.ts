import { isProfileRateLimited } from '@shared/rateLimit'
import type { FileChange, ProfileKind, ProfileState } from '@shared/types'
import { t } from '../state/i18n'

export const popover = 'rounded-xl border border-editor-hairline bg-elevated p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.14)]'

export const desktopToolbarButton =
  'no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-md text-[12.5px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] aria-pressed:bg-black/[0.07] aria-expanded:bg-black/[0.07] dark:aria-pressed:bg-white/[0.10] dark:aria-expanded:bg-white/[0.10] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent'

export const underlineTab = (active: boolean) =>
  `no-drag flex h-full items-center gap-1 border-b-[1.5px] whitespace-nowrap text-[12px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent ${active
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

/** Ready to be used right now (installed, signed in, and not rate-limited). */
export const isReady = (p: ProfileState | undefined): boolean => isSignedIn(p) && !isProfileRateLimited(p)

/** Installed and signed in, including temporarily rate-limited accounts. */
export const isSignedIn = (p: ProfileState | undefined): boolean => !!p && (p.status === 'idle' || p.status === 'running' || p.status === 'rate_limited')

/* ---- buttons ---------------------------------------------------------------- */

const base =
  'inline-flex items-center justify-center gap-1.5 font-medium select-none transition-[background-color,color,transform,opacity,box-shadow] duration-150 active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

/** Apple system-blue primary, subtle inner highlight. */
export const btnPrimary = `${base} h-9 rounded-[10px] bg-accent-solid px-4 text-[14px] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_2px_rgba(0,122,255,0.3)] hover:bg-accent-solid-hover`

/** Destructive primary action button. */
export const btnDanger = `${base} h-9 rounded-[10px] bg-red px-4 text-[14px] text-white hover:bg-red/90 focus-visible:outline-red`

/** Neutral filled button (secondary). */
export const btnSecondary = `${base} h-9 rounded-[10px] bg-fill px-4 text-[14px] text-ink hover:bg-fill-hover`

/** Compact neutral button for list rows. */
export const btnRow = `${base} h-8 rounded-lg bg-fill px-3.5 text-[13px] text-ink hover:bg-fill-hover`

/** Compact primary for list rows. */
export const btnRowPrimary = `${base} h-8 rounded-lg bg-accent-solid px-3.5 text-[13px] text-white hover:bg-accent-solid-hover`

/** Text-only link-style button. */
export const btnLink = `${base} text-[13px] text-accent hover:text-accent-hover active:scale-100`

/** Quiet icon/ghost button. */
export const btnGhost = `${base} h-8 rounded-lg px-2.5 text-[13px] text-ink-2 hover:bg-black/[0.05] hover:text-ink`

export const inputCls =
  'h-9 w-full rounded-[10px] bg-fill px-3 text-[14px] text-ink placeholder:text-ink-3 outline-none ring-1 ring-transparent transition-shadow select-text focus:bg-surface focus:ring-2 focus:ring-accent/40'
