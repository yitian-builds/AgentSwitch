import { useEffect, useMemo, useRef, useState } from 'react'
import type { CapabilityItem } from '@shared/capabilities'
import { useEscape } from '../lib/escStack'
import { matchesExtensionSearch } from '../lib/slashTrigger'
import { EXT_CAPABILITY_TONE } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { setCapabilityEnabled, setCapabilityPinned, useCapabilities } from '../state/capabilities'
import { t } from '../state/i18n'
import { Switch } from './common'
import { IconPlus, IconSearch, IconStar } from './icons'

/**
 * Composer `+ → MCP` panel: every MCP connector of the global capability library with an
 * instant on/off switch and a pin star. Toggles apply to every engine and account from the
 * next turn; nothing is written into a CLI's own config.
 */

/** MCP rows for the panel: pinned first, then enabled, then by name; filtered by query. */
export function composerMcpRows(items: readonly CapabilityItem[], query: string): CapabilityItem[] {
  const q = query.trim()
  return items
    .filter((item) => item.kind === 'mcp')
    .filter((item) => !q || matchesExtensionSearch(q, item.name, item.displayName, item.description, item.translatedDescription, item.pack, item.mcp?.command, item.mcp?.url))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
}

export function ComposerMcpPanel({ projectDir, onInsert, onManage, onAdd, onCancel, onDismiss }: {
  projectDir: string | null
  /** Reference the connector by name in the prompt. */
  onInsert: (item: CapabilityItem) => void
  onManage: () => void
  onAdd: () => void
  onCancel: () => void
  onDismiss: () => void
}) {
  const { toast } = useAppActions()
  const { data, loading } = useCapabilities(projectDir, true)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => composerMcpRows(data?.items ?? [], query), [data, query])
  const total = useMemo(() => (data?.items ?? []).filter((item) => item.kind === 'mcp').length, [data])
  const enabled = useMemo(() => (data?.items ?? []).filter((item) => item.kind === 'mcp' && item.enabled).length, [data])
  const index = rows.length ? Math.min(active, rows.length - 1) : -1

  useEffect(() => setActive(0), [query])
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
  const toggle = (item: CapabilityItem, next: boolean) => void setCapabilityEnabled(item.id, next).catch(fail)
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
      className="as-skills-panel flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[12px] border border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
        <IconSearch size={14} className="shrink-0 text-ink-3" />
        <input
          autoFocus
          value={query}
          spellCheck={false}
          aria-label={t('cap.composer.mcpSearch')}
          placeholder={t('cap.composer.mcpSearch')}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
        />
        <span className="shrink-0 text-[11px] text-ink-3">{t('cap.composer.mcpHint')}</span>
      </div>

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5">
        {rows.map((item, i) => {
          const highlighted = i === index
          const target = item.mcp?.transport === 'stdio' ? item.mcp?.command : item.mcp?.url
          return (
            <div
              key={item.id}
              data-mcp-index={i}
              data-active={highlighted ? 'true' : 'false'}
              onMouseMove={() => { if (i !== index) setActive(i) }}
              className={`group flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 transition-colors duration-[var(--motion-fast)] ${highlighted ? 'bg-(--as-active-bg)' : ''}`}
            >
              <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${item.enabled ? 'bg-ok' : 'bg-ink-3/40'}`} />
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onInsert(item)}
                className="flex min-w-0 flex-1 flex-col text-left"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className={`min-w-0 truncate text-[13px] font-medium ${item.enabled ? 'text-ink' : 'text-ink-2'}`}>{item.displayName || item.name}</span>
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] leading-none font-medium ${EXT_CAPABILITY_TONE.mcp.soft} ${EXT_CAPABILITY_TONE.mcp.text}`}>
                    {item.mcp?.transport ?? 'stdio'}
                  </span>
                </span>
                {(item.translatedDescription || item.description || target) && (
                  <span className="mt-0.5 truncate text-[12px] text-ink-3">{item.translatedDescription || item.description || target}</span>
                )}
              </button>
              <button
                type="button"
                aria-label={t(item.pinned ? 'ext.unpin' : 'ext.pin')}
                aria-pressed={item.pinned}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pin(item)}
                className={`grid size-6 shrink-0 place-items-center rounded-md hover:bg-fill ${item.pinned ? 'text-warn' : 'text-ink-3 opacity-0 group-hover:opacity-100 focus-visible:opacity-100'} ${highlighted ? 'opacity-100' : ''}`}
              >
                <IconStar size={13} filled={item.pinned} />
              </button>
              <Switch size="sm" on={item.enabled} label={t(item.enabled ? 'cap.disable' : 'cap.enable')} onChange={(next) => toggle(item, next)} />
            </div>
          )
        })}
        {!rows.length && (
          <div className="flex flex-col items-start gap-2 px-3 py-3 text-[12px] text-ink-2">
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

      <div className="flex h-9 shrink-0 items-center justify-end border-t border-hairline bg-surface-2 px-3">
        <button
          type="button"
          data-skill-manage
          onMouseDown={(event) => event.preventDefault()}
          onClick={onManage}
          className="shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap text-ink-2 tabular-nums transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
        >
          {t('cap.composer.mcpFooter', { n: enabled })}
        </button>
      </div>
    </div>
  )
}
