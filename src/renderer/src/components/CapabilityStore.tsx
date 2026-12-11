import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  categoryOf, DEFAULT_MCP_PROFILE, inCategory, MCP_PROFILES, parseMcpServersJson, type CapabilityCatalog, type CapabilityDetail, type CapabilityItem,
  type CapabilityKind, type CapabilityTransport, type McpConfig, type McpProfile, type StoreCatalog, type StoreCategory, type StoreEntry
} from '@shared/capabilities'
import type { MsgKey } from '@shared/i18n'
import { useEscape } from '../lib/escStack'
import { matchesExtensionSearch } from '../lib/slashTrigger'
import { EXT_CAPABILITY_TONE } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { useSettings } from '../state/settings'
import {
  capabilityToken, consumeStoreNavRequest, insertIntoComposer, invalidateCapabilities, setCapabilityEnabled, setCapabilityPinned,
  setMcpProfile, setRuleSync, useCapabilities, useStoreNavRequest
} from '../state/capabilities'
import { activeThread, useChat } from '../state/chat'
import { useDraft } from '../state/draft'
import { setShowOriginalDesc, useShowOriginalDesc, useTranslateProgress } from '../state/extensions'
import { t, useI18n } from '../state/i18n'
import { Modal, ModalBody, ModalFooter, Segmented, Switch } from './common'
import { Markdown } from './Markdown'
import { SheetCloseButton } from './WorkspaceSheetModal'
import {
  IconChevronDown, IconCopy, IconExternal, IconFolder, IconPlay, IconPlus, IconRefresh, IconSearch, IconStar, IconX, Spinner
} from './icons'

/**
 * Capability Store: the global capability library as a card grid with a detail drawer.
 * Everything shown here is shared by every CLI and account; toggles and edits are stored by
 * AgentSwitch and never written into a CLI's own config folder.
 */

type View = 'installed' | 'discover'
type Status = 'all' | 'enabled' | 'pinned'
type SourceFilter = null | 'project' | 'local' | 'managed' | `pack:${string}`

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

const ghostBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] whitespace-nowrap text-ink-2 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-desktop)] hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-50'
const primaryBtn = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-(--as-primary-btn-bg) px-2.5 text-[12px] font-medium whitespace-nowrap text-(--as-primary-btn-fg) transition-opacity duration-[var(--motion-fast)] hover:opacity-90 disabled:opacity-50'
const fieldCls = 'h-8 w-full min-w-0 rounded-md border border-hairline bg-surface px-2.5 text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus:border-accent'

export const isProjectItem = (item: CapabilityItem): boolean => item.origin === 'project' || item.sources.some((s) => s.scope === 'project')
const isManaged = (item: CapabilityItem): boolean => item.origin === 'agentswitch-managed' || item.origin === 'store' || !!item.overridden
const isLocal = (item: CapabilityItem): boolean => item.origin === 'local-discovered'

export function capabilityDescription(item: Pick<CapabilityItem, 'description' | 'translatedDescription'>, original: boolean): string {
  return original ? item.description : item.translatedDescription ?? item.description
}

