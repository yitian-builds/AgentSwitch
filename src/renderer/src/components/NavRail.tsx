import { openSessionVault } from './SessionVault'
import { usePopoverLayer } from './common'
import { memo, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ChatSearchHit } from '@shared/chat'
import type { HistoryEntry, HistoryThread, ProfileKind } from '@shared/types'
import { useAppActions, useAppData, useAppDrawer, useAppLayout, useAppOverlays } from '../state/AppContext'
import { activeThread, archiveThread, chatMarkdown, clearUnread, deleteThread, ensureThreadLoaded, importedThreadOf, isThreadBusy, openHistory, renameThread, selectThread, stop, togglePin, unarchiveThread, useChat, type Thread } from '../state/chat'
import { SearchRequestTracker, splitHighlightSegments } from '../lib/chatSearchUi'
import { TRAFFIC_LIGHT_SAFE_LEFT_PX } from '../lib/editorLayout'
import { handleTitleBarDoubleClick } from '../lib/titleBarZoom'
import { useEscape } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { formatFullLocalTime, formatListTime } from '../lib/listTime'
import { getSidebarGroups, getTimeGroupedThreads, isTimeGroupCollapsed, loadCollapsedProjects, loadTimeGroupState, saveCollapsedProjects, saveTimeGroupState, type TimeGroup } from '../lib/sidebarGroups'
import { useStartThread } from '../state/threads'
import { isReady, isSignedIn, menuItemCls, menuSepCls, menuSurface, underlineTab } from '../lib/ui'
import { BrandMark, KindAvatar } from './common'
import { IconArchive, IconArrowUp, IconBranch, IconCheck, IconChevronDown, IconEngine, IconGauge, IconGear, IconPin, IconPlus, IconRefresh, IconSearch, IconSidebar, IconTerminal, IconX, Spinner } from './icons'
import { EditorResizeHandle } from './EditorResizeHandle'
import { FolderIcon } from './FileTypeIcon'
import { currentLocale, t } from '../state/i18n'
import { getThreadMenuDisclosure } from '../lib/uiMode'
import { useSettings } from '../state/settings'
import { useDraft, pickDriver } from '../state/draft'
import { fmtTokens, quotaLevel, tokenSum, useUsage } from '../state/usage'
import { useAppUpdate } from '../state/appUpdate'
import type { AppUpdateState } from '@shared/appUpdate'

const SIDEBAR_KEY = 'agentswitch.sidebar.width'
const SIDEBAR_DEFAULT = 248
const SIDEBAR_MIN = 220
const SIDEBAR_MAX = 420
const SEARCH_DEBOUNCE_MS = 160
const SEARCH_SPINNER_DELAY_MS = 200
const clampWidth = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)))

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p

const listTime = (ts: number) => formatListTime(ts, new Date(), (hm) => t('time.yesterday', { time: hm }))

function ListTime({ ts }: { ts: number }) {
  const title = formatFullLocalTime(ts)
  if (!title) return null

  return <time className="tabular-nums" dateTime={new Date(ts).toISOString()} title={title}>{listTime(ts)}</time>
}

