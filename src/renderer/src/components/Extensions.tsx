import { getModeCopyKey, type UiMode } from '../lib/uiMode'
import { BrandIcon } from './brandIcons'
import { useEffect, useRef, useState } from 'react'
import { useEscape } from '../lib/escStack'
import { EXT_CAPABILITY_TONE, isSignedIn } from '../lib/ui'
import { useAppActions, useSortedAccounts } from '../state/AppContext'
import { activeThread, useChat } from '../state/chat'
import { pickDriver, useDraft } from '../state/draft'
import {
  ALL_PACKS_ID, EXT_TABS, PINNED_PACK_ID, QUICK_CAPABILITY_TABS, capabilityLabel, cycleQuickCapabilityTab, extensionPack, extensionPackLabel, extensionPinKey, isEverydayCapability,
  groupExtensionPacks, matchesExtensionSearch, type buildQuickCapabilitiesView, type ExtensionPack,
  type ExtensionPackFilter, type ExtTabId, type QuickCapabilityItem, type QuickCapabilityTab
} from '../lib/slashTrigger'
import type { Locale, MsgKey } from '@shared/i18n'
import type { ExtDescription, ExtDetail, ExtOverview, ExtPackMeta, ExtSource, McpServer, ProfileKind, ProfileState, RuleFile, RuleScope } from '@shared/types'
import { getProviderCapabilities } from '@shared/providerCapabilities'
import {
  displayExtDescription, invalidateExtCache, pinnedFirst, setShowOriginalDesc, togglePin,
  useOverview, usePins, useShowOriginalDesc, useTranslateProgress
} from '../state/extensions'
import { t, useI18n } from '../state/i18n'
import { Markdown } from './Markdown'
import { IconChevronDown, IconCopy, IconExternal, IconFile, IconFolder, IconFolderTree, IconRefresh, IconSearch, IconSlash, IconStar, Spinner } from './icons'

const SOURCE_KEY = { project: 'ext.src.project', global: 'ext.src.global', plugin: 'ext.src.plugin', builtin: 'ext.src.builtin' } as const
export const sourceLabel = (s: ExtSource): string => t(SOURCE_KEY[s])
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
const SCOPE_KEY: Record<RuleScope, MsgKey> = { managed: 'ext.scope.managed', global: 'ext.src.global', project: 'ext.src.project', plugin: 'ext.src.plugin' }
const STATE_DOT: Record<McpServer['state'], string> = { on: 'bg-ok', off: 'bg-ink-3/40', pending: 'bg-warn' }
const Chevron = ({ open }: { open: boolean }) => <IconChevronDown size={12} className={`shrink-0 text-ink-3 transition-transform ${open ? '' : '-rotate-90'}`} />
const actionClass = 'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-ink-2 hover:bg-fill hover:text-ink'

type InventoryRow = QuickCapabilityItem & { id: string; label: string; subtitle?: string }
interface InventorySection {
  pack: ExtensionPack
  rows: InventoryRow[]
}

function inventorySections(data: ExtOverview, tab: ExtTabId, q: string, original: boolean, locale: Locale): InventorySection[] {
  const matches = matchesExtensionSearch
  if (tab === 'skills') {
    const items = data.skills.filter((item) =>
      matches(q, item.name, item.insert, item.description, item.translatedDescription, item.path, item.plugin, extensionPackLabel(extensionPack(item), locale), item.category, ...(item.tags ?? [])))
    return groupExtensionPacks(items).map(({ pack, items }) => ({
      pack,
      rows: items.map((item) => ({ type: tab, item, id: item.insert, label: item.insert, subtitle: displayExtDescription(item, original) }))
    }))
  }
  if (tab === 'agents') {
    const items = data.agents.filter((item) =>
      matches(q, item.name, item.description, item.translatedDescription, item.path, item.plugin, extensionPackLabel(extensionPack(item), locale), item.category, ...(item.tags ?? [])))
    return groupExtensionPacks(items).map(({ pack, items }) => ({
      pack,
      rows: items.map((item) => ({ type: tab, item, id: JSON.stringify([item.name, item.path]), label: item.name, subtitle: displayExtDescription(item, original) }))
    }))
  }
  const sections = new Map<string, InventorySection>()
  const add = (group: string, label: string, row: InventoryRow, kind: ExtSource = 'global') => {
    const existing = sections.get(group)
    if (existing) {
      existing.rows.push(row)
      existing.pack.count++
    } else {
      sections.set(group, { pack: { id: group, label, kind, count: 1 }, rows: [row] })
    }
  }
  if (tab === 'plugins') {
    for (const item of data.plugins) {
      if (!matches(q, item.name, item.key, item.description, item.translatedDescription, item.path, item.marketplace)) continue
      const label = item.marketplace || sourceLabel(item.source)
      add(`market:${item.marketplace || item.source}`, label, {
        type: tab, item, id: item.key, label: item.name, subtitle: displayExtDescription(item, original)
      })
    }
  } else if (tab === 'mcp') {
    for (const item of data.mcp) {
      if (!matches(q, item.name, item.plugin, item.command, item.url, item.configPath)) continue
      const pack = extensionPack(item)
      add(pack.id, pack.label || sourceLabel(item.source), {
        type: tab, item, id: JSON.stringify([item.source, item.name, item.plugin, item.configPath]), label: item.name, subtitle: item.transport
      }, item.source)
    }
  } else {
    for (const item of data.rules) {
      if (!matches(q, item.display, item.path, item.plugin)) continue
      add('context:rules', t('ext.rules'), { type: 'rules', item, id: item.path, label: item.display, subtitle: t(SCOPE_KEY[item.scope]) })
    }
    for (const [index, item] of data.hooks.entries()) {
      if (!matches(q, item.event, item.matcher, item.summary, item.plugin, item.name, item.file, item.type)) continue
      add(`context:hooks:${item.event}`, item.event, {
        type: 'hooks', item, id: `hook:${index}`, label: item.name || item.summary, subtitle: item.matcher || item.type
      })
    }
  }
  return [...sections.values()]
}

