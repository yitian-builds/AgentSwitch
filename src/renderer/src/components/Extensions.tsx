import { getModeCopyKey, type UiMode } from '../lib/uiMode'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useEscape } from '../lib/escStack'
import { EXT_CAPABILITY_TONE } from '../lib/ui'
import {
  capabilityLabel, extensionPack, extensionPackLabel, extensionPinKey, isEverydayCapability,
  type CommandMenuGroupId, type CommandMenuView, type QuickCapabilityItem
} from '../lib/slashTrigger'
import type { Locale, MsgKey } from '@shared/i18n'
import type { ExtSource, ProfileKind, RuleScope } from '@shared/types'
import { displayExtDescription, togglePin, useShowOriginalDesc } from '../state/extensions'
import { t, useI18n } from '../state/i18n'
import { IconChevronDown, IconSearch, IconSlash, IconStar } from './icons'

const SOURCE_KEY = { project: 'ext.src.project', global: 'ext.src.global', plugin: 'ext.src.plugin', builtin: 'ext.src.builtin' } as const
export const sourceLabel = (s: ExtSource): string => t(SOURCE_KEY[s])
const SCOPE_KEY: Record<RuleScope, MsgKey> = { managed: 'ext.scope.managed', global: 'ext.src.global', project: 'ext.src.project', plugin: 'ext.src.plugin' }
export function QuickSkillsButton({ open, onToggle, uiMode = 'developer' }: { open: boolean; onToggle: () => void; uiMode?: UiMode }) {
  const label = t(getModeCopyKey(uiMode, 'skills'))
  return (
    <button
      type="button"
      data-quick-skills-toggle
      aria-expanded={open}
      aria-label={label}
      title={`${label} · ${t('ext.quickSkillsTip')}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onToggle}
      className={`flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-[12.5px] font-medium whitespace-nowrap transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] @min-[560px]/chat-pane:px-2 ${open ? 'bg-black/[0.05] text-ink dark:bg-white/[0.07]' : 'text-ink-2'}`}
    >
      <IconSlash size={13} className="shrink-0" />
      <span className="hidden @min-[560px]/chat-pane:inline">{label}</span>
    </button>
  )
}

function CapabilityPin({ kind, pinKey, pinned, onToggle, onSet, className = '' }: {
  kind?: ProfileKind
  pinKey: string
  pinned: boolean
  onToggle?: () => void
  /** Global pin handler (capability library); replaces the per-CLI pin store when given. */
  onSet?: (pinKey: string, pinned: boolean) => void
  className?: string
}) {
  return (
    <button
      type="button"
      aria-label={t(pinned ? 'ext.unpin' : 'ext.pin')}
      aria-pressed={pinned}
      disabled={pinKey.length >= 240}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        onToggle?.()
        if (onSet) onSet(pinKey, !pinned)
        else if (kind) togglePin(kind, pinKey)
      }}
      className={`shrink-0 rounded-md p-1 hover:bg-fill disabled:opacity-40 ${pinned ? 'text-warn' : 'text-ink-2'} ${className}`}
    >
      <IconStar size={14} filled={pinned} />
    </button>
  )
}

function capabilitySubtitle(entry: QuickCapabilityItem, original: boolean): string {
  const { type, item } = entry
  if (type === 'skills' || type === 'agents' || type === 'plugins') return displayExtDescription(item, original)
  if (type === 'mcp') return item.command || item.url || item.transport
  if (type === 'rules') return t(SCOPE_KEY[item.scope])
  return item.summary
}

const TYPE_BADGE_KEY = {
  skills: 'ext.badge.skill', agents: 'ext.badge.agent', plugins: 'ext.badge.plugin',
  mcp: 'ext.badge.mcp', rules: 'ext.badge.rule', hooks: 'ext.badge.hook'
} as const satisfies Record<QuickCapabilityItem['type'], MsgKey>

const CMD_GROUP_LABEL_KEY: Record<Exclude<CommandMenuGroupId, 'results'>, MsgKey> = {
  favorites: 'ext.cmdGroupFavorites',
  project: 'ext.cmdGroupProject',
  quickActions: 'ext.cmdGroupQuick',
  globalAndBuiltin: 'ext.cmdGroupGlobalBuiltin'
}

function CapabilityTypeDot({ type }: { type: QuickCapabilityItem['type'] }) {
  return <span aria-hidden className={`size-1.5 shrink-0 rounded-full bg-current ${EXT_CAPABILITY_TONE[type].text}`} />
}

function capabilitySourceBadge(entry: QuickCapabilityItem, locale: Locale): string {
  const { type, item } = entry
  if (type === 'skills') {
    if (item.source === 'builtin') return t('ext.src.builtin')
    const pack = extensionPack(item)
    return extensionPackLabel(pack, locale)
  }
  if (type === 'agents') return item.plugin || t(TYPE_BADGE_KEY[type])
  if (type === 'plugins') return item.marketplace || t(TYPE_BADGE_KEY[type])
  if (type === 'mcp') return t('ext.badge.mcp')
  if (type === 'rules') return t(SCOPE_KEY[item.scope])
  return t('ext.badge.hook')
}

export function QuickSkillsPopover({
  uiMode = 'developer', advancedOpen = false, advancedCount = 0, onToggleAdvanced,
  mode, query, menu,
  kind, pins, loading, active, onQuery, onPick, onHover, onDismiss, onCancel, onManage,
  onSetPin, groupLabels, footerLabel
}: {
  uiMode?: UiMode
  advancedOpen?: boolean
  advancedCount?: number
  onToggleAdvanced?: () => void
  mode: 'inline' | 'picker'
  query: string
  menu: CommandMenuView
  kind: ProfileKind | undefined
  pins: string[]
  loading: boolean
  active: number
  onQuery: (query: string) => void
  onPick: (entry: QuickCapabilityItem) => void
  onHover: (index: number) => void
  onDismiss: () => void
  onCancel: () => void
  onManage: () => void
  /** Global pin toggle (capability library). */
  onSetPin?: (pinKey: string, pinned: boolean) => void
  /** Per-picker group titles (e.g. the Skills picker). */
  groupLabels?: Partial<Record<Exclude<CommandMenuGroupId, 'results'>, MsgKey>>
  /** Footer link text; shown in both UI modes when set. */
  footerLabel?: string
}) {
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const picker = mode === 'picker'
  const simple = uiMode === 'simple'
  const { locale } = useI18n()
  const preferOriginal = useShowOriginalDesc()
  const original = !simple && preferOriginal
  const { totalCount, searching, groups, flat } = menu
  const activeIndex = flat.length ? Math.min(Math.max(0, active), flat.length - 1) : -1
  const selected = activeIndex >= 0 ? flat[activeIndex] : undefined
  const rowIndices = new Map(flat.map((item, index) => [item, index]))

  useLayoutEffect(() => {
    const el = list.current
    if (el) el.scrollTop = 0
  }, [query])

  const hasMountedList = useRef(false)
  useEffect(() => {
    const el = list.current
    if (!el) return
    if (activeIndex <= 0) {
      if (el.scrollTop !== 0) el.scrollTop = 0
      hasMountedList.current = true
      return
    }
    if (!hasMountedList.current) {
      hasMountedList.current = true
      return
    }
    el.querySelector<HTMLElement>(`[data-skill-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, flat])
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || root.current?.contains(target) || target.closest('[data-quick-skills-toggle]')) return
      onDismiss()
    }
    window.addEventListener('pointerdown', outside)
    return () => window.removeEventListener('pointerdown', outside)
  }, [onDismiss])
  useEscape(onCancel, picker, onCancel)

  const renderRow = (entry: QuickCapabilityItem) => {
    const index = rowIndices.get(entry)!
    const pinKey = extensionPinKey(entry)
    const starred = pins.includes(pinKey)
    const description = capabilitySubtitle(entry, original)
    const label = simple && entry.type === 'skills' && entry.item.insert === '/compact' ? t('mode.compact') : capabilityLabel(entry)
    const highlighted = index === activeIndex
    const badge = capabilitySourceBadge(entry, locale)
    const typeLabel = entry.type !== 'skills' ? t(TYPE_BADGE_KEY[entry.type]) : null
    const showSourceBadge = !simple && !!badge && badge !== typeLabel
    return (
      <div
        key={`${pinKey}:${index}`}
        data-skill-index={index}
        data-active={highlighted ? 'true' : 'false'}
        onMouseMove={() => {
          if (index !== activeIndex) onHover(index)
        }}
        className={`group flex min-w-0 items-start gap-2 rounded-lg px-3 py-2 transition-colors ${
          highlighted ? 'bg-(--as-active-bg)' : ''
        }`}
      >
        <button
          type="button"
          aria-pressed={highlighted}
          onFocus={() => {
            if (index !== activeIndex) onHover(index)
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(entry)}
          className="flex min-w-0 flex-1 flex-col text-left"
        >
          <div className="flex w-full min-w-0 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <CapabilityTypeDot type={entry.type} />
              <span className={`min-w-0 truncate text-[13px] leading-[1.35] font-medium text-ink ${entry.type === 'skills' || entry.type === 'rules' ? 'font-mono' : ''}`}>
                {label}
              </span>
              {!simple && typeLabel && (
                <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] leading-none font-medium ${EXT_CAPABILITY_TONE[entry.type].soft} ${EXT_CAPABILITY_TONE[entry.type].text}`}>
                  {typeLabel}
                </span>
              )}
            </div>
            {showSourceBadge && (
              <span
                data-skill-badge
                className="shrink-0 max-w-[120px] truncate rounded bg-(--as-hover-bg) px-1.5 py-0.5 text-[11px] leading-none text-ink-3 @min-[560px]/skills-popover:max-w-[240px]"
              >
                {badge}
              </span>
            )}
          </div>
          {description && (
            <p
              data-skill-desc
              className="mt-1 pl-[14px] text-[12px] leading-[1.5] text-ink-3 whitespace-normal break-words"
            >
              {description}
            </p>
          )}
        </button>
        {(kind || onSetPin) && (
          <div data-pin-slot className="flex h-5 w-5 shrink-0 items-center justify-center">
            <CapabilityPin
              kind={kind}
              pinKey={pinKey}
              pinned={starred}
              onSet={onSetPin}
              className={`flex h-5 w-5 items-center justify-center !p-0 transition-opacity ${
                starred || highlighted
                  ? 'opacity-100 pointer-events-auto'
                  : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto'
              }`}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      ref={root}
      data-quick-skills-popover
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (!picker && event.key === 'Escape') {
          event.preventDefault()
          onCancel()
          return
        }
        if (event.metaKey || event.ctrlKey || event.altKey) return
        if (flat.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          const direction = event.key === 'ArrowDown' ? 1 : -1
          const base = activeIndex < 0 ? 0 : activeIndex
          onHover((base + direction + flat.length) % flat.length)
        } else if (event.key === 'Enter' && selected && !(event.target instanceof HTMLButtonElement)) {
          event.preventDefault()
          onPick(selected)
        }
      }}
      className="@container/skills-popover as-skills-panel flex min-h-0 flex-1 w-full flex-col overflow-hidden rounded-[12px] border border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      {picker && (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
          <IconSearch size={14} className="shrink-0 text-ink-3" />
          <input
            autoFocus
            value={query}
            aria-label={t(simple ? 'mode.skillsSearch' : 'ext.quickSearchPlaceholder')}
            placeholder={t(simple ? 'mode.skillsSearch' : 'ext.quickSearchPlaceholder')}
            spellCheck={false}
            onChange={(event) => onQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
          />
        </div>
      )}

      <div ref={list} tabIndex={-1} className="as-skills-list min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-pt-1.5 px-1.5 py-1.5">
        {simple ? (
          <>
            {flat.filter(isEverydayCapability).map(renderRow)}
            {advancedCount > 0 && (
              <div className="mt-1 border-t border-hairline pt-1">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onToggleAdvanced}
                  className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-[12px] text-ink-2 hover:bg-(--as-hover-bg)"
                >
                  <IconChevronDown size={12} className={`process-chevron ${advancedOpen ? 'rotate-180' : ''}`} />
                  {t('mode.advancedTools')}
                </button>
                {advancedOpen && flat.filter((entry) => !isEverydayCapability(entry)).map(renderRow)}
              </div>
            )}
          </>
        ) : searching ? (
          <div className="space-y-0.5">{flat.map(renderRow)}</div>
        ) : (
          groups.map((group) => (
            <div key={group.id} className="mt-2 first:mt-0">
              {group.id !== 'results' && (
                <div className="px-3 py-1.5 text-[11px] leading-normal font-medium text-ink-3 select-none">
                  {t(groupLabels?.[group.id] ?? CMD_GROUP_LABEL_KEY[group.id])}
                </div>
              )}
              <div className="space-y-0.5">{group.items.map(renderRow)}</div>
            </div>
          ))
        )}
        {!flat.length && !advancedCount && (
          <div className="px-3 py-3 text-[12px] text-ink-2">
            {t(loading ? 'ext.quickLoading' : searching ? 'ext.quickNoMatch' : 'ext.quickEmpty')}
          </div>
        )}
      </div>

      {(!simple || footerLabel) && (
        <div
          data-skill-footer
          className="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-hairline bg-surface-2 px-3"
        >
          {!simple && (
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-3 @max-[360px]/skills-popover:hidden">
              {t('ext.quickShortcutHint')}
            </span>
          )}
          <button
            type="button"
            data-skill-manage
            onMouseDown={(event) => event.preventDefault()}
            onClick={onManage}
            className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap text-ink-2 tabular-nums transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
          >
            {footerLabel ?? t('ext.browseAllCount', { n: totalCount })}
          </button>
        </div>
      )}
    </div>
  )
}

