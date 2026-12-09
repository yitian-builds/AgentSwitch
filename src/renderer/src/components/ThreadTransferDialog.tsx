import { useEffect, useMemo, useRef, useState } from 'react'
import type { CommitImportRequest, ImportPreviewResult } from '@shared/transfer'
import type { ProfileKind } from '@shared/types'
import { btnRow, btnRowPrimary } from '../lib/ui'
import { useSettings } from '../state/settings'
import { useAppData } from '../state/AppContext'
import {
  localProjectsByName,
  threadMessageCount,
  useChat,
  type ExportedThread,
  type ImportConflictMode,
  type Thread
} from '../state/chat'
import { t } from '../state/i18n'
import { KindAvatar, Modal, ModalBody, ModalFooter } from './common'
import {
  applyVisibleSelection,
  buildExportProjectGroups,
  defaultExportCollapsedGroups,
  defaultExportSelection,
  filterExportProjectGroups,
  groupCheckState,
  isModifiedInLast7Days,
  selectOnlyToday,
  todayModifiedIds,
  toggleGroupSelection,
  type CheckState,
  type ExportTimeFilter
} from './exportDialogHelpers'
import { IconChat, IconChevronDown, IconChevronRight, IconFolder, IconSearch, IconX, Spinner } from './icons'

const pad = (n: number) => String(n).padStart(2, '0')
const fmtDate = (ts: number) => {
  const d = new Date(ts)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
export const todayStamp = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const folderBase = (p: string | null | undefined): string | null => {
  if (!p) return null
  return p.replace(/\/+$/, '').split('/').filter(Boolean).pop() || null
}

function TriStateCheckbox({
  state,
  disabled,
  ariaLabel,
  onChange
}: {
  state: CheckState
  disabled?: boolean
  ariaLabel?: string
  onChange: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'indeterminate'
  }, [state])
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={state === 'checked'}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-accent disabled:cursor-not-allowed"
    />
  )
}

type DiffKind = 'new' | 'newer' | 'older' | 'same'

function diffOf(item: ExportedThread, local: Thread | undefined): DiffKind {
  if (!local) return 'new'
  const impCount = item.thread.messages.length
  const locCount = threadMessageCount(local)
  if (item.thread.updatedAt > local.updatedAt) return 'newer'
  if (item.thread.updatedAt < local.updatedAt) return 'older'
  if (impCount > locCount) return 'newer'
  if (impCount < locCount) return 'older'
  return 'same'
}