function InventoryGuide({ tab, message }: { tab: ExtTabId; message?: string }) {
  return (
    <div className="m-auto flex max-w-[32ch] flex-col items-center gap-2 px-4 py-5 text-center">
      <IconFolderTree size={22} className="mb-1 text-ink-2" />
      <p className="text-[13px] font-medium text-ink">{message || t('ext.detail.select')}</p>
      <p className="text-[12px] leading-relaxed text-ink-2">{t(`ext.desc.${tab}`)}</p>
    </div>
  )
}

function DetailFile({ path }: { path: string }) {
  const [detail, setDetail] = useState<ExtDetail | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    window.agentswitch.ext.readDetail(path).then(
      (result) => { if (live) setDetail(result) },
      () => { if (live) setFailed(true) }
    )
    return () => { live = false }
  }, [path])
  return (
    <section className="space-y-2 border-t border-hairline pt-4">
      <h3 className="text-[12px] font-semibold text-ink-2">{t('ext.detail.document')}</h3>
      {failed ? <p className="text-[12px] text-ink-2">{t('ext.previewFailed')}</p>
        : !detail ? <p className="text-[12px] text-ink-2">{t('ext.loading')}</p>
        : <>
          {detail.truncated && <p className="text-[12px] text-warn tabular-nums">{t('ext.detail.truncated', { size: fmtBytes(detail.bytes) })}</p>}
          {!detail.body.trim() ? <p className="text-[12px] text-ink-2">{t('ext.previewEmpty')}</p>
            : /\.(md|markdown)$/i.test(path) ? <div className="min-w-0 break-words select-text"><Markdown text={detail.body} readOnly /></div>
            : <pre className="font-mono text-[12px] break-all whitespace-pre-wrap text-ink-2 select-text">{detail.body}</pre>}
        </>}
    </section>
  )
}

function useDetailActions() {
  const { toast } = useAppActions()
  const copy = async (text: string) => {
    try {
      await window.agentswitch.sys.copy(text)
      toast({ kind: 'success', title: t('ext.detail.copied') })
    } catch {
      toast({ kind: 'error', title: t('ext.detail.copyFailed') })
    }
  }
  const open = async (path: string) => {
    try {
      await window.agentswitch.ext.openFile(path)
    } catch {
      toast({ kind: 'error', title: t('ext.detail.openFailed') })
    }
  }
  return { copy, open }
}

function DetailFileActions({ path, editable = true }: { path: string; editable?: boolean }) {
  const { open } = useDetailActions()
  return (
    <>
      {editable && <button type="button" onClick={() => void open(path)} className={actionClass}><IconExternal size={13} />{t('ext.detail.openEditor')}</button>}
      <button type="button" onClick={() => void window.agentswitch.ext.reveal(path)} className={actionClass}><IconFolder size={13} />{t('common.showInFinder')}</button>
    </>
  )
}

function DetailPath({ path }: { path: string }) {
  const { copy } = useDetailActions()
  return (
    <button type="button" onClick={() => void copy(path)} title={path} aria-label={t('ext.detail.copyPath', { path })}
      className="flex w-full min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left font-mono text-[11px] text-ink-2 hover:bg-fill hover:text-ink">
      <IconCopy size={12} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{path}</span>
    </button>
  )
}

