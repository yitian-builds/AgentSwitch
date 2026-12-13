import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentIndexActionTier,
  AgentIndexBestList,
  AgentIndexCatalogItem,
  AgentIndexInstallSpecPreview,
  AgentIndexSnapshot
} from '@shared/agentIndex'
import type { ProfileKind } from '@shared/types'
import {
  clampStoreDetailWidth,
  clampStoreSidebarWidth,
  maxStoreDetailWidth,
  maxStoreSidebarWidth,
  readStoredPaneWidth,
  STORE_DETAIL_DEFAULT,
  STORE_DETAIL_MIN,
  STORE_DETAIL_STORAGE_KEY,
  STORE_SIDEBAR_DEFAULT,
  STORE_SIDEBAR_MIN,
  STORE_SIDEBAR_STORAGE_KEY,
  writeStoredPaneWidth
} from '../lib/storeLayout'
import { useAppActions } from '../state/AppContext'
import { useSettings } from '../state/settings'
import { t, useI18n } from '../state/i18n'
import { CLI_SEMANTIC, SolidPortalTooltip } from './CapabilityAuthDrawer'
import { EditorResizeHandle } from './EditorResizeHandle'
import {
  IconAlert as AlertTriangle,
  IconArrowUp as Send,
  IconCheck as Check,
  IconCopy as Copy,
  IconExternal as ExternalLink,
  IconLock as ShieldCheck,
  IconPuzzle as Layers,
  IconSliders as Scale,
  IconSparkle as Sparkles,
  IconStar as Star,
  IconTerminal as Terminal,
  IconX as X
} from './icons'

export interface AgentIndexDiscoverViewProps {
  cwd: string | null
  query: string
  refreshSeq: number
  initialSlug?: string | null
  initialSnapshot?: AgentIndexSnapshot | null
  sidebarWidth?: number
  windowWidth?: number
  onSidebarWidthChange?: (width: number) => void
  onSidebarWidthReset?: () => void
  onJumpToInstalled: (capabilityId: string, openAuth?: boolean) => void
  onCatalogStatsChange?: (stats: {
    total: number
    source: AgentIndexSnapshot['source']
    loading: boolean
    lastSyncedAt?: number | null
    generatedAt?: string
  }) => void
}

type SortKey = 'recommended' | 'trending' | 'stars' | 'active'
type NavScope =
  | { kind: 'all' }
  | { kind: 'picks' }
  | { kind: 'trending' }
  | { kind: 'l1' }
  | { kind: 'best-list'; id: string }
  | { kind: 'category'; name: string }

const ENGINES: ProfileKind[] = ['claude', 'codex', 'gemini', 'reasonix', 'kiro']
const ENGINE_LABEL: Record<ProfileKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  reasonix: 'Reasonix',
  kiro: 'Kiro'
}
const PAGE_SIZE = 60