const SearchHighlightedText = memo(function SearchHighlightedText({
  text,
  query,
  explicitRange
}: {
  text: string
  query: string
  explicitRange?: { matchStart: number; matchEnd: number } | null
}) {
  const segments = useMemo(
    () => splitHighlightSegments(text, query, explicitRange),
    [text, query, explicitRange?.matchStart, explicitRange?.matchEnd]
  )
  return (
    <>
      {segments.map((seg, idx) =>
        seg.highlighted ? (
          <mark
            key={idx}
            className="rounded-[3px] bg-accent/18 px-0.5 font-semibold text-ink"
          >
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </>
  )
})

export function NavRail({ chatsAvailable, hiddenByMaximize = false, needsTrafficLightSafeArea }: {
  chatsAvailable: boolean
  hiddenByMaximize?: boolean
  needsTrafficLightSafeArea: boolean
}) {
  const { projectActions: developer, deleteMessage } = getThreadMenuDisclosure(useSettings().uiMode)
  const { info, profiles } = useAppData()
  const { page, sidebarOpen, trafficLightOwner } = useAppLayout()
  const { settingsOpen } = useAppOverlays()
  const { drawer } = useAppDrawer()
  const { navigate, confirm, toast, openSettings, toggleSidebar, openDrawer, closeDrawer } = useAppActions()
  const visible = sidebarOpen && !hiddenByMaximize
  const version = info?.version ? `v${info.version.replace(/^v/i, '')}` : null
  const appUpdate = useAppUpdate()
  const chat = useChat()
  const start = useStartThread()
  const attention = profiles.filter((p) => p.status === 'uninstalled' || p.status === 'not_logged_in').length
  const current = activeThread(chat)
  const [tab, setTab] = useState<'threads' | 'history'>('threads')
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const searchToggle = useRef<HTMLButtonElement>(null)
  const q = query.trim().toLowerCase()
  const searchTrackerRef = useRef(new SearchRequestTracker())
  const [threadSearchState, setThreadSearchState] = useState<{
    query: string
    ids: Set<string>
    hitsById: Map<string, ChatSearchHit>
  } | null>(null)
  const [searchBusy, setSearchBusy] = useState(false)

  useEffect(() => {
    if (tab !== 'threads' || !q) {
      searchTrackerRef.current.invalidate()
      setSearchBusy(false)
      return
    }
    const requestId = searchTrackerRef.current.next()
    let slowTimer: number | null = null
    const debounceTimer = window.setTimeout(() => {
      slowTimer = window.setTimeout(() => {
        if (searchTrackerRef.current.isCurrent(requestId)) setSearchBusy(true)
      }, SEARCH_SPINNER_DELAY_MS)
      const searchPromise =
        typeof window.agentswitch.chat.searchMessages === 'function'
          ? window.agentswitch.chat.searchMessages({ query: q, limit: 50 })
          : window.agentswitch.chat.search(q).then((ids) =>
              ids.map((chatId): ChatSearchHit => ({
                chatId,
                title: '',
                titleMatch: false,
                matchCount: 1
              }))
            )
      void searchPromise
        .then((hits) => {
          if (!searchTrackerRef.current.isCurrent(requestId)) return
          if (slowTimer !== null) window.clearTimeout(slowTimer)
          setSearchBusy(false)
          const ids = new Set<string>()
          const hitsById = new Map<string, ChatSearchHit>()
          for (const hit of hits) {
            ids.add(hit.chatId)
            hitsById.set(hit.chatId, hit)
          }
          setThreadSearchState({ query: q, ids, hitsById })
        })
        .catch(() => {
          if (!searchTrackerRef.current.isCurrent(requestId)) return
          if (slowTimer !== null) window.clearTimeout(slowTimer)
          setSearchBusy(false)
        })
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(debounceTimer)
      if (slowTimer !== null) window.clearTimeout(slowTimer)
    }
  }, [q, tab, chat.threads.length])

  const bodyMatches = threadSearchState?.query === q ? threadSearchState.ids : undefined
  const searchHitsById = threadSearchState?.query === q ? threadSearchState.hitsById : undefined
  const search = useRef<HTMLInputElement>(null)
  // The native menu can reveal the search field even when it is currently unmounted.
  useEffect(() => {
    const focus = () => {
      setSearchOpen(true)
      search.current?.focus()
      search.current?.select()
    }
    window.addEventListener('agentswitch:focus-search', focus)
    return () => window.removeEventListener('agentswitch:focus-search', focus)
  }, [])
  useLayoutEffect(() => {
    if (searchOpen) search.current?.focus()
  }, [searchOpen])
  const closeSearch = () => {
    setQuery('')
    setSearchOpen(false)
    searchToggle.current?.focus()
  }

  const [archivedOpen, setArchivedOpen] = useState(false)
  const [expandedProjects, setExpandedProjects] = useState(() => new Set<string>())
  const [collapsedProjects, setCollapsedProjects] = useState(loadCollapsedProjects)

  const { groups, archivedThreads } = useMemo(
    () =>
      getSidebarGroups(chat.threads, {
        activeThreadId: chat.activeId,
        expandedProjects,
        collapsedProjects,
        query: q,
        bodyMatches,
        searchHits: searchHitsById
      }),
    [chat.threads, chat.activeId, expandedProjects, collapsedProjects, q, bodyMatches, searchHitsById]
  )
  const timeGroups = useMemo(
    () => (developer ? null : getTimeGroupedThreads(chat.threads, q, Date.now(), bodyMatches, searchHitsById)),
    [developer, chat.threads, q, bodyMatches, searchHitsById]
  )
  const [timeGroupState, setTimeGroupState] = useState(loadTimeGroupState)
  const toggleTimeGroup = (key: string) => {
    const next = { ...timeGroupState, [key]: !isTimeGroupCollapsed(key, timeGroupState) }
    setTimeGroupState(next)
    saveTimeGroupState(next)
  }
  const showArchived = archivedOpen || (!!q && archivedThreads.length > 0) || !!current?.archived

  const setProjectCollapsed = (dir: string, collapsed: boolean) => {
    const next = new Set(collapsedProjects)
    if (collapsed) next.add(dir)
    else next.delete(dir)
    setCollapsedProjects(next)
    saveCollapsedProjects(next)
  }

  const toggleProjectMore = (dir: string) => {
    setExpandedProjects((projects) => {
      const next = new Set(projects)
      if (next.has(dir)) next.delete(dir)
      else next.add(dir)
      return next
    })
  }

  const remove = useCallback(async (th: Thread) => {
    let purgeCli = false
    const ok = await confirm({
      title: t('del.title', { title: th.title }),
      message: t(deleteMessage),
      confirmLabel: t('del.confirm'),
      destructive: true,
      option: developer ? {
        label: t('del.optionLabel'),
        hint: th.imported ? t('del.hintImported') : t('del.hintOwn'),
        onChange: (v) => (purgeCli = v)
      } : undefined
    })
    if (!ok) return
    const r = await deleteThread(th.id, purgeCli).catch((e: unknown) => {
      toast({ kind: 'warn', title: t('del.cleanupFailed'), desc: e instanceof Error ? e.message : String(e) })
      return null
    })
    if (r?.failed.length) toast({ kind: 'warn', title: t('del.trashFailed', { n: r.failed.length }) })
    else if (r?.trashed.length) toast({ kind: 'success', title: t('del.trashed', { n: r.trashed.length }) })
  }, [confirm, toast, deleteMessage, developer])

  const openThread = useCallback((id: string, targetMessageId?: string) => {
    selectThread(id, targetMessageId)
    navigate('workbench')
  }, [navigate])
  const renderThread = (th: Thread) => (
    <ThreadRow
      key={th.id}
      t={th}
      active={th.id === current?.id}
      searchQuery={q}
      searchHit={q ? searchHitsById?.get(th.id) : undefined}
      onOpen={openThread}
      onDelete={remove}
      onNewHere={start}
    />
  )

  const sidebarId = useId()
  const [width, setWidth] = useState(() => clampWidth(Number(localStorage.getItem(SIDEBAR_KEY)) || SIDEBAR_DEFAULT))
  useEffect(() => localStorage.setItem(SIDEBAR_KEY, String(width)), [width])

  return (
    <nav
      aria-hidden={!visible}
      inert={!visible}
      className={`as-drag-region drag relative shrink-0 overflow-hidden bg-transparent ${
        trafficLightOwner === 'none' ? 'transition-[width,opacity] duration-[var(--motion-base)] ease-[var(--ease-out-quint)] has-[[data-dragging]]:transition-none motion-reduce:transition-none' : ''
      } ${visible ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
      style={{ width: visible ? width : 0 }}
    >
      <div id={sidebarId} className="flex h-full flex-col" style={{ width }}>
      {visible && (
        <EditorResizeHandle
          edge="right"
          inside
          size={width}
          min={SIDEBAR_MIN}
          max={SIDEBAR_MAX}
          controls={sidebarId}
          label={t('nav.sidebarWidth')}
          title={t('nav.resizeHint')}
          onResize={(size) => setWidth(clampWidth(size))}
          onReset={() => setWidth(SIDEBAR_DEFAULT)}
        />
      )}
      {/* traffic-light zone + native macOS sidebar toggle */}
      <div onDoubleClick={handleTitleBarDoubleClick} className="as-drag-region drag flex h-[var(--workbench-header-height)] shrink-0 items-center justify-end px-3"
        style={needsTrafficLightSafeArea ? { paddingLeft: TRAFFIC_LIGHT_SAFE_LEFT_PX } : undefined}>
        <button
          onClick={toggleSidebar}
          className="as-no-drag no-drag flex h-7 w-7 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-black/[0.06] hover:text-ink dark:hover:bg-white/[0.08]"
          title={`${t('nav.hideSidebar')} (⌘\\)`}
          aria-label={t('nav.hideSidebar')}
        >
          <IconSidebar size={16} strokeWidth={1.75} />
        </button>
      </div>

      <div onDoubleClick={handleTitleBarDoubleClick} className="as-drag-region drag flex items-center gap-2.5 px-5 pb-4">
        <BrandMark size={32} />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">AgentSwitch</span>
          <SidebarVersionBadge
            version={version}
            update={appUpdate}
            onOpenAbout={() => openSettings('about')}
            onStartUpdate={() => openSettings('about', { autoDownloadUpdate: true })}
          />
        </div>
      </div>

      <div className={`no-drag items-center gap-1.5 px-3 pb-2 ${chatsAvailable ? 'flex' : 'hidden'}`}>
        <button type="button" onClick={() => start(current?.projectDir ?? null)}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-editor-hairline bg-elevated px-2.5 text-[13px] font-medium text-ink transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent">
          <IconPlus size={14} className="shrink-0 text-ink-2" aria-hidden /> <span className="truncate">{t('nav.newChat')}</span>
        </button>
        <button ref={searchToggle} type="button" aria-expanded={searchOpen} aria-label={t('nav.searchThreads')}
          title={`${t('nav.searchThreads')} (⌘K)`} onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}
          className="grid size-8 shrink-0 place-items-center rounded-[10px] text-ink-2 transition-colors hover:bg-(--as-hover-bg) focus-visible:outline-2 focus-visible:outline-accent aria-expanded:bg-(--as-active-bg)">
          <IconSearch size={15} />
        </button>
      </div>

      {chatsAvailable && searchOpen && (
        <div className="no-drag px-3 pb-2">
          <div className="flex h-7 items-center gap-1.5 rounded-md border border-editor-hairline bg-fill px-2 text-ink-3 transition-colors focus-within:border-(--as-border-strong)">
            <IconSearch size={12.5} className="shrink-0 text-ink-3" aria-hidden />
            <input
              ref={search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                e.stopPropagation()
                if (query) {
                  setQuery('')
                  search.current?.focus()
                } else {
                  closeSearch()
                }
              }}
              placeholder={t(developer && tab === 'history' ? 'nav.searchHistory' : 'nav.searchThreads')}
              aria-label={t(developer && tab === 'history' ? 'nav.searchHistory' : 'nav.searchThreads')}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-3"
            />
            {searchBusy && <Spinner size={11} className="shrink-0 text-ink-3" aria-label={t('nav.searching')} />}
            {query && (
              <button
                type="button"
                onClick={() => { setQuery(''); search.current?.focus() }}
                className="rounded p-0.5 text-ink-3 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
                title={t('common.clear')}
                aria-label={t('common.clear')}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>
      )}
      {chatsAvailable && developer && (
        <div className="no-drag mx-3 mb-2 flex h-8 items-stretch gap-3 border-b border-editor-hairline px-1">
          <button type="button" className={underlineTab(tab === 'threads')} aria-pressed={tab === 'threads'}
            onClick={() => setTab('threads')}>{t('nav.tabThreads')}</button>
          <button type="button" className={underlineTab(tab === 'history')} aria-pressed={tab === 'history'}
            onClick={() => setTab('history')} title={t('nav.tabHistoryHint')}>{t('nav.tabHistory')}</button>
        </div>
      )}

      {!chatsAvailable ? <div className="flex-1" /> : developer && tab === 'history' ? (
        <HistoryList query={q} onSearchBusyChange={setSearchBusy} />
      ) : (
      <div className="no-drag min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {(timeGroups ? timeGroups.length === 0 : groups.length === 0) && archivedThreads.length === 0 && (
          <div className="px-3 pt-6 text-center text-[13px] leading-relaxed text-ink-3">
            {q ? (searchBusy ? t('nav.searching') : t('nav.noMatchThreads')) : t('nav.noThreads')}
          </div>
        )}
        {timeGroups ? timeGroups.map((group) => {
          const collapsed = !q && isTimeGroupCollapsed(group.key, timeGroupState)
          return (
            <div key={group.key} className="mb-1.5">
              <button
                type="button"
                aria-expanded={!collapsed}
                disabled={!!q}
                onClick={() => toggleTimeGroup(group.key)}
                className="flex h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-[13px] transition-colors enabled:hover:bg-black/[0.04] dark:enabled:hover:bg-white/[0.05]"
              >
                <IconChevronDown size={13} aria-hidden="true" className={`shrink-0 text-ink-3 transition-transform duration-150 motion-reduce:transition-none ${collapsed ? '-rotate-90' : ''}`} />
                <span className="min-w-0 truncate font-semibold text-ink-2">{timeGroupLabel(group)}</span>
                <span className="shrink-0 text-[12px] text-ink-3 tabular-nums">{group.threads.length}</span>
              </button>
              {!collapsed && group.threads.map(renderThread)}
            </div>
          )
        }) : groups.map(({ dir, collapsed, expanded, extraThreadCount, visibleThreads }) => (
          <div key={dir} className="mb-3.5">
            <div className="group flex h-8 items-center gap-1 pr-1">
              <button
                type="button"
                aria-expanded={!collapsed}
                disabled={!!q}
                onClick={() => setProjectCollapsed(dir, !collapsed)}
                className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pr-1 pl-2.5 text-left text-[13.5px] font-semibold text-ink-2 transition-colors enabled:hover:bg-black/[0.04] dark:enabled:hover:bg-white/[0.05]"
                title={developer ? dir || undefined : undefined}
              >
                <FolderIcon size={16} expanded={!collapsed} />
                <span className="min-w-0 flex-1 truncate">{dir ? baseName(dir) : t('nav.noProject')}</span>
                <IconChevronDown size={13} aria-hidden="true" className={`shrink-0 text-ink-3 transition-transform duration-150 motion-reduce:transition-none ${collapsed ? '-rotate-90' : ''}`} />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  if (collapsed) setProjectCollapsed(dir, false)
                  start(dir || null)
                }}
                className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-black/[0.06] hover:text-ink focus-visible:opacity-100 dark:hover:bg-white/[0.08]"
                title={dir ? t('nav.newInProject', { name: baseName(dir) }) : t('nav.newNoProject')}
              >
                <IconPlus size={14} />
              </button>
            </div>
            {visibleThreads.map(renderThread)}
            {extraThreadCount > 0 && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => toggleProjectMore(dir)}
                className="flex h-7 w-full items-center rounded-lg pr-2.5 pl-8 text-left text-[12px] text-ink-3 transition-colors hover:bg-black/[0.04] hover:text-ink-2 dark:hover:bg-white/[0.05]"
              >
                {expanded ? t('common.collapse') : t('nav.showMoreThreads', { n: extraThreadCount })}
              </button>
            )}
          </div>
        ))}
        {archivedThreads.length > 0 && (
          <div className="mt-2 border-t border-hairline pt-2">
            <button
              onClick={() => setArchivedOpen((o) => !o)}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] font-medium text-ink-3 transition-colors hover:bg-black/[0.04] hover:text-ink-2 dark:hover:bg-white/[0.05]"
            >
              <IconArchive size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('nav.archivedGroup', { n: archivedThreads.length })}</span>
              <IconChevronDown size={13} className={`shrink-0 transition-transform duration-150 ${showArchived ? '' : '-rotate-90'}`} />
            </button>
            {showArchived && (
              <div className="mt-0.5 space-y-0.5 opacity-85">
                {archivedThreads.map(renderThread)}
              </div>
            )}
          </div>
        )}
      </div>
      )}

      <div className="border-t border-editor-hairline px-3 pt-2 pb-4">
        <NavItem
          active={page === 'usage'}
          icon={<IconGauge size={18} className="text-engine-codex" />}
          label={t(developer ? 'nav.usage' : 'mode.availableUsage')}
          onClick={() => navigate('usage')}
          trailing={developer ? <UsageSummary /> : undefined}
        />
        {developer && <NavItem
          active={page === 'engines'}
          icon={<IconEngine size={18} className="text-cap-agents" />}
          label={t('nav.engines')}
          onClick={() => navigate('engines')}
          trailing={
            attention > 0 && (
              <span className="flex h-5 min-w-5 items-center justify-center rounded-md bg-warn-soft px-1.5 text-[11px] font-medium text-warn tabular-nums" title={t('nav.notReady', { n: attention })}>
                {attention}
              </span>
            )
          }
        />}
        {developer && <NavItem active={drawer.open} icon={<IconTerminal size={17} />} label={t('mode.terminal')}
          onClick={() => { navigate('workbench'); if (drawer.open) closeDrawer(); else openDrawer() }} />}
        <NavItem active={settingsOpen} icon={<IconGear size={18} strokeWidth={1.75} />} label={t('nav.settings')} onClick={() => openSettings()} trailing={<kbd className="font-mono text-[11px] text-ink-3">⌘,</kbd>} />
      </div>
      </div>
    </nav>
  )
}

// ---- local CLI history ---------------------------------------------------------------------

let historyCache: HistoryEntry[] | null = null

/** The user's own name / pin for a history row (the CLI's files stay read-only). */
type HistoryMeta = Record<string, { title?: string; pinned?: boolean }>
const HISTORY_META_KEY = 'agentswitch.history.meta'
function loadHistoryMeta(): HistoryMeta {
  try {
    const j = JSON.parse(localStorage.getItem(HISTORY_META_KEY) ?? '{}')
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
}

/** A CLI session as Markdown, like 复制对话内容 on a chat. */
function historyMarkdown(title: string, h: HistoryThread, agentName: string): string {
  const out = [`# ${title}`]
  for (const m of h.messages) {
    const body = m.text.trim()
    if (!body) continue
    if (m.role === 'user') out.push('', `## ${t('chat.mdYou')}`, '', body)
    else out.push('', `## ${agentName}${m.model ? ` · ${m.model}` : ''}`, '', body)
  }
  return out.join('\n').trim() + '\n'
}

const errText = (err: unknown) => String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function HistoryList({ query, onSearchBusyChange }: { query: string; onSearchBusyChange?: (busy: boolean) => void }) {
  const developer = useSettings().uiMode === 'developer'
  const { profiles, byId } = useAppData()
  const { navigate, toast, confirm } = useAppActions()
  const chat = useChat()
  const start = useStartThread()
  const current = activeThread(chat)
  const [items, setItems] = useState<HistoryEntry[] | null>(historyCache)
  const [loading, setLoading] = useState(false)
  const [opening, setOpening] = useState<string | null>(null)
  const [meta, setMeta] = useState<HistoryMeta>(loadHistoryMeta)
  const historyTrackerRef = useRef(new SearchRequestTracker())
  const [historySearchState, setHistorySearchState] = useState<{
    query: string
    hitsByKey: Map<string, ChatSearchHit>
  } | null>(null)

  const patchMeta = (key: string, patch: { title?: string; pinned?: boolean }) =>
    setMeta((m) => {
      const v = { ...m[key], ...patch }
      if (!v.title) delete v.title
      if (!v.pinned) delete v.pinned
      const next = { ...m }
      if (Object.keys(v).length) next[key] = v
      else delete next[key]
      localStorage.setItem(HISTORY_META_KEY, JSON.stringify(next))
      return next
    })

  const load = useCallback(async (force: boolean) => {
    setLoading(true)
    try {
      historyCache = await window.agentswitch.history.list(force)
      setItems(historyCache)
    } catch (e) {
      toast({ kind: 'error', title: t('hist.loadFailed'), desc: String(e instanceof Error ? e.message : e) })
    } finally {
      setLoading(false)
    }
  }, [toast])
  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => {
    if (!query || typeof window.agentswitch.history.search !== 'function') {
      historyTrackerRef.current.invalidate()
      onSearchBusyChange?.(false)
      return
    }
    const requestId = historyTrackerRef.current.next()
    let slowTimer: number | null = null
    const debounceTimer = window.setTimeout(() => {
      slowTimer = window.setTimeout(() => {
        if (historyTrackerRef.current.isCurrent(requestId)) onSearchBusyChange?.(true)
      }, SEARCH_SPINNER_DELAY_MS)
      void window.agentswitch.history
        .search({ query, limit: 50 })
        .then((hits) => {
          if (!historyTrackerRef.current.isCurrent(requestId)) return
          if (slowTimer !== null) window.clearTimeout(slowTimer)
          onSearchBusyChange?.(false)
          const hitsByKey = new Map<string, ChatSearchHit>()
          for (const hit of hits) hitsByKey.set(hit.chatId, hit)
          setHistorySearchState({ query, hitsByKey })
        })
        .catch(() => {
          if (!historyTrackerRef.current.isCurrent(requestId)) return
          if (slowTimer !== null) window.clearTimeout(slowTimer)
          onSearchBusyChange?.(false)
        })
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(debounceTimer)
      if (slowTimer !== null) window.clearTimeout(slowTimer)
    }
  }, [query, onSearchBusyChange])

  const hitsByKey = historySearchState?.query === query ? historySearchState.hitsByKey : undefined
  const titleOf = (e: HistoryEntry) => meta[e.key]?.title ?? e.title

  const groups = useMemo(() => {
    const map = new Map<string, HistoryEntry[]>()
    const terms = query ? query.split(/\s+/).filter(Boolean) : []
    // pinned sessions lead their project group (and bring the group up with them)
    const sorted = [...(items ?? [])].sort((a, b) => {
      if (terms.length > 0) {
        const aTitle = (meta[a.key]?.title ?? a.title).toLowerCase()
        const bTitle = (meta[b.key]?.title ?? b.title).toLowerCase()
        const aAll = terms.every((t) => aTitle.includes(t))
        const bAll = terms.every((t) => bTitle.includes(t))
        if (aAll !== bAll) return aAll ? -1 : 1
        const aCount = hitsByKey?.get(a.key)?.matchCount ?? 0
        const bCount = hitsByKey?.get(b.key)?.matchCount ?? 0
        if (aCount !== bCount) return bCount - aCount
      }
      return Number(!!meta[b.key]?.pinned) - Number(!!meta[a.key]?.pinned) || b.updatedAt - a.updatedAt
    })
    for (const e of sorted) {
      if (!byId(e.profileId)) continue
      const title = meta[e.key]?.title ?? e.title
      if (terms.length > 0) {
        const lowerTitle = title.toLowerCase()
        const lowerRawTitle = e.title.toLowerCase()
        const lowerCwd = (e.cwd ?? '').toLowerCase()
        const titleOrDirMatched = terms.every(
          (term) => lowerTitle.includes(term) || lowerRawTitle.includes(term) || lowerCwd.includes(term)
        )
        if (!titleOrDirMatched && !hitsByKey?.has(e.key)) continue
      }
      const k = e.cwd ?? ''
      map.set(k, [...(map.get(k) ?? []), e])
    }
    return [...map.entries()]
  }, [items, query, byId, meta, hitsByKey])

  const open = async (e: HistoryEntry, targetMessageId?: string) => {
    const p = byId(e.profileId)
    if (!p || opening) return
    setOpening(e.key)
    try {
      const fresh = !importedThreadOf(e.key)
      const id = await openHistory(
        e,
        { profileId: p.id, name: p.name, kind: p.kind, model: null },
        profiles.filter(isSignedIn).map((x) => x.id),
        targetMessageId
      )
      const alias = meta[e.key]?.title
      if (fresh && alias) renameThread(id, alias)
      navigate('workbench')
    } catch (err) {
      toast({ kind: 'error', title: t('hist.openFailed'), desc: errText(err) })
    } finally {
      setOpening(null)
    }
  }

  const rename = (e: HistoryEntry, title: string) => {
    const name = title.trim()
    if (!name || name === titleOf(e)) return
    patchMeta(e.key, { title: name === e.title ? undefined : name })
    const linked = importedThreadOf(e.key)
    if (linked) renameThread(linked.id, name)
  }

  const copyChat = async (e: HistoryEntry) => {
    try {
      const h = await window.agentswitch.history.open(e.key)
      await window.agentswitch.sys.copy(historyMarkdown(titleOf(e), h, byId(e.profileId)?.name ?? e.kind))
      toast({ kind: 'success', title: t('nav.copiedChat') })
    } catch (err) {
      toast({ kind: 'error', title: t('hist.openFailed'), desc: errText(err) })
    }
  }

  const remove = async (e: HistoryEntry) => {
    const linked = importedThreadOf(e.key)
    const ok = await confirm({
      title: t('del.title', { title: titleOf(e) }),
      message: t('hist.delMessage') + (linked && !linked.preview ? ' ' + t('hist.delLinked') : ''),
      confirmLabel: t('hist.delConfirm'),
      destructive: true
    })
    if (!ok) return
    try {
      const r = await window.agentswitch.history.trash(e.key)
      if (r.failed.length) return toast({ kind: 'warn', title: t('del.trashFailed', { n: r.failed.length }) })
      if (linked) await deleteThread(linked.id, false)
      patchMeta(e.key, { title: undefined, pinned: undefined })
      historyCache = (historyCache ?? []).filter((x) => x.key !== e.key)
      setItems(historyCache)
      toast({ kind: 'success', title: r.trashed.length ? t('del.trashed', { n: r.trashed.length }) : t('hist.removed') })
    } catch (err) {
      toast({ kind: 'error', title: t('hist.delFailed'), desc: errText(err) })
    }
  }

  return (
    <div className="no-drag min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      <div className="flex h-7 items-center justify-between px-2.5 text-[12px] text-ink-3">
        <span className="tabular-nums">{items ? t('hist.count', { n: items.length }) : t('hist.scanning')}</span>
        <button onClick={() => void load(true)} className="flex items-center gap-1 rounded px-1 hover:bg-black/[0.05] hover:text-ink-2" title={t('hist.rescan')}>
          {loading ? <Spinner size={12} /> : <IconRefresh size={12} />}
        </button>
      </div>
      {items && groups.length === 0 && <div className="px-3 pt-6 text-center text-[13px] leading-relaxed text-ink-3">{query ? t('nav.noMatchThreads') : t('hist.none')}</div>}
      {groups.map(([dir, list]) => (
        <div key={dir || '_'} className="mb-3.5">
          <div className="group flex h-8 items-center gap-2 pr-1 pl-2.5 text-[13.5px] font-semibold text-ink-2" title={developer ? dir || t('hist.unknownProject') : undefined}>
            <FolderIcon size={16} expanded />
            <span className="min-w-0 flex-1 truncate">{dir ? baseName(dir) : t('hist.unknownProject')}</span>
            {dir && (
              <button
                onClick={() => start(dir)}
                className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-black/[0.06] hover:text-ink focus-visible:opacity-100 dark:hover:bg-white/[0.08]"
                title={t('nav.newInProject', { name: baseName(dir) })}
              >
                <IconPlus size={14} />
              </button>
            )}
          </div>
          {list.map((e) => {
            const linked = importedThreadOf(e.key)
            const hit = query ? hitsByKey?.get(e.key) : undefined
            return (
              <HistoryRow
                key={e.key}
                e={e}
                title={titleOf(e)}
                pinned={!!meta[e.key]?.pinned}
                active={!!linked && linked.id === current?.id}
                opening={opening === e.key}
                searchQuery={query}
                searchHit={hit}
                onOpen={() => void open(e, hit?.bestMatch?.messageId)}
                onRename={(name) => rename(e, name)}
                onPin={() => patchMeta(e.key, { pinned: !meta[e.key]?.pinned })}
                onCopyChat={() => void copyChat(e)}
                onNewHere={() => start(e.cwd)}
                onDelete={() => void remove(e)}
              />
            )
          })}
        </div>
      ))}
    </div>
  )
}

function HistoryRow(props: {
  e: HistoryEntry
  title: string
  pinned: boolean
  active: boolean
  opening: boolean
  searchQuery?: string
  searchHit?: ChatSearchHit
  onOpen: () => void
  onRename: (name: string) => void
  onPin: () => void
  onCopyChat: () => void
  onNewHere: () => void
  onDelete: () => void
}) {
  const { e, title, pinned, active, opening, searchQuery = '', searchHit } = props
  const developer = useSettings().uiMode === 'developer'
  const { byId } = useAppData()
  const { toast } = useAppActions()
  const p = byId(e.profileId)!
  const linked = importedThreadOf(e.key)
  const busy = !!linked && isThreadBusy(linked)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(title)
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  useEffect(() => setName(title), [title])
  const commit = () => {
    setEditing(false)
    if (name.trim() && name.trim() !== title) props.onRename(name)
    else setName(title)
  }
  const copy = (text: string) => {
    void window.agentswitch.sys.copy(text)
    toast({ kind: 'success', title: t('common.copied') })
  }
  const bestMatch = searchQuery ? searchHit?.bestMatch : undefined
  const matchCount = searchQuery ? (searchHit?.matchCount ?? 0) : 0

  return (
    <div
      className="group relative"
      onContextMenu={(ev) => {
        if (editing) return
        ev.preventDefault()
        setMenu({ x: ev.clientX, y: ev.clientY })
      }}
    >
      {editing ? (
        <input
          autoFocus
          value={name}
          onChange={(ev) => setName(ev.target.value)}
          onBlur={commit}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter') commit()
            if (ev.key === 'Escape') {
              setName(title)
              setEditing(false)
            }
          }}
          className="h-[50px] w-full rounded-lg bg-surface px-2.5 text-[14px] text-ink ring-2 ring-accent/40 outline-none"
        />
      ) : (
        <button
          onClick={props.onOpen}
          onDoubleClick={() => setEditing(true)}
          title={`${title}\n${p.name} · ${formatFullLocalTime(e.updatedAt)}${developer && e.cwd ? `\n${e.cwd}` : ''}`}
          className={`flex w-full items-center gap-2.5 rounded-lg pr-8 pl-2.5 text-left transition-colors ${bestMatch ? 'min-h-[54px] py-1.5' : 'h-[50px]'} ${active ? 'bg-(--as-active-bg)' : 'hover:bg-(--as-hover-bg)'}`}
        >
          <KindAvatar kind={e.kind} size={18} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`flex items-center gap-1 text-[14px] leading-[20px] ${active ? 'font-medium text-ink' : 'text-ink/85'}`}>
              {pinned && <IconPin size={12} className="shrink-0 text-ink-3" aria-label={t('nav.pinned')} />}
              <span className="min-w-0 flex-1 truncate">
                {searchQuery ? <SearchHighlightedText text={title} query={searchQuery} /> : title}
              </span>
              {matchCount > 0 && (
                <span className="ml-1 shrink-0 rounded bg-fill px-1.5 py-px text-[10.5px] leading-4 font-normal text-ink-3 tabular-nums">
                  {t('nav.searchMatchCount', { n: matchCount })}
                </span>
              )}
            </span>
            {bestMatch ? (
              <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-[16px] break-words text-ink-3">
                <span className="mr-1 font-medium text-ink-2">
                  {bestMatch.role === 'user' ? t('nav.searchRoleYou') : t('nav.searchRoleAi')}
                </span>
                <SearchHighlightedText
                  text={bestMatch.snippet}
                  query={searchQuery}
                  explicitRange={bestMatch}
                />
              </span>
            ) : (
              <span className="flex items-center gap-1 truncate text-[12px] leading-[17px] text-ink-3">
                {(opening || busy) && <Spinner size={11} className="text-accent" />}
                <span className="min-w-0 truncate"><ListTime ts={e.updatedAt} /> · {p.name}</span>
                {linked && !linked.preview && <span className="text-accent">{t('hist.continued')}</span>}
              </span>
            )}
          </span>
        </button>
      )}
      {!editing && <MoreButton active={active} open={!!menu} onToggle={(at) => setMenu(at)} />}
      {menu && (
        <RowMenu at={menu} onClose={closeMenu}>
          <MenuItem onClick={props.onOpen}>{t('hist.open')}</MenuItem>
          <MenuItem onClick={() => setEditing(true)}>{t('common.rename')}</MenuItem>
          <MenuItem onClick={props.onPin}>{pinned ? t('nav.unpin') : t('nav.pin')}</MenuItem>
          <MenuItem onClick={props.onCopyChat}>{t('nav.copyChat')}</MenuItem>
          <MenuItem onClick={() => copy(e.nativeId)}>{t('hist.copyId')}</MenuItem>
          <MenuSep />
          <MenuItem onClick={props.onNewHere}>{e.cwd ? t('nav.newInProject', { name: baseName(e.cwd) }) : t('nav.newNoProject')}</MenuItem>
          {developer && e.cwd && (
            <>
              <MenuItem onClick={() => void window.agentswitch.sys.showInFolder(e.cwd!)}>{t('common.showInFinder')}</MenuItem>
              <MenuItem onClick={() => copy(e.cwd!)}>{t('proj.copyPath')}</MenuItem>
            </>
          )}
          {busy && (
            <>
              <MenuSep />
              <MenuItem onClick={() => stop(linked!.id)}>{t('nav.stopReply')}</MenuItem>
            </>
          )}
          <MenuSep />
          <MenuItem danger onClick={props.onDelete}>
            {t('nav.deleteChat')}
          </MenuItem>
        </RowMenu>
      )}
    </div>
  )
}

/** The ··· on a sidebar row: opens its menu under the button (a second click closes it). */
function MoreButton({ open, active, onToggle }: { open: boolean; active: boolean; onToggle: (at: MenuAt | null) => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  return (
    <button
      ref={ref}
      // keep the outside-click handler from closing the menu this click toggles
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => {
        if (open) return onToggle(null)
        const r = ref.current!.getBoundingClientRect()
        onToggle({ x: r.right, y: r.bottom + 4, alignRight: true, flipY: r.top - 4 })
      }}
      aria-expanded={open}
      className={`row-more absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-3 hover:bg-black/[0.06] hover:text-ink ${
        open || active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100'
      }`}
      title={t('common.more')}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="5.5" cy="12" r="1.7" />
        <circle cx="12" cy="12" r="1.7" />
        <circle cx="18.5" cy="12" r="1.7" />
      </svg>
    </button>
  )
}

const ThreadRow = memo(function ThreadRow({
  t: th,
  active,
  searchQuery = '',
  searchHit,
  onOpen,
  onDelete,
  onNewHere
}: {
  t: Thread
  active: boolean
  searchQuery?: string
  searchHit?: ChatSearchHit
  onOpen: (id: string, targetMessageId?: string) => void
  onDelete: (thread: Thread) => void
  onNewHere: (dir: string | null) => void
}) {
  const developer = getThreadMenuDisclosure(useSettings().uiMode).projectActions
  const { byId } = useAppData()
  const { toast } = useAppActions()
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(th.title)
  /** Open menu: under the ··· button, or at the cursor for a right-click. */
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const busy = isThreadBusy(th)
  const kind: ProfileKind | null =
    (th.driver.profileId ? byId(th.driver.profileId)?.kind : undefined) ??
    th.imported?.kind ??
    [...th.messages].reverse().find((m) => m.role === 'assistant')?.agent.kind ??
    null
  useEffect(() => setName(th.title), [th.title])

  const commit = () => {
    setEditing(false)
    if (name.trim() && name.trim() !== th.title) renameThread(th.id, name)
    else setName(th.title)
  }

  const bestMatch = searchQuery ? searchHit?.bestMatch : undefined
  const matchCount = searchQuery ? (searchHit?.matchCount ?? 0) : 0
  const rowHeightCls = bestMatch
    ? 'min-h-[52px] py-1.5'
    : developer
      ? 'h-[50px]'
      : 'h-[34px]'

  return (
    <div
      className="group relative"
      onContextMenu={(e) => {
        if (editing) return
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY })
      }}
    >
      {editing ? (
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') {
              setName(th.title)
              setEditing(false)
            }
          }}
          className={`w-full rounded-[8px] bg-surface px-2.5 text-ink ring-2 ring-accent/40 outline-none ${developer ? 'h-[50px] text-[14px]' : 'h-[34px] text-[13px]'}`}
        />
      ) : (
        <button
          onClick={() => onOpen(th.id, bestMatch?.messageId)}
          onDoubleClick={() => setEditing(true)}
          aria-current={active || undefined}
          title={developer ? undefined : th.title}
          className={`flex w-full items-center gap-2.5 rounded-[8px] pr-8 pl-2.5 text-left transition-colors ${rowHeightCls} ${
            active
              ? 'bg-(--as-active-bg)'
              : th.unread === 'done'
                ? 'bg-ok-soft/45 hover:bg-ok-soft/70'
                : th.unread === 'error'
                  ? 'bg-danger-soft/45 hover:bg-danger-soft/70'
                  : th.unread === 'paused'
                    ? 'bg-warn-soft/45 hover:bg-warn-soft/70'
                    : 'hover:bg-(--as-hover-bg)'
          }`}
        >
          {developer && kind && <KindAvatar kind={kind} size={18} />}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={`flex items-center gap-1 ${developer ? 'text-[14px] leading-5' : 'text-[13px] leading-[18px]'} ${active || th.unread ? 'font-medium text-ink' : 'text-ink-2'}`}>
              {th.pinned && <IconPin size={12} className="shrink-0 text-ink-3" aria-label={t('nav.pinned')} />}
              <span className="min-w-0 flex-1 truncate">
                {searchQuery ? <SearchHighlightedText text={th.title} query={searchQuery} /> : th.title}
              </span>
              {developer && th.worktree?.state === 'active' && (
                <span className="shrink-0 text-ink-3" title={`${t('wt.title')} · ${th.worktree.branch}`} aria-label={t('wt.title')} role="img">
                  <IconBranch size={12} />
                </span>
              )}
              {!developer && busy && <span className="shrink-0" aria-label={t('nav.replying')} role="img"><Spinner size={11} className="text-accent" /></span>}
              {matchCount > 0 && (
                <span className="ml-1 shrink-0 rounded bg-fill px-1.5 py-px text-[10.5px] leading-4 font-normal text-ink-3 tabular-nums">
                  {t('nav.searchMatchCount', { n: matchCount })}
                </span>
              )}
            </span>
            {bestMatch ? (
              <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-[16px] break-words text-ink-3">
                <span className="mr-1 font-medium text-ink-2">
                  {bestMatch.role === 'user' ? t('nav.searchRoleYou') : t('nav.searchRoleAi')}
                </span>
                <SearchHighlightedText
                  text={bestMatch.snippet}
                  query={searchQuery}
                  explicitRange={bestMatch}
                />
              </span>
            ) : (
              developer && <span className="flex items-center gap-1 text-[12px] leading-[17px] text-ink-3">
                {busy ? (
                  <>
                    <Spinner size={11} className="text-accent" />
                    {t('nav.replying')}
                  </>
                ) : th.unread === 'done' ? (
                  <>
                    <IconCheck size={11} className="shrink-0 text-ok" />
                    <span className="font-medium text-ok">{t('nav.done')}</span>
                    <span>· <ListTime ts={th.updatedAt} /></span>
                  </>
                ) : th.unread === 'error' ? (
                  <>
                    <span className="font-medium text-danger">{t('nav.failed')}</span>
                    <span>· <ListTime ts={th.updatedAt} /></span>
                  </>
                ) : th.unread === 'paused' ? (
                  <>
                    <span className="font-medium text-warn">{t('nav.paused')}</span>
                    <span>· <ListTime ts={th.updatedAt} /></span>
                  </>
                ) : (
                  <ListTime ts={th.updatedAt} />
                )}
              </span>
            )}
          </span>
        </button>
      )}
      {!editing && !busy && th.unread && (
        <span
          className={`row-unread pointer-events-none absolute top-1/2 right-3 h-2 w-2 -translate-y-1/2 rounded-full transition-opacity group-hover:opacity-0 ${menu || active ? 'opacity-0' : 'opacity-100'} group-focus-within:opacity-0 ${
            th.unread === 'done' ? 'bg-green' : th.unread === 'error' ? 'bg-red' : 'bg-orange'
          }`}
        />
      )}
      {!editing && <MoreButton active={active} open={!!menu} onToggle={(at) => setMenu(at)} />}
      {menu && (
        <RowMenu at={menu} onClose={closeMenu}>
          <MenuItem onClick={() => setEditing(true)}>{t('common.rename')}</MenuItem>
          {!th.archived && <MenuItem onClick={() => togglePin(th.id)}>{th.pinned ? t('nav.unpin') : t('nav.pin')}</MenuItem>}
          <MenuItem onClick={() => (th.archived ? unarchiveThread(th.id) : archiveThread(th.id))}>
            {th.archived ? t('nav.unarchive') : t('nav.archive')}
          </MenuItem>
          {th.unread && <MenuItem onClick={() => clearUnread(th.id)}>{t('nav.markRead')}</MenuItem>}
          <MenuItem
            onClick={() => {
              void ensureThreadLoaded(th.id).then(async (thread) => {
                if (!thread) return
                await window.agentswitch.sys.copy(chatMarkdown(thread))
                toast({ kind: 'success', title: t('nav.copiedChat') })
              }).catch(() => toast({ kind: 'error', title: t('chat.loadFailed') }))
            }}
          >
            {t('nav.copyChat')}
          </MenuItem>
          {developer && (
            <>
              <MenuSep />
              <MenuItem onClick={() => openSessionVault(th.id)}>{t('vault.title')}</MenuItem>
              <MenuItem onClick={() => onNewHere(th.projectDir ?? null)}>{th.projectDir ? t('nav.newInProject', { name: baseName(th.projectDir) }) : t('nav.newNoProject')}</MenuItem>
              {th.projectDir && (
                <>
                  <MenuItem onClick={() => void window.agentswitch.sys.showInFolder(th.projectDir!)}>{t('common.showInFinder')}</MenuItem>
                  <MenuItem
                    onClick={() => {
                      void window.agentswitch.sys.copy(th.projectDir!)
                      toast({ kind: 'success', title: t('common.copied') })
                    }}
                  >
                    {t('proj.copyPath')}
                  </MenuItem>
                </>
              )}
            </>
          )}
          {busy && (
            <>
              <MenuSep />
              <MenuItem onClick={() => stop(th.id)}>{t('nav.stopReply')}</MenuItem>
            </>
          )}
          <MenuSep />
          <MenuItem danger onClick={() => onDelete(th)}>
            {t('nav.deleteChat')}
          </MenuItem>
        </RowMenu>
      )}
    </div>
  )
})

