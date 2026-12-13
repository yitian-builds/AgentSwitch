import { useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_MCP_PROFILE, MCP_PROFILES, mcpBrief, type CapabilityItem, type McpProfile } from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'
import { useEscape } from '../lib/escStack'
import { matchesExtensionSearch } from '../lib/slashTrigger'
import { useAppActions } from '../state/AppContext'
import { setCapabilityEnabled, setCapabilityPinned, setMcpProfile, useCapabilities } from '../state/capabilities'
import { t } from '../state/i18n'
import { Switch } from './common'
import { IconPlus, IconSearch } from './icons'
import { PinStar } from './PinStar'

/**
 * Composer `+ → MCP` panel: every MCP connector of the global capability library as a compact
 * card grid (2 columns from 680px of panel width, 1 below). The switch toggles the connector for
 * every engine and account from the next turn; clicking the card references it in the prompt.
 * Nothing is written into a CLI's own config, and no raw launch path is shown here.
 */

export type McpPanelFilter = 'all' | 'enabled'

/**
 * MCP cards for the panel, filtered by query and status. Order is pinned first, then by name, so
 * flipping a switch never moves the card under the pointer.
 */
export function composerMcpRows(items: readonly CapabilityItem[], query: string, filter: McpPanelFilter = 'all'): CapabilityItem[] {
  const q = query.trim()
  return items
    .filter((item) => item.kind === 'mcp' && (filter === 'all' || item.enabled))
    .filter((item) => !q || matchesExtensionSearch(q, item.name, item.displayName, item.description, item.translatedDescription, item.pack, item.mcp?.url))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name))
}

export function mcpPanelCounts(items: readonly CapabilityItem[]): { total: number; enabled: number } {
  let total = 0
  let enabled = 0
  for (const item of items) {
    if (item.kind !== 'mcp') continue
    total++
    if (item.enabled) enabled++
  }
  return { total, enabled }
}

