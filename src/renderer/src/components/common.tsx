import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLayer } from '../lib/escStack'
import { cycleDialogFocus, useDialogFocus } from '../lib/focusTrap'
import type { ProfileConfig, ProfileKind, ProfileState } from '@shared/types'
import { ENGINE_TONE, KIND_META, MODAL_MOTION_MS, MODAL_SIZE_CLASSES, accountBadge, type ModalSize, modalSurface, overlayLayer, type BadgeMeta } from '../lib/ui'
import { t } from '../state/i18n'
import { IconX } from './icons'
import { BrandIcon, DeepSeekIcon } from './brandIcons'

export function Pill({ meta, size = 'md' }: { meta: Pick<BadgeMeta, 'label' | 'cls' | 'dot'>; size?: 'sm' | 'md' }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full font-medium ${meta.cls} ${
        size === 'md' ? 'h-6 px-2.5 text-[12px]' : 'h-5 px-2 text-[12px]'
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
      {meta.label}
    </span>
  )
}

export function StatusBadge({ profile }: { profile: ProfileState }) {
  return <Pill meta={accountBadge(profile)} />
}

/** Official mark on a softly tinted engine tile. */
export function KindAvatar({ kind, size = 32 }: { kind: ProfileKind; size?: number }) {
  const iconSize = kind === 'kiro' && size <= 28
    ? (size <= 22 ? 14 : size <= 25 ? 16 : 18)
    : Math.round(size * (kind === 'codex' ? 0.78 : 0.66))
  return (
    <div
      className={`flex shrink-0 items-center justify-center ${ENGINE_TONE[kind].soft}`}
      style={{ width: size, height: size, borderRadius: size * 0.28 }}
      aria-label={KIND_META[kind].name}
    >
      <BrandIcon kind={kind} size={iconSize} />
    </div>
  )
}

const TILE = 'flex shrink-0 items-center justify-center bg-engine-reasonix-soft'

/** A concrete account's avatar: DeepSeek logo, or the CLI's mark (+ "API" badge for a custom endpoint). */
export function ProfileAvatar({ profile, size = 32 }: { profile: Pick<ProfileConfig, 'kind' | 'apiKey'>; size?: number }) {
  const provider = profile.apiKey?.provider
  if (provider === 'deepseek')
    return (
      <div className={TILE} style={{ width: size, height: size, borderRadius: size * 0.28 }} aria-label="DeepSeek">
        <DeepSeekIcon size={Math.round(size * 0.7)} />
      </div>
    )
  if (provider !== 'custom') return <KindAvatar kind={profile.kind} size={size} />
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <KindAvatar kind={profile.kind} size={size} />
      {size >= 18 && (
        <span
          className="absolute -right-1 -bottom-1 rounded-[4px] bg-ink px-[3px] font-semibold leading-none text-surface"
          style={{ fontSize: Math.max(7, Math.round(size * 0.26)), paddingTop: 2, paddingBottom: 2 }}
        >
          API
        </span>
      )}
    </div>
  )
}