function DetailFields({ fields }: { fields: [string, string | undefined | null][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[12px] leading-relaxed tabular-nums">
      {fields.map(([label, value]) => value ? (
        <div key={label} className="contents">
          <dt className="text-ink-2">{label}</dt>
          <dd className="font-mono break-all whitespace-pre-wrap text-ink select-text">{value}</dd>
        </div>
      ) : null)}
    </dl>
  )
}

function CapabilityInfo({ entry, original, quick = false }: {
  entry: QuickCapabilityItem
  original: boolean
  quick?: boolean
}) {
  const { type, item } = entry
  if (type === 'skills' || type === 'agents') {
    return (
      <>
        <PackBadges item={item} showSource />
        <DescriptionPreview item={item} original={original} />
        {type === 'agents' && <DetailFields fields={[[t('ext.detail.model'), item.model], [t('ext.detail.tools'), item.tools]]} />}
      </>
    )
  }
  if (type === 'plugins') {
    return (
      <>
        <MetadataBadges labels={[item.marketplace, sourceLabel(item.source), item.version, !item.enabled && t('ext.disabled')]} />
        <DescriptionPreview item={item} original={original} />
        <DetailFields fields={[
          [t('ext.tab.skills'), item.skills.join('\n')], [t('ext.tab.agents'), item.agents.join('\n')], [t('ext.tab.mcp'), item.mcp.join('\n')],
          [t('ext.hooks'), item.hooks.join('\n')], [t('ext.rules'), item.rules.join('\n')]
        ]} />
      </>
    )
  }
  if (type === 'mcp') {
    const status = item.state === 'off' ? t('ext.mcpOff') : item.state === 'pending' ? t('ext.mcpPending') : t('ext.mcpOn')
    const fields: [string, string | undefined][] = [
      [t('ext.mcpCmd'), item.command], [t('ext.mcpUrl'), item.url], [t('ext.mcpCwd'), quick ? undefined : item.cwd],
      [t('ext.mcpEnv'), item.envKeys?.join(', ')], [t('ext.mcpHeaders'), item.headerKeys?.join(', ')]
    ]
    return (
      <>
        <PackBadges item={item} labels={[item.transport, status, item.local && t('ext.mcpLocal'), item.managed && t('ext.mcpManaged')]} showSource />
        {fields.some(([, value]) => value) ? <DetailFields fields={fields} /> : <p className="text-[12px] text-ink-2">{t('ext.mcpNoDetail')}</p>}
      </>
    )
  }
  if (type === 'rules') {
    return (
      <>
        <MetadataBadges labels={[t(SCOPE_KEY[item.scope]), item.plugin]} />
        <p className="break-all text-[12px] tabular-nums text-ink-2">
          {[t('ext.ruleMeta', { size: fmtBytes(item.bytes), lines: item.lines }), item.importedBy && t('ext.importedBy', { file: item.importedBy }),
            item.truncated && t('ext.ruleTruncated')].filter(Boolean).join(' · ')}
        </p>
      </>
    )
  }
  return (
    <>
      <PackBadges item={item} labels={[item.event, item.type, item.off && t('ext.disabled')]} showSource />
      {item.matcher && <p className="font-mono text-[12px] break-all text-ink-2">{item.matcher}</p>}
      <pre className="font-mono text-[12px] break-all whitespace-pre-wrap text-ink select-text">{item.summary}</pre>
    </>
  )
}

function InventoryDetail({ row, kind, pins, original, revision, onEdit }: {
  row: InventoryRow
  kind: ProfileKind
  pins: string[]
  original: boolean
  revision: number
  onEdit: (rule: RuleFile) => void
}) {
  const { copy } = useDetailActions()
  const { type, item } = row
  const path = type === 'mcp' ? item.configPath : type === 'hooks' ? item.file : item.path
  const document = type === 'skills' || type === 'agents' || type === 'rules'
  const key = extensionPinKey(row)
  const heading = type === 'hooks' ? item.name || item.event : row.label
  return (
    <>
      <div className="flex min-w-0 items-start justify-between gap-2">
        <h2 title={heading} className={`min-w-0 flex-1 truncate text-[18px] font-semibold text-ink ${type === 'skills' || type === 'rules' ? 'font-mono' : ''}`}>
          {heading}
        </h2>
        <CapabilityPin kind={kind} pinKey={key} pinned={pins.includes(key)} />
      </div>
      <CapabilityInfo entry={row} original={original} />
      {(type === 'skills' || (path && (document || type === 'mcp'))) && (
        <div className="flex flex-wrap items-center gap-1">
          {type === 'skills' && <button type="button" className={actionClass} onClick={() => void copy(item.insert)}><IconCopy size={13} />{t('ext.detail.copyCommand')}</button>}
          {type === 'rules' && (item.scope === 'global' || item.scope === 'project') && <button type="button" className={actionClass} onClick={() => onEdit(item)}>{t('ext.ruleEdit')}</button>}
          {path && <DetailFileActions path={path} editable={document} />}
        </div>
      )}
      {path && <DetailPath path={path} />}
      {document && path && <DetailFile key={`${path}:${revision}`} path={path} />}
    </>
  )
}

function ExtensionWorkspace({ account, data, tab, projectDir, revision, onReload }: {
  account: ProfileState
  data: ExtOverview
  tab: ExtTabId
  projectDir: string | null
  revision: number
  onReload: () => void
}) {
  const { toast } = useAppActions()
  const original = useShowOriginalDesc()
  const pins = usePins(account.kind)
  const { locale } = useI18n()
  const [query, setQuery] = useState('')
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [selection, setSelection] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ path: string; display: string; exists: boolean } | null>(null)
  const preparation = useRef(0)
  const q = query.trim()
  const sections = inventorySections(data, tab, q, original, locale).flatMap(({ pack, rows }) => {
    const selectedRows = pinnedOnly ? rows.filter((row) => pins.includes(extensionPinKey(row))) : rows
    return selectedRows.length ? [{ pack: { ...pack, count: selectedRows.length }, rows: pinnedFirst(selectedRows, pins, extensionPinKey) }] : []
  })
  const allRows = sections.flatMap((section) => section.rows)
  const visibleRows = sections.flatMap((section) => (!q && collapsed.has(section.pack.id)) ? [] : section.rows)
  const selected = allRows.find((row) => row.id === selection) ?? visibleRows[0] ?? allRows[0]
  const activeId = editing ? selection : selected?.id ?? null
  const canCreate = tab === 'context' && getProviderCapabilities(account.kind).supportsExtensions
  const createGlobal = canCreate && !data.rules.some((rule) => rule.scope === 'global')
  const createProject = canCreate && !!projectDir && !data.rules.some((rule) => rule.scope === 'project')
  const startCreate = async (scope: 'global' | 'project') => {
    const request = ++preparation.current
    try {
      const target = await window.agentswitch.ext.prepareRule(account.id, projectDir, scope)
      if (request !== preparation.current) return
      setSelection(target.path)
      setEditing(target)
    } catch {
      if (request === preparation.current) toast({ kind: 'error', title: t('ext.detail.openFailed') })
    }
  }
  const empty = q ? 'ext.noMatchAny' : pinnedOnly ? 'ext.noPinned' : tab === 'skills' ? 'ext.noSkills'
    : tab === 'agents' ? (data.agentsDynamic ? 'ext.agentsDynamic' : 'ext.noAgents')
    : tab === 'plugins' ? 'ext.noPlugins' : tab === 'mcp' ? 'ext.mcpEmpty' : 'ext.noRules'
  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-editor-canvas">
      <aside className="flex min-h-0 w-[39%] min-w-[240px] max-w-[300px] shrink-0 flex-col border-r border-hairline bg-editor-chrome">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3 focus-within:inset-ring-1 focus-within:inset-ring-accent">
          <IconSearch size={14} className="shrink-0 text-ink-2" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t('ext.search')}
            placeholder={t('ext.search')} spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-2" />
        </div>
        <div className="flex shrink-0 gap-1 px-2 pt-1 text-[11.5px]">
          {[false, true].map((value) => (
            <button key={String(value)} type="button" aria-pressed={pinnedOnly === value} onClick={() => setPinnedOnly(value)}
              className={`rounded-md px-2 py-1 hover:bg-fill ${pinnedOnly === value ? 'bg-accent/10 text-accent' : 'text-ink-2'}`}>
              {t(value ? 'ext.filter.pinned' : 'ext.filter.all')}
            </button>
          ))}
        </div>
        {(createGlobal || createProject) && <div className="flex shrink-0 flex-wrap gap-1 px-2 pt-1">
          {createGlobal && <button type="button" className={actionClass} onClick={() => void startCreate('global')}>{t('ext.newGlobalRule')}</button>}
          {createProject && <button type="button" className={actionClass} onClick={() => void startCreate('project')}>{t('ext.newProjectRule')}</button>}
        </div>}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {sections.map(({ pack, rows }) => {
            const expanded = !!q || !collapsed.has(pack.id)
            return (
              <div key={pack.id} className="pb-1">
                <PackHeading pack={pack} expanded={expanded} locked={!!q} onToggle={() => {
                  if (q) return
                  setCollapsed((previous) => {
                    const next = new Set(previous)
                    if (!next.delete(pack.id)) next.add(pack.id)
                    return next
                  })
                }} />
                {expanded && rows.map((row) => {
                  const pinKey = extensionPinKey(row)
                  const pinned = pins.includes(pinKey)
                  const tone = EXT_CAPABILITY_TONE[row.type]
                  return <div key={row.id} className={`group flex min-h-7 min-w-0 items-center rounded-md pl-3 ${row.id === activeId ? tone.soft : 'hover:bg-fill'}`}>
                    <button type="button" aria-pressed={row.id === activeId} onClick={() => {
                      preparation.current++
                      setSelection(row.id)
                      setEditing(null)
                    }} className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-1 text-left">
                      <span className={`ml-1 size-1.5 shrink-0 rounded-full bg-current ${tone.text}`} aria-hidden />
                      {row.type === 'mcp' && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[row.item.state]}`} />}
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate text-[12.5px] leading-4 ${row.type === 'skills' || row.type === 'rules' ? 'font-mono' : ''} ${row.id === activeId ? tone.text : 'text-ink'}`}>{row.label}</span>
                        {row.subtitle && <span className="block truncate text-[11.5px] leading-4 text-ink-2">{row.subtitle}</span>}
                      </span>
                    </button>
                    <CapabilityPin kind={account.kind} pinKey={pinKey} pinned={pinned}
                      className={`mr-1 ${pinned || row.id === activeId ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`} />
                  </div>
                })}
              </div>
            )
          })}
          {!sections.length && <p className="px-2 py-3 text-[12px] text-ink-2">{t(empty)}</p>}
          {tab === 'mcp' && data.remoteNote && <p className="px-2 py-2 text-[11px] text-ink-2">{t('ext.remoteNote')}</p>}
          {tab === 'context' && !data.hooks.length && data.rules.length > 0 && <p className="px-2 py-2 text-[11px] text-ink-2">{t('ext.noHooks')}</p>}
        </div>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {editing ? (
          <div key={editing.path} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4">
            <h2 title={editing.display} className="min-w-0 truncate font-mono text-[16px] font-semibold text-ink">{editing.display}</h2>
            <DetailPath path={editing.path} />
            <RuleEditor path={editing.path} exists={editing.exists} onCancel={() => setEditing(null)} onSaved={() => {
              setEditing(null)
              toast({ kind: 'success', title: t('ext.ruleSaved') })
              onReload()
            }} />
          </div>
        ) : selected ? (
          <div key={selected.id} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-4">
            <InventoryDetail row={selected} kind={account.kind} pins={pins} original={original} revision={revision}
              onEdit={(rule) => setEditing({ path: rule.path, display: rule.display, exists: true })} />
          </div>
        ) : <InventoryGuide tab={tab} />}
      </main>
    </div>
  )
}