/** Store list filtering (exported for tests). */
export function filterCapabilities(items: CapabilityItem[], opts: {
  category: StoreCategory
  status: Status
  source: SourceFilter
  query: string
}): CapabilityItem[] {
  const q = opts.query.trim()
  return items.filter((item) => {
    if (!inCategory(item, opts.category)) return false
    if (opts.status === 'enabled' && !item.enabled) return false
    if (opts.status === 'pinned' && !item.pinned) return false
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

function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'accent' }) {
  return (
    <span className={`inline-flex max-w-[180px] shrink-0 items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-[11px] leading-none ${
      tone === 'accent' ? 'bg-accent/10 text-accent' : 'bg-fill text-ink-2'
    }`}>{children}</span>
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
      className={`grid size-6 shrink-0 place-items-center rounded-md transition-colors duration-[var(--motion-fast)] hover:bg-(--as-hover-bg) ${pinned ? 'text-warn' : 'text-ink-3 hover:text-ink'}`}
    >
      <IconStar size={14} filled={pinned} />
    </button>
  )
}

function itemTags(item: CapabilityItem, developer: boolean): ReactNode[] {
  const tags: ReactNode[] = []
  if (item.kind === 'mcp' && item.mcp) {
    tags.push(<Tag key="transport"><span aria-hidden className={`size-1.5 rounded-full ${item.enabled ? 'bg-ok' : 'bg-ink-3/40'}`} />{item.mcp.transport}</Tag>)
  }
  if (isProjectItem(item)) tags.push(<Tag key="project" tone="accent">{t('cap.src.project')}</Tag>)
  if (item.hostPrivate) tags.push(<Tag key="host">{t('cap.src.hostPrivate')}</Tag>)
  if (item.pack) tags.push(<Tag key="pack">{item.pack}</Tag>)
  if (isManaged(item)) tags.push(<Tag key="managed">{t(item.overridden ? 'cap.src.override' : item.origin === 'store' ? 'cap.src.store' : 'cap.src.managed')}</Tag>)
  else if (isLocal(item) && !item.pack) tags.push(<Tag key="local">{t('cap.src.local')}</Tag>)
  if (developer && item.kind === 'hook' && item.hook) tags.push(<Tag key="proto">{item.hook.protocol}</Tag>)
  return tags
}

function CapabilityCard({ item, projectDir, original, developer, selected, onOpen, onToast }: {
  item: CapabilityItem
  projectDir: string | null
  original: boolean
  developer: boolean
  selected: boolean
  onOpen: () => void
  onToast: (title: string, kind?: 'success' | 'error') => void
}) {
  const description = capabilityDescription(item, original)
  const [testing, setTesting] = useState(false)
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
  return (
    <div
      role="button"
      tabIndex={0}
      data-capability-card={item.id}
      aria-pressed={selected}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      className={`group flex min-w-0 cursor-default flex-col gap-2 rounded-xl border bg-elevated p-3.5 text-left outline-none transition-[border-color,box-shadow] duration-[var(--motion-base)] ease-[var(--ease-desktop)] focus-visible:border-accent ${
        selected ? 'border-accent shadow-[0_0_0_1px_var(--accent)]' : 'border-hairline hover:border-(--as-border-strong)'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <KindBadge kind={item.kind} />
        <span className={`min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink ${item.kind === 'rule' ? 'font-mono text-[12.5px]' : ''}`} title={item.displayName}>
          {item.kind === 'rule' ? item.name : item.displayName}
        </span>
        <Switch size="sm" on={item.enabled} label={t(item.enabled ? 'cap.disable' : 'cap.enable')}
          onChange={(value) => void setCapabilityEnabled(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
      </div>
      <div className="flex min-h-[18px] min-w-0 flex-wrap items-center gap-1 overflow-hidden">{itemTags(item, developer)}</div>
      <p className="line-clamp-2 min-h-[2.9em] text-[12.5px] leading-[1.45] break-words text-ink-2">
        {item.kind === 'hook' ? item.hook?.summary : item.kind === 'mcp' && !description ? (developer ? item.mcp?.command ?? item.mcp?.url : t('cap.mcpNoDesc')) : description || t('ext.detail.noDescription')}
      </p>
      <div className="flex min-w-0 items-center gap-1">
        <StarButton pinned={item.pinned} onToggle={() => void setCapabilityPinned(item.id, !item.pinned).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
        <span className="flex-1" />
        {(item.kind === 'skill' || item.kind === 'agent') && (
          <>
            <button type="button" className={ghostBtn} onClick={(event) => { event.stopPropagation(); copy() }}>
              <IconCopy size={13} />{t('cap.copyCommand')}
            </button>
            <button type="button" className={ghostBtn} disabled={!item.enabled} title={item.enabled ? undefined : t('cap.enableFirst')}
              onClick={(event) => { event.stopPropagation(); insertIntoComposer(capabilityToken(item)); onToast(t('cap.inserted')) }}>
              <IconPlay size={12} />{t('cap.useNow')}
            </button>
          </>
        )}
        {item.kind === 'mcp' && (
          <>
            <button type="button" className={ghostBtn} onClick={(event) => { event.stopPropagation(); onOpen() }}>{t('cap.configure')}</button>
            <button type="button" className={ghostBtn} disabled={testing} onClick={(event) => { event.stopPropagation(); void runTest() }}>
              {testing && <Spinner size={11} />}{t('cap.test')}
            </button>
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

function CapabilityDrawer({ item, projectDir, original, developer, onClose, onToast }: {
  item: CapabilityItem
  projectDir: string | null
  original: boolean
  developer: boolean
  onClose: () => void
  onToast: (title: string, kind?: 'success' | 'error') => void
}) {
  const [detail, setDetail] = useState<CapabilityDetail | null>(null)
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [test, setTest] = useState<{ ok: boolean; detail: string; ms: number } | 'running' | null>(null)
  useEscape(onClose, true, onClose)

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
      className="as-store-drawer absolute inset-y-0 right-0 z-10 flex flex-col border-l border-(--as-border-strong) bg-elevated shadow-[var(--as-composer-shadow)]"
    >
      <header className="flex min-h-[48px] shrink-0 items-center gap-2 border-b border-hairline px-5 py-2">
        <KindBadge kind={item.kind} />
        <h2 className="min-w-0 flex-1 text-[14px] font-semibold break-words [overflow-wrap:anywhere] text-ink">{item.displayName}</h2>
        <button type="button" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
          className="grid size-7 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink">
          <IconX size={15} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <DrawerSection title={t('cap.drawer.state')}>
          <div className="flex items-center justify-between gap-3 text-[13px] text-ink">
            <span>{t('cap.drawer.enabledGlobal')}</span>
            <Switch on={item.enabled} label={t(item.enabled ? 'cap.disable' : 'cap.enable')}
              onChange={(value) => void setCapabilityEnabled(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
          </div>
          <div className="flex items-center justify-between gap-3 text-[13px] text-ink">
            <span>{t('cap.drawer.pinned')}</span>
            <Switch on={item.pinned} label={t(item.pinned ? 'ext.unpin' : 'ext.pin')}
              onChange={(value) => void setCapabilityPinned(item.id, value).catch(() => onToast(t('cap.saveFailed'), 'error'))} />
          </div>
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
    <div className="@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-(--as-canvas-subtle) p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] text-ink-2">{t('cap.discover.intro')}</p>
        <button type="button" className={ghostBtn} onClick={onImportUrl}><IconExternal size={13} />{t('cap.discover.importUrl')}</button>
      </div>
      {failed.length > 0 && <p className="mb-3 text-[12px] text-warn">{t('cap.discover.sourceFailed', { list: failed.map((s) => s.label).join(', ') })}</p>}
      {!catalog ? <div className="grid place-items-center py-16"><Spinner size={14} /></div> : (
        <div className="as-store-grid grid gap-3">
          {entries.map((entry) => (
            <div key={entry.id} data-store-entry={entry.id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-hairline bg-elevated p-3.5">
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

function NavRow({ label, count, active, onClick, indent = false }: { label: string; count?: number; active: boolean; onClick: () => void; indent?: boolean }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className={`flex h-7 w-full min-w-0 items-center gap-2 rounded-md text-left text-[12.5px] transition-colors duration-[var(--motion-fast)] ${indent ? 'pr-2 pl-3' : 'px-2'} ${
        active ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
      }`}>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && <span className="shrink-0 text-[11px] text-ink-3 tabular-nums">{count}</span>}
    </button>
  )
}

function NavGroup({ title, children, collapsible = false, defaultOpen = true }: { title: string; children: ReactNode; collapsible?: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="space-y-0.5">
      {collapsible ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex h-6 w-full items-center gap-1 px-2 text-left text-[11px] font-medium text-ink-3 hover:text-ink-2">
          <IconChevronDown size={11} className={`transition-transform duration-[var(--motion-fast)] ${open ? '' : '-rotate-90'}`} />{title}
        </button>
      ) : <div className="flex h-6 items-center px-2 text-[11px] font-medium text-ink-3">{title}</div>}
      {(!collapsible || open) && children}
    </div>
  )
}

// ---- store root -------------------------------------------------------------------------------------

const CARD_BATCH = 60

export function CapabilityStoreView({ onClose }: { onClose?: () => void } = {}) {
  const { toast } = useAppActions()
  const { locale } = useI18n()
  const { uiMode } = useSettings()
  const developer = uiMode !== 'simple'
  const chat = useChat()
  const draft = useDraft()
  const projectDir = (activeThread(chat) ?? draft).projectDir
  const { data, loading, reload } = useCapabilities(projectDir, true)
  const [view, setView] = useState<View>('installed')
  const [category, setCategory] = useState<StoreCategory>('all')
  const [source, setSource] = useState<SourceFilter>(null)
  const [status, setStatus] = useState<Status>('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [adding, setAdding] = useState<AddTab | null>(null)
  const preferOriginal = useShowOriginalDesc()
  const original = developer && preferOriginal
  const progress = useTranslateProgress()
  const [launching, setLaunching] = useState(false)
  const nav = useStoreNavRequest()
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!nav) return
    setView('installed')
    setCategory(nav.category)
    setSource(null)
    setStatus('all')
    if (nav.addMcp) setAdding('mcp')
    consumeStoreNavRequest(nav.seq)
  }, [nav])

  const toastMsg = (title: string, kind: 'success' | 'error' | 'info' = 'info') => toast({ kind, title })
  const items = data?.items ?? []
  // Order is fixed while the filters and the item set stay the same, so a card never jumps
  // away under the cursor when it is toggled or pinned; it re-sorts on the next filter change.
  const latest = useRef(items)
  latest.current = items
  const idsKey = useMemo(() => items.map((item) => item.id).join('\n'), [items])
  const orderedIds = useMemo(
    () => filterCapabilities(latest.current, { category, status, source, query }).map((item) => item.id),
    [idsKey, category, status, source, query]
  )
  const visible = useMemo(() => {
    const byId = new Map(items.map((item) => [item.id, item]))
    return orderedIds.flatMap((id) => byId.get(id) ?? [])
  }, [items, orderedIds])
  // Hundreds of local capabilities: mount the grid in batches as the user scrolls.
  const [limit, setLimit] = useState(CARD_BATCH)
  useEffect(() => setLimit(CARD_BATCH), [category, status, source, query, view])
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
  const selected = selectedId ? items.find((item) => item.id === selectedId) ?? null : null
  const counts = useMemo(() => {
    const byCat: Record<StoreCategory, number> = { all: items.length, skills: 0, mcp: 0, agents: 0, context: 0 }
    for (const item of items) byCat[categoryOf(item.kind)]++
    return byCat
  }, [items])
  const sourceCounts = useMemo(() => ({
    project: items.filter(isProjectItem).length,
    local: items.filter(isLocal).length,
    managed: items.filter(isManaged).length
  }), [items])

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
    setSelectedId(null)
  }

  return (
    <div data-capability-store className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-editor-canvas">
      <div className="flex h-[48px] shrink-0 items-center gap-3 border-b border-hairline bg-elevated px-4">
        <h2 className="shrink-0 text-[14px] font-semibold text-ink">{t('cap.title')}</h2>
        <Segmented size="md" value={view} onChange={(next) => { setView(next); setSelectedId(null) }} options={[
          { value: 'installed', label: `${t('cap.view.installed')} (${items.length})` },
          { value: 'discover', label: t('cap.view.discover') }
        ]} />
        <span className="flex-1" />
        <label className="flex h-8 w-[min(280px,32%)] min-w-[140px] items-center gap-2 rounded-lg bg-fill px-2.5">
          <IconSearch size={13} className="shrink-0 text-ink-3" />
          <input ref={searchRef} value={query} spellCheck={false} placeholder={t('cap.searchPlaceholder')} aria-label={t('cap.searchPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-3" />
        </label>
        <button type="button" className={primaryBtn} onClick={() => setAdding('mcp')}><IconPlus size={13} />{t('cap.addImport')}</button>
        <button type="button" onClick={() => void reload()} disabled={loading} title={t('ext.reload')} aria-label={t('ext.reload')}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink disabled:opacity-60">
          {loading ? <Spinner size={12} /> : <IconRefresh size={14} />}
        </button>
        {onClose && <SheetCloseButton onClick={onClose} label={t('set.close')} />}
      </div>
      {view === 'installed' && (
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-hairline bg-elevated px-4">
          {(['all', 'enabled', 'pinned'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={status === value} onClick={() => setStatus(value)}
              className={`h-6 rounded-full px-2.5 text-[12px] transition-colors duration-[var(--motion-fast)] ${
                status === value ? 'bg-(--as-primary-btn-bg) text-(--as-primary-btn-fg)' : 'bg-fill text-ink-2 hover:text-ink'
              }`}>{t(`cap.status.${value}`)}</button>
          ))}
          {category === 'mcp' && (
            <div className="ml-2 flex items-center gap-2" title={t('cap.mcpProfile.hint')}>
              <span className="text-[11.5px] text-ink-3">{t('cap.mcpProfile.label')}</span>
              <Segmented
                size="sm"
                value={data?.mcpProfile ?? DEFAULT_MCP_PROFILE}
                onChange={(profile: McpProfile) => void setMcpProfile(profile).catch(() => toastMsg(t('cap.saveFailed'), 'error'))}
                options={MCP_PROFILES.map((profile) => ({ value: profile, label: t(`cap.mcpProfile.${profile}`) }))}
              />
            </div>
          )}
          {category === 'context' && (
            <div className="ml-2 flex items-center gap-2" title={t('cap.ruleSync.hint')}>
              <span className="text-[11.5px] text-ink-3">{t('cap.ruleSync.label')}</span>
              <Switch
                size="sm"
                on={Boolean(data?.syncCrossCliRules)}
                label={t('cap.ruleSync.label')}
                onChange={(value) => void setRuleSync(value).catch(() => toastMsg(t('cap.saveFailed'), 'error'))}
              />
            </div>
          )}
          <span className="flex-1" />
          {developer && data?.hasTranslations && (
            <div role="group" className="flex items-center text-[11.5px]">
              {[false, true].map((value) => (
                <button key={String(value)} type="button" aria-pressed={preferOriginal === value} onClick={() => setShowOriginalDesc(value)}
                  className={`rounded-md px-1.5 py-1 hover:bg-fill ${preferOriginal === value ? 'bg-accent/10 text-accent' : 'text-ink-3'}`}>
                  {t(value ? 'ext.translate.original' : 'ext.translate.translated')}
                </button>
              ))}
            </div>
          )}
          <button type="button" onClick={() => void translate()} disabled={!running && (!untranslated || launching)} title={t('ext.translate.tooltip')}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-ink-2 tabular-nums enabled:hover:bg-fill enabled:hover:text-ink disabled:text-ink-3">
            {running && <Spinner size={11} />}<span>{translateLabel}</span>{running && <span className="text-ink-3">· {t('common.cancel')}</span>}
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <nav aria-label={t('cap.title')} className="w-[188px] shrink-0 space-y-3 overflow-y-auto border-r border-hairline bg-elevated px-2 py-3">
          <NavGroup title={t('cap.nav.byType')}>
            {categories.map((id) => (
              <NavRow key={id} label={t(CATEGORY_LABEL[id])} count={view === 'installed' ? counts[id] : undefined}
                active={category === id} onClick={() => pickCategory(id)} />
            ))}
          </NavGroup>
          {!developer && view === 'installed' && counts.context > 0 && (
            <NavGroup title={t('cap.nav.advanced')} collapsible defaultOpen={category === 'context'}>
              <NavRow label={t('cap.cat.context')} count={counts.context} active={category === 'context'} onClick={() => pickCategory('context')} indent />
            </NavGroup>
          )}
          {view === 'installed' && (
            <NavGroup title={t('cap.nav.bySource')} collapsible>
              <NavRow label={t('cap.nav.allSources')} active={source === null} onClick={() => setSource(null)} indent />
              {sourceCounts.project > 0 && <NavRow label={t('cap.src.project')} count={sourceCounts.project} active={source === 'project'} onClick={() => setSource('project')} indent />}
              <NavRow label={t('cap.nav.local')} count={sourceCounts.local} active={source === 'local'} onClick={() => setSource('local')} indent />
              <NavRow label={t('cap.nav.managed')} count={sourceCounts.managed} active={source === 'managed'} onClick={() => setSource('managed')} indent />
            </NavGroup>
          )}
          {view === 'installed' && !!data?.packs.length && (
            <NavGroup title={t('cap.nav.packs')} collapsible>
              {data.packs.map((pack) => (
                <NavRow key={pack.id} label={pack.label} count={pack.count} active={source === `pack:${pack.label}`}
                  onClick={() => setSource(source === `pack:${pack.label}` ? null : `pack:${pack.label}`)} indent />
              ))}
            </NavGroup>
          )}
        </nav>
        {view === 'installed' ? (
          <div className="@container min-h-0 min-w-0 flex-1 overflow-y-auto bg-(--as-canvas-subtle) p-4">
            {!data ? <div className="grid place-items-center py-16"><Spinner size={14} /></div> : visible.length ? (
              <div className="as-store-grid grid gap-3">
                {visible.slice(0, limit).map((item) => (
                  <CapabilityCard key={item.id} item={item} projectDir={projectDir} original={original} developer={developer} selected={item.id === selectedId}
                    onOpen={() => setSelectedId(item.id)} onToast={(title, kind) => toastMsg(title, kind)} />
                ))}
                {limit < visible.length && <div ref={sentinel} aria-hidden className="col-span-full h-px" />}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                <p className="text-[13px] text-ink-2">{t(query ? 'ext.quickNoMatch' : 'cap.empty')}</p>
                {!query && (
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
        ) : (
          <DiscoverView projectDir={projectDir} category={category} query={query} onToast={(title, kind) => toastMsg(title, kind)}
            onImportUrl={() => setAdding('url')}
            onInstalled={(id) => { setView('installed'); setSelectedId(id) }} />
        )}
      </div>
      {selected && view === 'installed' && (
        <CapabilityDrawer key={selected.id} item={selected} projectDir={projectDir} original={original} developer={developer}
          onClose={() => setSelectedId(null)} onToast={(title, kind) => toastMsg(title, kind)} />
      )}
      {adding && (
        <AddCapabilityModal initialTab={adding} onClose={() => setAdding(null)} onToast={(title, kind) => toastMsg(title, kind)}
          onDone={(ids) => { setAdding(null); setView('installed'); setSelectedId(ids[0] ?? null) }} />
      )}
    </div>
  )
}

export type { CapabilityCatalog }