export function ComposerMcpPanel({ projectDir, activeDriverKind, onInsert, onAuthorize, onManage, onAdd, onCancel, onDismiss }: {
  projectDir: string | null
  /** Active composer driver CLI kind, used to flag unsupported connectors for the current model. */
  activeDriverKind?: ProfileKind | null
  /** Reference the connector by name in the prompt (and close the panel). */
  onInsert: (item: CapabilityItem) => void
  /** Open the unified GUI authorization & sharing drawer for this connector. */
  onAuthorize?: (item: CapabilityItem) => void
  onManage: () => void
  onAdd: () => void
  onCancel: () => void
  onDismiss: () => void
}) {
  const { toast } = useAppActions()
  const { data, loading } = useCapabilities(projectDir, true)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<McpPanelFilter>('all')
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const items = data?.items
  const rows = useMemo(() => composerMcpRows(items ?? [], query, filter), [items, query, filter])
  const { total, enabled } = useMemo(() => mcpPanelCounts(items ?? []), [items])
  const index = rows.length ? Math.min(active, rows.length - 1) : -1

  useEffect(() => setActive(0), [query, filter])
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-mcp-index="${index}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [index])
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || root.current?.contains(target) || target.closest('[data-quick-skills-toggle]')) return
      onDismiss()
    }
    window.addEventListener('pointerdown', outside)
    return () => window.removeEventListener('pointerdown', outside)
  }, [onDismiss])
  useEscape(onCancel, true, onCancel)

  const fail = () => toast({ kind: 'error', title: t('cap.saveFailed') })
  const toggle = (item: CapabilityItem, next: boolean) => {
    if (next && item.auth?.needsAttention && onAuthorize) {
      onAuthorize(item)
      return
    }
    void setCapabilityEnabled(item.id, next).catch(fail)
  }
  const pin = (item: CapabilityItem) => void setCapabilityPinned(item.id, !item.pinned).catch(fail)

  return (
    <div
      ref={root}
      data-composer-mcp-panel
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
        if (rows.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          const step = event.key === 'ArrowDown' ? 1 : -1
          setActive(((index < 0 ? 0 : index) + step + rows.length) % rows.length)
        } else if (event.key === 'Enter' && index >= 0 && !(event.target instanceof HTMLButtonElement)) {
          event.preventDefault()
          onInsert(rows[index])
        }
      }}
      className="@container/mcp-panel as-skills-panel flex max-h-[min(420px,calc(100vh-220px))] min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[12px] border border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-hairline pr-2 pl-3">
        <IconSearch size={14} className="shrink-0 text-ink-3" />
        <input
          autoFocus
          value={query}
          spellCheck={false}
          aria-label={t('cap.composer.mcpSearch')}
          placeholder={t('cap.composer.mcpSearchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3 focus:ring-0"
        />
        <div role="radiogroup" aria-label={t('cap.composer.mcpFilter')} className="flex shrink-0 items-center gap-0.5">
          {(['all', 'enabled'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={filter === value}
              data-mcp-filter={value}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setFilter(value)}
              className={`h-6 rounded-md px-2 text-[11.5px] font-medium whitespace-nowrap tabular-nums transition-colors duration-[var(--motion-fast)] ${
                filter === value ? 'bg-(--as-active-bg) text-ink' : 'text-ink-3 hover:bg-(--as-hover-bg) hover:text-ink-2'
              }`}
            >
              {t(value === 'all' ? 'cap.composer.filterAll' : 'cap.composer.filterEnabled', { n: value === 'all' ? total : enabled })}
            </button>
          ))}
        </div>
      </div>

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {rows.length > 0 && (
          <div data-mcp-grid className="grid grid-cols-1 gap-2 @min-[680px]/mcp-panel:grid-cols-2">
            {rows.map((item, i) => {
              const highlighted = i === index
              const brief = mcpBrief(item)
              const driverEntry = activeDriverKind
                ? item.auth?.cliMatrix.find((entry) => entry.kind === activeDriverKind)
                : undefined
              const driverUnsupported = driverEntry?.support === 'unsupported'
              const needsAuth = !!item.auth?.needsAttention
              const expired = item.auth?.credentialStatus === 'expired'
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={-1}
                  data-mcp-index={i}
                  data-mcp-card
                  data-active={highlighted ? 'true' : 'false'}
                  onMouseMove={() => { if (i !== index) setActive(i) }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onInsert(item)}
                  className={`group/row flex min-w-0 cursor-default flex-col gap-1 rounded-[10px] border px-3 py-2.5 transition-[background-color,border-color,box-shadow,transform] duration-[var(--motion-fast)] ease-[var(--ease-desktop)] hover:-translate-y-px hover:shadow-[0_2px_8px_rgba(0,0,0,0.06)] motion-reduce:transform-none motion-reduce:transition-none ${
                    highlighted ? 'border-(--as-border-strong) bg-(--as-active-bg)' : 'border-(--as-border-hairline) bg-surface-2'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span aria-hidden data-mcp-dot className={`size-1.5 shrink-0 rounded-full ${item.enabled ? 'bg-(--as-switch-on)' : 'bg-ink-3/45'}`} />
                    <span className={`min-w-0 truncate text-[13px] leading-5 font-semibold ${item.enabled ? 'text-ink' : 'text-ink-2'}`}>{item.displayName || item.name}</span>
                    <span className="shrink-0 rounded-[4px] bg-(--as-hover-bg) px-1.5 py-px text-[10.5px] leading-4 text-ink-3">
                      {item.mcp?.transport ?? 'stdio'}
                    </span>
                    {driverUnsupported && (
                      <span
                        title={driverEntry?.unsupportedReason}
                        className="shrink-0 rounded-[4px] bg-fill px-1.5 py-px text-[10.5px] leading-4 whitespace-nowrap text-ink-3"
                      >
                        {t('cap.composer.unsupportedDriver')}
                      </span>
                    )}
                    {needsAuth && (
                      <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation()
                          onAuthorize?.(item)
                        }}
                        className={`shrink-0 rounded-[4px] px-1.5 py-px text-[10.5px] font-medium leading-4 whitespace-nowrap transition-colors ${
                          expired
                            ? 'bg-red-500/12 text-red-700 hover:bg-red-500/20 dark:text-red-400'
                            : 'bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-400'
                        }`}
                      >
                        {t(expired ? 'cap.auth.badgeExpired' : 'cap.auth.badgePending')}
                      </button>
                    )}
                    <span className="ml-auto flex shrink-0 items-center gap-1.5">
                      <PinStar pinned={item.pinned} visible={highlighted} onToggle={() => pin(item)} />
                      <Switch size="sm" on={item.enabled} label={t(item.enabled ? 'cap.disable' : 'cap.enable')} onChange={(next) => toggle(item, next)} />
                    </span>
                  </div>
                  <p data-mcp-brief title={brief} className="min-w-0 truncate pl-3.5 text-[12px] leading-[1.45] text-ink-3">
                    {brief || '\u00a0'}
                  </p>
                </div>
              )
            })}
          </div>
        )}
        {!rows.length && (
          <div className="flex flex-col items-start gap-2 px-2 py-2 text-[12px] text-ink-2">
            <span>{t(loading ? 'ext.quickLoading' : total ? 'ext.quickNoMatch' : 'cap.composer.mcpEmpty')}</span>
            {!loading && !total && (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onAdd}
                className="flex h-7 items-center gap-1 rounded-md bg-(--as-primary-btn-bg) px-2.5 text-[12px] font-medium text-(--as-primary-btn-fg)"
              >
                <IconPlus size={12} />{t('cap.composer.mcpAdd')}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-t border-hairline px-3">
        <div
          role="radiogroup"
          aria-label={t('cap.mcpProfile.label')}
          title={t('cap.mcpProfile.hint')}
          className="inline-flex shrink-0 items-center rounded-md bg-fill p-0.5"
        >
          {MCP_PROFILES.map((profile: McpProfile) => {
            const active = (data?.mcpProfile ?? DEFAULT_MCP_PROFILE) === profile
            return (
              <button
                key={profile}
                type="button"
                role="radio"
                aria-checked={active}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void setMcpProfile(profile).catch(fail)}
                className={`h-5 rounded px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors ${active ? 'bg-elevated text-ink' : 'text-ink-3 hover:text-ink-2'}`}
              >
                {t(`cap.mcpProfile.${profile}`)}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          data-skill-manage
          onMouseDown={(event) => event.preventDefault()}
          onClick={onManage}
          className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap text-ink-2 tabular-nums transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
        >
          {t('cap.composer.mcpFooter', { n: enabled })}
        </button>
      </div>
    </div>
  )
}