export function ExportThreadsDialog({ onClose, onExport, busy }: {
  onClose: () => void
  onExport: (selected: Set<string>, includeAttachments: boolean) => void
  busy: boolean
}) {
  const { byId } = useAppData()
  const chat = useChat()
  const close = () => { if (!busy) onClose() }

  const [openedAt] = useState(() => Date.now())
  const threads = useMemo(
    () => chat.threads.filter((th) => !th.preview).sort((a, b) => b.updatedAt - a.updatedAt),
    [chat.threads]
  )
  const groups = useMemo(() => buildExportProjectGroups(threads), [threads])
  const [selected, setSelected] = useState<Set<string>>(() =>
    defaultExportSelection(threads, chat.activeId, openedAt)
  )
  const [timeFilter, setTimeFilter] = useState<ExportTimeFilter>('all')
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(() =>
    defaultExportCollapsedGroups(groups, openedAt)
  )
  const [includeAttachments, setIncludeAttachments] = useState(true)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const noProjectLabel = t('nav.noProject')
  const todayIds = useMemo(() => todayModifiedIds(threads, openedAt), [threads, openedAt])
  const last7dCount = useMemo(
    () => threads.filter((th) => isModifiedInLast7Days(th.updatedAt, openedAt)).length,
    [threads, openedAt]
  )
  const visibleGroups = useMemo(
    () => filterExportProjectGroups(groups, query, noProjectLabel, timeFilter, openedAt),
    [groups, query, noProjectLabel, timeFilter, openedAt]
  )
  const visibleIds = useMemo(
    () => visibleGroups.flatMap((g) => g.items.map((th) => th.id)),
    [visibleGroups]
  )
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds])
  const searching = query.trim().length > 0
  const isFiltered = searching || timeFilter !== 'all'
  const hiddenSelectedCount = useMemo(() => {
    if (!isFiltered) return 0
    let count = 0
    for (const id of selected) {
      if (!visibleIdSet.has(id)) count++
    }
    return count
  }, [isFiltered, selected, visibleIdSet])
  const allCollapsed = visibleGroups.length > 0 && visibleGroups.every((g) => collapsed.has(g.key))

  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const toggleGroup = (items: Thread[]) =>
    setSelected((prev) => toggleGroupSelection(items.map((it) => it.id), prev))

  const toggleCollapse = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const toggleExpandCollapseAll = () => {
    if (allCollapsed) {
      setCollapsed((prev) => {
        const next = new Set(prev)
        for (const g of visibleGroups) next.delete(g.key)
        return next
      })
    } else {
      setCollapsed((prev) => {
        const next = new Set(prev)
        for (const g of visibleGroups) next.add(g.key)
        return next
      })
    }
  }

  const handleTimeFilterChange = (next: ExportTimeFilter) => {
    setTimeFilter(next)
    if (next !== 'all') {
      setCollapsed(new Set())
    }
  }

  const handleSelectTodayOnly = () => {
    if (!todayIds.length) return
    setSelected(selectOnlyToday(threads, openedAt))
    if (timeFilter === 'all') {
      setCollapsed(defaultExportCollapsedGroups(groups, openedAt))
    } else {
      setCollapsed(new Set())
    }
  }

  const clearSearch = () => {
    setQuery('')
    searchInputRef.current?.focus()
  }

  const kindOf = (th: Thread): ProfileKind | null =>
    (th.driver.profileId ? byId(th.driver.profileId)?.kind : undefined) ??
    th.imported?.kind ??
    [...th.messages].reverse().find((m) => m.role === 'assistant')?.agent.kind ??
    null

  const timeFilterOptions: { id: ExportTimeFilter; label: string }[] = [
    { id: 'all', label: t('xfer.filterAll') },
    { id: 'today', label: t('xfer.filterToday', { n: todayIds.length }) },
    { id: '7d', label: t('xfer.filter7d', { n: last7dCount }) }
  ]

  return (
    <Modal size="md" label={t('xfer.exportTitle')} onClose={close} showClose={!busy} escClose={!busy} closeOnCmdW={!busy} backdropClose={!busy}>
      <p className="shrink-0 px-5 pt-2.5 pb-2 text-[12px] text-ink-3">{t('xfer.exportDesc')}</p>

      <div className="shrink-0 space-y-2 border-y border-hairline bg-surface-2 px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={t('xfer.exportTitle')}
            className="inline-flex shrink-0 items-center rounded-lg border border-hairline bg-surface p-0.5 text-[12px]"
          >
            {timeFilterOptions.map((opt) => {
              const active = timeFilter === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={busy}
                  onClick={() => handleTimeFilterChange(opt.id)}
                  className={`rounded-md px-2.5 py-1 whitespace-nowrap transition-colors tabular-nums disabled:opacity-50 ${
                    active ? 'bg-fill font-medium text-ink' : 'text-ink-3 hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>

          <div className="flex h-8 min-w-[160px] flex-1 items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 focus-within:border-accent">
            <IconSearch size={13} className="shrink-0 text-ink-3" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              disabled={busy}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('xfer.searchPlaceholder')}
              aria-label={t('xfer.searchPlaceholder')}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
            {query && !busy && (
              <button
                type="button"
                onClick={clearSearch}
                title={t('xfer.searchClear')}
                aria-label={t('xfer.searchClear')}
                className="-mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-3 hover:bg-fill hover:text-ink"
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <button
            type="button"
            disabled={busy || !todayIds.length}
            onClick={handleSelectTodayOnly}
            className="rounded-md px-2 py-0.5 font-medium text-accent transition-colors hover:bg-accent/10 disabled:cursor-not-allowed disabled:text-ink-3 disabled:opacity-45"
          >
            {t('xfer.selectTodayOnly')}
          </button>
          <span aria-hidden="true" className="mx-0.5 h-3 w-px shrink-0 bg-hairline" />
          <button
            type="button"
            disabled={busy || !visibleIds.length}
            onClick={() => setSelected((prev) => applyVisibleSelection(visibleIds, prev, true))}
            className="rounded-md px-2 py-0.5 text-ink-2 transition-colors hover:bg-fill hover:text-ink disabled:opacity-45"
          >
            {t('xfer.selectAll')}
          </button>
          <button
            type="button"
            disabled={busy || !visibleIds.length}
            onClick={() => setSelected((prev) => applyVisibleSelection(visibleIds, prev, false))}
            className="rounded-md px-2 py-0.5 text-ink-2 transition-colors hover:bg-fill hover:text-ink disabled:opacity-45"
          >
            {t('xfer.selectNone')}
          </button>
          {!searching && visibleGroups.length > 0 && (
            <>
              <span aria-hidden="true" className="mx-0.5 h-3 w-px shrink-0 bg-hairline" />
              <button
                type="button"
                disabled={busy}
                onClick={toggleExpandCollapseAll}
                className="rounded-md px-2 py-0.5 text-ink-2 transition-colors hover:bg-fill hover:text-ink disabled:opacity-45"
              >
                {allCollapsed ? t('xfer.expandAll') : t('xfer.collapseAll')}
              </button>
            </>
          )}
          <span className="min-w-2 flex-1" />
          <span className="shrink-0 whitespace-nowrap text-ink-3 tabular-nums">
            {t('xfer.selectedCount', { n: selected.size, total: threads.length })}
            {hiddenSelectedCount > 0 && (
              <span className="ml-1 text-ink-3">
                · {t('xfer.selectedOutsideFilter', { n: hiddenSelectedCount })}
              </span>
            )}
          </span>
        </div>
      </div>

      <ModalBody className="py-3">
        {!threads.length && (
          <div className="py-12 text-center text-[13px] text-ink-3">{t('xfer.emptyLocal')}</div>
        )}
        {threads.length > 0 && !visibleGroups.length && (
          <div className="flex flex-col items-center py-12 text-center">
            <div className="text-[13px] text-ink-3">
              {searching
                ? t('xfer.noMatch')
                : timeFilter === 'today'
                  ? t('xfer.noTodayChats')
                  : t('xfer.noRecentChats')}
            </div>
            <button
              type="button"
              onClick={searching ? clearSearch : () => handleTimeFilterChange('all')}
              className="mt-2.5 rounded-md bg-fill px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-fill-hover"
            >
              {searching ? t('xfer.searchClear') : t('xfer.showAllFilter')}
            </button>
          </div>
        )}
        <div className="space-y-2.5">
          {visibleGroups.map((g) => {
            const itemIds = g.items.map((it) => it.id)
            const checkState = groupCheckState(itemIds, selected)
            const checkedCount = itemIds.filter((id) => selected.has(id)).length
            const isCollapsed = !searching && collapsed.has(g.key)
            const label = g.name ?? noProjectLabel
            return (
              <div key={g.key}>
                <div className="flex items-center gap-2 rounded-[8px] bg-surface-2 px-3 py-1.5 select-none">
                  <TriStateCheckbox
                    state={checkState}
                    disabled={busy}
                    ariaLabel={label}
                    onChange={() => toggleGroup(g.items)}
                  />
                  <button
                    type="button"
                    disabled={searching}
                    aria-expanded={!isCollapsed}
                    title={g.dir ?? undefined}
                    onClick={() => toggleCollapse(g.key)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left disabled:cursor-default"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-ink-3">
                      {isCollapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
                    </span>
                    <IconFolder size={14} className="shrink-0 text-ink-3" />
                    <span className="min-w-0 truncate text-[13px] font-semibold text-ink">{label}</span>
                    {g.disambiguator && (
                      <span className="shrink-0 rounded bg-fill px-1.5 py-px text-[11px] font-normal text-ink-3">
                        {g.disambiguator}
                      </span>
                    )}
                    <span className="min-w-2 flex-1" />
                    <span className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3 tabular-nums">
                      {checkedCount}/{g.items.length}
                    </span>
                  </button>
                </div>
                {!isCollapsed && (
                  <div className="divide-y divide-hairline">
                    {g.items.map((th) => {
                      const k = kindOf(th)
                      const count = threadMessageCount(th)
                      return (
                        <label
                          key={th.id}
                          className="flex cursor-pointer items-center gap-2.5 py-2 pr-3 pl-8 transition-colors hover:bg-fill select-none"
                        >
                          <input
                            type="checkbox"
                            checked={selected.has(th.id)}
                            disabled={busy}
                            onChange={() => toggleOne(th.id)}
                            className="h-3.5 w-3.5 shrink-0 accent-accent"
                          />
                          <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                            {k ? (
                              <KindAvatar kind={k} size={16} />
                            ) : (
                              <span
                                className="flex h-4 w-4 items-center justify-center rounded-[4px] bg-fill text-ink-3"
                                aria-hidden="true"
                              >
                                <IconChat size={11} />
                              </span>
                            )}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[13px] text-ink" title={th.title}>
                            {th.title}
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3 tabular-nums">
                            {t('xfer.msgCount', { n: count })}
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3 tabular-nums">
                            {fmtDate(th.updatedAt)}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </ModalBody>

      <ModalFooter>
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 select-none">
            <input
              type="checkbox"
              checked={includeAttachments}
              disabled={busy}
              onChange={(e) => setIncludeAttachments(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
            />
            <span className="min-w-0">
              <span className="block text-[12.5px] leading-tight font-medium text-ink">
                {t('xfer.includeAttachments')}
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-ink-3">
                {t('xfer.includeAttachmentsHint')}
              </span>
            </span>
          </label>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={close} disabled={busy} className={btnRow}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={() => onExport(selected, includeAttachments)}
              disabled={!selected.size || busy}
              className={btnRowPrimary}
            >
              {busy ? (
                <>
                  <Spinner size={12} />
                  <span>{t('xfer.exportingBtn')}</span>
                </>
              ) : (
                t('xfer.exportBtn', { n: selected.size })
              )}
            </button>
          </div>
        </div>
      </ModalFooter>
    </Modal>
  )
}

export function ImportThreadsDialog({ preview, onClose, onImport }: {
  preview: ImportPreviewResult
  onClose: () => void
  onImport: (request: CommitImportRequest, conflictMode: ImportConflictMode, selectedCount: number) => void
}) {
  const { bundle, filePath, kind, manifest } = preview
  const chat = useChat()
  const developer = useSettings().uiMode === 'developer'

  const localById = useMemo(() => new Map(chat.threads.filter((th) => !th.preview).map((th) => [th.id, th])), [chat.threads])

  const analyzed = useMemo(
    () =>
      bundle.threads.map((item) => {
        const local = localById.get(item.thread.id)
        return { item, local, diff: diffOf(item, local) }
      }),
    [bundle.threads, localById]
  )

  // Default: only select 'new' and 'newer' (never accidentally overwrite newer local threads!)
  const [selected, setSelected] = useState<Set<string>>(() => new Set(analyzed.filter((a) => a.diff === 'new' || a.diff === 'newer').map((a) => a.item.thread.id)))
  const [conflictMode, setConflictMode] = useState<ImportConflictMode>('replace')

  // Project folder mapping by basename (auto-matched from local threads' projectDir)
  const knownLocal = useMemo(() => localProjectsByName(), [])
  const [projectMap, setProjectMap] = useState<Record<string, string | null>>(() => {
    const out: Record<string, string | null> = Object.create(null)
    for (const { item } of analyzed) {
      if (item.projectName && !(item.projectName in out)) {
        out[item.projectName] = knownLocal[item.projectName] ?? null
      }
    }
    return out
  })

  const groups = useMemo(() => {
    const map = new Map<string, { name: string | null; sourceDir: string | null; entries: typeof analyzed }>()
    for (const a of analyzed) {
      const key = a.item.projectName ?? ''
      const cur = map.get(key)
      if (cur) cur.entries.push(a)
      else map.set(key, { name: a.item.projectName, sourceDir: a.item.sourceProjectDir, entries: [a] })
    }
    return [...map.values()]
  }, [analyzed])

  const pickProjectDir = async (name: string) => {
    const picked = await window.agentswitch.sys.pickProject(projectMap[name] ?? undefined)
    if (picked) setProjectMap((m) => ({ ...m, [name]: picked }))
  }

  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const toggleGroup = (entries: typeof analyzed) =>
    setSelected((prev) => toggleGroupSelection(entries.map((e) => e.item.thread.id), prev))

  const selectedEntries = analyzed.filter((a) => selected.has(a.item.thread.id))
  const existingSelected = selectedEntries.filter((a) => a.diff !== 'new')
  const olderSelectedCount = selectedEntries.filter((a) => a.diff === 'older').length

  const badge = (diff: DiffKind) => {
    if (diff === 'new') return <span className="shrink-0 rounded bg-ok-soft px-1.5 py-px text-[11px] font-medium text-ok">{t('xfer.statusNew')}</span>
    if (diff === 'newer') return <span className="shrink-0 rounded bg-accent/12 px-1.5 py-px text-[11px] font-medium text-accent">{t('xfer.statusNewer')}</span>
    if (diff === 'older') return <span className="shrink-0 rounded bg-warn-soft px-1.5 py-px text-[11px] font-medium text-warn">{t('xfer.statusOlder')}</span>
    return <span className="shrink-0 rounded bg-fill px-1.5 py-px text-[11px] text-ink-3">{t('xfer.statusSame')}</span>
  }

  return (
    <Modal size="md" label={t('xfer.importTitle')} onClose={onClose}>
      <p className="shrink-0 truncate px-5 py-2 font-mono text-[11.5px] text-ink-3 tabular-nums" title={filePath}>
        {developer ? filePath : folderBase(filePath)} · {fmtDate(bundle.exportedAt)} · {kind === 'zip' && manifest ? t('xfer.archiveAttachments', { n: manifest.attachments.packedCount }) : t('xfer.legacyJson')}
      </p>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-y border-hairline bg-surface-2 px-5 py-2 text-[12px]">
        <button
          onClick={() => setSelected(new Set(analyzed.filter((a) => a.diff === 'new' || a.diff === 'newer').map((a) => a.item.thread.id)))}
          className="rounded-md px-2 py-0.5 font-medium text-accent hover:bg-accent/10"
        >
          {t('xfer.selectRecommended')}
        </button>
        <button onClick={() => setSelected(new Set(analyzed.map((a) => a.item.thread.id)))} className="rounded-md px-2 py-0.5 text-ink-2 hover:bg-fill hover:text-ink">
          {t('xfer.selectAll')}
        </button>
        <button onClick={() => setSelected(new Set())} className="rounded-md px-2 py-0.5 text-ink-2 hover:bg-fill hover:text-ink">
          {t('xfer.selectNone')}
        </button>
        <span className="flex-1" />
        <span className="shrink-0 whitespace-nowrap tabular-nums text-ink-3">{t('xfer.selectedCount', { n: selected.size, total: analyzed.length })}</span>
      </div>

      <ModalBody>
        {!analyzed.length && <div className="py-12 text-center text-[13px] text-ink-3">{t('xfer.emptyBundle')}</div>}
        {groups.map((g) => {
          const entryIds = g.entries.map((e) => e.item.thread.id)
          const checkedCount = entryIds.filter((id) => selected.has(id)).length
          const checkState = groupCheckState(entryIds, selected)
          const mapped = g.name ? (projectMap[g.name] ?? null) : null
          return (
            <div key={g.name ?? '_'} className="mb-3">
              <div className="flex flex-wrap items-center gap-2 rounded-[8px] bg-surface-2 px-3 py-2">
                <label className="flex cursor-pointer items-center gap-2 select-none">
                  <TriStateCheckbox state={checkState} onChange={() => toggleGroup(g.entries)} />
                  <IconFolder size={14} className="shrink-0 text-ink-3" />
                  <span className="text-[13px] font-semibold text-ink">{g.name ?? t('nav.noProject')}</span>
                </label>
                {g.name && (
                  <>
                    {mapped ? (
                      <span className="min-w-0 flex-1 truncate px-2 py-0.5 text-[11px] text-ok" title={mapped}>
                        {t('xfer.matchedDir', { dir: developer ? mapped : folderBase(mapped) ?? mapped })}
                      </span>
                    ) : (
                      <span className="min-w-0 flex-1 truncate px-2 py-0.5 text-[11px] text-warn">
                        {t('xfer.unmatchedDir')}
                      </span>
                    )}
                    <button
                      onClick={() => void pickProjectDir(g.name!)}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-accent hover:bg-accent/10"
                    >
                      {mapped ? t('xfer.changeDir') : t('xfer.pickDir')}
                    </button>
                  </>
                )}
                {!g.name && <span className="flex-1" />}
                <span className="shrink-0 text-[11.5px] text-ink-3 tabular-nums">
                  {checkedCount}/{g.entries.length}
                </span>
              </div>
              <div className="divide-y divide-hairline">
                {g.entries.map(({ item, local, diff }) => {
                  const th = item.thread
                  const on = selected.has(th.id)
                  return (
                    <label key={th.id} className={`flex cursor-pointer items-center gap-2.5 py-2 pr-3 pl-8 hover:bg-fill select-none ${diff === 'same' && !on ? 'opacity-65' : ''}`}>
                      <input type="checkbox" checked={on} onChange={() => toggleOne(th.id)} className="h-3.5 w-3.5 shrink-0 accent-accent" />
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        {item.driverKind ? (
                          <KindAvatar kind={item.driverKind} size={16} />
                        ) : (
                          <span className="flex h-4 w-4 items-center justify-center rounded-[4px] bg-fill text-ink-3" aria-hidden="true">
                            <IconChat size={11} />
                          </span>
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-ink">{th.title}</span>
                        <span className="block truncate text-[11px] text-ink-3 tabular-nums">
                          {t('xfer.importMeta', { n: th.messages.length, time: fmtDate(th.updatedAt) })}
                          {local ? ` · ${t('xfer.localMeta', { n: threadMessageCount(local), time: fmtDate(local.updatedAt) })}` : ''}
                        </span>
                      </span>
                      {badge(diff)}
                    </label>
                  )
                })}
              </div>
            </div>
          )
        })}
      </ModalBody>

      <ModalFooter>
        {existingSelected.length > 0 && (
          <div className="flex w-full flex-wrap items-center gap-3 text-[12px]">
            <span className="text-ink-3">{t('xfer.conflictLabel')}</span>
            <label className="flex cursor-pointer items-center gap-1.5 text-ink">
              <input type="radio" name="conflictMode" checked={conflictMode === 'replace'} onChange={() => setConflictMode('replace')} className="accent-accent" />
              {t('xfer.conflictReplace')}
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-ink">
              <input type="radio" name="conflictMode" checked={conflictMode === 'duplicate'} onChange={() => setConflictMode('duplicate')} className="accent-accent" />
              {t('xfer.conflictDuplicate')}
            </label>
          </div>
        )}
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {olderSelectedCount > 0 && conflictMode === 'replace' && (
            <span className="min-w-0 flex-1 text-[11.5px] font-medium text-warn">{t('xfer.olderWarn', { n: olderSelectedCount })}</span>
          )}
          {!(olderSelectedCount > 0 && conflictMode === 'replace') && <span className="flex-1" />}
          <button onClick={onClose} className={btnRow}>
            {t('common.cancel')}
          </button>
          <button
            onClick={() => onImport({ filePath, selectedThreadIds: [...selected], projectMap }, conflictMode, selectedEntries.length)}
            disabled={!selectedEntries.length}
            className={btnRowPrimary}
          >
            {t('xfer.importBtn', { n: selectedEntries.length })}
          </button>
        </div>
      </ModalFooter>
    </Modal>
  )
}