/** macOS segmented control. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md'
}: {
  value: T
  options: { value: T; label: string; title?: string }[]
  onChange: (v: T) => void
  /** sm: compact, stretches to the container width (for popovers). */
  size?: 'sm' | 'md'
}) {
  const sm = size === 'sm'
  return (
    <div className={`${sm ? 'flex w-full' : 'inline-flex'} rounded-[9px] bg-black/[0.05] p-[2px]`}>
      {options.map((o) => (
        <button
          key={o.value}
          aria-pressed={value === o.value}
          title={o.title}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onChange(o.value)}
          className={`${sm ? 'h-6 flex-auto px-1.5 text-[12px]' : 'h-7 px-3.5 text-[13px]'} rounded-[7px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent ${
            value === o.value ? 'bg-surface text-ink shadow-[0_1px_3px_rgba(0,0,0,0.12),0_0_0_0.5px_var(--ring)]' : 'text-ink-2 hover:text-ink'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export const MODAL_OPEN_EVENT = 'as:modal-open'

export const SheetOverlayContext = createContext(false)

/** Body portals owned by a workspace sheet share its stacking tier and mount above its scrim. */
export function usePopoverLayer(kind: 'popover' | 'contextMenu' = 'popover') {
  return useContext(SheetOverlayContext) ? overlayLayer.modal : overlayLayer[kind]
}

export function ModalHeader({ title, id, leading, children, onClose }: {
  title: ReactNode
  id?: string
  leading?: ReactNode
  children?: ReactNode
  onClose?: () => void
}) {
  return (
    <header className="flex min-h-[48px] shrink-0 items-center gap-2.5 border-b border-(--as-border-hairline) px-5 py-2">
      {leading}
      <h2 id={id} className="min-w-0 flex-1 text-[15px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink">{title}</h2>
      {children}
      {onClose && <ModalCloseButton onClick={onClose} />}
    </header>
  )
}

export function ModalCloseButton({ onClick, label = t('common.close') }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className="no-drag grid size-8 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent">
      <IconX size={16} aria-hidden="true" />
    </button>
  )
}

export function ModalBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 ${className}`}>{children}</div>
}

export function ModalFooter({ children }: { children: ReactNode }) {
  return <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--as-border-hairline) px-5 py-3">{children}</footer>
}

/** Centered sheet over a scrim. The header and footer stay outside the scrolling body. */
export function Modal({
  children, onClose, size = 'sm', escClose = true, closeOnCmdW = true, backdropClose = true,
  native = false, showClose = true, headerLeading, label, role = 'dialog', ariaLabelledBy, ariaDescribedBy
}: {
  children: ReactNode
  onClose: () => void
  size?: ModalSize
  escClose?: boolean
  closeOnCmdW?: boolean
  backdropClose?: boolean
  native?: boolean
  showClose?: boolean
  headerLeading?: ReactNode
  label: string
  role?: 'dialog' | 'alertdialog'
  ariaLabelledBy?: string
  ariaDescribedBy?: string
}) {
  const [closing, setClosing] = useState(false)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const dismissTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(dismissTimer.current), [])
  const dismiss = () => {
    if (dismissTimer.current !== undefined) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose()
      return
    }
    setClosing(true)
    dismissTimer.current = window.setTimeout(() => {
      dismissTimer.current = undefined
      closeRef.current()
      setClosing(false)
    }, MODAL_MOTION_MS)
  }
  useLayer({ onEsc: escClose ? dismiss : null, onClose: closeOnCmdW ? dismiss : null })
  const dialog = useRef<HTMLDialogElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const modal = dialog.current
    if (!modal) return
    modal.showModal()
    return () => modal.close()
  }, [native])
  useDialogFocus(panel, !native)
  useLayoutEffect(() => {
    const opened = native ? dialog.current : panel.current
    if (opened) window.dispatchEvent(new CustomEvent(MODAL_OPEN_EVENT, { detail: opened }))
  }, [native])
  const accessibility = {
    role, 'aria-modal': true as const, 'aria-label': ariaLabelledBy ? undefined : label,
    'aria-labelledby': ariaLabelledBy, 'aria-describedby': ariaDescribedBy
  }
  const surface = `${closing ? 'sheet-out' : 'sheet-in'} flex flex-col overflow-hidden outline-none ${MODAL_SIZE_CLASSES[size]} ${modalSurface}`
  const content = <>
    <ModalHeader title={label} id={ariaLabelledBy} leading={headerLeading} onClose={showClose ? dismiss : undefined} />
    {children}
  </>
  if (native) {
    return createPortal(
      <dialog ref={dialog} {...accessibility} inert={closing}
        className={`no-drag native-modal fixed inset-0 ${overlayLayer.modalForeground} m-auto p-0 text-ink not-open:hidden backdrop:bg-(--scrim) ${surface}`}
        onCancel={(event) => { event.preventDefault(); if (escClose) dismiss() }}
        onMouseDown={(event) => {
          if (!backdropClose || event.target !== event.currentTarget) return
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dismiss()
        }}>
        {content}
      </dialog>, document.body
    )
  }
  return createPortal(
    <div className={`${closing ? 'scrim-out pointer-events-auto!' : 'scrim-in'} no-drag fixed inset-0 ${overlayLayer.modalForeground} flex items-center justify-center bg-(--scrim)`}
      onMouseDown={(event) => { if (backdropClose && event.target === event.currentTarget) dismiss() }}>
      <div ref={panel} {...accessibility} tabIndex={-1} inert={closing} onKeyDown={cycleDialogFocus} className={surface}>
        {content}
      </div>
    </div>, document.body
  )
}

