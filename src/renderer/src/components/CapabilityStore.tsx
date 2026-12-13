import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  CAPABILITY_CLI_ORDER, categoryOf, DEFAULT_MCP_PROFILE, inCategory, isBareUrlText, MCP_PROFILES, parseMcpServersJson,
  type CapabilityCatalog, type CapabilityDetail, type CapabilityItem, type CapabilityKind, type CapabilityPackSummary,
  type CapabilityTransport, type McpConfig, type McpProfile, type StoreCatalog, type StoreCategory, type StoreEntry
} from '@shared/capabilities'
import type { MsgKey } from '@shared/i18n'
import type { ProfileKind } from '@shared/types'
import { useEscape } from '../lib/escStack'
import {
  clampStoreSidebarWidth,
  maxStoreSidebarWidth,
  readStoredPaneWidth,
  STORE_SIDEBAR_DEFAULT,
  STORE_SIDEBAR_MIN,
  STORE_SIDEBAR_STORAGE_KEY,
  writeStoredPaneWidth
} from '../lib/storeLayout'
import { handleTitleBarDoubleClick } from '../lib/titleBarZoom'
import { matchesExtensionSearch } from '../lib/slashTrigger'
import { EXT_CAPABILITY_TONE } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { useSettings } from '../state/settings'
import {
  capabilityToken, consumeStoreNavRequest, insertIntoComposer, invalidateCapabilities, setCapabilityEnabled, setCapabilityPinned,
  setCapabilitySharedClis, setMcpProfile, setRuleSync, useCapabilities, useStoreNavRequest
} from '../state/capabilities'
import type { StoreNavigateEvent } from '@shared/agentIndex'
import { setShowOriginalDesc, useShowOriginalDesc, useTranslateProgress } from '../state/extensions'
import { t, useI18n } from '../state/i18n'
import { AgentIndexDiscoverView } from './AgentIndexDiscoverView'
import { EditorResizeHandle } from './EditorResizeHandle'
import { CapabilityAuthPanel, CLI_SEMANTIC, SolidPortalTooltip, type CapabilityAuthSuccessInfo } from './CapabilityAuthDrawer'
import { Modal, ModalBody, ModalFooter, Segmented, Switch } from './common'
import { Markdown } from './Markdown'
import { SheetCloseButton } from './WorkspaceSheetModal'
import {
  IconChevronDown, IconCopy, IconExternal, IconFolder, IconPlay, IconPlus, IconRefresh, IconSearch, IconStar, IconX, Spinner
} from './icons'

/**
 * Capability Store: the global capability library as a card grid with a detail drawer and
 * unified GUI authorization / cross-CLI sharing drawer.
 *
 * Surface hierarchy (agentswitch-desktop-ui):
 *   Tier 0: Left navigation sidebar (`--as-canvas-subtle`: #F7F7F8 / #18181B)
 *   Tier 1: Main card canvas (`bg-surface`: #FFFFFF / #1E1E22)
 *   Tier 2: Solid cards, Portal Tooltips, dropdowns & slide-over drawers (`bg-elevated`, 0 backdrop-blur)
 */

type View = 'installed' | 'discover'
export type StoreStatusFilter = 'all' | 'enabled' | 'needs-auth' | 'pinned'
export type SourceFilter = null | 'project' | 'local' | 'managed' | `pack:${string}`
export type ModelFilter = 'all' | ProfileKind

const KIND_TONE: Record<CapabilityKind, { text: string; soft: string }> = {
  skill: EXT_CAPABILITY_TONE.skills,
  mcp: EXT_CAPABILITY_TONE.mcp,
  agent: EXT_CAPABILITY_TONE.agents,
  rule: EXT_CAPABILITY_TONE.context,
  hook: EXT_CAPABILITY_TONE.context
}
const KIND_LABEL: Record<CapabilityKind, MsgKey> = {
  skill: 'ext.badge.skill', mcp: 'ext.badge.mcp', agent: 'ext.badge.agent', rule: 'ext.badge.rule', hook: 'ext.badge.hook'
}
const CATEGORY_LABEL: Record<StoreCategory, MsgKey> = {
  all: 'cap.cat.all', skills: 'cap.cat.skills', mcp: 'cap.cat.mcp', agents: 'cap.cat.agents', context: 'cap.cat.context'
}

const ghostBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] whitespace-nowrap text-ink-2 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-50'
const primaryBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-(--as-primary-btn-bg) px-2.5 text-[12px] font-medium whitespace-nowrap text-(--as-primary-btn-fg) transition-opacity duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:opacity-90 disabled:opacity-50'
const secondaryHeaderBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-hairline bg-surface px-2.5 text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-50'
const amberAuthBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/12 px-2.5 text-[12px] font-medium whitespace-nowrap text-amber-800 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-amber-500/20 disabled:opacity-50 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25'
const fieldCls = 'h-8 w-full min-w-0 rounded-md border border-hairline bg-surface px-2.5 text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus:border-accent'

export const isProjectItem = (item: CapabilityItem): boolean => item.origin === 'project' || item.sources.some((s) => s.scope === 'project')
const isManaged = (item: CapabilityItem): boolean => item.origin === 'agentswitch-managed' || item.origin === 'store' || !!item.overridden
const isLocal = (item: CapabilityItem): boolean => item.origin === 'local-discovered'

export function capabilityDescription(item: Pick<CapabilityItem, 'description' | 'translatedDescription'>, original: boolean): string {
  const raw = original ? item.description : item.translatedDescription ?? item.description
  return isBareUrlText(raw) ? '' : raw
}

/** Whether a capability supports a given CLI model. */
export function supportsCliModel(item: CapabilityItem, model: ModelFilter): boolean {
  if (model === 'all') return true
  const entry = item.auth?.cliMatrix.find((e) => e.kind === model)
  if (entry) return entry.support !== 'unsupported'
  return true
}

/** Dynamic packs linked to the currently selected category & source filter (exported for tests). */
export function computeLinkedPacks(
  items: readonly CapabilityItem[],
  opts: { category: StoreCategory; source: SourceFilter }
): CapabilityPackSummary[] {
  const baseSource = opts.source && !opts.source.startsWith('pack:') ? opts.source : null
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!inCategory(item, opts.category)) continue
    if (baseSource === 'project' && !isProjectItem(item)) continue
    if (baseSource === 'local' && !isLocal(item)) continue
    if (baseSource === 'managed' && !isManaged(item)) continue
    if (item.pack) counts.set(item.pack, (counts.get(item.pack) ?? 0) + 1)
  }
  return [...counts]
    .filter(([, count]) => count > 0)
    .map(([label, count]) => ({ id: `pack:${label.toLowerCase()}`, label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

/** Store list filtering (exported for tests). */
export function filterCapabilities(items: CapabilityItem[], opts: {
  category: StoreCategory
  status: StoreStatusFilter
  source: SourceFilter
  model?: ModelFilter
  query: string
  keepIds?: ReadonlySet<string>
}): CapabilityItem[] {
  const q = opts.query.trim()
  const model = opts.model ?? 'all'
  return items.filter((item) => {
    if (!inCategory(item, opts.category)) return false
    if (opts.status === 'enabled' && !item.enabled) return false
    if (opts.status === 'pinned' && !item.pinned) return false
    if (opts.status === 'needs-auth' && !item.auth?.needsAttention && !opts.keepIds?.has(item.id)) return false
    if (!supportsCliModel(item, model)) return false
    if (opts.source === 'project' && !isProjectItem(item)) return false
    if (opts.source === 'local' && !isLocal(item)) return false
    if (opts.source === 'managed' && !isManaged(item)) return false
    if (opts.source?.startsWith('pack:') && item.pack !== opts.source.slice(5)) return false
    return !q || matchesExtensionSearch(q, item.name, item.displayName, item.description, item.translatedDescription, item.pack, item.category, ...(item.tags ?? []))
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
}

function KindBadge({ kind }: { kind: CapabilityKind }) {
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] leading-none font-medium ${KIND_TONE[kind].soft} ${KIND_TONE[kind].text}`}>
      {t(KIND_LABEL[kind])}
    </span>
  )
}

function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' }) {
  const cls =
    tone === 'accent'
      ? 'bg-accent/10 text-accent'
      : tone === 'ok'
        ? 'border border-emerald-600/20 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/14 dark:text-emerald-300'
        : tone === 'warn'
          ? 'bg-amber-500/12 text-amber-800 dark:text-amber-300'
          : tone === 'danger'
            ? 'bg-red-500/12 text-red-700 dark:text-red-400'
            : 'bg-fill text-ink-2'
  return (
    <span className={`inline-flex max-w-[180px] shrink-0 items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap ${cls}`}>
      {children}
    </span>
  )
}

function StarButton({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-label={t(pinned ? 'ext.unpin' : 'ext.pin')}
      aria-pressed={pinned}
      title={t(pinned ? 'ext.unpin' : 'ext.pin')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
      className={`grid size-6 shrink-0 place-items-center rounded-md transition-colors duration-[160ms] hover:bg-(--as-hover-bg) ${pinned ? 'text-warn' : 'text-ink-3 hover:text-ink'}`}
    >
      <IconStar size={14} filled={pinned} />
    </button>
  )
}

/** Compact model filter dropdown (Portal solid menu, Esc + click-outside close). */
function ModelFilterDropdown({
  value,
  onChange
}: {
  value: ModelFilter
  onChange: (next: ModelFilter) => void
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEscape(() => setOpen(false), open)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [open])

  const toggle = () => {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect()
      setPos({ top: rect.bottom + 4, left: rect.left })
    }
    setOpen((v) => !v)
  }

  const label = value === 'all' ? t('cap.filter.allModels') : CLI_SEMANTIC[value].label

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-model-filter
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggle}
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[12px] whitespace-nowrap transition-colors duration-[160ms] ${
          value !== 'all'
            ? 'border-(--as-border-strong) bg-(--as-active-bg) font-medium text-ink'
            : 'border-hairline bg-surface text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
        }`}
      >
        {value !== 'all' && (
          <span aria-hidden className="size-[5px] shrink-0 rounded-full" style={{ backgroundColor: CLI_SEMANTIC[value].color }} />
        )}
        <span>{label}</span>
        <IconChevronDown size={11} className="text-ink-3" />
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          style={{ top: pos.top, left: pos.left, minWidth: 152 }}
          className="fixed z-50 rounded-lg border border-(--as-border-strong) bg-elevated p-1 shadow-[0_8px_24px_rgba(0,0,0,0.14)]"
        >
          <button
            type="button"
            role="option"
            aria-selected={value === 'all'}
            onClick={() => { onChange('all'); setOpen(false) }}
            className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] whitespace-nowrap transition-colors ${
              value === 'all' ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
            }`}
          >
            <span>{t('cap.filter.allModels')}</span>
          </button>
          {CAPABILITY_CLI_ORDER.map((cli) => (
            <button
              key={cli}
              type="button"
              role="option"
              aria-selected={value === cli}
              onClick={() => { onChange(cli); setOpen(false) }}
              className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] whitespace-nowrap transition-colors ${
                value === cli ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
              }`}
            >
              <span aria-hidden className="size-[5px] shrink-0 rounded-full" style={{ backgroundColor: CLI_SEMANTIC[cli].color }} />
              <span>{CLI_SEMANTIC[cli].label}</span>
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  )
}