type MenuAt = { x: number; y: number; alignRight?: boolean; flipY?: number }
/** Closes the open row menu (an item was chosen). */
const MenuClose = createContext<() => void>(() => {})

/**
 * A chat row's menu uses a fixed portal outside the scrolling sidebar.
 * It stays inside the window and flips above the ··· button
 * when there is no room below. Layout updates only reposition the menu.
 */
function RowMenu({ at, onClose, children }: { at: MenuAt; onClose: () => void; children: ReactNode }) {
  const menuLayer = usePopoverLayer('contextMenu')
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useEscape(onClose)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => setPos(
      clampMenuPosition({
        anchorX: at.x,
        anchorY: at.y,
        menuWidth: el.offsetWidth,
        menuHeight: el.offsetHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 8,
        alignRight: at.alignRight,
        flipY: at.flipY
      })
    )
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    window.addEventListener('resize', fit)
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [at])
  useEffect(() => {
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose()
    const off = () => onClose()
    window.addEventListener('mousedown', down)
    window.addEventListener('blur', off)
    // Streaming updates can move the sidebar's scroll anchor. Only user scrolling dismisses the menu.
    window.addEventListener('wheel', down)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('blur', off)
      window.removeEventListener('wheel', down)
    }
  }, [onClose])
  return createPortal(
    <div
      ref={ref}
      role="menu"
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}
      style={{ position: 'fixed', left: pos?.left ?? at.x, top: pos?.top ?? at.y, visibility: pos ? 'visible' : 'hidden' }}
      className={`${menuSurface} ${menuLayer}`}
    >
      <MenuClose.Provider value={onClose}>{children}</MenuClose.Provider>
    </div>,
    document.body
  )
}