/** AgentSwitch app mark: silver macOS squircle with dark medallion and 3-orbit ice-cyan atom. */
export function BrandMark({ size = 32 }: { size?: number }) {
  const angles = [-12, 108, 228]
  return (
    <div
      className="flex shrink-0 items-center justify-center bg-gradient-to-b from-[#F5F6F8] via-[#E5E7EB] to-[#C2C4C9] shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.9),inset_0_-1px_1px_rgba(0,0,0,0.08),0_1px_3px_rgba(0,0,0,0.22)]"
      style={{ width: size, height: size, borderRadius: size * 0.24 }}
      aria-label="AgentSwitch"
    >
      <svg width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden>
        <circle cx="50" cy="50" r="36.5" fill="#272A36" />
        {/* Under-pass: outer petal loops */}
        {angles.map((a) => (
          <path
            key={`u${a}`}
            d="M 55.2 72.4 A 13 25 0 0 1 38.6 39.2"
            transform={`rotate(${a} 50 50)`}
            stroke="#D4F6FF"
            strokeWidth="3.5"
            strokeLinecap="round"
          />
        ))}
        {/* Over-pass: main orbital arms with dark halo for crisp weave */}
        {angles.map((a) => (
          <g key={`o${a}`} transform={`rotate(${a} 50 50)`}>
            <path d="M 50 25 A 13 25 0 0 1 58.6 68.5" stroke="#272A36" strokeWidth="7.4" strokeLinecap="round" />
            <path d="M 50 25 A 13 25 0 0 1 58.6 68.5" stroke="#D4F6FF" strokeWidth="3.5" strokeLinecap="round" />
          </g>
        ))}
        {/* Three orbital nodes */}
        {angles.map((a) => (
          <circle
            key={`n${a}`}
            cx="50"
            cy="25"
            r="4.1"
            transform={`rotate(${a} 50 50)`}
            fill="#272A36"
            stroke="#D4F6FF"
            strokeWidth="3.3"
          />
        ))}
        {/* Center core */}
        <circle cx="50" cy="50" r="3.6" fill="#D4F6FF" />
      </svg>
    </div>
  )
}

/** Compact on/off switch (capability toggles in the store, drawer and composer panels). */
/**
 * Desktop toggle shared by the capability store and the composer panels. `sm` is the macOS
 * mini switch (28×16, 12px knob) for dense lists; `md` (34×20, 16px knob) for detail forms.
 * The click never bubbles, so a switch inside a clickable card only toggles.
 */
export function Switch({ on, onChange, label, size = 'md', disabled = false, tone = 'default' }: {
  on: boolean
  onChange: (value: boolean) => void
  label: string
  size?: 'sm' | 'md'
  disabled?: boolean
  tone?: 'default' | 'warn'
}) {
  const sm = size === 'sm'
  const trackCls = on
    ? tone === 'warn'
      ? 'bg-amber-500/85 dark:bg-amber-500/75'
      : 'bg-(--as-switch-on)'
    : 'bg-(--as-switch-off)'
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={on}
      title={label}
      disabled={disabled}
      data-switch={size}
      data-switch-tone={tone}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        onChange(!on)
      }}
      onKeyDown={(event) => event.stopPropagation()}
      className={`relative shrink-0 rounded-full transition-colors duration-[var(--motion-fast)] ease-[var(--ease-desktop)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50 motion-reduce:transition-none ${
        sm ? 'h-4 w-7' : 'h-5 w-[34px]'
      } ${trackCls}`}
    >
      <span
        aria-hidden
        className={`absolute top-1/2 left-[2px] -translate-y-1/2 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.22)] transition-transform duration-[var(--motion-fast)] ease-[var(--ease-desktop)] motion-reduce:transition-none ${
          sm ? 'size-3' : 'size-4'
        } ${on ? (sm ? 'translate-x-3' : 'translate-x-[14px]') : 'translate-x-0'}`}
      />
    </button>
  )
}