function authBadgeOf(auth: CapabilityItem['auth']): { tone: 'ok' | 'warn' | 'danger'; label: string } | null {
  if (!auth?.required) return null
  if (auth.credentialStatus === 'authorized') return { tone: 'ok', label: t('cap.auth.badge.authorized') }
  if (auth.credentialStatus === 'expired') return { tone: 'danger', label: t('cap.auth.badge.expired') }
  switch (auth.method) {
    case 'oauth': return { tone: 'warn', label: t('cap.auth.badge.oauth') }
    case 'api-key': return { tone: 'warn', label: t('cap.auth.badge.apiKey') }
    case 'script-trust': return { tone: 'warn', label: t('cap.auth.badge.scriptTrust') }
    case 'system-permission': return { tone: 'warn', label: t('cap.auth.badge.systemPermission') }
    default: return { tone: 'warn', label: t('cap.auth.badgePending') }
  }
}

/** Card Section 3: Explicit 2-row all-5-CLI compatibility & shared-auth matrix (no dot-only or +N collapse). */
function CliMatrixStrip({
  item,
  projectDir,
  onOpenAuth,
  onToast
}: {
  item: CapabilityItem
  projectDir: string | null
  onOpenAuth: () => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
}) {
  const auth = item.auth
  if (!auth) return null
  const byKind = new Map(auth.cliMatrix.map((entry) => [entry.kind, entry]))
  const total = CAPABILITY_CLI_ORDER.length
  const unsupportedCount = auth.cliMatrix.filter((e) => e.support === 'unsupported').length

  const resumeCli = async (kind: ProfileKind) => {
    const currentShared = auth.cliMatrix.filter((e) => e.shareState === 'shared').map((e) => e.kind)
    const next = [...new Set([...currentShared, kind])]
    try {
      await setCapabilitySharedClis(item.id, next, projectDir)
      onToast(t('cap.auth.toastShareOn', { cli: CLI_SEMANTIC[kind].label }), 'success')
    } catch {
      onToast(t('cap.saveFailed'), 'error')
    }
  }

  const statusLine = !auth.required
    ? unsupportedCount === 0
      ? t('cap.matrix.freeAll')
      : t('cap.matrix.freePartial', { n: auth.supportedCount, total })
    : auth.credentialStatus === 'expired'
      ? t('cap.matrix.expiredShare')
      : auth.credentialStatus === 'authorized'
        ? t('cap.matrix.authorizedShare', { m: auth.sharedCount, n: auth.supportedCount })
        : t('cap.matrix.pendingShare', { n: auth.supportedCount })

  return (
    <div data-cli-matrix className="space-y-1.5">
      <div data-cli-matrix-status className="text-[11px] leading-[1.35] text-ink-3 tabular-nums">
        {statusLine}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {CAPABILITY_CLI_ORDER.map((cli) => {
          const entry = byKind.get(cli)
          const meta = CLI_SEMANTIC[cli]

          // Unsupported CLI pill — muted gray with Portal Tooltip explaining why
          if (!entry || entry.support === 'unsupported') {
            const pill = (
              <span
                data-cli-pill={cli}
                data-cli-state="unsupported"
                className="inline-flex cursor-help items-center gap-1 rounded border border-hairline/80 bg-fill/75 px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-ink-3/85"
              >
                <span aria-hidden className="text-[10px]">✕</span>
                <span>{meta.label}</span>
              </span>
            )
            return (
              <SolidPortalTooltip
                key={cli}
                trigger={pill}
                content={
                  <div className="space-y-0.5 text-[11px]">
                    <div className="font-semibold text-ink">{meta.label}</div>
                    <div className="text-ink-2">{entry?.unsupportedReason ?? t('cap.matrix.unsupportedTitle')}</div>
                  </div>
                }
              />
            )
          }

          // Free capability — neutral solid pill with 5px brand dot
          if (!auth.required) {
            return (
              <span
                key={cli}
                data-cli-pill={cli}
                data-cli-state="free"
                className="inline-flex items-center gap-1 rounded border border-hairline bg-fill px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-ink-2"
              >
                <span aria-hidden className="size-[5px] shrink-0 rounded-full" style={{ backgroundColor: meta.color }} />
                <span>{meta.label}</span>
              </span>
            )
          }

          // Expired — clickable warning pill to re-authorize once
          if (auth.credentialStatus === 'expired') {
            return (
              <button
                key={cli}
                type="button"
                data-cli-pill={cli}
                data-cli-state="expired"
                onClick={(e) => { e.stopPropagation(); onOpenAuth() }}
                className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-amber-800 transition-colors hover:bg-amber-500/18 dark:border-amber-400/30 dark:bg-amber-500/14 dark:text-amber-300 dark:hover:bg-amber-500/22"
              >
                <span aria-hidden>↻</span>
                <span>{meta.label}</span>
              </button>
            )
          }

          // Missing — clickable supported pill opens one-time auth drawer
          if (auth.credentialStatus === 'missing') {
            return (
              <button
                key={cli}
                type="button"
                data-cli-pill={cli}
                data-cli-state="pending"
                onClick={(e) => { e.stopPropagation(); onOpenAuth() }}
                className="inline-flex items-center gap-1 rounded border border-hairline bg-fill px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-ink-2 transition-colors hover:border-(--as-border-strong) hover:bg-(--as-hover-bg) hover:text-ink"
              >
                <span aria-hidden className="size-[5px] shrink-0 rounded-full" style={{ backgroundColor: meta.color }} />
                <span>{meta.label}</span>
              </button>
            )
          }

          // Authorized — shared (soft emerald, clicks directly to auth/sharing tab) vs paused (click to resume immediately)
          if (entry.shareState === 'shared') {
            return (
              <button
                key={cli}
                type="button"
                data-cli-pill={cli}
                data-cli-state="shared"
                onClick={(e) => { e.stopPropagation(); onOpenAuth() }}
                className="inline-flex items-center gap-1 rounded border border-emerald-600/25 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-emerald-700 transition-colors hover:bg-emerald-500/18 dark:border-emerald-400/25 dark:bg-emerald-500/14 dark:text-emerald-300 dark:hover:bg-emerald-500/22"
              >
                <span aria-hidden>✓</span>
                <span>{meta.label}</span>
              </button>
            )
          }

          return (
            <button
              key={cli}
              type="button"
              data-cli-pill={cli}
              data-cli-state="paused"
              title={t('cap.matrix.clickToResumeShare', { cli: meta.label })}
              onClick={(e) => {
                e.stopPropagation()
                void resumeCli(entry.kind)
              }}
              className="inline-flex items-center gap-1 rounded border border-hairline bg-fill px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap text-ink-3 transition-colors hover:border-(--as-border-strong) hover:bg-(--as-hover-bg) hover:text-ink"
            >
              <span aria-hidden className="text-[10px]">⏸</span>
              <span>{t('cap.matrix.pausedPill', { cli: meta.label })}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export interface StoreAuthToastState {
  seq: number
  capabilityId: string
  displayName: string
  sharedCount: number
  fromNeedsAuth: boolean
}

/** Solid Tier-2 in-store Toast for post-authorization feedback (zero backdrop-blur, 4s auto-dismiss paused on hover). */
export function StoreAuthToast({
  toast,
  onViewEnabled,
  onDismiss
}: {
  toast: StoreAuthToastState
  onViewEnabled: (capabilityId: string) => void
  onDismiss: () => void
}) {
  const [paused, setPaused] = useState(false)

  useEffect(() => {
    if (paused) return
    const timer = window.setTimeout(onDismiss, 4000)
    return () => window.clearTimeout(timer)
  }, [toast.seq, paused, onDismiss])

  const message = toast.fromNeedsAuth
    ? t('cap.auth.toastMovedOut', { name: toast.displayName, n: toast.sharedCount })
    : t('cap.auth.toastDone', { name: toast.displayName, n: toast.sharedCount })

  return (
    <div
      role="status"
      aria-live="polite"
      data-store-auth-toast
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className="absolute top-3 left-1/2 z-30 flex max-w-[min(560px,calc(100%-32px))] -translate-x-1/2 items-center gap-2.5 rounded-lg border border-(--as-border-strong) bg-elevated px-3.5 py-2.5 text-[12.5px] text-ink shadow-[0_8px_24px_rgba(0,0,0,0.14)]"
    >
      <span
        aria-hidden
        className="grid size-5 shrink-0 place-items-center rounded-full border border-emerald-600/25 bg-emerald-500/12 text-[11px] font-semibold text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/16 dark:text-emerald-300"
      >
        ✓
      </span>
      <span className="min-w-0 flex-1 leading-[1.4] tabular-nums">{message}</span>
      {toast.fromNeedsAuth && (
        <button
          type="button"
          data-toast-view-enabled
          onClick={() => onViewEnabled(toast.capabilityId)}
          className="inline-flex h-6 shrink-0 items-center rounded-md border border-hairline bg-surface px-2 text-[11.5px] font-medium whitespace-nowrap text-ink transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-(--as-hover-bg)"
        >
          {t('cap.auth.viewEnabled')}
        </button>
      )}
      <button
        type="button"
        aria-label={t('common.close')}
        onClick={onDismiss}
        className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink"
      >
        <IconX size={13} />
      </button>
    </div>
  )
}

/** Friendly completion empty state when all items in the Needs-Auth filter have been authorized. */
export function NeedsAuthAllDoneEmpty({ onViewEnabled }: { onViewEnabled: () => void }) {
  return (
    <div data-needs-auth-complete className="flex flex-col items-center gap-3 py-16 text-center">
      <span
        aria-hidden
        className="grid size-10 place-items-center rounded-full border border-emerald-600/25 bg-emerald-500/10 text-[16px] font-semibold text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/14 dark:text-emerald-300"
      >
        ✓
      </span>
      <p className="text-[13px] font-medium text-ink">{t('cap.needsAuth.allDone')}</p>
      <button
        type="button"
        data-needs-auth-view-enabled
        onClick={onViewEnabled}
        className="inline-flex h-7 items-center rounded-md border border-hairline bg-elevated px-3 text-[12px] font-medium text-ink transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:bg-(--as-hover-bg)"
      >
        {t('cap.needsAuth.viewEnabled')}
      </button>
    </div>
  )
}

export function CapabilityCard({ item, projectDir, original, developer, selected, exiting = false, highlighted = false, onOpen, onOpenAuth, onUsed, onUseToken, onToast }: {
  item: CapabilityItem
  projectDir: string | null
  original: boolean
  developer: boolean
  selected: boolean
  exiting?: boolean
  highlighted?: boolean
  onOpen: () => void
  onOpenAuth: () => void
  onUsed?: () => void
  onUseToken?: (token: string) => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
}) {
  const description = capabilityDescription(item, original)
  const [testing, setTesting] = useState(false)
  const auth = item.auth
  const authBadge = authBadgeOf(auth)
  const pendingEnabled = Boolean(item.enabled && auth?.needsAttention)

  const norm = (value?: string): string => (value ?? '').trim().toLowerCase()
  const showPack = Boolean(item.pack && norm(item.pack) !== norm(item.displayName) && norm(item.pack) !== norm(item.name))
  const originLabel = !showPack && !isProjectItem(item)
    ? isManaged(item)
      ? t(item.overridden ? 'cap.src.override' : item.origin === 'store' ? 'cap.src.store' : 'cap.src.managed')
      : isLocal(item)
        ? t('cap.nav.local')
        : null
    : null

  const runTest = async () => {
    setTesting(true)
    try {
      const result = await window.agentswitch.cap.testMcp(item.id, projectDir)
      onToast(`${t(result.ok ? 'cap.test.ok' : 'cap.test.fail')} · ${result.detail}`, result.ok ? 'success' : 'error')
    } catch {
      onToast(t('cap.test.fail'), 'error')
    } finally {
      setTesting(false)
    }
  }
  const copy = () => void window.agentswitch.sys.copy(capabilityToken(item)).then(() => onToast(t('cap.copied')), () => onToast(t('ext.detail.copyFailed'), 'error'))

  const handleToggle = (value: boolean) => {
    if (value && auth?.needsAttention) {
      onOpenAuth()
      return
    }
    void setCapabilityEnabled(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))
  }

  const switchControl = (
    <Switch
      size="sm"
      on={item.enabled}
      tone={pendingEnabled ? 'warn' : 'default'}
      label={t(item.enabled ? 'cap.disable' : 'cap.enable')}
      onChange={handleToggle}
    />
  )

  const cardBorderCls = exiting
    ? 'border-emerald-500/60 dark:border-emerald-400/60 opacity-45 scale-[0.985] pointer-events-none'
    : highlighted
      ? 'border-emerald-500/75 shadow-[0_0_0_2px_rgba(16,185,129,0.22)] dark:border-emerald-400/75 dark:shadow-[0_0_0_2px_rgba(52,211,153,0.24)]'
      : selected
        ? 'border-accent shadow-[0_0_0_1px_var(--accent)]'
        : 'border-hairline hover:border-(--as-border-strong)'

  return (
    <div
      role="button"
      tabIndex={0}
      data-capability-card={item.id}
      data-auth-exiting={exiting ? 'true' : undefined}
      data-auth-highlighted={highlighted ? 'true' : undefined}
      aria-pressed={selected}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      className={`group flex min-w-0 cursor-default flex-col gap-2.5 rounded-xl border bg-elevated p-4 text-left outline-none transition-[border-color,box-shadow,opacity,transform] duration-[180ms] ease-[cubic-bezier(0.2,0,0,1)] focus-visible:border-accent ${cardBorderCls}`}
    >
      {/* Part 1: Title row + single explicit auth badge + auth-aware switch */}
      <div className="flex min-w-0 items-center gap-2">
        <KindBadge kind={item.kind} />
        <span className={`min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink ${item.kind === 'rule' ? 'font-mono text-[12.5px]' : ''}`} title={item.displayName}>
          {item.kind === 'rule' ? item.name : item.displayName}
        </span>
        {authBadge && (
          <Tag tone={authBadge.tone}>{authBadge.label}</Tag>
        )}
        {pendingEnabled ? (
          <SolidPortalTooltip
            trigger={switchControl}
            content={<span>{t('cap.auth.switchPendingHint')}</span>}
          />
        ) : switchControl}
      </div>

      {/* Part 2: Clean 2-line brief (zero bare URLs) */}
      <p className="line-clamp-2 min-h-[2.9em] text-[12.5px] leading-[1.45] break-words text-ink-2">
        {item.kind === 'hook'
          ? item.hook?.summary
          : item.kind === 'mcp' && !description
            ? t('cap.mcpNoDesc')
            : description || t('ext.detail.noDescription')}
      </p>

      {/* Part 3: Explicit 2-row all-5-CLI compatibility & shared-auth matrix */}
      <CliMatrixStrip item={item} projectDir={projectDir} onOpenAuth={onOpenAuth} onToast={onToast} />

      {/* Part 4: Footer — pin + deduplicated origin/pack left, restrained actions right */}
      <div className="flex min-w-0 items-center gap-1.5 border-t border-hairline/70 pt-2">
        <StarButton pinned={item.pinned} onToggle={() => void setCapabilityPinned(item.id, !item.pinned).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {item.kind === 'mcp' && item.mcp && (
            <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-[10.5px] leading-none text-ink-3">{item.mcp.transport}</span>
          )}
          {isProjectItem(item) && (
            <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-[10.5px] leading-none text-accent">{t('cap.src.project')}</span>
          )}
          {showPack && (
            <span data-footer-pack className="truncate rounded bg-fill px-1.5 py-0.5 text-[10.5px] leading-none text-ink-3">{item.pack}</span>
          )}
          {originLabel && (
            <span data-footer-origin className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-[10.5px] leading-none text-ink-3">
              {originLabel}
            </span>
          )}
        </div>

        {/* Auth-driven restrained actions (strict stopPropagation + 1-step tab routing) */}
        {auth?.credentialStatus === 'missing' ? (
          <>
            <button type="button" data-card-action="authorize" className={amberAuthBtn} onClick={(e) => { e.stopPropagation(); onOpenAuth() }}>
              {t('cap.auth.ctaAuthorize')}
            </button>
            <button type="button" data-card-action="configure" className={ghostBtn} onClick={(e) => { e.stopPropagation(); onOpen() }}>
              {t('cap.configure')}
            </button>
          </>
        ) : auth?.credentialStatus === 'expired' ? (
          <>
            <button type="button" data-card-action="reauthorize" className={amberAuthBtn} onClick={(e) => { e.stopPropagation(); onOpenAuth() }}>
              {t('cap.auth.ctaReauthorize')}
            </button>
            <button type="button" data-card-action="configure" className={ghostBtn} onClick={(e) => { e.stopPropagation(); onOpen() }}>
              {t('cap.configure')}
            </button>
          </>
        ) : auth?.credentialStatus === 'authorized' ? (
          <>
            <button type="button" data-card-action="manage-share" className={ghostBtn} onClick={(e) => { e.stopPropagation(); onOpenAuth() }}>
              {t('cap.auth.ctaManageShareShort')}
            </button>
            {item.kind === 'mcp' && (
              <button type="button" data-card-action="test" className={ghostBtn} disabled={testing} onClick={(e) => { e.stopPropagation(); void runTest() }}>
                {testing && <Spinner size={11} />}{t('cap.test')}
              </button>
            )}
            <button type="button" data-card-action="configure" className={ghostBtn} onClick={(e) => { e.stopPropagation(); onOpen() }}>
              {t('cap.configure')}
            </button>
          </>
        ) : (
          <>
            {(item.kind === 'skill' || item.kind === 'agent') && (
              <>
                <button type="button" data-card-action="copy" className={ghostBtn} onClick={(event) => { event.stopPropagation(); copy() }}>
                  <IconCopy size={13} />{t('cap.copyCommand')}
                </button>
                <button type="button" data-card-action="use" className={ghostBtn} disabled={!item.enabled} title={item.enabled ? undefined : t('cap.enableFirst')}
                  onClick={(event) => { event.stopPropagation(); const tok = capabilityToken(item); if (onUseToken) onUseToken(tok); else insertIntoComposer(tok); onToast(t('cap.inserted')); onUsed?.() }}>
                  <IconPlay size={12} />{t('cap.useNow')}
                </button>
              </>
            )}
            {item.kind === 'mcp' && (
              <>
                <button type="button" data-card-action="test" className={ghostBtn} disabled={testing} onClick={(event) => { event.stopPropagation(); void runTest() }}>
                  {testing && <Spinner size={11} />}{t('cap.test')}
                </button>
                <button type="button" data-card-action="configure" className={ghostBtn} onClick={(event) => { event.stopPropagation(); onOpen() }}>{t('cap.configure')}</button>
              </>
            )}
            {(item.kind === 'rule' || item.kind === 'hook') && (
              <button type="button" data-card-action="configure" className={ghostBtn} onClick={(event) => { event.stopPropagation(); onOpen() }}>{t('cap.configure')}</button>
            )}
          </>
        )}
      </div>
    </div>
  )
}

// ---- MCP form -----------------------------------------------------------------------------------

/** `a "b c" d` → ['a', 'b c', 'd']. */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/gu
  for (const m of text.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/gu, '$1') : m[2] ?? m[3])
  return out
}

const joinArgs = (args: string[] = []): string => args.map((arg) => (/[\s"']/u.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
const parsePairs = (text: string, sep: '=' | ':'): Record<string, string> | undefined => {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const i = line.indexOf(sep)
    if (i <= 0) continue
    const key = line.slice(0, i).trim()
    if (key) out[key] = line.slice(i + 1).trim()
  }
  return Object.keys(out).length ? out : undefined
}
const formatPairs = (map: Record<string, string> | undefined, sep: '=' | ':'): string =>
  Object.entries(map ?? {}).map(([k, v]) => `${k}${sep === ':' ? ': ' : '='}${v}`).join('\n')

interface McpFormState {
  name: string
  description: string
  transport: CapabilityTransport
  command: string
  args: string
  url: string
  env: string
  headers: string
}

const emptyMcpForm = (): McpFormState => ({ name: '', description: '', transport: 'stdio', command: '', args: '', url: '', env: '', headers: '' })

export function mcpFormFromConfig(name: string, description: string, config: McpConfig): McpFormState {
  return {
    name, description, transport: config.transport, command: config.command ?? '', args: joinArgs(config.args),
    url: config.url ?? '', env: formatPairs(config.env, '='), headers: formatPairs(config.headers, ':')
  }
}

export function mcpConfigFromForm(form: McpFormState): McpConfig {
  const env = parsePairs(form.env, '=')
  const headers = parsePairs(form.headers, ':')
  return form.transport === 'stdio'
    ? { transport: 'stdio', command: form.command.trim(), args: splitArgs(form.args), ...(env ? { env } : {}) }
    : { transport: form.transport, url: form.url.trim(), ...(headers ? { headers } : {}), ...(env ? { env } : {}) }
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="block text-[12px] font-medium text-ink-2">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-ink-3">{hint}</span>}
    </label>
  )
}

function McpFields({ form, onChange, lockName = false }: { form: McpFormState; onChange: (next: McpFormState) => void; lockName?: boolean }) {
  const set = (patch: Partial<McpFormState>) => onChange({ ...form, ...patch })
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[1fr_auto] items-end gap-3">
        <Field label={t('cap.mcp.name')}>
          <input className={fieldCls} value={form.name} disabled={lockName} spellCheck={false} placeholder="context7"
            onChange={(event) => set({ name: event.target.value })} />
        </Field>
        <Segmented size="sm" value={form.transport} onChange={(transport) => set({ transport })}
          options={[{ value: 'stdio', label: 'stdio' }, { value: 'http', label: 'http' }, { value: 'sse', label: 'sse' }]} />
      </div>
      {form.transport === 'stdio' ? (
        <>
          <Field label={t('cap.mcp.command')}>
            <input className={`${fieldCls} font-mono`} value={form.command} spellCheck={false} placeholder="npx"
              onChange={(event) => set({ command: event.target.value })} />
          </Field>
          <Field label={t('cap.mcp.args')} hint={t('cap.mcp.argsHint')}>
            <input className={`${fieldCls} font-mono`} value={form.args} spellCheck={false} placeholder="-y @upstash/context7-mcp"
              onChange={(event) => set({ args: event.target.value })} />
          </Field>
        </>
      ) : (
        <>
          <Field label="URL">
            <input className={`${fieldCls} font-mono`} value={form.url} spellCheck={false} placeholder="https://example.com/mcp"
              onChange={(event) => set({ url: event.target.value })} />
          </Field>
          <Field label={t('cap.mcp.headers')} hint={t('cap.mcp.headersHint')}>
            <textarea className={`${fieldCls} h-16 resize-none py-1.5 font-mono`} value={form.headers} spellCheck={false}
              placeholder="Authorization: Bearer …" onChange={(event) => set({ headers: event.target.value })} />
          </Field>
        </>
      )}
      <Field label={t('cap.mcp.env')} hint={t('cap.mcp.envHint')}>
        <textarea className={`${fieldCls} h-16 resize-none py-1.5 font-mono`} value={form.env} spellCheck={false}
          placeholder="API_KEY=…" onChange={(event) => set({ env: event.target.value })} />
      </Field>
      <Field label={t('cap.mcp.description')}>
        <input className={fieldCls} value={form.description} onChange={(event) => set({ description: event.target.value })} />
      </Field>
    </div>
  )
}

const mcpFormValid = (form: McpFormState): boolean =>
  /^[A-Za-z0-9][\w.-]{0,63}$/u.test(form.name.trim()) && (form.transport === 'stdio' ? !!form.command.trim() : /^https?:\/\//u.test(form.url.trim()))

// ---- detail drawer --------------------------------------------------------------------------------

function DrawerSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-hairline px-5 py-4 first:border-t-0">
      <h3 className="text-[11.5px] font-medium text-ink-3">{title}</h3>
      {children}
    </section>
  )
}

export type CapabilityDrawerTab = 'auth' | 'config'
export interface CapabilityDrawerState {
  capabilityId: string
  activeTab: CapabilityDrawerTab
}

export function CapabilityDrawer({ item, activeTab, onTabChange, projectDir, original, developer, onClose, onAuthSuccess, onToast }: {
  item: CapabilityItem
  activeTab: CapabilityDrawerTab
  onTabChange: (tab: CapabilityDrawerTab) => void
  projectDir: string | null
  original: boolean
  developer: boolean
  onClose: () => void
  onAuthSuccess?: (info: CapabilityAuthSuccessInfo) => void
  onToast: (title: string, kind?: 'success' | 'error' | 'info') => void
}) {
  const [detail, setDetail] = useState<CapabilityDetail | null>(null)
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [test, setTest] = useState<{ ok: boolean; detail: string; ms: number } | 'running' | null>(null)
  useEscape(onClose, true, onClose)

  const showTabs = Boolean(item.auth?.required)
  const effectiveTab: CapabilityDrawerTab = showTabs ? activeTab : 'config'

  useEffect(() => {
    let alive = true
    setDetail(null)
    setEditing(null)
    setTest(null)
    void window.agentswitch.cap.detail(item.id).then((value) => { if (alive) setDetail(value) }, () => {})
    if (item.kind === 'mcp') {
      void window.agentswitch.cap.getMcpConfig(item.id, projectDir).then((config) => {
        if (alive) setMcpForm(config ? mcpFormFromConfig(item.name, item.description, config) : null)
      }, () => { if (alive) setMcpForm(null) })
    } else setMcpForm(null)
    return () => { alive = false }
  }, [item.id, item.kind, item.name, item.description, projectDir])

  const translated = item.translatedDescription && item.translatedDescription !== item.description
  const path = item.sourcePath
  const saveMcp = async () => {
    if (!mcpForm || !mcpFormValid(mcpForm)) return
    setBusy(true)
    try {
      await window.agentswitch.cap.saveMcp({ id: item.id, name: mcpForm.name.trim(), description: mcpForm.description, config: mcpConfigFromForm(mcpForm) })
      onToast(t('cap.savedManaged'), 'success')
    } catch {
      onToast(t('cap.saveFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }
  const saveContent = async () => {
    if (editing === null) return
    setBusy(true)
    try {
      await window.agentswitch.cap.saveContent(item.id, editing)
      setEditing(null)
      onToast(t('cap.savedManaged'), 'success')
    } catch {
      onToast(t('cap.saveFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    try {
      await window.agentswitch.cap.mutate({ op: isManaged(item) ? 'remove' : 'hide', id: item.id })
      onToast(t(isManaged(item) ? (item.overridden ? 'cap.restored' : 'cap.removed') : 'cap.hidden'))
      onClose()
    } catch {
      onToast(t('cap.saveFailed'), 'error')
    }
  }
  const runTest = async () => {
    setTest('running')
    try {
      setTest(await window.agentswitch.cap.testMcp(item.id, projectDir))
    } catch (error) {
      setTest({ ok: false, detail: error instanceof Error ? error.message : String(error), ms: 0 })
    }
  }

  return (
    <aside
      role="dialog"
      aria-label={item.displayName}
      data-capability-drawer
      data-drawer-tab={effectiveTab}
      className="as-store-drawer absolute inset-y-0 right-0 z-10 flex flex-col border-l border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      <header className="flex min-h-[48px] shrink-0 items-center gap-2 border-b border-hairline px-5 py-2">
        <KindBadge kind={item.kind} />
        <h2 className="min-w-0 flex-1 text-[14px] font-semibold break-words [overflow-wrap:anywhere] text-ink">{item.displayName}</h2>
        <button type="button" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
          className="grid size-7 shrink-0 place-items-center rounded-lg text-ink-2 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink">
          <IconX size={15} />
        </button>
      </header>

      {showTabs && (
        <div
          role="tablist"
          data-drawer-tabs
          className="flex shrink-0 items-center gap-1 border-b border-hairline bg-surface px-4 py-1.5"
        >
          <button
            type="button"
            role="tab"
            data-drawer-tab-btn="auth"
            aria-selected={effectiveTab === 'auth'}
            onClick={() => onTabChange('auth')}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] whitespace-nowrap transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
              effectiveTab === 'auth'
                ? 'border-(--as-border-strong) bg-elevated font-medium text-ink'
                : 'border-transparent text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
            }`}
          >
            <span>{t('cap.drawer.tabAuth')}</span>
            {item.auth?.needsAttention && (
              <span data-drawer-auth-dot aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            data-drawer-tab-btn="config"
            aria-selected={effectiveTab === 'config'}
            onClick={() => onTabChange('config')}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] whitespace-nowrap transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
              effectiveTab === 'config'
                ? 'border-(--as-border-strong) bg-elevated font-medium text-ink'
                : 'border-transparent text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
            }`}
          >
            <span>{t(item.kind === 'mcp' ? 'cap.drawer.tabConnectConfig' : 'cap.drawer.tabDetailConfig')}</span>
          </button>
        </div>
      )}

      {effectiveTab === 'auth' ? (
        <CapabilityAuthPanel
          item={item}
          projectDir={projectDir}
          onClose={onClose}
          onAuthSuccess={onAuthSuccess}
          onToast={onToast}
        />
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <DrawerSection title={t('cap.drawer.state')}>
              <div className="flex items-center justify-between gap-3 text-[13px] text-ink">
                <span>{t('cap.drawer.enabledGlobal')}</span>
                <Switch on={item.enabled} tone={item.enabled && item.auth?.needsAttention ? 'warn' : 'default'} label={t(item.enabled ? 'cap.disable' : 'cap.enable')}
                  onChange={(value) => {
                    if (value && item.auth?.needsAttention) {
                      onTabChange('auth')
                      return
                    }
                    void setCapabilityEnabled(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))
                  }} />
              </div>
              <div className="flex items-center justify-between gap-3 text-[13px] text-ink">
                <span>{t('cap.drawer.pinned')}</span>
                <Switch on={item.pinned} label={t(item.pinned ? 'ext.unpin' : 'ext.pin')}
                  onChange={(value) => void setCapabilityPinned(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
              </div>
              {item.auth?.required && (
                <div className="flex items-center justify-between gap-2 pt-1 text-[11.5px] leading-relaxed">
                  <span className="min-w-0 text-ink-3 tabular-nums">
                    {item.auth.credentialStatus === 'authorized'
                      ? t('cap.drawer.authHintAuthorized', { shared: item.auth.sharedCount, supported: item.auth.supportedCount })
                      : item.auth.credentialStatus === 'expired'
                        ? t('cap.drawer.authHintExpired')
                        : t('cap.drawer.authHintPending')}
                  </span>
                  <button
                    type="button"
                    data-switch-to-auth-tab
                    onClick={() => onTabChange('auth')}
                    className="shrink-0 font-medium whitespace-nowrap text-accent underline-offset-2 transition-colors duration-[160ms] hover:underline"
                  >
                    {t('cap.drawer.goAuthTab')}
                  </button>
                </div>
              )}
              {item.kind === 'rule' && isLocal(item) && !isProjectItem(item) && (
                <div className="flex items-center justify-between gap-3 text-[13px] text-ink">
                  <span>{t('cap.ruleSync.item')}</span>
                  <Switch on={Boolean(item.syncCrossCli)} label={t('cap.ruleSync.item')}
                    onChange={(value) => void setRuleSync(value, item.id).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
                </div>
              )}
              <p className="text-[11.5px] leading-relaxed text-ink-3">{t('cap.drawer.sandboxNote')}</p>
              {(item.kind === 'mcp' || item.kind === 'hook') && item.origin === 'project' && (
                <p className="text-[11.5px] leading-relaxed text-warn">{t('cap.drawer.projectTrust')}</p>
              )}
              {detail?.incompatible.length ? (
                <p className="text-[11.5px] leading-relaxed text-warn">{t('cap.drawer.incompatible', { list: detail.incompatible.join(', ') })}</p>
              ) : null}
            </DrawerSection>

            {item.kind !== 'rule' && item.kind !== 'hook' && (
              <DrawerSection title={t('cap.drawer.description')}>
                <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-ink select-text">
                  {capabilityDescription(item, original) || t('ext.detail.noDescription')}
                </p>
                {translated && !original && (
                  <div className="border-l-2 border-hairline pl-3 text-[12px] leading-relaxed break-words whitespace-pre-wrap text-ink-2 select-text">
                    <p className="mb-0.5 text-[11px] font-medium">{t('ext.detail.original')}</p>
                    {item.description}
                  </div>
                )}
              </DrawerSection>
            )}

            {item.kind === 'hook' && item.hook && (
              <DrawerSection title={t('cap.drawer.hook')}>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12.5px]">
                  <dt className="text-ink-3">{t('cap.hook.event')}</dt><dd className="font-mono text-ink">{item.hook.event}</dd>
                  {item.hook.matcher && <><dt className="text-ink-3">{t('cap.hook.matcher')}</dt><dd className="font-mono text-ink">{item.hook.matcher}</dd></>}
                  <dt className="text-ink-3">{t('cap.hook.runs')}</dt><dd className="font-mono break-all text-ink">{item.hook.summary}</dd>
                  <dt className="text-ink-3">{t('cap.hook.protocol')}</dt><dd className="text-ink">{item.hook.protocol}</dd>
                </dl>
                <p className="text-[11.5px] leading-relaxed text-ink-3">{t('cap.hook.guard')}</p>
              </DrawerSection>
            )}

            {item.kind === 'mcp' && (
              <DrawerSection title={t('cap.drawer.mcpConfig')}>
                {mcpForm ? (
                  developer ? (
                    <>
                      <McpFields form={mcpForm} onChange={setMcpForm} lockName={item.readonlySource} />
                      <div className="flex items-center gap-2 pt-1">
                        <button type="button" className={primaryBtn} disabled={busy || !mcpFormValid(mcpForm)} onClick={() => void saveMcp()}>
                          {busy && <Spinner size={11} />}{t(item.readonlySource ? 'cap.saveCopy' : 'common.save')}
                        </button>
                        <button type="button" className={ghostBtn} disabled={test === 'running'} onClick={() => void runTest()}>
                          {test === 'running' ? <Spinner size={11} /> : null}{t('cap.test')}
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center gap-2 text-[12.5px] text-ink-2">
                      <span className="min-w-0 flex-1 truncate">{item.mcp?.transport} · {mcpForm.transport === 'stdio' ? mcpForm.command : t('cap.mcp.remote')}</span>
                      <button type="button" className={ghostBtn} disabled={test === 'running'} onClick={() => void runTest()}>
                        {test === 'running' ? <Spinner size={11} /> : null}{t('cap.test')}
                      </button>
                    </div>
                  )
                ) : (
                  <p className="text-[12px] text-ink-3">{t('cap.mcp.unavailable')}</p>
                )}
                {test && test !== 'running' && (
                  <p className={`text-[12px] tabular-nums ${test.ok ? 'text-ok' : 'text-danger'}`}>
                    {t(test.ok ? 'cap.test.ok' : 'cap.test.fail', { detail: test.detail, ms: test.ms })}
                  </p>
                )}
              </DrawerSection>
            )}

            {(item.kind === 'skill' || item.kind === 'agent' || item.kind === 'rule') && (
              <DrawerSection title={t(item.kind === 'rule' ? 'cap.drawer.rule' : 'cap.drawer.content')}>
                {editing !== null ? (
                  <>
                    <textarea value={editing} spellCheck={false} onChange={(event) => setEditing(event.target.value)}
                      className="h-[320px] w-full resize-y rounded-md border border-hairline bg-surface p-2.5 font-mono text-[12px] leading-[1.55] text-ink outline-none focus:border-accent" />
                    <p className="text-[11.5px] text-ink-3">{t('cap.cowNote')}</p>
                    <div className="flex gap-2">
                      <button type="button" className={primaryBtn} disabled={busy} onClick={() => void saveContent()}>{busy && <Spinner size={11} />}{t('cap.saveCopy')}</button>
                      <button type="button" className={ghostBtn} onClick={() => setEditing(null)}>{t('common.cancel')}</button>
                    </div>
                  </>
                ) : detail ? (
                  detail.body.trim() ? (
                    <div className="as-store-markdown min-w-0 text-[13px]"><Markdown text={detail.body} readOnly /></div>
                  ) : <p className="text-[12px] text-ink-3">{t('ext.detail.noDescription')}</p>
                ) : <Spinner size={12} />}
                {detail?.truncated && <p className="text-[11.5px] text-ink-3">{t('ext.previewTruncated')}</p>}
              </DrawerSection>
            )}

            {developer && (
              <DrawerSection title={t('cap.drawer.sources')}>
                <ul className="space-y-1">
                  {item.sources.map((source) => (
                    <li key={source.path} className="flex min-w-0 items-center gap-2 text-[12px]">
                      <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-[10.5px] text-ink-2">{source.cli}</span>
                      <span className="min-w-0 flex-1 font-mono break-all text-ink-2 select-text">{source.display}</span>
                    </li>
                  ))}
                  {!item.sources.length && <li className="text-[12px] text-ink-3">{t('cap.src.managed')}</li>}
                </ul>
              </DrawerSection>
            )}
          </div>
          <footer className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-hairline px-4 py-2.5">
            {(item.kind === 'skill' || item.kind === 'agent') && (
              <button type="button" className={ghostBtn} onClick={() => void window.agentswitch.sys.copy(capabilityToken(item)).then(() => onToast(t('cap.copied')), () => {})}>
                <IconCopy size={13} />{t('cap.copyCommand')}
              </button>
            )}
            {developer && path && item.kind !== 'mcp' && item.kind !== 'hook' && editing === null && (
              <button type="button" className={ghostBtn} disabled={!detail} onClick={() => setEditing(detail?.raw ?? '')}>{t('cap.edit')}</button>
            )}
            {developer && path && (
              <>
                <button type="button" className={ghostBtn} onClick={() => void window.agentswitch.ext.openFile(path).catch(() => onToast(t('ext.detail.openFailed'), 'error'))}>
                  <IconExternal size={13} />{t('cap.openEditor')}
                </button>
                <button type="button" className={ghostBtn} onClick={() => void window.agentswitch.ext.reveal(path)}>
                  <IconFolder size={13} />{t('cap.reveal')}
                </button>
              </>
            )}
            <span className="flex-1" />
            <button type="button" className={`${ghostBtn} hover:text-danger`} onClick={() => void remove()}>
              {t(isManaged(item) ? (item.overridden ? 'cap.restoreOriginal' : 'cap.remove') : 'cap.hide')}
            </button>
          </footer>
        </>
      )}
    </aside>
  )
}

// ---- add / import -----------------------------------------------------------------------------------

type AddTab = 'mcp' | 'json' | 'local' | 'url'

function AddCapabilityModal({ initialTab, onClose, onDone, onToast }: {
  initialTab: AddTab
  onClose: () => void
  onDone: (ids: string[]) => void
  onToast: (title: string, kind?: 'success' | 'error') => void
}) {
  const [tab, setTab] = useState<AddTab>(initialTab)
  const [form, setForm] = useState<McpFormState>(emptyMcpForm)
  const [json, setJson] = useState('')
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const preview = useMemo(() => {
    if (!json.trim()) return null
    try {
      return { ok: true as const, drafts: parseMcpServersJson(json) }
    } catch {
      return { ok: false as const }
    }
  }, [json])
  const run = async (work: () => Promise<string[]>) => {
    setBusy(true)
    try {
      const ids = await work()
      if (!ids.length) return
      onToast(t('cap.added', { n: ids.length }), 'success')
      onDone(ids)
    } catch (error) {
      onToast(t('cap.addFailed'), 'error')
      console.warn(error)
    } finally {
      setBusy(false)
    }
  }
  const canSubmit = tab === 'mcp' ? mcpFormValid(form) : tab === 'json' ? !!preview?.ok : tab === 'url' ? /^https:\/\//u.test(url.trim()) : false
  const submit = () => {
    if (tab === 'mcp') void run(async () => [await window.agentswitch.cap.saveMcp({ name: form.name.trim(), description: form.description, config: mcpConfigFromForm(form) })])
    else if (tab === 'json') void run(() => window.agentswitch.cap.importMcpJson(json))
    else if (tab === 'url') void run(() => window.agentswitch.cap.importUrl(url.trim()))
  }
  return (
    <Modal size="md" label={t('cap.add.title')} onClose={onClose}>
      <ModalBody className="space-y-4">
        <Segmented size="sm" value={tab} onChange={setTab} options={[
          { value: 'mcp', label: t('cap.add.mcp') },
          { value: 'json', label: t('cap.add.json') },
          { value: 'local', label: t('cap.add.local') },
          { value: 'url', label: t('cap.add.url') }
        ]} />
        {tab === 'mcp' && <McpFields form={form} onChange={setForm} />}
        {tab === 'json' && (
          <div className="space-y-2">
            <textarea value={json} spellCheck={false} onChange={(event) => setJson(event.target.value)}
              placeholder={'{\n  "mcpServers": {\n    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }\n  }\n}'}
              className="h-[200px] w-full resize-none rounded-md border border-hairline bg-surface p-2.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-3 focus:border-accent" />
            {preview && (preview.ok
              ? <p className="text-[12px] text-ok tabular-nums">{t('cap.add.jsonFound', { n: preview.drafts.length, names: preview.drafts.map((d) => d.name).join(', ') })}</p>
              : <p className="text-[12px] text-danger">{t('cap.add.jsonInvalid')}</p>)}
          </div>
        )}
        {tab === 'local' && (
          <div className="space-y-3">
            <p className="text-[12.5px] leading-relaxed text-ink-2">{t('cap.add.localHint')}</p>
            <div className="flex gap-2">
              <button type="button" className={primaryBtn} disabled={busy} onClick={() => void run(() => window.agentswitch.cap.importPick('folder'))}>{t('cap.add.pickFolder')}</button>
              <button type="button" className={ghostBtn} disabled={busy} onClick={() => void run(() => window.agentswitch.cap.importPick('file'))}>{t('cap.add.pickFile')}</button>
            </div>
          </div>
        )}
        {tab === 'url' && (
          <Field label={t('cap.add.urlLabel')} hint={t('cap.add.urlHint')}>
            <input className={`${fieldCls} font-mono`} value={url} spellCheck={false} placeholder="https://github.com/owner/repo/blob/main/skills/x/SKILL.md"
              onChange={(event) => setUrl(event.target.value)} />
          </Field>
        )}
        <p className="text-[11.5px] text-ink-3">{t('cap.drawer.sandboxNote')}</p>
      </ModalBody>
      {tab !== 'local' && (
        <ModalFooter>
          <button type="button" className="h-8 rounded-lg border border-hairline px-3 text-[13px] text-ink hover:bg-(--as-hover-bg)" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-(--as-primary-btn-bg) px-3 text-[13px] font-medium text-(--as-primary-btn-fg) disabled:opacity-50"
            disabled={busy || !canSubmit} onClick={submit}>{busy && <Spinner size={11} />}{t(tab === 'url' ? 'cap.add.import' : 'cap.add.save')}</button>
        </ModalFooter>
      )}
    </Modal>
  )
}

// ---- discover ---------------------------------------------------------------------------------------

function DiscoverView({ projectDir, category, query, onInstalled, onImportUrl, onToast }: {
  projectDir: string | null
  category: StoreCategory
  query: string
  onInstalled: (id: string) => void
  onImportUrl: () => void
  onToast: (title: string, kind?: 'success' | 'error') => void
}) {
  const { locale } = useI18n()
  const [catalog, setCatalog] = useState<StoreCatalog | null>(null)
  const [installing, setInstalling] = useState<string | null>(null)
  const [needs, setNeeds] = useState<{ entry: StoreEntry; values: Record<string, string> } | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let alive = true
    void window.agentswitch.cap.store(projectDir, locale).then((value) => { if (alive) setCatalog(value) }, () => {})
    return () => { alive = false }
  }, [projectDir, locale, revision])
  const entries = (catalog?.entries ?? []).filter((entry) => inCategory({ kind: entry.kind }, category) &&
    matchesExtensionSearch(query.trim(), entry.name, entry.displayName, entry.description, entry.pack, ...(entry.tags ?? [])))
  const install = async (entry: StoreEntry, values: Record<string, string> = {}) => {
    if (entry.requires?.length && !entry.requires.every((key) => values[key])) {
      setNeeds({ entry, values: Object.fromEntries(entry.requires.map((key) => [key, ''])) })
      return
    }
    setInstalling(entry.id)
    try {
      const id = await window.agentswitch.cap.install(entry.id, values)
      onToast(t('cap.installed', { name: entry.displayName }), 'success')
      setNeeds(null)
      setRevision((n) => n + 1)
      onInstalled(id)
    } catch {
      onToast(t('cap.addFailed'), 'error')
    } finally {
      setInstalling(null)
    }
  }
  const failed = catalog?.sources.filter((source) => !source.ok) ?? []
  return (
    <div className="@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] text-ink-2">{t('cap.discover.intro')}</p>
        <button type="button" className={ghostBtn} onClick={onImportUrl}><IconExternal size={13} />{t('cap.discover.importUrl')}</button>
      </div>
      {failed.length > 0 && <p className="mb-3 text-[12px] text-warn">{t('cap.discover.sourceFailed', { list: failed.map((s) => s.label).join(', ') })}</p>}
      {!catalog ? <div className="grid place-items-center py-16"><Spinner size={14} /></div> : (
        <div className="as-store-grid grid gap-3">
          {entries.map((entry) => (
            <div key={entry.id} data-store-entry={entry.id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-hairline bg-elevated p-4">
              <div className="flex min-w-0 items-center gap-2">
                <KindBadge kind={entry.kind} />
                <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{entry.displayName}</span>
                {entry.installed ? <Tag tone="accent">{t('cap.discover.installed')}</Tag> : (
                  <button type="button" className={primaryBtn} disabled={installing === entry.id} onClick={() => void install(entry)}>
                    {installing === entry.id ? <Spinner size={11} /> : <IconPlus size={12} />}{t('cap.discover.install')}
                  </button>
                )}
              </div>
              <div className="flex min-h-[18px] flex-wrap gap-1">
                {entry.mcpConfig && <Tag>{entry.mcpConfig.transport}</Tag>}
                {entry.pack && <Tag>{entry.pack}</Tag>}
                {entry.requires?.length ? <Tag>{t('cap.discover.needsKey')}</Tag> : null}
              </div>
              <p className="line-clamp-2 min-h-[2.9em] text-[12.5px] leading-[1.45] text-ink-2">{entry.description}</p>
              {entry.homepage && (
                <button type="button" className={`${ghostBtn} self-start`} onClick={() => void window.agentswitch.sys.openExternal(entry.homepage!)}>
                  <IconExternal size={12} />{t('cap.discover.homepage')}
                </button>
              )}
            </div>
          ))}
          {!entries.length && <p className="text-[12.5px] text-ink-3">{t('ext.quickNoMatch')}</p>}
        </div>
      )}
      {needs && (
        <Modal size="sm" label={t('cap.discover.needsTitle', { name: needs.entry.displayName })} onClose={() => setNeeds(null)}>
          <ModalBody className="space-y-3">
            {Object.keys(needs.values).map((key) => (
              <Field key={key} label={key}>
                <input className={`${fieldCls} font-mono`} type="password" value={needs.values[key]} autoFocus
                  onChange={(event) => setNeeds({ ...needs, values: { ...needs.values, [key]: event.target.value } })} />
              </Field>
            ))}
            <p className="text-[11.5px] text-ink-3">{t('cap.drawer.sandboxNote')}</p>
          </ModalBody>
          <ModalFooter>
            <button type="button" className="h-8 rounded-lg border border-hairline px-3 text-[13px] text-ink" onClick={() => setNeeds(null)}>{t('common.cancel')}</button>
            <button type="button" className="h-8 rounded-lg bg-(--as-primary-btn-bg) px-3 text-[13px] font-medium text-(--as-primary-btn-fg) disabled:opacity-50"
              disabled={!Object.values(needs.values).every(Boolean) || installing !== null}
              onClick={() => void install(needs.entry, needs.values)}>{t('cap.discover.install')}</button>
          </ModalFooter>
        </Modal>
      )}
    </div>
  )
}

// ---- navigation -----------------------------------------------------------------------------------

function NavRow({ label, count, active, onClick, showTooltip = false }: { label: string; count?: number; active: boolean; onClick: () => void; showTooltip?: boolean }) {
  const btn = (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
        active ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
      }`}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && <span className="shrink-0 text-[11px] text-ink-3 tabular-nums">{count}</span>}
    </button>
  )
  if (!showTooltip) return btn
  return (
    <SolidPortalTooltip
      triggerClassName="block w-full min-w-0"
      trigger={btn}
      content={<span className="max-w-[260px] break-all text-[11.5px] text-ink">{label}</span>}
    />
  )
}

function NavGroup({ title, listKey, children }: { title: string; listKey?: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div data-nav-group-title className="px-2.5 text-[11px] font-medium tracking-wide text-ink-3">
        {title}
      </div>
      <div data-nav-list={listKey} className="flex flex-col gap-0.5">{children}</div>
    </div>
  )
}

// ---- store root -------------------------------------------------------------------------------------

const CARD_BATCH = 60

export interface CapabilityStoreViewProps {
  onClose?: () => void
  standalone?: boolean
  projectDir?: string | null
  externalNav?: StoreNavigateEvent | null
  onExternalNavConsumed?: () => void
}

function normalizeExternalCategory(raw?: string): StoreCategory | null {
  if (!raw) return null
  if (raw === 'all' || raw === 'skills' || raw === 'mcp' || raw === 'agents' || raw === 'context') return raw
  if (raw === 'skill') return 'skills'
  if (raw === 'agent') return 'agents'
  if (raw === 'rule' || raw === 'hook') return 'context'
  return null
}

export function CapabilityStoreView({
  onClose,
  standalone = false,
  projectDir = null,
  externalNav = null,
  onExternalNavConsumed
}: CapabilityStoreViewProps) {
  const { toast } = useAppActions()
  const { locale } = useI18n()
  const { uiMode } = useSettings()
  const developer = uiMode !== 'simple'
  const { data, loading, reload } = useCapabilities(projectDir, true)
  const [view, setView] = useState<View>('installed')
  const [category, setCategory] = useState<StoreCategory>('all')
  const [source, setSource] = useState<SourceFilter>(null)
  const [status, setStatus] = useState<StoreStatusFilter>('all')
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all')
  const [query, setQuery] = useState('')
  const [discoverRefreshSeq, setDiscoverRefreshSeq] = useState(0)
  const [discoverSlug, setDiscoverSlug] = useState<string | null>(null)
  const [discoverSyncTime, setDiscoverSyncTime] = useState<string | null>(null)
  const [windowWidth, setWindowWidth] = useState<number>(() => (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280))
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    clampStoreSidebarWidth(
      readStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT),
      typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    )
  )
  const [drawerState, setDrawerState] = useState<CapabilityDrawerState | null>(null)
  const [adding, setAdding] = useState<AddTab | null>(null)
  const [storeToast, setStoreToast] = useState<StoreAuthToastState | null>(null)
  const [recentlyAuthorizedIds, setRecentlyAuthorizedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null)
  const toastSeqRef = useRef(0)
  const highlightTimerRef = useRef<number | undefined>(undefined)
  const exitTimersRef = useRef<Map<string, number>>(new Map())
  const preferOriginal = useShowOriginalDesc()
  const original = developer && preferOriginal
  const progress = useTranslateProgress()
  const [launching, setLaunching] = useState(false)
  const nav = useStoreNavRequest()
  const searchRef = useRef<HTMLInputElement>(null)
  const isMacStandalone = standalone && typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => {
      const nextW = window.innerWidth > 0 ? window.innerWidth : 1280
      setWindowWidth(nextW)
      setSidebarWidth((prev) => clampStoreSidebarWidth(prev, nextW))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const handleSidebarResize = (nextWidth: number) => {
    const clamped = clampStoreSidebarWidth(nextWidth, windowWidth)
    setSidebarWidth(clamped)
    writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, clamped)
  }

  const handleSidebarReset = () => {
    const clamped = clampStoreSidebarWidth(STORE_SIDEBAR_DEFAULT, windowWidth)
    setSidebarWidth(clamped)
    writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, clamped)
  }

  useEffect(() => () => {
    if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current)
    for (const timer of exitTimersRef.current.values()) window.clearTimeout(timer)
    exitTimersRef.current.clear()
  }, [])

  useEffect(() => {
    if (!nav) return
    setView('installed')
    setCategory(nav.category)
    setSource(null)
    setStatus('all')
    if (nav.addMcp) setAdding('mcp')
    if (nav.authCapabilityId) setDrawerState({ capabilityId: nav.authCapabilityId, activeTab: 'auth' })
    consumeStoreNavRequest(nav.seq)
  }, [nav])

  useEffect(() => {
    if (!externalNav) return
    if (externalNav.discoverSlug) {
      setView('discover')
      setDiscoverSlug(externalNav.discoverSlug)
      setDrawerState(null)
    } else if (externalNav.tab) {
      setView(externalNav.tab)
      if (externalNav.tab === 'discover') setDrawerState(null)
    }
    const mappedCat = normalizeExternalCategory(externalNav.category)
    if (mappedCat) {
      setCategory(mappedCat)
      setSource(null)
    }
    if (externalNav.filter) {
      setStatus(externalNav.filter)
    }
    if (externalNav.capabilityId) {
      setView('installed')
      setDrawerState({ capabilityId: externalNav.capabilityId, activeTab: externalNav.drawerTab ?? 'config' })
    }
    onExternalNavConsumed?.()
  }, [externalNav, onExternalNavConsumed])

  const triggerCardHighlight = (capabilityId: string) => {
    if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current)
    setHighlightedId(capabilityId)
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId((curr) => (curr === capabilityId ? null : curr))
    }, 1200)
  }

  const handleAuthSuccess = (info: CapabilityAuthSuccessInfo) => {
    const fromNeedsAuth = status === 'needs-auth'
    setStoreToast({
      seq: ++toastSeqRef.current,
      capabilityId: info.capabilityId,
      displayName: info.displayName,
      sharedCount: info.sharedCount,
      fromNeedsAuth
    })
    if (fromNeedsAuth) {
      const prevTimer = exitTimersRef.current.get(info.capabilityId)
      if (prevTimer !== undefined) window.clearTimeout(prevTimer)
      setRecentlyAuthorizedIds((prev) => {
        const next = new Set(prev)
        next.add(info.capabilityId)
        return next
      })
      const timer = window.setTimeout(() => {
        exitTimersRef.current.delete(info.capabilityId)
        setRecentlyAuthorizedIds((prev) => {
          if (!prev.has(info.capabilityId)) return prev
          const next = new Set(prev)
          next.delete(info.capabilityId)
          return next
        })
      }, 650)
      exitTimersRef.current.set(info.capabilityId, timer)
    } else {
      triggerCardHighlight(info.capabilityId)
    }
  }

  const handleViewEnabledFromToast = (capabilityId: string) => {
    setStatus('enabled')
    setStoreToast(null)
    setPendingScrollId(capabilityId)
    triggerCardHighlight(capabilityId)
  }

  const toastMsg = (title: string, kind: 'success' | 'error' | 'info' = 'info') => toast({ kind, title })
  const items = data?.items ?? []

  // Dynamic packs linked to current category & non-pack source
  const linkedPacks = useMemo(
    () => computeLinkedPacks(items, { category, source }),
    [items, category, source]
  )
  useEffect(() => {
    if (source?.startsWith('pack:')) {
      const packName = source.slice(5)
      if (!linkedPacks.some((p) => p.label === packName)) {
        setSource(null)
      }
    }
  }, [linkedPacks, source])

  const needsAuthCount = useMemo(
    () => items.filter((item) => inCategory(item, category) && supportsCliModel(item, modelFilter) && item.auth?.needsAttention).length,
    [items, category, modelFilter]
  )

  const latest = useRef(items)
  latest.current = items
  const idsKey = useMemo(() => items.map((item) => `${item.id}:${item.auth?.credentialStatus ?? ''}`).join('\n'), [items])
  const orderedIds = useMemo(
    () => filterCapabilities(latest.current, {
      category,
      status,
      source,
      model: modelFilter,
      query,
      keepIds: status === 'needs-auth' ? recentlyAuthorizedIds : undefined
    }).map((item) => item.id),
    [idsKey, category, status, source, modelFilter, query, recentlyAuthorizedIds]
  )
  const visible = useMemo(() => {
    const byId = new Map(items.map((item) => [item.id, item]))
    return orderedIds.flatMap((id) => byId.get(id) ?? [])
  }, [items, orderedIds])

  const [limit, setLimit] = useState(CARD_BATCH)
  useEffect(() => setLimit(CARD_BATCH), [category, status, source, modelFilter, query, view])
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinel.current
    if (!el || limit >= visible.length) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setLimit((n) => n + CARD_BATCH)
    }, { rootMargin: '600px 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [limit, visible.length])

  const drawerItem = drawerState ? items.find((item) => item.id === drawerState.capabilityId) ?? null : null
  const counts = useMemo(() => {
    const byCat: Record<StoreCategory, number> = { all: items.length, skills: 0, mcp: 0, agents: 0, context: 0 }
    for (const item of items) byCat[categoryOf(item.kind)]++
    return byCat
  }, [items])
  const sourceCounts = useMemo(() => ({
    project: items.filter((i) => inCategory(i, category) && isProjectItem(i)).length,
    local: items.filter((i) => inCategory(i, category) && isLocal(i)).length,
    managed: items.filter((i) => inCategory(i, category) && isManaged(i)).length
  }), [items, category])

  const running = progress?.status === 'running'
  const untranslated = data?.untranslatedCount ?? 0
  const translateLabel = running ? t('ext.translate.running', { done: progress.done, total: progress.total })
    : untranslated ? t('ext.translate.count', { n: untranslated }) : t('ext.translate.complete')
  const translate = async () => {
    if (running) {
      await window.agentswitch.ext.cancelTranslate().catch(() => toastMsg(t('ext.translate.cancelFailed'), 'error'))
      return
    }
    if (!untranslated || launching) return
    setLaunching(true)
    try {
      const result = await window.agentswitch.ext.translateDescriptions({ cwd: projectDir, locale })
      if (result.status === 'busy') toastMsg(t('ext.translate.busy'))
      if (result.status === 'error') toastMsg(t(result.error === 'cache-write' ? 'ext.translate.cacheWrite' : 'ext.translate.unavailable'), 'error')
      if (result.status === 'cancelled' && result.translated) toastMsg(t('ext.translate.cancelledPartial', { n: result.translated }))
      invalidateCapabilities()
    } catch {
      toastMsg(t('ext.translate.unavailable'), 'error')
    } finally {
      setLaunching(false)
    }
  }

  const categories: StoreCategory[] = developer ? ['all', 'skills', 'mcp', 'agents', 'context'] : ['all', 'skills', 'mcp', 'agents']
  const pickCategory = (next: StoreCategory) => {
    setCategory(next)
    setDrawerState(null)
  }

  useEffect(() => {
    if (!pendingScrollId) return
    if (!orderedIds.includes(pendingScrollId)) return
    const raf = window.requestAnimationFrame(() => {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(pendingScrollId)
        : pendingScrollId.replace(/"/gu, '\\"')
      const el = document.querySelector(`[data-capability-card="${escaped}"]`)
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      setPendingScrollId(null)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [pendingScrollId, orderedIds])

  return (
    <div data-capability-store className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-surface">
      {storeToast && (
        <StoreAuthToast
          toast={storeToast}
          onViewEnabled={handleViewEnabledFromToast}
          onDismiss={() => setStoreToast(null)}
        />
      )}
      {/* Top header bar (explicit drag region + double-click zoom/restore) */}
      <div
        data-store-header
        onDoubleClick={standalone ? handleTitleBarDoubleClick : undefined}
        className={`flex h-[48px] shrink-0 select-none items-center gap-3 border-b border-hairline bg-elevated pr-4 ${isMacStandalone ? 'pl-[84px]' : 'pl-4'} ${standalone ? 'as-drag-region drag' : ''}`}
      >
        <h2 className="shrink-0 text-[14px] font-semibold whitespace-nowrap text-ink">{t('cap.title')}</h2>
        <div className="as-no-drag no-drag shrink-0">
          <Segmented size="md" value={view} onChange={(next) => { setView(next); setDrawerState(null) }} options={[
            { value: 'installed', label: `${t('cap.view.installed')} (${items.length})` },
            { value: 'discover', label: t('cap.view.discover') }
          ]} />
        </div>
        <span className="flex-1" />
        <label className="as-no-drag no-drag flex h-7 w-[min(280px,32%)] min-w-[160px] items-center gap-2 rounded-md border border-hairline bg-surface px-2.5">
          <IconSearch size={13} className="shrink-0 text-ink-3" />
          <input ref={searchRef} value={query} spellCheck={false} placeholder={view === 'discover' ? t('discover.searchPlaceholder') : t('cap.searchPlaceholder')} aria-label={view === 'discover' ? t('discover.searchPlaceholder') : t('cap.searchPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3" />
          {query && (
            <button type="button" aria-label={t('common.clear')} onClick={() => setQuery('')} className="text-ink-3 hover:text-ink">
              <IconX size={12} />
            </button>
          )}
        </label>
        <button type="button" data-store-add-btn data-variant={view === 'discover' ? 'secondary' : 'primary'} className={`as-no-drag no-drag ${view === 'discover' ? secondaryHeaderBtn : primaryBtn}`} onClick={() => setAdding('mcp')}><IconPlus size={13} />{t('cap.addImport')}</button>
        <SolidPortalTooltip
          content={
            <div className="space-y-0.5 text-[11.5px]">
              <div className="text-ink">{view === 'discover' ? t('discover.refreshTooltip') : t('ext.reload')}</div>
              {view === 'discover' && discoverSyncTime && (
                <div className="tabular-nums text-ink-3">{t('discover.lastSyncedAt', { time: discoverSyncTime })}</div>
              )}
            </div>
          }
          trigger={
            <button
              type="button"
              data-store-refresh-btn
              onClick={() => { if (view === 'discover') setDiscoverRefreshSeq((s) => s + 1); else void reload() }}
              disabled={view === 'installed' && loading}
              aria-label={view === 'discover' ? t('discover.refreshTooltip') : t('ext.reload')}
              className="as-no-drag no-drag grid size-7 shrink-0 place-items-center rounded-md text-ink-2 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-60"
            >
              {view === 'installed' && loading ? <Spinner size={12} /> : <IconRefresh size={14} />}
            </button>
          }
        />
        {onClose && <div className="as-no-drag no-drag"><SheetCloseButton onClick={onClose} label={t('set.close')} /></div>}
      </div>

      {/* Body: Unified full-height Tier 0 Sidebar -> Tier 1 Main Canvas */}
      <div className="flex min-h-0 flex-1">
        {view === 'installed' && (
          <nav
            data-installed-nav
            aria-label={t('cap.title')}
            style={{ width: sidebarWidth }}
            className="relative flex shrink-0 flex-col border-r border-hairline bg-(--as-canvas-subtle)"
          >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 py-3">
              <NavGroup title={t('cap.nav.byType')} listKey="by-type">
                {categories.map((id) => (
                  <NavRow key={id} label={t(CATEGORY_LABEL[id])} count={counts[id]}
                    active={category === id} onClick={() => pickCategory(id)} />
                ))}
              </NavGroup>
              {!developer && counts.context > 0 && (
                <NavGroup title={t('cap.nav.advanced')} listKey="advanced">
                  <NavRow label={t('cap.cat.context')} count={counts.context} active={category === 'context'} onClick={() => pickCategory('context')} />
                </NavGroup>
              )}
              <NavGroup title={t('cap.nav.bySource')} listKey="by-source">
                <NavRow label={t('cap.nav.allSources')} active={source === null} onClick={() => setSource(null)} />
                {sourceCounts.project > 0 && <NavRow label={t('cap.src.project')} count={sourceCounts.project} active={source === 'project'} onClick={() => setSource('project')} />}
                <NavRow label={t('cap.nav.local')} count={sourceCounts.local} active={source === 'local'} onClick={() => setSource('local')} />
                <NavRow label={t('cap.nav.managed')} count={sourceCounts.managed} active={source === 'managed'} onClick={() => setSource('managed')} />
              </NavGroup>
              {linkedPacks.length > 0 && (
                <NavGroup title={t('cap.nav.packs')} listKey="packs">
                  {linkedPacks.map((pack) => (
                    <NavRow key={pack.id} label={pack.label} count={pack.count} active={source === `pack:${pack.label}`} showTooltip
                      onClick={() => setSource(source === `pack:${pack.label}` ? null : `pack:${pack.label}`)} />
                  ))}
                </NavGroup>
              )}
            </div>
            <EditorResizeHandle
              edge="right"
              size={sidebarWidth}
              min={STORE_SIDEBAR_MIN}
              max={maxStoreSidebarWidth(windowWidth)}
              label={t('nav.sidebarWidth')}
              title=""
              onResize={handleSidebarResize}
              onReset={handleSidebarReset}
            />
          </nav>
        )}

        {view === 'installed' ? (
          <div data-installed-main className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
        <div
          data-store-toolbar
          className="flex h-10 shrink-0 items-center gap-2 overflow-x-auto border-b border-hairline bg-elevated px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {/* Group 1: Status filters */}
          <div className="flex shrink-0 items-center gap-1">
            {(['all', 'enabled', 'needs-auth', 'pinned'] as const).map((value) => {
              const active = status === value
              const isNeedsAuth = value === 'needs-auth'
              return (
                <button
                  key={value}
                  type="button"
                  data-status-filter={value}
                  aria-pressed={active}
                  onClick={() => setStatus(value)}
                  className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[12px] whitespace-nowrap transition-colors duration-[160ms] tabular-nums ${
                    active
                      ? 'bg-(--as-primary-btn-bg) font-medium text-(--as-primary-btn-fg)'
                      : isNeedsAuth && needsAuthCount > 0
                        ? 'bg-amber-500/12 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-400'
                        : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                  }`}
                >
                  <span>{t(`cap.status.${value}` as MsgKey)}</span>
                  {isNeedsAuth && needsAuthCount > 0 && (
                    <span className={`rounded px-1 text-[10.5px] leading-4 ${active ? 'bg-white/20 text-inherit' : 'bg-amber-500/18'}`}>
                      {needsAuthCount}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <span aria-hidden className="h-4 w-px shrink-0 bg-hairline" />

          {/* Group 2: Model compatibility filter */}
          <ModelFilterDropdown value={modelFilter} onChange={setModelFilter} />

          {/* Group 3: Load tier / rule sync (strictly single-line whitespace-nowrap shrink-0) */}
          {category === 'mcp' && (
            <>
              <span aria-hidden className="h-4 w-px shrink-0 bg-hairline" />
              <div className="flex shrink-0 items-center gap-2 whitespace-nowrap" title={t('cap.mcpProfile.hint')}>
                <span className="shrink-0 text-[11.5px] whitespace-nowrap text-ink-3">{t('cap.mcpProfile.label')}</span>
                <Segmented
                  size="sm"
                  value={data?.mcpProfile ?? DEFAULT_MCP_PROFILE}
                  onChange={(profile: McpProfile) => void setMcpProfile(profile).catch(() => toastMsg(t('cap.saveFailed'), 'error'))}
                  options={MCP_PROFILES.map((profile) => ({ value: profile, label: t(`cap.mcpProfile.${profile}`) }))}
                />
              </div>
            </>
          )}
          {category === 'context' && (
            <>
              <span aria-hidden className="h-4 w-px shrink-0 bg-hairline" />
              <div className="flex shrink-0 items-center gap-2 whitespace-nowrap" title={t('cap.ruleSync.hint')}>
                <span className="shrink-0 text-[11.5px] whitespace-nowrap text-ink-3">{t('cap.ruleSync.label')}</span>
                <Switch
                  size="sm"
                  on={Boolean(data?.syncCrossCliRules)}
                  label={t('cap.ruleSync.label')}
                  onChange={(value) => void setRuleSync(value).catch(() => toastMsg(t('cap.saveFailed'), 'error'))}
                />
              </div>
            </>
          )}

          <span className="min-w-[12px] flex-1" />

          {/* Right side: language toggle + translate status */}
          {developer && data?.hasTranslations && (
            <div role="group" className="flex shrink-0 items-center gap-0.5 text-[11.5px]">
              {[false, true].map((value) => (
                <button key={String(value)} type="button" aria-pressed={preferOriginal === value} onClick={() => setShowOriginalDesc(value)}
                  className={`h-7 shrink-0 rounded-md px-2 whitespace-nowrap hover:bg-fill ${preferOriginal === value ? 'bg-accent/10 font-medium text-accent' : 'text-ink-3'}`}>
                  {t(value ? 'ext.translate.original' : 'ext.translate.translated')}
                </button>
              ))}
            </div>
          )}
          <button type="button" onClick={() => void translate()} disabled={!running && (!untranslated || launching)} title={t('ext.translate.tooltip')}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] whitespace-nowrap text-ink-2 tabular-nums enabled:hover:bg-fill enabled:hover:text-ink disabled:text-ink-3">
            {running && <Spinner size={11} />}<span>{translateLabel}</span>{running && <span className="text-ink-3">· {t('common.cancel')}</span>}
          </button>
        </div>
            <div className="@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface p-4">
            {!data ? <div className="grid place-items-center py-16"><Spinner size={14} /></div> : visible.length ? (
              <div className="as-store-grid grid gap-3">
                {visible.slice(0, limit).map((item) => (
                  <CapabilityCard
                    key={item.id}
                    item={item}
                    projectDir={projectDir}
                    original={original}
                    developer={developer}
                    selected={drawerState?.capabilityId === item.id}
                    exiting={status === 'needs-auth' && recentlyAuthorizedIds.has(item.id)}
                    highlighted={highlightedId === item.id}
                    onOpen={() => setDrawerState({ capabilityId: item.id, activeTab: 'config' })}
                    onOpenAuth={() => setDrawerState({ capabilityId: item.id, activeTab: 'auth' })}
                    onUsed={onClose}
                    onUseToken={standalone ? (token) => { void window.agentswitch.store.sendToChat({ prompt: `${token} `, focusMain: true }) } : undefined}
                    onToast={(title, kind) => toastMsg(title, kind)}
                  />
                ))}
                {limit < visible.length && <div ref={sentinel} aria-hidden className="col-span-full h-px" />}
              </div>
            ) : status === 'needs-auth' && !query && modelFilter === 'all' && source === null ? (
              <NeedsAuthAllDoneEmpty onViewEnabled={() => setStatus('enabled')} />
            ) : (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                <p className="text-[13px] text-ink-2">{t(query || status !== 'all' || modelFilter !== 'all' ? 'ext.quickNoMatch' : 'cap.empty')}</p>
                {!query && status === 'all' && modelFilter === 'all' && (
                  <div className="flex gap-2">
                    <button type="button" className={primaryBtn} onClick={() => setAdding(category === 'skills' || category === 'agents' ? 'local' : 'mcp')}><IconPlus size={12} />{t('cap.addImport')}</button>
                    <button type="button" className={ghostBtn} onClick={() => setView('discover')}>{t('cap.view.discover')}</button>
                  </div>
                )}
              </div>
            )}
            {data && (
              <p className="mt-4 text-[11px] text-ink-3 tabular-nums">
                {t('cap.footer', { n: items.length })}
                {developer && ` · ${data.libraryDir}`}
                {data.hiddenCount > 0 && (
                  <button type="button" className="ml-2 underline-offset-2 hover:underline"
                    onClick={() => void window.agentswitch.cap.mutate({ op: 'unhide-all' })}>{t('cap.unhide', { n: data.hiddenCount })}</button>
                )}
                {data.errors > 0 && <span className="text-warn"> · {t('ext.parseErrors', { n: data.errors })}</span>}
              </p>
            )}
            </div>
          </div>
        ) : (
          <AgentIndexDiscoverView
            cwd={projectDir}
            query={query}
            refreshSeq={discoverRefreshSeq}
            initialSlug={discoverSlug}
            sidebarWidth={sidebarWidth}
            windowWidth={windowWidth}
            onSidebarWidthChange={handleSidebarResize}
            onSidebarWidthReset={handleSidebarReset}
            onCatalogStatsChange={(stats) => {
              const raw = stats.lastSyncedAt ?? stats.generatedAt
              if (!raw) {
                setDiscoverSyncTime(null)
                return
              }
              const d = new Date(raw)
              if (Number.isNaN(d.getTime())) {
                setDiscoverSyncTime(null)
                return
              }
              const pad = (v: number) => String(v).padStart(2, '0')
              setDiscoverSyncTime(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`)
            }}
            onJumpToInstalled={(capabilityId, openAuth) => {
              setView('installed')
              setStatus('all')
              setDrawerState({ capabilityId, activeTab: openAuth ? 'auth' : 'config' })
              void reload()
            }}
          />
        )}
      </div>

      {drawerItem && drawerState && view === 'installed' && (
        <CapabilityDrawer
          key={drawerItem.id}
          item={drawerItem}
          activeTab={drawerState.activeTab}
          onTabChange={(tab) => setDrawerState((prev) => (prev ? { ...prev, activeTab: tab } : null))}
          projectDir={projectDir}
          original={original}
          developer={developer}
          onClose={() => setDrawerState(null)}
          onAuthSuccess={handleAuthSuccess}
          onToast={(title, kind) => toastMsg(title, kind)}
        />
      )}
      {adding && (
        <AddCapabilityModal initialTab={adding} onClose={() => setAdding(null)} onToast={(title, kind) => toastMsg(title, kind)}
          onDone={(ids) => { setAdding(null); setView('installed'); setDrawerState(ids[0] ? { capabilityId: ids[0], activeTab: 'config' } : null) }} />
      )}
    </div>
  )
}

export type { CapabilityCatalog }