function MenuItem({ onClick, danger = false, children }: { onClick: () => void; danger?: boolean; children: ReactNode }) {
  const close = useContext<() => void>(MenuClose)
  const labelTitle = typeof children === 'string' ? children : undefined
  return (
    <button
      role="menuitem"
      title={labelTitle}
      type="button" className={menuItemCls(danger)}
      onClick={() => {
        close()
        onClick()
      }}
    >
      <span className="min-w-0 flex-1 truncate whitespace-nowrap">{children}</span>
    </button>
  )
}

const MenuSep = () => <div role="separator" className={menuSepCls} />

function NavItem({ active, icon, label, onClick, trailing }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void; trailing?: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`no-drag mt-0.5 flex h-9 w-full items-center gap-3 rounded-lg px-3 text-[14px] font-medium transition-colors ${
        active ? 'bg-black/[0.06] text-ink' : 'text-ink/80 hover:bg-black/[0.035]'
      }`}
    >
      <span className={active ? 'text-accent' : 'text-ink-2'}>{icon}</span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {trailing}
    </button>
  )
}

function SidebarVersionBadge({
  version,
  update,
  onOpenAbout,
  onStartUpdate
}: {
  version: string | null
  update: AppUpdateState
  onOpenAbout: () => void
  onStartUpdate: () => void
}) {
  if (update.status === 'ready') {
    const ver = update.release?.version ?? ''
    return (
      <button
        type="button"
        onClick={onOpenAbout}
        title={t('update.badgeRestartTip', { v: ver })}
        className="no-drag inline-flex h-[19px] shrink-0 items-center gap-1 rounded-full border border-ok/30 bg-ok-soft px-1.5 text-[11px] leading-none font-medium text-ok transition-colors hover:bg-ok/20"
      >
        <IconArrowUp size={10} strokeWidth={2.4} className="shrink-0" />
        <span className="truncate">{t('update.badgeRestart')}</span>
      </button>
    )
  }

  if (update.status === 'downloading') {
    const pct = update.progress?.percent ?? 0
    return (
      <button
        type="button"
        onClick={onOpenAbout}
        title={t('update.badgeDownloadingTip', { pct })}
        className="no-drag inline-flex h-[19px] shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-info-soft px-1.5 text-[11px] leading-none font-medium text-info tabular-nums transition-colors hover:bg-accent/15"
      >
        <Spinner size={10} className="shrink-0" />
        <span>{pct}%</span>
      </button>
    )
  }

  if (update.status === 'extracting') {
    return (
      <button
        type="button"
        onClick={onOpenAbout}
        title={t('update.extracting')}
        className="no-drag inline-flex h-[19px] shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-info-soft px-1.5 text-[11px] leading-none font-medium text-info transition-colors hover:bg-accent/15"
      >
        <Spinner size={10} className="shrink-0" />
        <span className="truncate">{t('update.badgePreparing')}</span>
      </button>
    )
  }

  if (update.status === 'available' && update.release) {
    return (
      <button
        type="button"
        onClick={onStartUpdate}
        title={t('update.badgeAvailableTip', { v: update.release.version })}
        className="no-drag inline-flex h-[19px] max-w-[84px] shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-info-soft px-1.5 text-[11px] leading-none font-medium text-info tabular-nums transition-colors hover:bg-accent/15"
      >
        <IconArrowUp size={10} strokeWidth={2.4} className="shrink-0" />
        <span className="truncate">v{update.release.version}</span>
      </button>
    )
  }

  if (!version) return null
  return (
    <button
      type="button"
      onClick={onOpenAbout}
      title={t('update.badgeCurrentTip', { v: version })}
      className="no-drag inline-flex h-[19px] max-w-[74px] shrink-0 items-center rounded-full border border-editor-hairline bg-fill px-1.5 text-[11px] leading-none font-medium text-ink-2 tabular-nums transition-colors hover:bg-fill-hover hover:text-ink"
    >
      <span className="truncate">{version}</span>
    </button>
  )
}