function formatCompactNum(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function formatSyncTime(val: number | string | null | undefined): string | null {
  if (val === null || val === undefined || val === '') return null
  const date = new Date(val)
  if (Number.isNaN(date.getTime())) return null
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function localizedText(
  fallback: string,
  i18nMap: Partial<Record<'zh-CN' | 'zh-TW' | 'ja', string>> | undefined,
  locale: string
): string {
  if (locale === 'zh-CN' && i18nMap?.['zh-CN']) return i18nMap['zh-CN']
  if (locale === 'zh-TW' && i18nMap?.['zh-TW']) return i18nMap['zh-TW']
  if (locale === 'ja' && i18nMap?.ja) return i18nMap.ja
  return fallback
}

/**
 * Restrained low-saturation gray badges for action tiers in list/compare rows so soft semantic
 * green (`bg-ok-soft text-ok`) stays exclusively reserved for `✓ 已安装`.
 */
function tierBadgeStyle(
  tier: AgentIndexActionTier,
  compact = false
): { labelKey: Parameters<typeof t>[0]; cls: string } {
  if (tier === 'l1-install') {
    return { labelKey: 'discover.tierL1', cls: 'bg-fill text-ink-2' }
  }
  if (tier === 'l2-ai-assist') {
    return { labelKey: compact ? 'discover.tierL2Short' : 'discover.tierL2', cls: 'bg-fill text-ink-2' }
  }
  return { labelKey: 'discover.tierL3', cls: 'bg-fill text-ink-3' }
}

/** Pure keyboard-stepping helper for middle list Up/Down navigation (exported for tests). */
export function stepSelectionIndex(slugs: readonly string[], current: string | null, delta: -1 | 1): string | null {
  if (slugs.length === 0) return null
  const idx = current ? slugs.indexOf(current) : -1
  if (idx < 0) return delta > 0 ? slugs[0] : slugs[slugs.length - 1]
  const next = Math.max(0, Math.min(slugs.length - 1, idx + delta))
  return slugs[next]
}

/** Pure compare list toggle with max-4 cap (exported for tests). */
export function toggleCompareList(
  prev: readonly string[],
  slug: string,
  max = 4
): { next: string[]; hitLimit: boolean; added: boolean } {
  if (prev.includes(slug)) {
    return { next: prev.filter((s) => s !== slug), hitLimit: false, added: false }
  }
  if (prev.length >= max) {
    return { next: [...prev], hitLimit: true, added: false }
  }
  return { next: [...prev, slug], hitLimit: false, added: true }
}

export function buildL2InstallPrompt(item: AgentIndexCatalogItem, locale: string): string {
  const desc = localizedText(item.tagline, item.taglineI18n, locale)
  if (locale === 'zh-CN' || locale === 'zh-TW') {
    const cmdLine = item.installCommand ? `\n- 参考安装命令：\`${item.installCommand}\`` : ''
    return [
      `请帮我在当前工作区评估并安装 **${item.name}**（${item.kind.toUpperCase()}）：`,
      `- 简介：${desc}`,
      `- 开源仓库：${item.repoUrl || item.pageUrl}`,
      `- AgentIndex 详情：${item.pageUrl}${cmdLine}`,
      '',
      '执行安装前请先：',
      '1. 检查所需运行环境并说明将要安装的内容；',
      '2. 保持本机系统 CLI 配置文件不受污染（除非我明确确认）；',
      '3. 安装完成后验证可用性并告诉我如何使用。'
    ].join('\n')
  }
  if (locale === 'ja') {
    const cmdLine = item.installCommand ? `\n- 参考コマンド: \`${item.installCommand}\`` : ''
    return [
      `現在のワークスペースで **${item.name}** (${item.kind.toUpperCase()}) の導入を評価・支援してください。`,
      `- 概要: ${desc}`,
      `- リポジトリ: ${item.repoUrl || item.pageUrl}`,
      `- AgentIndex: ${item.pageUrl}${cmdLine}`,
      '',
      'インストール実行前に必要なランタイムを確認し、システム CLI 設定を無断で変更しないでください。'
    ].join('\n')
  }
  const cmdLine = item.installCommand ? `\n- Reference install command: \`${item.installCommand}\`` : ''
  return [
    `Please help me evaluate and install **${item.name}** (${item.kind.toUpperCase()}) in my current workspace.`,
    `- Summary: ${desc}`,
    `- Repository: ${item.repoUrl || item.pageUrl}`,
    `- AgentIndex page: ${item.pageUrl}${cmdLine}`,
    '',
    'Before running any installation commands:',
    '1. Check required runtimes and explain what will be installed.',
    '2. Keep system CLI configs untouched unless I explicitly approve.',
    '3. Verify the installation and show me how to use it.'
  ].join('\n')
}

export function buildL3EvaluatePrompt(item: AgentIndexCatalogItem, locale: string): string {
  const desc = localizedText(item.tagline, item.taglineI18n, locale)
  if (locale === 'zh-CN' || locale === 'zh-TW') {
    return [
      `请结合当前项目技术栈，帮我评估 **${item.name}** 是否适合引入：`,
      `- 简介：${desc}`,
      `- 分类：${item.category} · Stars：${item.stars.toLocaleString()}${item.starsDelta7d ? `（7 日 +${item.starsDelta7d}）` : ''}`,
      `- 开源仓库：${item.repoUrl || item.pageUrl}`,
      '',
      '请重点分析：核心优势、潜在权衡、接入成本以及值得对比的替代方案。'
    ].join('\n')
  }
  if (locale === 'ja') {
    return [
      `現在のプロジェクトに対して **${item.name}** の適合性を評価してください。`,
      `- 概要: ${desc}`,
      `- カテゴリ: ${item.category} · Stars: ${item.stars.toLocaleString()}${item.starsDelta7d ? ` (+${item.starsDelta7d} / 7d)` : ''}`,
      `- リポジトリ: ${item.repoUrl || item.pageUrl}`,
      '',
      '強み・トレードオフ・導入コスト・代替候補を簡潔にまとめてください。'
    ].join('\n')
  }
  return [
    `Please evaluate **${item.name}** for my current project and tell me whether it fits our stack.`,
    `- Summary: ${desc}`,
    `- Category: ${item.category} · Stars: ${item.stars.toLocaleString()}${item.starsDelta7d ? ` (+${item.starsDelta7d} / 7d)` : ''}`,
    `- Repository: ${item.repoUrl || item.pageUrl}`,
    '',
    'Please cover: core strengths, trade-offs, integration effort, and alternatives I should consider.'
  ].join('\n')
}

export function buildComparePrompt(items: AgentIndexCatalogItem[], locale: string): string {
  const lines = items.map((item) => {
    const desc = localizedText(item.tagline, item.taglineI18n, locale)
    return `- **${item.name}** (${item.category}, ${item.stars.toLocaleString()}★, ${item.license ?? 'N/A'}): ${desc} (${item.repoUrl || item.pageUrl})`
  })
  if (locale === 'zh-CN' || locale === 'zh-TW') {
    return [
      `请把以下 ${items.length} 个来自 AgentIndex 的工具结合当前项目做横向选型对比：`,
      ...lines,
      '',
      '请给出简洁的优缺点对比表、最推荐的选型结论以及具体下一步建议。'
    ].join('\n')
  }
  if (locale === 'ja') {
    return [
      `AgentIndex の以下 ${items.length} 件のツールを現在のプロジェクト向けに横並び比較してください：`,
      ...lines,
      '',
      '簡潔な比較表、最適な推奨案、具体的な次のステップを提示してください。'
    ].join('\n')
  }
  return [
    `Please compare these ${items.length} tools from AgentIndex side-by-side for my current project:`,
    ...lines,
    '',
    'Give me a concise trade-off table, best-fit recommendation, and concrete next step.'
  ].join('\n')
}

const secondaryActionBtn =
  'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-hairline bg-elevated px-3 text-[12px] font-medium whitespace-nowrap text-ink-2 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] hover:border-(--as-border-strong) hover:bg-(--as-hover-bg) hover:text-ink'

export function AgentIndexDiscoverView({
  cwd,
  query,
  refreshSeq,
  initialSlug,
  initialSnapshot = null,
  sidebarWidth: controlledSidebarWidth,
  windowWidth: controlledWindowWidth,
  onSidebarWidthChange,
  onSidebarWidthReset,
  onJumpToInstalled,
  onCatalogStatsChange
}: AgentIndexDiscoverViewProps) {
  const { locale } = useI18n()
  const { toast } = useAppActions()
  const { uiMode } = useSettings()
  const developer = uiMode !== 'simple'

  const [localWindowWidth, setLocalWindowWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
  )
  const effectiveWindowWidth = controlledWindowWidth ?? localWindowWidth

  const [localSidebarWidth, setLocalSidebarWidth] = useState<number>(() =>
    clampStoreSidebarWidth(
      readStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, STORE_SIDEBAR_DEFAULT),
      effectiveWindowWidth
    )
  )
  const effectiveSidebarWidth = controlledSidebarWidth ?? localSidebarWidth

  const [detailWidth, setDetailWidth] = useState<number>(() =>
    clampStoreDetailWidth(
      readStoredPaneWidth(STORE_DETAIL_STORAGE_KEY, STORE_DETAIL_DEFAULT),
      effectiveWindowWidth,
      effectiveSidebarWidth
    )
  )

  useEffect(() => {
    if (controlledWindowWidth !== undefined || typeof window === 'undefined') return
    const onResize = () => {
      const nextW = window.innerWidth > 0 ? window.innerWidth : 1280
      setLocalWindowWidth(nextW)
      setLocalSidebarWidth((prev) => clampStoreSidebarWidth(prev, nextW))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [controlledWindowWidth])

  useEffect(() => {
    setDetailWidth((prev) => clampStoreDetailWidth(prev, effectiveWindowWidth, effectiveSidebarWidth))
  }, [effectiveWindowWidth, effectiveSidebarWidth])

  const handleSidebarResize = useCallback((nextWidth: number) => {
    const clamped = clampStoreSidebarWidth(nextWidth, effectiveWindowWidth)
    if (onSidebarWidthChange) {
      onSidebarWidthChange(clamped)
    } else {
      setLocalSidebarWidth(clamped)
      writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, clamped)
    }
  }, [effectiveWindowWidth, onSidebarWidthChange])

  const handleSidebarReset = useCallback(() => {
    if (onSidebarWidthReset) {
      onSidebarWidthReset()
    } else {
      const clamped = clampStoreSidebarWidth(STORE_SIDEBAR_DEFAULT, effectiveWindowWidth)
      setLocalSidebarWidth(clamped)
      writeStoredPaneWidth(STORE_SIDEBAR_STORAGE_KEY, clamped)
    }
  }, [effectiveWindowWidth, onSidebarWidthReset])

  const handleDetailResize = useCallback((nextWidth: number) => {
    const clamped = clampStoreDetailWidth(nextWidth, effectiveWindowWidth, effectiveSidebarWidth)
    setDetailWidth(clamped)
    writeStoredPaneWidth(STORE_DETAIL_STORAGE_KEY, clamped)
  }, [effectiveWindowWidth, effectiveSidebarWidth])

  const handleDetailReset = useCallback(() => {
    const clamped = clampStoreDetailWidth(STORE_DETAIL_DEFAULT, effectiveWindowWidth, effectiveSidebarWidth)
    setDetailWidth(clamped)
    writeStoredPaneWidth(STORE_DETAIL_STORAGE_KEY, clamped)
  }, [effectiveWindowWidth, effectiveSidebarWidth])

  const [snapshot, setSnapshot] = useState<AgentIndexSnapshot | null>(initialSnapshot)
  const [loading, setLoading] = useState(initialSnapshot === null)
  const [navScope, setNavScope] = useState<NavScope>({ kind: 'all' })
  const [tierFilter, setTierFilter] = useState<'all' | AgentIndexActionTier>('all')
  const [sortBy, setSortBy] = useState<SortKey>('recommended')
  const [selectedSlug, setSelectedSlug] = useState<string | null>(
    initialSlug ?? initialSnapshot?.items[0]?.slug ?? null
  )
  const [compareSlugs, setCompareSlugs] = useState<string[]>([])
  const [compareMode, setCompareMode] = useState(false)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)

  // L1 preview modal state
  const [previewItem, setPreviewItem] = useState<AgentIndexCatalogItem | null>(null)
  const [previewData, setPreviewData] = useState<AgentIndexInstallSpecPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [installingL1, setInstallingL1] = useState(false)
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null)

  const primaryActionRef = useRef<HTMLButtonElement>(null)
  const listContainerRef = useRef<HTMLDivElement>(null)

  const loadSnapshot = useCallback(async (forceRefresh = false) => {
    setLoading(true)
    try {
      const snap = await window.agentswitch.store.agentIndexCatalog(cwd, forceRefresh)
      setSnapshot(snap)
      onCatalogStatsChange?.({
        total: snap.items.length,
        source: snap.source,
        loading: false,
        lastSyncedAt: snap.lastSyncedAt,
        generatedAt: snap.generatedAt
      })
    } catch (err) {
      toast({ kind: 'error', title: t('discover.loadFailed'), desc: err instanceof Error ? err.message : String(err) })
      onCatalogStatsChange?.({ total: 0, source: 'bundled', loading: false })
    } finally {
      setLoading(false)
    }
  }, [cwd, onCatalogStatsChange, toast])

  useEffect(() => {
    if (initialSnapshot && refreshSeq === 0) return
    void loadSnapshot(refreshSeq > 0)
  }, [initialSnapshot, loadSnapshot, refreshSeq])

  // Refresh installed map when capabilities change in Installed tab or after L1 install
  useEffect(() => {
    if (typeof window === 'undefined' || !window.agentswitch?.cap?.onChanged) return
    const off = window.agentswitch.cap.onChanged(() => {
      void loadSnapshot(false)
    })
    return off
  }, [loadSnapshot])

  useEffect(() => {
    if (initialSlug) {
      setSelectedSlug(initialSlug)
      setCompareMode(false)
    }
  }, [initialSlug])

  const items = snapshot?.items ?? []
  const bestLists = snapshot?.bestLists ?? []
  const installedBySlug = snapshot?.installedBySlug ?? {}

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [items])

  const picksCount = useMemo(() => items.filter((i) => Boolean(i.editorsPick)).length, [items])
  const l1Count = useMemo(() => items.filter((i) => i.actionTier === 'l1-install').length, [items])
  const trendingCount = useMemo(() => items.filter((i) => (i.starsDelta7d ?? 0) > 0).length, [items])

  const activeBestList: AgentIndexBestList | null = useMemo(() => {
    if (navScope.kind !== 'best-list') return null
    return bestLists.find((b) => b.id === navScope.id) ?? null
  }, [bestLists, navScope])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    const listSlugSet = activeBestList ? new Set(activeBestList.itemSlugs) : null

    const list = items.filter((item) => {
      if (navScope.kind === 'picks' && !item.editorsPick) return false
      if (navScope.kind === 'l1' && item.actionTier !== 'l1-install') return false
      if (navScope.kind === 'trending' && (item.starsDelta7d ?? 0) <= 0) return false
      if (navScope.kind === 'category' && item.category !== navScope.name) return false
      if (listSlugSet && !listSlugSet.has(item.slug)) return false
      if (tierFilter !== 'all' && item.actionTier !== tierFilter) return false
      if (q) {
        const hay = [
          item.name,
          item.slug,
          item.tagline,
          item.taglineI18n?.['zh-CN'] ?? '',
          item.taglineI18n?.['zh-TW'] ?? '',
          item.taglineI18n?.ja ?? '',
          item.category,
          ...(item.tags ?? [])
        ].join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const tierRank: Record<AgentIndexActionTier, number> = {
      'l1-install': 0,
      'l2-ai-assist': 1,
      'l3-browse': 2
    }

    return [...list].sort((a, b) => {
      if (navScope.kind === 'trending' || sortBy === 'trending') return (b.starsDelta7d ?? 0) - (a.starsDelta7d ?? 0) || b.stars - a.stars
      if (sortBy === 'stars') return b.stars - a.stars
      if (sortBy === 'active') return (b.commitWeeks12 ?? 0) - (a.commitWeeks12 ?? 0) || b.stars - a.stars
      const pickDiff = Number(Boolean(b.editorsPick)) - Number(Boolean(a.editorsPick))
      if (pickDiff !== 0) return pickDiff
      const tDiff = tierRank[a.actionTier] - tierRank[b.actionTier]
      if (tDiff !== 0) return tDiff
      return (b.starsDelta7d ?? 0) - (a.starsDelta7d ?? 0) || b.stars - a.stars
    })
  }, [activeBestList, items, navScope, query, sortBy, tierFilter])

  // Auto-select first matching item so detail pane is never empty
  useEffect(() => {
    setVisibleCount(PAGE_SIZE)
    if (filteredItems.length === 0) {
      setSelectedSlug(null)
      return
    }
    if (!selectedSlug || !filteredItems.some((i) => i.slug === selectedSlug)) {
      setSelectedSlug(filteredItems[0].slug)
    }
  }, [filteredItems, selectedSlug])

  const selectedItem = useMemo(
    () => filteredItems.find((i) => i.slug === selectedSlug) ?? items.find((i) => i.slug === selectedSlug) ?? null,
    [filteredItems, items, selectedSlug]
  )

  const compareItems = useMemo(
    () => compareSlugs.map((s) => items.find((i) => i.slug === s)).filter((x): x is AgentIndexCatalogItem => Boolean(x)),
    [compareSlugs, items]
  )

  const toggleCompare = useCallback((slug: string) => {
    setCompareSlugs((prev) => {
      const result = toggleCompareList(prev, slug, 4)
      if (result.hitLimit) {
        toast({ kind: 'info', title: t('discover.compareLimit') })
        return prev
      }
      if (result.next.length < 2) setCompareMode(false)
      return result.next
    })
  }, [toast])

  const clearCompare = useCallback(() => {
    setCompareSlugs([])
    setCompareMode(false)
  }, [])

  const openBestListCompare = useCallback(() => {
    if (!activeBestList) return
    const topSlugs = filteredItems.slice(0, 4).map((i) => i.slug)
    if (topSlugs.length < 2) return
    setCompareSlugs(topSlugs)
    setCompareMode(true)
  }, [activeBestList, filteredItems])

  const openL1Preview = useCallback(async (item: AgentIndexCatalogItem) => {
    setPreviewItem(item)
    setPreviewData(null)
    setPreviewLoading(true)
    try {
      const data = await window.agentswitch.store.agentIndexInstallSpec(item.slug, cwd)
      setPreviewData(data)
    } catch (err) {
      toast({ kind: 'error', title: t('discover.installFailed'), desc: err instanceof Error ? err.message : String(err) })
      setPreviewItem(null)
    } finally {
      setPreviewLoading(false)
    }
  }, [cwd, toast])

  const confirmL1Install = useCallback(async () => {
    if (!previewItem) return
    setInstallingL1(true)
    try {
      const res = await window.agentswitch.store.agentIndexInstallL1(previewItem.slug, cwd)
      if (!res.ok) {
        toast({ kind: 'error', title: t('discover.installFailed'), desc: res.error })
        return
      }
      toast({
        kind: 'success',
        title: t('discover.installSuccess', { name: previewItem.name }),
        desc: res.needsAuth ? t('discover.installNeedsAuthHint') : undefined
      })
      setPreviewItem(null)
      void loadSnapshot(false)
      if (res.capabilityId && res.needsAuth) {
        onJumpToInstalled(res.capabilityId, true)
      }
    } catch (err) {
      toast({ kind: 'error', title: t('discover.installFailed'), desc: err instanceof Error ? err.message : String(err) })
    } finally {
      setInstallingL1(false)
    }
  }, [cwd, loadSnapshot, onJumpToInstalled, previewItem, toast])

  const sendPromptToChat = useCallback(async (prompt: string, title: string) => {
    const res = await window.agentswitch.store.sendToChat({ prompt, title, focusMain: true })
    if (res.ok) {
      toast({ kind: 'success', title: t('discover.sentToChat'), desc: t('discover.sentToChatDesc') })
    } else {
      toast({ kind: 'warn', title: t('discover.mainWindowUnavailable') })
    }
  }, [toast])

  const copyCommand = useCallback(async (slug: string, cmd: string) => {
    await window.agentswitch.sys.copy(cmd)
    setCopiedSlug(slug)
    setTimeout(() => setCopiedSlug((cur) => (cur === slug ? null : cur)), 1800)
  }, [])

  const visibleItems = filteredItems.slice(0, visibleCount)
  const visibleSlugs = useMemo(() => visibleItems.map((i) => i.slug), [visibleItems])

  const handleListKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const delta = e.key === 'ArrowDown' ? 1 : -1
      const next = stepSelectionIndex(visibleSlugs, selectedSlug, delta)
      if (next) {
        setSelectedSlug(next)
        setCompareMode(false)
        const el = listContainerRef.current?.querySelector<HTMLElement>(`[data-discover-row="${next}"]`)
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'nearest' })
        }
      }
    } else if (e.key === 'Enter' && selectedItem) {
      e.preventDefault()
      setCompareMode(false)
      primaryActionRef.current?.focus()
    }
  }, [selectedItem, selectedSlug, visibleSlugs])

  const sourceLabel =
    snapshot?.source === 'live'
      ? t('discover.sourceLive')
      : snapshot?.source === 'cache'
        ? t('discover.sourceCache')
        : t('discover.sourceBundled')
  const syncedTime = formatSyncTime(snapshot?.lastSyncedAt ?? snapshot?.generatedAt)
  const canCompare = compareItems.length >= 2
  const showRightModeTabs = canCompare || (Boolean(activeBestList) && filteredItems.length >= 2)

  return (
    <div data-discover-view className="relative flex min-h-0 flex-1 overflow-hidden bg-surface">
      {/* Column 1: Unified full-height Tier 0 Left Navigation (shared resizable width) */}
      <aside
        data-discover-nav
        style={{ width: effectiveSidebarWidth }}
        className="relative flex shrink-0 flex-col border-r border-hairline bg-(--as-canvas-subtle)"
      >
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 py-3">
          {/* Group 1: Curated views */}
          <div data-nav-list="curated" className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => { setNavScope({ kind: 'all' }); setCompareMode(false) }}
              className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                navScope.kind === 'all' ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
              }`}
            >
              <span className="min-w-0 flex-1 truncate text-left">{t('discover.navAll')}</span>
              <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{items.length}</span>
            </button>
            <button
              type="button"
              onClick={() => { setNavScope({ kind: 'picks' }); setCompareMode(false) }}
              className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                navScope.kind === 'picks' ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
              }`}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                <Sparkles size={13} className="shrink-0 text-amber-500" />
                <span className="truncate">{t('discover.navPicks')}</span>
              </span>
              <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{picksCount}</span>
            </button>
            <button
              type="button"
              onClick={() => { setNavScope({ kind: 'trending' }); setCompareMode(false) }}
              className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                navScope.kind === 'trending' ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
              }`}
            >
              <span className="min-w-0 flex-1 truncate text-left">{t('discover.navTrending')}</span>
              <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{trendingCount}</span>
            </button>
            <button
              type="button"
              onClick={() => { setNavScope({ kind: 'l1' }); setTierFilter('all'); setCompareMode(false) }}
              className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                navScope.kind === 'l1' ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
              }`}
            >
              <span className="min-w-0 flex-1 truncate text-left">{t('discover.navL1Quick')}</span>
              <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{l1Count}</span>
            </button>
          </div>

          {/* Group 2: Best Lists (Scenario Rankings) with strict single-column stack + block Portal Tooltip */}
          {bestLists.length > 0 && (
            <div className="space-y-1">
              <div className="px-2.5 text-[11px] font-medium tracking-wide text-ink-3">
                {t('discover.navBestLists')}
              </div>
              <div data-nav-list="best-lists" className="flex flex-col gap-0.5">
                {bestLists.map((list) => {
                  const active = navScope.kind === 'best-list' && navScope.id === list.id
                  const titleText = localizedText(list.title, list.titleI18n, locale)
                  const descText = localizedText(list.description, list.descriptionI18n, locale)
                  const btn = (
                    <button
                      type="button"
                      onClick={() => { setNavScope({ kind: 'best-list', id: list.id }); setCompareMode(false) }}
                      className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                        active ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">{titleText}</span>
                      <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{list.itemSlugs.length}</span>
                    </button>
                  )
                  return (
                    <SolidPortalTooltip
                      key={list.id}
                      triggerClassName="block w-full min-w-0"
                      trigger={btn}
                      content={
                        <div className="max-w-[240px] space-y-0.5 text-[11.5px]">
                          <div className="font-semibold text-ink">{titleText}</div>
                          {descText && <div className="leading-snug text-ink-2">{descText}</div>}
                        </div>
                      }
                    />
                  )
                })}
              </div>
            </div>
          )}

          {/* Group 3: Categories */}
          <div className="space-y-1">
            <div className="px-2.5 text-[11px] font-medium tracking-wide text-ink-3">
              {t('discover.navCategories')}
            </div>
            <div data-nav-list="categories" className="flex flex-col gap-0.5">
              {categories.map(([cat, count]) => {
                const active = navScope.kind === 'category' && navScope.name === cat
                return (
                  <SolidPortalTooltip
                    key={cat}
                    triggerClassName="block w-full min-w-0"
                    content={<span className="text-[11.5px] text-ink">{cat}</span>}
                    trigger={
                      <button
                        type="button"
                        onClick={() => { setNavScope({ kind: 'category', name: cat }); setCompareMode(false) }}
                        className={`flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12px] transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                          active ? 'bg-(--as-active-bg) font-medium text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{cat}</span>
                        <span className="shrink-0 tabular-nums text-[11px] text-ink-3">{count}</span>
                      </button>
                    }
                  />
                )
              })}
            </div>
          </div>
        </div>

        {/* Fixed bottom sync status bar (pure status indicator, no duplicate refresh icon) */}
        <div
          data-discover-source-status
          className="shrink-0 border-t border-hairline bg-(--as-canvas-subtle) px-3 py-2 text-[11px] text-ink-3"
        >
          <SolidPortalTooltip
            triggerClassName="block w-full min-w-0"
            trigger={
              <div className="flex min-w-0 cursor-default items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    snapshot?.source === 'live' ? 'bg-ok' : snapshot?.source === 'cache' ? 'bg-info' : 'bg-muted-dot'
                  }`}
                />
                <span className="min-w-0 flex-1 truncate">{sourceLabel}</span>
              </div>
            }
            content={
              <div className="max-w-[230px] space-y-1 text-[11.5px]">
                <div className="font-medium text-ink">{sourceLabel}</div>
                {syncedTime && (
                  <div className="tabular-nums text-ink-2">{t('discover.lastSyncedAt', { time: syncedTime })}</div>
                )}
                <div className="text-ink-3">{t('discover.attributionFooter')}</div>
              </div>
            }
          />
        </div>

        <EditorResizeHandle
          edge="right"
          size={effectiveSidebarWidth}
          min={STORE_SIDEBAR_MIN}
          max={maxStoreSidebarWidth(effectiveWindowWidth)}
          label={t('nav.sidebarWidth')}
          title=""
          onResize={handleSidebarResize}
          onReset={handleSidebarReset}
        />
      </aside>

      {/* Column 2: Middle Tool List (flex-1 min-w-[380px], Tier 1) */}
      <section className="flex min-w-[380px] flex-1 flex-col border-r border-hairline bg-chat-canvas">
        <div className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-2.5">
          {/* Row 1: View title + total count | Compare (k/4) + clear × + Sort select */}
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-[13.5px] font-semibold text-ink">
                  {activeBestList
                    ? localizedText(activeBestList.title, activeBestList.titleI18n, locale)
                    : navScope.kind === 'picks'
                      ? t('discover.navPicks')
                      : navScope.kind === 'trending'
                        ? t('discover.navTrending')
                        : navScope.kind === 'l1'
                          ? t('discover.navL1Quick')
                          : navScope.kind === 'category'
                            ? navScope.name
                            : t('discover.navAll')}
                </h2>
                <span className="shrink-0 tabular-nums text-[12px] text-ink-3">{filteredItems.length}</span>
              </div>
              {activeBestList && (
                <p className="mt-0.5 truncate text-[11.5px] text-ink-3">
                  {localizedText(activeBestList.description, activeBestList.descriptionI18n, locale)}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {/* Compact Compare (k/4) button */}
              <div className="inline-flex items-center">
                {(() => {
                  const k = compareSlugs.length
                  const btn = (
                    <button
                      type="button"
                      data-discover-compare-btn
                      aria-pressed={compareMode}
                      disabled={k < 2}
                      onClick={() => { if (k >= 2) setCompareMode((m) => !m) }}
                      className={`inline-flex h-7 items-center gap-1.5 border px-2 text-[11.5px] font-medium whitespace-nowrap tabular-nums transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                        k > 0 ? 'rounded-l-md' : 'rounded-md'
                      } ${
                        compareMode && k >= 2
                          ? 'border-accent bg-info-soft text-accent'
                          : k >= 2
                            ? 'border-(--as-border-strong) bg-elevated text-ink hover:bg-(--as-hover-bg)'
                            : k === 1
                              ? 'border-hairline bg-elevated text-ink-2 disabled:opacity-90'
                              : 'border-hairline bg-surface text-ink-3 disabled:opacity-75'
                      }`}
                    >
                      <Scale size={12} />
                      <span>{t('discover.compareCountBtn', { n: k })}</span>
                    </button>
                  )
                  return k < 2 ? (
                    <SolidPortalTooltip
                      trigger={btn}
                      content={<span>{t('discover.compareEmptyHint')}</span>}
                    />
                  ) : btn
                })()}
                {compareSlugs.length > 0 && (
                  <SolidPortalTooltip
                    content={<span>{t('discover.clearCompare')}</span>}
                    trigger={
                      <button
                        type="button"
                        data-discover-compare-clear
                        aria-label={t('discover.clearCompare')}
                        onClick={clearCompare}
                        className="grid h-7 w-6 place-items-center rounded-r-md border border-l-0 border-hairline bg-elevated text-ink-3 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink"
                      >
                        <X size={11} />
                      </button>
                    }
                  />
                )}
              </div>

              <select
                aria-label={t('discover.sortRecommended')}
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                className="h-7 rounded-md border border-hairline bg-elevated px-2 text-[12px] text-ink outline-none focus:border-accent"
              >
                <option value="recommended">{t('discover.sortRecommended')}</option>
                <option value="trending">{t('discover.sortTrending')}</option>
                <option value="stars">{t('discover.sortStars')}</option>
                <option value="active">{t('discover.sortActive')}</option>
              </select>
            </div>
          </div>

          {/* Row 2: The single action-tier filter pills bar */}
          <div
            data-discover-tier-bar
            className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {([
              ['all', t('discover.tierAll')],
              ['l1-install', t('discover.tierL1')],
              ['l2-ai-assist', t('discover.tierL2')],
              ['l3-browse', t('discover.tierL3')]
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-tier-pill={key}
                onClick={() => setTierFilter(key)}
                className={`h-6 shrink-0 rounded-md px-2 text-[11.5px] whitespace-nowrap transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                  tierFilter === key
                    ? 'bg-[var(--as-primary-btn-bg)] font-medium text-[var(--as-primary-btn-fg)]'
                    : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Dual-zone compact row list with keyboard navigation (ArrowUp / ArrowDown / Enter) */}
        <div
          ref={listContainerRef}
          tabIndex={0}
          onKeyDown={handleListKeyDown}
          className="min-h-0 flex-1 divide-y divide-hairline overflow-y-auto outline-none"
        >
          {loading && items.length === 0 ? (
            <div className="flex h-40 items-center justify-center text-[13px] text-ink-3">
              {t('common.loading')}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center gap-2 px-6 text-center">
              <p className="text-[13px] font-medium text-ink-2">{t('discover.emptyTitle')}</p>
              <p className="text-[12px] text-ink-3">{t('discover.emptyDesc')}</p>
            </div>
          ) : (
            <>
              {visibleItems.map((item) => {
                const active = !compareMode && selectedSlug === item.slug
                const installedId = installedBySlug[item.slug]
                const inCompare = compareSlugs.includes(item.slug)
                const badge = tierBadgeStyle(item.actionTier, true)
                const subMeta =
                  typeof item.commitWeeks12 === 'number'
                    ? `${item.commitWeeks12}/12w · ${item.kind.toUpperCase()}`
                    : `${item.kind.toUpperCase()} · ${item.category}`

                return (
                  <div
                    key={item.slug}
                    role="button"
                    tabIndex={-1}
                    data-discover-row={item.slug}
                    data-row-selected={active ? 'true' : 'false'}
                    aria-selected={active}
                    onClick={() => { setSelectedSlug(item.slug); setCompareMode(false) }}
                    className={`group flex cursor-pointer items-start justify-between gap-4 border-l-2 px-4 py-3 transition-colors duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                      active
                        ? 'border-l-accent bg-[#EEF3FA] dark:bg-[#232732]'
                        : 'border-l-transparent hover:bg-(--as-hover-bg)'
                    }`}
                  >
                    {/* Left zone: Title + single core badge (soft green exclusively for Installed) + 2-line description */}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13.5px] font-semibold text-ink">{item.name}</span>
                        {installedId ? (
                          <span
                            data-row-badge="installed"
                            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-ok-soft px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-ok"
                          >
                            <Check size={10} strokeWidth={2.5} />
                            {t('discover.installed')}
                          </span>
                        ) : (
                          <span
                            data-row-badge={item.actionTier}
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] leading-none font-medium ${badge.cls}`}
                          >
                            {t(badge.labelKey)}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12.5px] leading-[1.45] text-ink-2">
                        {localizedText(item.tagline, item.taglineI18n, locale)}
                      </p>
                    </div>

                    {/* Right zone: Fixed-width aligned metrics + fixed 24px inline compare checkbox slot */}
                    <div className="flex shrink-0 items-center gap-3 pt-0.5">
                      <div className="w-[128px] text-right tabular-nums">
                        <div className="flex items-center justify-end gap-1.5 text-[12px] leading-tight">
                          <span className="inline-flex items-center gap-1 font-medium text-ink">
                            <Star size={11} className="shrink-0 text-amber-500" />
                            {formatCompactNum(item.stars)}
                          </span>
                          {typeof item.starsDelta7d === 'number' && item.starsDelta7d > 0 && (
                            <span className="text-[11px] font-medium text-ok">
                              +{formatCompactNum(item.starsDelta7d)}/7d
                            </span>
                          )}
                        </div>
                        <div className="mt-1 truncate text-[11px] text-ink-3">
                          {subMeta}
                        </div>
                      </div>

                      <div className="flex h-6 w-6 shrink-0 items-center justify-center">
                        <SolidPortalTooltip
                          content={<span>{inCompare ? t('discover.removeFromCompare') : t('discover.addToCompare')}</span>}
                          trigger={
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={inCompare}
                              data-row-compare={item.slug}
                              data-compare-visible={inCompare || active ? 'always' : 'hover'}
                              aria-label={inCompare ? t('discover.removeFromCompare') : t('discover.addToCompare')}
                              onClick={(e) => { e.stopPropagation(); toggleCompare(item.slug) }}
                              className={`grid h-5 w-5 place-items-center rounded-[5px] border transition-[opacity,background-color,border-color] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] ${
                                inCompare
                                  ? 'border-accent bg-accent text-white opacity-100 dark:text-[#141518]'
                                  : `border-ink-3/75 bg-surface text-transparent hover:border-accent ${
                                      active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                                    }`
                              }`}
                            >
                              <Check size={12} strokeWidth={2.75} className={inCompare ? 'opacity-100' : 'opacity-0'} />
                            </button>
                          }
                        />
                      </div>
                    </div>
                  </div>
                )
              })}

              {visibleCount < filteredItems.length && (
                <div className="flex justify-center py-3">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                    className="rounded-md border border-hairline bg-elevated px-3.5 py-1.5 text-[12px] font-medium text-ink-2 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink"
                  >
                    {t('discover.loadMore', { n: filteredItems.length - visibleCount })}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* Column 3: Resizable Right Dual-Mode Detail / Compare Pane (fixed footer layout) */}
      <aside
        data-discover-detail
        style={{ width: detailWidth }}
        className="relative flex h-full shrink-0 flex-col bg-chat-canvas"
      >
        <EditorResizeHandle
          edge="left"
          size={detailWidth}
          min={STORE_DETAIL_MIN}
          max={maxStoreDetailWidth(effectiveWindowWidth, effectiveSidebarWidth)}
          label={t('chg.resize')}
          title=""
          onResize={handleDetailResize}
          onReset={handleDetailReset}
        />

        {/* Top Detail / Compare switcher when comparing or browsing a Best List */}
        {showRightModeTabs && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-5 py-2">
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => setCompareMode(false)}
                className={`h-7 rounded-md px-2.5 text-[12px] font-medium transition-colors duration-[160ms] ${
                  !compareMode ? 'bg-(--as-active-bg) text-ink' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                }`}
              >
                {t('discover.tabDetail')}
              </button>
              {canCompare ? (
                <button
                  type="button"
                  onClick={() => setCompareMode(true)}
                  className={`h-7 rounded-md px-2.5 text-[12px] font-medium tabular-nums transition-colors duration-[160ms] ${
                    compareMode ? 'bg-info-soft text-accent' : 'text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink'
                  }`}
                >
                  {t('discover.tabCompare', { n: compareItems.length })}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={openBestListCompare}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[12px] font-medium text-ink-2 transition-colors duration-[160ms] hover:bg-(--as-hover-bg) hover:text-ink"
                >
                  <Scale size={12} />
                  {t('discover.compareBestList', { n: Math.min(4, filteredItems.length) })}
                </button>
              )}
            </div>
            {compareMode && (
              <button
                type="button"
                onClick={clearCompare}
                className="rounded-md px-2 py-1 text-[11.5px] text-ink-3 transition-colors hover:bg-(--as-hover-bg) hover:text-ink"
              >
                {t('discover.clearCompare')}
              </button>
            )}
          </div>
        )}

        {/* Scrollable Middle Body */}
        {compareMode && canCompare ? (
          <>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <table className="w-full border-collapse text-left text-[12px]">
                <thead>
                  <tr className="border-b border-hairline">
                    <th className="py-2 pr-2 font-medium text-ink-3">{t('discover.compareMetric')}</th>
                    {compareItems.map((ci) => (
                      <th key={ci.slug} className="px-2 py-2 font-semibold text-ink">
                        <div className="flex items-center justify-between gap-1">
                          <span className="max-w-[92px] truncate">{ci.name}</span>
                          <SolidPortalTooltip
                            content={<span>{t('discover.removeFromCompare')}</span>}
                            trigger={
                              <button
                                type="button"
                                aria-label={t('discover.removeFromCompare')}
                                onClick={() => toggleCompare(ci.slug)}
                                className="grid size-4 shrink-0 place-items-center rounded text-ink-3 hover:bg-(--as-hover-bg) hover:text-ink"
                              >
                                <X size={10} />
                              </button>
                            }
                          />
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline tabular-nums">
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metricStars')}</td>
                    {compareItems.map((ci) => (
                      <td key={ci.slug} className="px-2 py-2 font-medium text-ink">{formatCompactNum(ci.stars)}</td>
                    ))}
                  </tr>
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metric7d')}</td>
                    {compareItems.map((ci) => (
                      <td key={ci.slug} className="px-2 py-2 text-ok">
                        {ci.starsDelta7d ? `+${formatCompactNum(ci.starsDelta7d)}` : '—'}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metricActive')}</td>
                    {compareItems.map((ci) => (
                      <td key={ci.slug} className="px-2 py-2 text-ink-2">
                        {typeof ci.commitWeeks12 === 'number' ? `${ci.commitWeeks12}/12w` : '—'}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metricTier')}</td>
                    {compareItems.map((ci) => {
                      const b = tierBadgeStyle(ci.actionTier, true)
                      return (
                        <td key={ci.slug} className="px-2 py-2">
                          <span className={`inline-block rounded px-1.5 py-0.5 text-[10.5px] font-medium ${b.cls}`}>
                            {t(b.labelKey)}
                          </span>
                        </td>
                      )
                    })}
                  </tr>
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metricLicense')}</td>
                    {compareItems.map((ci) => (
                      <td key={ci.slug} className="px-2 py-2 text-ink-2">{ci.license ?? '—'}</td>
                    ))}
                  </tr>
                  <tr>
                    <td className="py-2 pr-2 text-ink-3">{t('discover.metricEngines')}</td>
                    {compareItems.map((ci) => (
                      <td key={ci.slug} className="px-2 py-2">
                        <div className="flex items-center gap-1">
                          {ENGINES.map((eng) => {
                            const ok = ci.engineCompat?.includes(eng)
                            return (
                              <span
                                key={eng}
                                className="size-[5px] rounded-full"
                                style={{
                                  backgroundColor: ok ? CLI_SEMANTIC[eng].color : 'var(--hairline)',
                                  opacity: ok ? 1 : 0.45
                                }}
                              />
                            )
                          })}
                        </div>
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-2 text-ink-3">{t('discover.compareActionRow')}</td>
                    {compareItems.map((ci) => {
                      const installedId = installedBySlug[ci.slug]
                      return (
                        <td key={ci.slug} className="px-2 py-2.5">
                          {ci.actionTier === 'l1-install' ? (
                            installedId ? (
                              <button
                                type="button"
                                onClick={() => onJumpToInstalled(installedId, false)}
                                className="h-6 rounded border border-hairline bg-elevated px-2 text-[11px] font-medium text-ink hover:bg-(--as-hover-bg)"
                              >
                                {t('discover.installed')}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void openL1Preview(ci)}
                                className="h-6 rounded bg-[var(--as-primary-btn-bg)] px-2 text-[11px] font-medium text-[var(--as-primary-btn-fg)] hover:opacity-90"
                              >
                                {t('discover.tierL1')}
                              </button>
                            )
                          ) : ci.actionTier === 'l2-ai-assist' ? (
                            <button
                              type="button"
                              onClick={() => void sendPromptToChat(buildL2InstallPrompt(ci, locale), ci.name)}
                              className="h-6 rounded border border-hairline bg-elevated px-2 text-[11px] font-medium text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink"
                            >
                              {t('discover.tierL2Short')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void sendPromptToChat(buildL3EvaluatePrompt(ci, locale), ci.name)}
                              className="h-6 rounded border border-hairline bg-elevated px-2 text-[11px] font-medium text-ink-2 hover:bg-(--as-hover-bg) hover:text-ink"
                            >
                              {t('discover.tierL3')}
                            </button>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="shrink-0 border-t border-hairline px-5 py-3">
              <button
                type="button"
                onClick={() => void sendPromptToChat(buildComparePrompt(compareItems, locale), t('discover.compareTitle'))}
                className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--as-primary-btn-bg)] px-4 text-[12.5px] font-medium text-[var(--as-primary-btn-fg)] transition-opacity duration-[160ms] hover:opacity-90"
              >
                <Send size={13} />
                {t('discover.askAiCompareN', { n: compareItems.length })}
              </button>
            </div>
          </>
        ) : selectedItem ? (
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
            {/* Header: 1 core badge + plain-text KIND · Category */}
            <div>
              <div className="flex items-center gap-2">
                {installedBySlug[selectedItem.slug] ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-ok-soft px-1.5 py-0.5 text-[11px] leading-none font-medium text-ok">
                    <Check size={10} strokeWidth={2.5} />
                    {t('discover.installed')}
                  </span>
                ) : (
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none font-medium ${tierBadgeStyle(selectedItem.actionTier).cls}`}>
                    {t(tierBadgeStyle(selectedItem.actionTier).labelKey)}
                  </span>
                )}
                <span className="truncate text-[11.5px] text-ink-3">
                  {selectedItem.kind.toUpperCase()} · {selectedItem.category}
                </span>
              </div>
              <h3 className="mt-2.5 text-[17px] font-semibold tracking-tight text-ink">{selectedItem.name}</h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2">
                {localizedText(selectedItem.tagline, selectedItem.taglineI18n, locale)}
              </p>
            </div>

            {selectedItem.editorsPick && (
              <div className="rounded-xl border border-hairline bg-elevated px-3.5 py-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-ink">
                  <Sparkles size={13} className="text-amber-500" />
                  {t('discover.editorsPick')}
                  <span className="ml-auto tabular-nums font-normal text-ink-3">{selectedItem.editorsPick.date}</span>
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-ink-2">
                  {localizedText(selectedItem.editorsPick.why, selectedItem.editorsPick.whyI18n, locale)}
                </p>
              </div>
            )}

            {/* 3 KPI cards (Tier 2 solid, tabular-nums) */}
            <div className="grid grid-cols-3 gap-2 tabular-nums">
              <div className="rounded-xl border border-hairline bg-elevated px-3 py-2.5">
                <div className="text-[11px] text-ink-3">{t('discover.metricStars')}</div>
                <div className="mt-0.5 text-[15px] font-semibold text-ink">{formatCompactNum(selectedItem.stars)}</div>
              </div>
              <div className="rounded-xl border border-hairline bg-elevated px-3 py-2.5">
                <div className="text-[11px] text-ink-3">{t('discover.metric7d')}</div>
                <div className="mt-0.5 text-[15px] font-semibold text-ok">
                  {selectedItem.starsDelta7d ? `+${formatCompactNum(selectedItem.starsDelta7d)}` : '—'}
                </div>
              </div>
              <div className="rounded-xl border border-hairline bg-elevated px-3 py-2.5">
                <div className="text-[11px] text-ink-3">{t('discover.metricActive')}</div>
                <div className="mt-0.5 text-[15px] font-semibold text-ink">
                  {typeof selectedItem.commitWeeks12 === 'number' ? `${selectedItem.commitWeeks12}/12w` : '—'}
                </div>
              </div>
            </div>

            {/* 5-Engine compatibility with 5px semantic brand dots */}
            <div>
              <div className="text-[11.5px] font-medium text-ink-3">{t('discover.engineCompat')}</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ENGINES.map((eng) => {
                  const supported = selectedItem.engineCompat?.includes(eng)
                  return (
                    <span
                      key={eng}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium ${
                        supported ? 'border-hairline bg-elevated text-ink' : 'border-hairline bg-canvas text-ink-3 opacity-50'
                      }`}
                    >
                      <span
                        className="size-[5px] shrink-0 rounded-full"
                        style={{ backgroundColor: supported ? CLI_SEMANTIC[eng].color : 'var(--muted-dot)' }}
                      />
                      {ENGINE_LABEL[eng]}
                    </span>
                  )
                })}
              </div>
            </div>

            {/* Action zone by tier (humanized primary copy + unified h-8 secondary buttons) */}
            <div className="space-y-2 pt-1">
              {selectedItem.actionTier === 'l1-install' ? (
                <>
                  {installedBySlug[selectedItem.slug] ? (
                    <button
                      ref={primaryActionRef}
                      type="button"
                      data-discover-action="open-installed"
                      onClick={() => onJumpToInstalled(installedBySlug[selectedItem.slug], false)}
                      className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-(--as-border-strong) bg-elevated px-4 text-[13px] font-medium text-ink transition-colors duration-[160ms] hover:bg-(--as-hover-bg)"
                    >
                      <Check size={14} className="text-ok" />
                      {t('discover.openInInstalled')}
                    </button>
                  ) : (
                    <button
                      ref={primaryActionRef}
                      type="button"
                      data-discover-action="l1-install"
                      onClick={() => void openL1Preview(selectedItem)}
                      className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--as-primary-btn-bg)] px-4 text-[13px] font-medium text-[var(--as-primary-btn-fg)] transition-opacity duration-[160ms] hover:opacity-90"
                    >
                      <ShieldCheck size={14} />
                      {t('discover.installL1Button')}
                    </button>
                  )}
                  <button
                    type="button"
                    data-discover-action="evaluate"
                    onClick={() => void sendPromptToChat(buildL3EvaluatePrompt(selectedItem, locale), selectedItem.name)}
                    className={`${secondaryActionBtn} w-full`}
                  >
                    <Send size={12} />
                    {t('discover.sendToAiEvaluate')}
                  </button>
                </>
              ) : selectedItem.actionTier === 'l2-ai-assist' ? (
                <>
                  <button
                    ref={primaryActionRef}
                    type="button"
                    data-discover-action="l2-install"
                    onClick={() => void sendPromptToChat(buildL2InstallPrompt(selectedItem, locale), selectedItem.name)}
                    className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--as-primary-btn-bg)] px-4 text-[13px] font-medium text-[var(--as-primary-btn-fg)] transition-opacity duration-[160ms] hover:opacity-90"
                  >
                    <Send size={13} />
                    {t('discover.sendToAiInstall')}
                  </button>
                  {selectedItem.installCommand && (
                    <>
                      <button
                        type="button"
                        onClick={() => void copyCommand(selectedItem.slug, selectedItem.installCommand!)}
                        className={`${secondaryActionBtn} w-full`}
                      >
                        {copiedSlug === selectedItem.slug ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
                        {copiedSlug === selectedItem.slug ? t('common.copied') : t('discover.copyInstallCmd')}
                      </button>
                      <div className="flex items-center gap-2 rounded-lg border border-hairline bg-elevated px-3 py-1.5 font-mono text-[11px] text-ink-3">
                        <Terminal size={11} className="shrink-0" />
                        <code className="min-w-0 flex-1 truncate">{selectedItem.installCommand}</code>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <button
                  ref={primaryActionRef}
                  type="button"
                  data-discover-action="l3-evaluate"
                  onClick={() => void sendPromptToChat(buildL3EvaluatePrompt(selectedItem, locale), selectedItem.name)}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--as-primary-btn-bg)] px-4 text-[13px] font-medium text-[var(--as-primary-btn-fg)] transition-opacity duration-[160ms] hover:opacity-90"
                >
                  <Send size={13} />
                  {t('discover.sendToAiEvaluateL3')}
                </button>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => toggleCompare(selectedItem.slug)}
                  className={`flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium whitespace-nowrap transition-colors duration-[160ms] ${
                    compareSlugs.includes(selectedItem.slug)
                      ? 'border-accent bg-info-soft text-accent'
                      : 'border-hairline bg-elevated text-ink-2 hover:border-(--as-border-strong) hover:bg-(--as-hover-bg) hover:text-ink'
                  }`}
                >
                  <Scale size={12} />
                  {compareSlugs.includes(selectedItem.slug) ? t('discover.removeFromCompare') : t('discover.addToCompare')}
                </button>
                {selectedItem.repoUrl && (
                  <button
                    type="button"
                    onClick={() => void window.agentswitch.sys.openExternal(selectedItem.repoUrl)}
                    className={secondaryActionBtn}
                  >
                    <ExternalLink size={12} />
                    GitHub
                  </button>
                )}
                {selectedItem.pageUrl && (
                  <button
                    type="button"
                    onClick={() => void window.agentswitch.sys.openExternal(selectedItem.pageUrl)}
                    className={secondaryActionBtn}
                  >
                    <ExternalLink size={12} />
                    AgentIndex
                  </button>
                )}
              </div>
            </div>

            {/* Developer Mode technical preview (hidden in Simple Mode) */}
            {developer && (
              <details className="rounded-xl border border-hairline bg-elevated px-3.5 py-2.5 text-[11.5px]">
                <summary className="cursor-pointer font-medium text-ink-2 select-none">
                  {t('discover.devSpecTitle')}
                </summary>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-ink-3">
                  {JSON.stringify({
                    slug: selectedItem.slug,
                    kind: selectedItem.kind,
                    actionTier: selectedItem.actionTier,
                    installCommand: selectedItem.installCommand ?? null,
                    repoUrl: selectedItem.repoUrl
                  }, null, 2)}
                </pre>
              </details>
            )}

            {/* Metadata block */}
            {(selectedItem.license || selectedItem.updatedAt || (selectedItem.tags && selectedItem.tags.length > 0)) && (
              <div className="space-y-1.5 border-t border-hairline pt-4 text-[12px] text-ink-3">
                {selectedItem.license && (
                  <div className="flex justify-between">
                    <span>{t('discover.metricLicense')}</span>
                    <span className="text-ink-2">{selectedItem.license}</span>
                  </div>
                )}
                {selectedItem.updatedAt && (
                  <div className="flex justify-between tabular-nums">
                    <span>{t('discover.metricUpdated')}</span>
                    <span className="text-ink-2">{selectedItem.updatedAt}</span>
                  </div>
                )}
                {selectedItem.tags && selectedItem.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {selectedItem.tags.map((tag) => (
                      <span key={tag} className="rounded bg-fill px-1.5 py-0.5 text-[11px] text-ink-3">
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-ink-3">
            <Layers size={20} />
            <p className="text-[12.5px]">{t('discover.selectHint')}</p>
          </div>
        )}

        {/* Fixed Bottom Attribution Footer */}
        <footer
          data-discover-attribution-footer
          className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline bg-(--as-canvas-subtle) px-5 py-2.5 text-[11px] text-ink-3"
        >
          <span className="truncate">{t('discover.attributionFooter')}</span>
          <button
            type="button"
            onClick={() => void window.agentswitch.sys.openExternal('https://agentindex.app')}
            className="inline-flex shrink-0 items-center gap-1 text-ink-2 transition-colors hover:text-ink"
          >
            {t('discover.browseWeb')}
            <ExternalLink size={10} />
          </button>
        </footer>
      </aside>

      {/* L1 Install Source & Command Preview Modal (Solid surface, no backdrop-blur) */}
      {previewItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4"
          onClick={() => { if (!installingL1) setPreviewItem(null) }}
        >
          <div
            className="w-full max-w-[520px] rounded-xl border border-hairline bg-elevated p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-semibold text-ink">
                  {t('discover.previewTitle', { name: previewItem.name })}
                </h3>
                <p className="mt-1 text-[12px] text-ink-3">{t('discover.previewSandboxNotice')}</p>
              </div>
              <button
                type="button"
                disabled={installingL1}
                onClick={() => setPreviewItem(null)}
                className="rounded-lg p-1 text-ink-3 hover:bg-(--as-hover-bg) hover:text-ink"
              >
                <X size={15} />
              </button>
            </div>

            {previewLoading ? (
              <div className="py-8 text-center text-[12.5px] text-ink-3">{t('common.loading')}</div>
            ) : previewData?.spec ? (
              <div className="mt-4 space-y-3 text-[12px]">
                {previewData.missingRuntimes.length > 0 && (
                  <div className="flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2.5 text-warn">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <div>
                      <div className="font-medium">{t('discover.missingRuntimeTitle')}</div>
                      <div className="mt-0.5 text-[11.5px]">
                        {t('discover.missingRuntimeDesc', { runtimes: previewData.missingRuntimes.join(', ') })}
                      </div>
                    </div>
                  </div>
                )}

                {previewData.spec.mcp && (
                  <div className="space-y-2 rounded-lg border border-hairline bg-canvas p-3 font-mono text-[11.5px] text-ink-2">
                    <div className="flex justify-between font-sans text-[11px] text-ink-3">
                      <span>Transport</span>
                      <span className="uppercase text-ink">{previewData.spec.mcp.transport}</span>
                    </div>
                    {previewData.spec.mcp.command && (
                      <div className="break-all text-ink">
                        {[previewData.spec.mcp.command, ...(previewData.spec.mcp.args ?? [])].join(' ')}
                      </div>
                    )}
                    {previewData.spec.mcp.url && (
                      <div className="break-all text-ink">{previewData.spec.mcp.url}</div>
                    )}
                    {previewData.spec.mcp.authType && previewData.spec.mcp.authType !== 'none' && (
                      <div className="font-sans text-[11.5px] text-info">
                        {t('discover.previewAuthFollowup')}
                      </div>
                    )}
                  </div>
                )}

                {previewData.spec.skill && (
                  <div className="space-y-1.5 rounded-lg border border-hairline bg-canvas p-3 font-mono text-[11.5px] text-ink-2">
                    <div>Repo: {previewData.spec.skill.repo}</div>
                    <div className="truncate">Commit: {previewData.spec.skill.commitSha}</div>
                    <div>Files: {previewData.spec.skill.files.join(', ')}</div>
                  </div>
                )}

                <div className="text-[11.5px] text-ink-3">
                  {t('discover.previewSourceLabel')}: <span className="text-ink-2">{previewItem.repoUrl || previewItem.pageUrl}</span>
                </div>
              </div>
            ) : (
              <div className="py-6 text-center text-[12.5px] text-danger">{t('discover.specUnavailable')}</div>
            )}

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={installingL1}
                onClick={() => setPreviewItem(null)}
                className="rounded-lg border border-hairline bg-canvas px-3.5 py-1.5 text-[12.5px] font-medium text-ink-2 hover:bg-(--as-hover-bg)"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={installingL1 || previewLoading || !previewData?.spec || (previewData?.missingRuntimes.length ?? 0) > 0}
                onClick={() => void confirmL1Install()}
                className="rounded-lg bg-[var(--as-primary-btn-bg)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--as-primary-btn-fg)] disabled:opacity-40"
              >
                {installingL1 ? t('discover.installing') : t('discover.confirmInstallL1')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