/** Inline editor for global/project rule markdown files. */
function RuleEditor({
  path,
  exists,
  onSaved,
  onCancel
}: {
  path: string
  exists: boolean
  onSaved: () => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState('')
  const [initial, setInitial] = useState('')
  const [loading, setLoading] = useState(exists)
  const [tooLarge, setTooLarge] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    let live = true
    setError(null)
    setTooLarge(false)
    if (!exists) {
      setDraft('')
      setInitial('')
      setLoading(false)
      setTimeout(() => areaRef.current?.focus(), 0)
      return
    }
    setLoading(true)
    window.agentswitch.ext.read(path).then(
      (res) => {
        if (!live) return
        setLoading(false)
        if (res.truncated) {
          setTooLarge(true)
          return
        }
        setDraft(res.text)
        setInitial(res.text)
        setTimeout(() => areaRef.current?.focus(), 0)
      },
      () => {
        if (!live) return
        setLoading(false)
        setError(t('ext.previewFailed'))
      }
    )
    return () => {
      live = false
    }
  }, [path, exists])

  const dirty = !exists ? draft.length > 0 : draft !== initial
  const lines = draft ? draft.split('\n').length - (draft.endsWith('\n') ? 1 : 0) : 0

  const save = async () => {
    if (saving || tooLarge) return
    setSaving(true)
    setError(null)
    try {
      await window.agentswitch.ext.writeRule(path, draft)
      onSaved()
    } catch {
      setError(t('ext.ruleSaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="border-t border-hairline pt-3">
      {loading ? (
        <div className="py-3 text-[12px] text-ink-3">{t('ext.loading')}</div>
      ) : tooLarge ? (
        <div className="py-2 text-[12px] text-warn">{t('ext.ruleTooLarge')}</div>
      ) : (
        <>
          <textarea
            ref={areaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                void save()
              } else if (e.key === 'Escape') {
                e.stopPropagation()
                onCancel()
              }
            }}
            placeholder={t('ext.rulePlaceholder')}
            className="min-h-[160px] max-h-[280px] w-full resize-y rounded-lg bg-surface px-2.5 py-2 font-mono text-[12px] leading-[18px] text-ink shadow-[inset_0_0_0_1px_var(--ring)] outline-none placeholder:text-ink-3 focus:shadow-[inset_0_0_0_1.5px_var(--accent)]"
          />
          <div className="mt-2 flex items-center gap-2 text-[11px] text-ink-3">
            <span className="tabular-nums">{t('ext.ruleMeta', { size: fmtBytes(new Blob([draft]).size), lines })}</span>
            <span>·</span>
            <span>{t('ext.ruleSaveHint')}</span>
            {error && <span className="text-danger">{error}</span>}
            <span className="flex-1" />
            <button onClick={onCancel} className="rounded-md px-2.5 py-1 text-[11.5px] font-medium text-ink-2 hover:bg-black/[0.06] hover:text-ink">
              {t('ext.ruleCancel')}
            </button>
            <button
              onClick={() => void save()}
              disabled={saving || (!dirty && exists)}
              className="rounded-md bg-accent-solid px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-45"
            >
              {saving ? '…' : t('ext.ruleSave')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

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
      className={`flex h-7 shrink-0 items-center justify-center gap-1 rounded-full px-1.5 text-[12px] font-medium whitespace-nowrap transition-colors hover:bg-fill hover:text-ink @min-[560px]/chat-pane:px-2.5 ${open ? 'bg-accent/10 text-accent' : 'text-ink-2'}`}
    >
      <IconSlash size={13} className="shrink-0" />
      <span className="hidden @min-[560px]/chat-pane:inline">{label}</span>
    </button>
  )
}

function PackHeading({ pack, expanded, locked = false, onToggle }: { pack: ExtensionPackFilter; expanded: boolean; locked?: boolean; onToggle: () => void }) {
  const { locale } = useI18n()
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-disabled={locked}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onToggle}
      className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-[11.5px] font-medium text-ink-2 hover:bg-fill hover:text-ink"
    >
      <Chevron open={expanded} />
      <span className="min-w-0 flex-1 truncate">{extensionPackLabel(pack, locale)}</span>
      <span className="text-ink-3 tabular-nums">{pack.count}</span>
    </button>
  )
}

function DescriptionPreview({ item, original }: { item: ExtDescription; original: boolean }) {
  const description = displayExtDescription(item, original)
  const compare = !original && !!item.description && !!item.translatedDescription && item.description !== item.translatedDescription
  return (
    <div className="space-y-3">
      <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-ink select-text">{description || t('ext.detail.noDescription')}</p>
      {compare && (
        <div className="border-l border-hairline pl-3 text-[12px] leading-relaxed break-words whitespace-pre-wrap text-ink-2 select-text">
          <p className="mb-0.5 text-[11px] font-medium">{t('ext.detail.original')}</p>
          {item.description}
        </div>
      )}
    </div>
  )
}

function MetadataBadges({ labels }: { labels: (string | false | null | undefined)[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {[...new Set(labels.filter((label): label is string => typeof label === 'string' && !!label))].map((label) => (
        <span key={label} className="max-w-full rounded-md bg-fill px-1.5 py-0.5 text-[11px] break-words text-ink-2 tabular-nums">{label}</span>
      ))}
    </div>
  )
}
function PackBadges({ item, labels = [], showSource = false }: {
  item: ExtPackMeta & { source: ExtSource; plugin?: string }
  labels?: (string | false | null | undefined)[]
  showSource?: boolean
}) {
  const { locale } = useI18n()
  const pack = extensionPack(item)
  const source = showSource && pack.id !== 'global:personal' ? sourceLabel(item.source) : undefined
  return <MetadataBadges labels={[extensionPackLabel(pack, locale), source, item.category, ...(item.tags ?? []), ...labels]} />
}

function CapabilityPin({ kind, pinKey, pinned, onToggle, className = '' }: { kind: ProfileKind; pinKey: string; pinned: boolean; onToggle?: () => void; className?: string }) {
  return (
    <button
      type="button"
      aria-label={t(pinned ? 'ext.unpin' : 'ext.pin')}
      aria-pressed={pinned}
      disabled={pinKey.length >= 240}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { onToggle?.(); togglePin(kind, pinKey) }}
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

export function QuickSkillsPopover({
  uiMode = 'developer', advancedOpen = false, advancedCount = 0, onToggleAdvanced,
  mode, query, groups, onTab, onPackFilter, onTogglePack,
  kind, pins, loading, active, onQuery, onPick, onHover, onDismiss, onCancel, onManage
}: {
  uiMode?: UiMode
  advancedOpen?: boolean
  advancedCount?: number
  onToggleAdvanced?: () => void
  mode: 'inline' | 'picker'
  query: string
  groups: ReturnType<typeof buildQuickCapabilitiesView>
  onTab: (tab: QuickCapabilityTab) => void
  onPackFilter: (id: string) => void
  onTogglePack: (id: string) => void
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
}) {
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const filters = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const picker = mode === 'picker'
  const simple = uiMode === 'simple'
  const { locale } = useI18n()
  const preferOriginal = useShowOriginalDesc()
  const original = !simple && preferOriginal
  const { effectiveTab, fallbackAll, allCount, showTypeBadge, packs, sections, flat, showPackBar, packFilter, tabCounts } = groups
  const searching = !!query.trim()
  const selected = flat[active]
  const selectedFilter = packs.findIndex((pack) => pack.id === packFilter)
  const filterIndex = Math.max(0, selectedFilter)
  const rowIndices = new Map(flat.map((item, index) => [item, index]))

  const hasMountedList = useRef(false)
  useEffect(() => {
    const el = list.current
    if (!el) return
    // Keep the top group header fully visible at rest and when resetting to the first row.
    if (active === 0) {
      if (el.scrollTop !== 0) el.scrollTop = 0
      hasMountedList.current = true
      return
    }
    if (!hasMountedList.current) {
      hasMountedList.current = true
      return
    }
    el.querySelector<HTMLElement>(`[data-skill-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, flat])
  useEffect(() => {
    const el = filters.current
    if (!el || filterIndex === 0) return
    el.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [filterIndex, showPackBar])
  useEffect(() => {
    tabs.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [effectiveTab])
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

  const showGroupedSections = !showTypeBadge && packFilter === ALL_PACKS_ID

  const renderResult = (entry: QuickCapabilityItem) => {
    const index = rowIndices.get(entry)!
    const pinKey = extensionPinKey(entry)
    const starred = pins.includes(pinKey)
    const description = capabilitySubtitle(entry, original)
    const label = simple && entry.type === 'skills' && entry.item.insert === '/compact' ? t('mode.compact') : capabilityLabel(entry)
    const highlighted = index === active
    const tone = EXT_CAPABILITY_TONE[entry.type]
    return (
      <div key={`${pinKey}:${index}`} data-skill-index={index} onMouseEnter={() => onHover(index)}
        className={`group relative flex min-w-0 items-center gap-1 rounded-md pr-1.5 transition-colors ${highlighted ? 'bg-(--as-active-bg)' : 'hover:bg-(--as-hover-bg)'}`}>
        {highlighted && <span aria-hidden className="absolute top-1.5 bottom-1.5 left-0.5 w-[2px] rounded-full bg-ink/70" />}
        <button type="button" aria-pressed={highlighted} onFocus={() => onHover(index)} onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(entry)} className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left">
          <span className={`size-1.5 shrink-0 rounded-full bg-current ${tone.text}`} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-[12.5px] leading-4 ${highlighted ? 'font-medium text-ink' : 'text-ink'} ${entry.type === 'skills' || entry.type === 'rules' ? 'font-mono' : ''}`}>{label}</span>
            {description && <span className="mt-0.5 block truncate text-[11.5px] leading-4 text-ink-2">{description}</span>}
          </span>
          {!simple && showTypeBadge && <span className={`shrink-0 rounded bg-fill px-1.5 py-0.5 text-[10px] leading-none text-ink-2`}>{t(TYPE_BADGE_KEY[entry.type])}</span>}
        </button>
        {kind && <CapabilityPin kind={kind} pinKey={pinKey} pinned={starred}
          className={starred || highlighted ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'} />}
      </div>
    )
  }

  return (
    <div ref={root} data-quick-skills-popover onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      if (!picker && event.key === 'Escape') {
        event.preventDefault()
        onCancel()
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (!simple && event.key === 'Tab') {
        event.preventDefault()
        onTab(cycleQuickCapabilityTab(effectiveTab, event.shiftKey ? -1 : 1))
      } else if (!simple && picker && !query.trim() && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        const direction = event.key === 'ArrowLeft' ? -1 : 1
        if (showPackBar) onPackFilter(packs[(filterIndex + direction + packs.length) % packs.length].id)
        else onTab(cycleQuickCapabilityTab(effectiveTab, direction))
      } else if (flat.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault()
        const direction = event.key === 'ArrowDown' ? 1 : -1
        onHover((active + direction + flat.length) % flat.length)
      } else if (event.key === 'Enter' && selected && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault()
        onPick(selected)
      }
    }} className="@container/skills-panel flex as-skills-panel w-full flex-col overflow-hidden rounded-[12px] border border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]">
      {(picker || !simple) && (
        <div className={`flex shrink-0 flex-col border-b border-hairline bg-elevated ${
          picker && !simple
            ? '@min-[760px]/skills-panel:h-11 @min-[760px]/skills-panel:flex-row @min-[760px]/skills-panel:items-center @min-[760px]/skills-panel:justify-between @min-[760px]/skills-panel:gap-3 @min-[760px]/skills-panel:px-3.5'
            : ''
        }`}>
          {picker && (
            <div className={`flex h-10 min-w-0 flex-1 items-center gap-2 px-3.5 ${!simple ? '@min-[760px]/skills-panel:h-full @min-[760px]/skills-panel:px-0' : ''}`}>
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
          {!simple && (
            <div
              ref={tabs}
              role="group"
              aria-label={t('set.extensions')}
              className={`no-scrollbar flex shrink-0 items-stretch gap-0.5 overflow-x-auto ${
                picker
                  ? 'h-9 border-t border-hairline px-2.5 @min-[760px]/skills-panel:h-full @min-[760px]/skills-panel:border-t-0 @min-[760px]/skills-panel:px-0'
                  : 'h-10 px-3'
              }`}
            >
              {kind === 'kiro' && <span className="mr-1 flex shrink-0 items-center gap-1 text-[11px] font-medium text-engine-kiro"><BrandIcon kind="kiro" size={14} />Kiro</span>}
              {QUICK_CAPABILITY_TABS.map((id) => {
                const count = id === 'all' ? allCount : tabCounts[id]
                const isActive = effectiveTab === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={isActive}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onTab(id)}
                    className={`flex shrink-0 items-center gap-1 border-b-2 px-2 text-[12px] whitespace-nowrap transition-colors ${
                      isActive ? 'border-ink font-medium text-ink' : 'border-transparent text-ink-2 hover:text-ink'
                    }`}
                  >
                    {t(`ext.tab.${id}`)}
                    <span className={`text-[11px] tabular-nums ${isActive ? 'text-ink-2' : searching && id !== 'all' && count === 0 ? 'text-ink-3/50' : 'text-ink-3'}`}>{count}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Column 1: Left Pack Directory Rail (>= 860px, hidden for single-source categories) */}
        {!simple && showPackBar && (
          <nav
            ref={filters}
            aria-label={t('ext.pack.filter')}
            className="hidden min-h-0 w-[196px] shrink-0 flex-col border-r border-hairline bg-surface-2 @min-[860px]/skills-panel:flex"
          >
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-2">
              {packs.map((pack, index) => {
                const label = extensionPackLabel(pack, locale)
                const isSelected = index === filterIndex
                return (
                  <button
                    key={pack.id}
                    type="button"
                    title={label}
                    aria-pressed={isSelected}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onPackFilter(pack.id)}
                    className={`flex h-[30px] w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12px] transition-colors ${
                      isSelected
                        ? 'bg-(--as-active-bg) font-semibold text-ink'
                        : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    <span className={`shrink-0 text-[11px] tabular-nums ${isSelected ? 'text-ink-2' : 'text-ink-3'}`}>{pack.count}</span>
                  </button>
                )
              })}
            </div>
          </nav>
        )}

        {/* Column 2: Center Capability List */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-editor-canvas">
          {/* Compact pack selector for 2-col / 1-col (< 860px) when multiple packs exist */}
          {!simple && showPackBar && (
            <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-surface-2 px-2.5 @min-[860px]/skills-panel:hidden">
              <span className="shrink-0 text-[11px] text-ink-3">{t('ext.pack.filter')}</span>
              <select
                aria-label={t('ext.pack.filter')}
                value={packs[filterIndex]?.id ?? ALL_PACKS_ID}
                onChange={(event) => onPackFilter(event.target.value)}
                className="min-w-0 flex-1 truncate bg-transparent text-right text-[12px] font-medium text-ink outline-none tabular-nums"
              >
                {packs.map((pack) => (
                  <option key={pack.id} value={pack.id}>
                    {extensionPackLabel(pack, locale)} ({pack.count})
                  </option>
                ))}
              </select>
            </div>
          )}
          <div ref={list} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-pt-2 px-2 py-2">
            {fallbackAll && <p role="status" className="px-2 py-1.5 text-[11.5px] text-ink-2">{t('ext.quickFallbackHint')}</p>}
            {simple
              ? flat.filter(isEverydayCapability).map(renderResult)
              : !showGroupedSections
                ? flat.map(renderResult)
                : sections.map(({ pack, items, expanded }) => (
                  <div key={pack.id} className="pb-1.5 last:pb-0">
                    <PackHeading pack={pack} expanded={expanded} locked={searching} onToggle={() => { if (!searching) onTogglePack(pack.id) }} />
                    {expanded && <div className="mt-0.5 space-y-0.5">{items.map(renderResult)}</div>}
                  </div>
                ))}
            {simple && advancedCount > 0 && (
              <div className="mt-1 border-t border-hairline pt-1">
                <button type="button" aria-expanded={advancedOpen} onMouseDown={(event) => event.preventDefault()}
                  onClick={onToggleAdvanced} className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-[12px] text-ink-2 hover:bg-fill">
                  <IconChevronDown size={12} className={`process-chevron ${advancedOpen ? 'rotate-180' : ''}`} />
                  {t('mode.advancedTools')}
                </button>
                {advancedOpen && flat.filter((entry) => !isEverydayCapability(entry)).map(renderResult)}
              </div>
            )}
            {!flat.length && !sections.length && !advancedCount && <div className="px-2.5 py-3 text-[12px] text-ink-2">{t(loading ? 'ext.quickLoading' : searching ? 'ext.quickNoMatch' : packFilter === PINNED_PACK_ID ? 'ext.noPinned' : 'ext.quickEmpty')}</div>}
            {effectiveTab === 'skills' && !searching && !showPackBar && flat.length === 1 && packs.some((pack) => pack.id === 'builtin') && (
              <p className="px-2.5 py-2 text-[12px] text-ink-2">{t(loading ? 'ext.quickLoading' : 'ext.quickEmpty')}</p>
            )}
          </div>
        </div>

        {/* Column 3: Right Live Detail Preview (fixed 330px on >= 860px, hidden on < 560px) */}
        {!simple && selected && (
          <aside className="hidden min-h-0 w-[clamp(240px,42%,330px)] shrink-0 flex-col border-l border-hairline bg-surface-2 @min-[560px]/skills-panel:flex @min-[860px]/skills-panel:w-[330px]">
            <div key={`${effectiveTab}:${active}:${extensionPinKey(selected)}`} tabIndex={-1} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-4 py-3.5">
              <div className="flex items-start justify-between gap-2">
                <h2 className={`min-w-0 text-[15px] leading-snug font-semibold break-words [overflow-wrap:anywhere] text-ink ${selected.type === 'skills' || selected.type === 'rules' ? 'font-mono' : ''}`}>{capabilityLabel(selected)}</h2>
                {kind && <CapabilityPin kind={kind} pinKey={extensionPinKey(selected)} pinned={pins.includes(extensionPinKey(selected))} onToggle={() => onHover(active)} />}
              </div>
              <CapabilityInfo entry={selected} original={original} quick />
            </div>
            <div className="flex shrink-0 items-center justify-end border-t border-hairline px-3.5 py-2">
              <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(selected)}
                className="rounded-md bg-(--as-primary-btn-bg) px-2.5 py-1 text-[11.5px] font-medium text-(--as-primary-btn-fg) transition-opacity hover:opacity-90">{t('ext.quickInsert')}</button>
            </div>
          </aside>
        )}
      </div>
      {!simple && <div className="flex min-h-[25px] shrink-0 items-center justify-between gap-x-2 border-t border-hairline px-3 text-[11px] text-ink-2">
        <span>{t('ext.quickNavHint')}</span>
        <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onManage}
          className="rounded-md px-1 py-0.5 text-right hover:text-ink">{t('ext.manageAll')}</button>
      </div>}
    </div>
  )
}

export function ExtensionsSettingsView() {
  const { toast } = useAppActions()
  const { locale } = useI18n()
  const chat = useChat()
  const draft = useDraft()
  const accounts = useSortedAccounts()
  const context = activeThread(chat) ?? draft
  const projectDir = context.projectDir
  const participants = context.participants.length ? context.participants : accounts.filter(isSignedIn).map((account) => account.id)
  const [accountId, setAccountId] = useState('')
  const account = accounts.find((item) => item.id === accountId) ?? pickDriver(context, accounts, participants)
  const { data, loading, reload } = useOverview(account?.id ?? null, projectDir)
  const [tab, setTab] = useState<ExtTabId>('skills')
  const [revision, setRevision] = useState(0)
  const refresh = () => {
    void reload().then(() => setRevision((current) => current + 1))
  }
  const original = useShowOriginalDesc()
  const progress = useTranslateProgress()
  const [launching, setLaunching] = useState(false)
  const running = progress?.status === 'running'
  const count = data?.untranslatedCount ?? 0
  const translateLabel = running ? t('ext.translate.running', { done: progress.done, total: progress.total })
    : !data ? t('ext.translate.button')
      : count ? t('ext.translate.count', { n: count }) : t('ext.translate.complete')
  const translateDescriptions = async () => {
    if (running) {
      await window.agentswitch.ext.cancelTranslate().catch(() => {
        toast({ kind: 'error', title: t('ext.translate.cancelFailed') })
      })
      return
    }
    if (!account || !count || launching) return
    setLaunching(true)
    try {
      const result = await window.agentswitch.ext.translateDescriptions({ profileId: account.id, cwd: projectDir, locale })
      if (result.status === 'noop') invalidateExtCache()
      if (result.status === 'busy') toast({ kind: 'info', title: t('ext.translate.busy') })
      if (result.status === 'error') {
        const { detail, diagnostics } = result
        const partial = result.translated ? t('ext.translate.partial', { n: result.translated }) : undefined
        toast({
          kind: 'error',
          title: t(result.error === 'cache-write' ? 'ext.translate.cacheWrite' : 'ext.translate.unavailable'),
          desc: [partial, detail?.replaceAll(' / ', '\n')].filter(Boolean).join('\n') || undefined,
          action: detail ? {
            label: t('ext.translate.copyDiag'),
            run: () => {
              const report = diagnostics?.length ? `${detail}\n\n${JSON.stringify(diagnostics, null, 2)}` : detail
              void window.agentswitch.sys.copy(report).then(
                () => toast({ kind: 'success', title: t('ext.translate.diagCopied') }),
                () => toast({ kind: 'error', title: t('ext.detail.copyFailed') })
              )
            }
          } : undefined
        })
      }
      if (result.status === 'cancelled' && result.translated) {
        toast({ kind: 'info', title: t('ext.translate.cancelledPartial', { n: result.translated }) })
      }
    } catch {
      toast({ kind: 'error', title: t('ext.translate.unavailable') })
    } finally {
      setLaunching(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-editor-canvas">
      <div className="flex h-[39px] shrink-0 items-center gap-2 overflow-x-auto border-b border-hairline bg-elevated px-3 whitespace-nowrap">
        <label className="flex shrink-0 items-center gap-1.5 text-[12px] text-ink-2">
          {account?.kind === 'kiro' && <BrandIcon kind="kiro" size={14} />}
          {t('ext.accountSelect')}
          <select
            value={account?.id ?? ''}
            disabled={!accounts.length}
            onChange={(event) => setAccountId(event.target.value)}
            className="max-w-[132px] rounded-md bg-fill px-2 py-1 text-[12px] text-ink"
          >
            {!accounts.length && <option value="">{t('ext.noAccount')}</option>}
            {accounts.map((item) => <option key={item.id} value={item.id}>{item.kind === 'kiro' && !/kiro/i.test(item.name) ? `Kiro · ${item.name}` : item.name}</option>)}
          </select>
        </label>
        <div role="group" aria-label={t('set.extensions')} className="flex h-full shrink-0 items-stretch gap-1">
          {EXT_TABS.map((id) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}
              className={`border-b-2 px-1.5 pt-0.5 text-[12px] ${tab === id ? `border-current font-medium ${EXT_CAPABILITY_TONE[id].text}` : 'border-transparent text-ink-2 hover:text-ink'}`}>
              {t(`ext.tab.${id}`)}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          {data?.hasTranslations && (
            <div role="group" className="flex items-center text-[11.5px]">
              {[false, true].map((value) => (
                <button
                  key={String(value)}
                  type="button"
                  aria-pressed={original === value}
                  onClick={() => setShowOriginalDesc(value)}
                  className={`rounded-md px-1.5 py-1 hover:bg-fill ${original === value ? 'bg-accent/10 text-accent' : 'text-ink-3'}`}
                >
                  {t(value ? 'ext.translate.original' : 'ext.translate.translated')}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => void translateDescriptions()}
            disabled={!running && (!count || loading || launching)}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-ink-2 tabular-nums enabled:hover:bg-fill enabled:hover:text-ink disabled:text-ink-3"
            title={t('ext.translate.tooltip')}
          >
            {running && <Spinner size={11} />}
            <span>{translateLabel}</span>
            {running && <span className="text-ink-3">· {t('common.cancel')}</span>}
          </button>
          <button
            onClick={refresh}
            disabled={loading || !account}
            className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-[12px] text-ink-2 hover:bg-fill hover:text-ink disabled:opacity-60"
            title={t('ext.reload')}
          >
            {loading ? <Spinner size={11} /> : <IconRefresh size={12} />} {t('common.refresh')}
          </button>
        </div>
      </div>
      {account && data ? (
        <ExtensionWorkspace key={JSON.stringify([account.id, projectDir, tab])}
          account={account} data={data} tab={tab} projectDir={projectDir} revision={revision} onReload={refresh} />
      ) : <InventoryGuide tab={tab} message={t(!account ? 'ext.noAccount' : loading ? 'ext.loading' : 'ext.previewFailed')} />}
      {data && (
        <div className="shrink-0 border-t border-hairline bg-elevated px-3.5 py-1.5 text-[11px] text-ink-2 tabular-nums">
          <div className="truncate">
            {t('ext.readFrom', { dir: data.configDir })}
            {data.project ? ` · ${data.project.split('/').filter(Boolean).pop()}` : ''}
            {data.errors > 0 && <span className="text-warn"> · {t('ext.parseErrors', { n: data.errors })}</span>}
          </div>
        </div>
      )}
    </div>
  )
}