/** "今日 61M" beside 用量限额, plus a dot when the current driver is near its limit. */
function UsageSummary() {
  const { profiles } = useAppData()
  const snap = useUsage()
  const chat = useChat()
  const draft = useDraft()
  useSettings()
  const today = snap ? Object.values(snap.accounts).reduce((a, u) => a + tokenSum(u.today), 0) : 0
  const ctx = activeThread(chat) ?? draft
  const sorted = [...profiles].sort((a, b) => Number(isReady(b)) - Number(isReady(a)) || Number(isSignedIn(b)) - Number(isSignedIn(a)))
  const participants = ctx.participants.length ? ctx.participants : sorted.filter(isSignedIn).map((p) => p.id)
  const driver = pickDriver(ctx, sorted, participants)
  const model = ctx.driver.profileId === driver?.id ? ctx.driver.model : null
  const { level, reason } = quotaLevel(driver, driver ? snap?.accounts[driver.id] : undefined, model)
  return (
    <span className="flex items-center gap-1.5 text-[11px] font-normal text-ink-3 tabular-nums">
      {level !== 'ok' && driver && <span className={`h-1.5 w-1.5 rounded-full ${level === 'danger' ? 'bg-red' : 'bg-orange'}`} title={`${driver.name}: ${reason}`} />}
      {t('usage.today', { n: fmtTokens(today) })}
    </span>
  )
}

function timeGroupLabel(group: TimeGroup<unknown>): string {
  if (group.period !== 'calendar') return t(`nav.period.${group.period}`)
  const start = group.monthStart ?? 0
  const sameYear = new Date(start).getFullYear() === new Date().getFullYear()
  return new Intl.DateTimeFormat(currentLocale(), sameYear ? { month: 'long' } : { year: 'numeric', month: 'long' }).format(start)
}
