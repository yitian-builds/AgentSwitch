import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MsgKey } from '@shared/i18n'
import type { ExtOverview } from '@shared/types'
import { useEscape } from '../lib/escStack'
import { extensionPack, extensionPackLabel, extensionPinKey, type CommandMenuGroupId, type QuickCapabilityItem } from '../lib/slashTrigger'
import { SKILL_CHIP_ALL, skillPickerChips, skillsPickerView } from '../lib/skillsPicker'
import { displayExtDescription, useShowOriginalDesc } from '../state/extensions'
import { t, useI18n } from '../state/i18n'
import { PinStar } from './PinStar'
import { IconSearch } from './icons'

/**
 * Composer `+ → 添加技能 (Skills)` picker: enabled skills of the global library as a card grid
 * (2 columns from 720px of panel width), narrowed by search and filter chips. It shares the MCP
 * panel's frame, star slot and footer so both composer panels read as one family.
 */

const GROUP_LABEL: Record<Exclude<CommandMenuGroupId, 'results'>, MsgKey> = {
  favorites: 'cap.composer.groupPinned',
  project: 'cap.composer.groupProject',
  quickActions: 'cap.composer.groupEnabled',
  globalAndBuiltin: 'cap.composer.groupEnabled'
}

export function ComposerSkillsPanel({ overview, loading, pins, recentIds, simple, enabledCount, onPick, onSetPin, onManage, onCancel, onDismiss }: {
  overview: ExtOverview | null
  loading: boolean
  pins: string[]
  recentIds: string[]
  simple: boolean
  /** Enabled skills in the global library (footer count). */
  enabledCount: number
  onPick: (entry: QuickCapabilityItem) => void
  onSetPin: (pinKey: string, pinned: boolean) => void
  onManage: () => void
  onCancel: () => void
  onDismiss: () => void
}) {
  const { locale } = useI18n()
  const preferOriginal = useShowOriginalDesc()
  const original = !simple && preferOriginal
  const [query, setQuery] = useState('')
  const [chip, setChip] = useState(SKILL_CHIP_ALL)
  const [active, setActive] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)

  const chips = useMemo(
    () => skillPickerChips(overview, pins, locale, { all: t('cap.composer.chipAll'), pinned: t('cap.composer.chipPinned'), project: t('cap.composer.groupProject') }),
    [overview, pins, locale]
  )
  const chipId = chips.some((c) => c.id === chip) ? chip : SKILL_CHIP_ALL
  const view = useMemo(() => skillsPickerView(overview, { query, chip: chipId, pins, recentIds, locale }), [overview, query, chipId, pins, recentIds, locale])
  const { flat, groups, searching } = view
  const index = flat.length ? Math.min(active, flat.length - 1) : -1
  const rowIndex = useMemo(() => new Map(flat.map((entry, i) => [entry, i])), [flat])

  useEffect(() => setActive(0), [query, chipId])
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [query, chipId])
  useEffect(() => {
    if (index > 0) list.current?.querySelector<HTMLElement>(`[data-skill-index="${index}"]`)?.scrollIntoView({ block: 'nearest' })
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

  const renderCard = (entry: QuickCapabilityItem) => {
    if (entry.type !== 'skills') return null
    const i = rowIndex.get(entry)!
    const highlighted = i === index
    const pinKey = extensionPinKey(entry)
    const pinned = pins.includes(pinKey)
    const pack = extensionPackLabel(extensionPack(entry.item), locale)
    const description = displayExtDescription(entry.item, original)
    return (
      <div
        key={pinKey}
        role="button"
        tabIndex={-1}
        data-skill-index={i}
        data-skill-card
        data-active={highlighted ? 'true' : 'false'}
        onMouseMove={() => { if (i !== index) setActive(i) }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onPick(entry)}
        className={`group/row flex min-w-0 cursor-default flex-col gap-1 rounded-[10px] border px-3 py-2.5 transition-[background-color,border-color,box-shadow,transform] duration-[var(--motion-fast)] ease-[var(--ease-desktop)] hover:-translate-y-px hover:shadow-[0_2px_8px_rgba(0,0,0,0.06)] motion-reduce:transform-none motion-reduce:transition-none ${
          highlighted ? 'border-(--as-border-strong) bg-(--as-active-bg)' : 'border-(--as-border-hairline) bg-surface-2'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] leading-5 font-medium text-ink">{entry.item.insert}</span>
          {pack && (
            <span data-skill-badge title={pack} className="max-w-[45%] shrink-0 truncate rounded-[4px] bg-(--as-hover-bg) px-1.5 py-px text-[10.5px] leading-4 text-ink-3">
              {pack}
            </span>
          )}
          <PinStar pinned={pinned} visible={highlighted} onToggle={() => onSetPin(pinKey, !pinned)} />
        </div>
        {description && (
          <p data-skill-desc className="text-[12px] leading-[1.45] break-words whitespace-normal text-ink-3 [overflow-wrap:anywhere]">{description}</p>
        )}
      </div>
    )
  }

  return (
    <div
      ref={root}
      data-composer-skills-panel
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.metaKey || event.ctrlKey || event.altKey) return
        if (flat.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          const step = event.key === 'ArrowDown' ? 1 : -1
          setActive(((index < 0 ? 0 : index) + step + flat.length) % flat.length)
        } else if (event.key === 'Enter' && index >= 0 && !(event.target instanceof HTMLButtonElement)) {
          event.preventDefault()
          onPick(flat[index])
        }
      }}
      className="@container/skills-panel as-skills-panel flex max-h-[min(420px,calc(100vh-220px))] min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[12px] border border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      <div className="flex h-[42px] shrink-0 items-center gap-2 px-3">
        <IconSearch size={14} className="shrink-0 text-ink-3" />
        <input
          autoFocus
          value={query}
          spellCheck={false}
          aria-label={t('cap.composer.skillsSearch')}
          placeholder={t('cap.composer.skillsSearch')}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3 focus:ring-0"
        />
      </div>

      <div
        role="radiogroup"
        aria-label={t('cap.composer.chipsLabel')}
        data-skill-chips
        onWheel={(event) => {
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY
        }}
        className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden border-b border-hairline px-3 pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {chips.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={chipId === c.id}
            data-skill-chip={c.id}
            disabled={!c.count && c.id !== SKILL_CHIP_ALL}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setChip(c.id)}
            className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] whitespace-nowrap transition-colors duration-[var(--motion-fast)] disabled:opacity-40 ${
              chipId === c.id ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
            }`}
          >
            <span className="max-w-[160px] truncate">{c.label}</span>
            <span className="text-ink-3 tabular-nums">{c.count}</span>
          </button>
        ))}
      </div>

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {groups.map((group) => (
          <section key={group.id} className="mt-2 first:mt-0">
            {!searching && group.id !== 'results' && (
              <div className="px-1 pb-1.5 text-[11px] leading-normal font-medium text-ink-3 select-none">{t(GROUP_LABEL[group.id])}</div>
            )}
            <div data-skill-grid className="grid grid-cols-1 gap-2 @min-[720px]/skills-panel:grid-cols-2">
              {group.items.map(renderCard)}
            </div>
          </section>
        ))}
        {!flat.length && (
          <div className="px-2 py-2 text-[12px] text-ink-2">
            {t(loading ? 'ext.quickLoading' : query.trim() || chipId !== SKILL_CHIP_ALL ? 'ext.quickNoMatch' : 'ext.quickEmpty')}
          </div>
        )}
      </div>

      <div data-skill-footer className="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-hairline px-3">
        <span className="min-w-0 truncate text-[11.5px] text-ink-3 @max-[420px]/skills-panel:hidden">{t('cap.composer.skillsHint')}</span>
        <button
          type="button"
          data-skill-manage
          onMouseDown={(event) => event.preventDefault()}
          onClick={onManage}
          className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap text-ink-2 tabular-nums transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
        >
          {t('cap.composer.skillsFooter', { n: enabledCount })}
        </button>
      </div>
    </div>
  )
}
