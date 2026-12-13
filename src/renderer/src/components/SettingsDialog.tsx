import { openRoutineSentinel } from './RoutineSentinel'
import { openSessionVault } from './SessionVault'
import { SettingsCard, SettingsKbd, SettingsRow, SettingsSection } from './SettingsPrimitives'
import { UiModeControl } from './UiModeControl'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { KINDS, type EngineAutoSyncState, type HistoryEntry, type NodeRuntimeInfo, type ProfileKind, type ThemeMode } from '@shared/types'
import { LOCALES, LOCALE_NAMES, translate, type LanguagePref, type MsgKey } from '@shared/i18n'
import { useAppActions, useAppData, useAppDrawer, useAppOverlays, type SettingsSection as SettingsTab } from '../state/AppContext'
import { setLanguage, t, useI18n } from '../state/i18n'
import { setThemeMode, useTheme } from '../state/theme'
import { openOnboarding } from '../state/onboarding'
import { sendKeys, setSetting, useSettings, type SendKey } from '../state/settings'
import { KIND_META, accountBadge, isReady } from '../lib/ui'
import { BrandMark, KindAvatar, Segmented } from './common'
import { isCliInstallActiveStage } from '@shared/cliInstall'
import { getProviderCapabilities } from '@shared/providerCapabilities'
import { CliInstallPanel } from './CliInstallPanel'
import { ExportThreadsDialog, ImportThreadsDialog, todayStamp } from './ThreadTransferDialog'
import { TransferProgressModal } from './TransferProgressModal'
import { SheetCloseButton, WorkspaceSheetModal } from './WorkspaceSheetModal'
import { applyThreadImport, flushChatsForExport, persistThreadImport, useChatStatus, type ImportConflictMode } from '../state/chat'
import { cancelAppUpdate, checkForAppUpdate, downloadAppUpdate, installAppUpdate, revealUpdateInstaller, useAppUpdate } from '../state/appUpdate'
import { formatBytes, formatTransferSpeed, GITHUB_RELEASES_PAGE_URL, shouldAutoTriggerDownload } from '@shared/appUpdate'
import type { CommitImportRequest, ImportPreviewResult, TransferImportResult, TransferProgressEvent, TransferType } from '@shared/transfer'
import { fmtAgo } from '../state/i18n'
import {
  IconAlert,
  IconArrowUp,
  IconAuto,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDatabase,
  IconDownload,
  IconEngine,
  IconExternal,
  IconFolder,
  IconGauge,
  IconGear,
  IconInfo,
  IconKeyboard,
  IconMoon,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSun,
  IconTerminal,
  IconX,
  Spinner
} from './icons'

const WEBSITE = 'https://agentswitch.app'
const GITHUB_REPO = 'https://github.com/yitian-builds/AgentSwitch'
const LICENSE_URL = `${GITHUB_REPO}/blob/main/LICENSE`

const SECTIONS: { id: SettingsTab; Icon: (p: { size?: number }) => ReactElement; tone: string }[] = [
  { id: 'general', Icon: IconSliders, tone: 'bg-slate-500/12 text-slate-700 dark:text-slate-300' },
  { id: 'appearance', Icon: IconSun, tone: 'bg-cap-plugins-soft text-cap-plugins' },
  { id: 'engines', Icon: IconEngine, tone: 'bg-cap-agents-soft text-cap-agents' },
  { id: 'usage', Icon: IconGauge, tone: 'bg-engine-codex-soft text-engine-codex' },
  { id: 'extensions', Icon: IconPuzzle, tone: 'bg-cap-skills-soft text-cap-skills' },
  { id: 'data', Icon: IconDatabase, tone: 'bg-engine-gemini-soft text-engine-gemini' },
  { id: 'developer', Icon: IconTerminal, tone: 'bg-cap-agents-soft text-cap-agents' },
  { id: 'shortcuts', Icon: IconKeyboard, tone: 'bg-cap-mcp-soft text-cap-mcp' },
  { id: 'about', Icon: IconInfo, tone: 'bg-cap-context-soft text-cap-context' }
]


// ---- searchable items ------------------------------------------------------------------------

/**
 * One real setting. The search index covers its title, hint and option labels in every UI
 * language, plus hand-picked synonyms, so "dark", "暗黑" or "主题" all find the theme.
 */
interface Item {
  id: string
  section: SettingsTab
  title: MsgKey
  hint?: MsgKey
  /** More text to search (option labels, row labels). */
  keys?: MsgKey[]
  /** Synonyms in any language. */
  words?: string
  /** Title shown above the card (blocks whose card has no title row of its own). */
  heading?: boolean
  Body: (p: { title: ReactNode; onOpen?: () => void }) => ReactElement
}

const ITEMS: Item[] = [
  {
    id: 'engines',
    section: 'engines',
    title: 'set.engines',
    hint: 'set.enginesDesc',
    keys: ['set.enginesAutoSync', 'eng.checkUpdate', 'eng.install', 'eng.installed', 'eng.notInstalled'],
    words: 'engines cli claude codex gemini kiro update install version auto sync 模型 引擎 更新 安装 版本 自动 同步 自動 エンジン アップデート',
    Body: ({ title, onOpen }) => (
      <button type="button" className="w-full px-4 py-3 text-left hover:bg-fill" onClick={onOpen}>
        <span className="block text-[13.5px] text-ink">{title}</span>
        <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-3">{t('set.enginesDesc')}</span>
      </button>
    )
  },
  {
    id: 'extensions',
    section: 'extensions',
    title: 'set.extensions',
    hint: 'set.extensionsHint',
    keys: ['ext.tab.skills', 'ext.tab.agents', 'ext.tab.plugins', 'ext.tab.mcp', 'ext.tab.context'],
    words: 'skills agents plugins mcp rules hooks 技能 拓展 扩展 擴充 能力 插件 外掛 规则 規則 钩子 掛鉤 スキル エージェント プラグイン ルール フック',
    Body: ({ title, onOpen }) => (
      <button type="button" className="w-full px-4 py-3 text-left hover:bg-fill" onClick={onOpen}>
        <span className="block text-[13.5px] text-ink">{title}</span>
        <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-3">{t('set.extensionsHint')}</span>
      </button>
    )
  },
  {
    id: 'language',
    section: 'general',
    title: 'set.language',
    hint: 'set.languageHint',
    keys: ['set.langSystem', 'set.preferences'],
    words: 'language locale lang 语言 語言 言語 english chinese japanese 中文 英文 日文 日本語 繁體 简体 i18n',
    Body: LanguageRow
  },
  {
    id: 'sendKey',
    section: 'general',
    title: 'set.sendKey',
    keys: ['set.sendEnter', 'set.sendMod', 'set.chatBehavior'],
    words: 'send enter return newline 回车 换行 发送 送信 改行 cmd ⌘ shift keyboard',
    Body: SendKeyRow
  },
  {
    id: 'defaultDriver',
    section: 'general',
    title: 'set.defaultDriver',
    hint: 'set.defaultDriverHint',
    keys: ['set.followCurrent', 'set.chatBehavior'],
    words: 'default account model driver 默认 账号 模型 主控 アカウント モデル new chat 新对话',
    Body: DefaultDriverRow
  },
  {
    id: 'networkProxy',
    section: 'general',
    title: 'set.networkProxy',
    hint: 'set.networkProxyHint',
    keys: ['set.networkProxySave', 'set.networkProxyClear'],
    words: 'network proxy fallback download cli 网络 代理 網路 プロキシ',
    Body: NetworkProxyRow
  },
  {
    id: 'onboarding',
    section: 'general',
    title: 'set.onboarding',
    hint: 'set.onboardingHint',
    keys: ['set.onboardingOpen'],
    words: 'onboarding guide wizard setup install login 引导 向导 安装 登录 ガイド セットアップ',
    Body: OnboardingRow
  },
  {
    id: 'uiMode',
    section: 'appearance',
    title: 'mode.label',
    keys: ['mode.simple', 'mode.developer', 'mode.simpleHint', 'mode.developerHint'],
    words: 'simple developer workbench 简洁 开发者 簡潔 開發者 シンプル 開発者',
    Body: UiModeRow
  },
  {
    id: 'theme',
    section: 'appearance',
    title: 'set.theme',
    hint: 'set.themeHint',
    keys: ['set.themeSystem', 'set.themeLight', 'set.themeDark'],
    words: 'theme dark light mode appearance night 暗黑 黑暗 深色 浅色 主题 外观 夜间 ダーク ライト テーマ 外観',
    Body: ThemeBlock
  },
  {
    id: 'probe',
    section: 'usage',
    title: 'set.probe',
    hint: 'set.probeHint',
    words: 'haiku quota limit probe refresh claude 额度 限额 刷新 探测 クォータ 制限 5h 7d',
    Body: ProbeRow
  },
  {
    id: 'threshold',
    section: 'usage',
    title: 'set.threshold',
    hint: 'set.thresholdHint',
    words: 'threshold warning alert quota limit 阈值 预警 提醒 额度 限额 しきい値 警告 70% 80% 90%',
    Body: ThresholdRow
  },
  {
    id: 'transfer',
    section: 'data',
    title: 'set.transfer',
    hint: 'set.transferHint',
    keys: ['set.exportChats', 'set.importChats'],
    words: 'export import backup migrate sync transfer threads chats json 导出 导入 备份 迁移 同步 对话 エクスポート インポート 移行',
    Body: TransferBlock
  },
  {
    id: 'dataDir',
    section: 'data',
    title: 'set.dataDir',
    hint: 'set.dataDirHint',
    keys: ['common.showInFinder', 'set.copyDataPath'],
    words: 'finder folder directory data storage userdata path 数据 目录 文件夹 存储 路径 フォルダ データ',
    Body: DataDirBlock
  },
  {
    id: 'history',
    section: 'data',
    title: 'set.historyIndex',
    hint: 'set.historyHint',
    keys: ['set.rescan'],
    words: 'history index rescan scan sessions cli 历史 索引 扫描 会话 履歴 スキャン',
    Body: HistoryBlock
  },
  {
    id: 'debugTerminal',
    section: 'developer',
    title: 'set.debugTerminal',
    hint: 'set.debugTerminalHint',
    words: 'developer debug terminal shell log console drawer pty 开发者 调试 终端 日志 控制台 抽屉 開発者 デバッグ ターミナル ログ >_',
    Body: DebugTerminalRow
  },
  {
    id: 'gitTools',
    section: 'developer',
    title: 'set.gitTools',
    hint: 'set.gitToolsHint',
    words: 'git branch commit stage 开发者 分支 暂存 提交 開発者 ブランチ コミット ステージ',
    Body: GitToolsRow
  },
  {
    id: 'diagnostics',
    section: 'developer',
    title: 'set.diagnostics',
    keys: ['about.cliNode', 'about.cliVersions'],
    words: 'cli path binary node environment diagnostics 路径 環境 診断',
    heading: true,
    Body: Diagnostics
  },
  {
    id: 'scApp',
    section: 'shortcuts',
    title: 'set.scGroupApp',
    keys: ['set.scNewChat', 'set.scSearch', 'set.scToggleSidebar', 'editor.quickOpenTitle', 'editor.searchShortcutHint', 'set.scSettings', 'set.scQuit'],
    words: 'shortcut shortcuts keyboard hotkey keys 快捷键 热键 ショートカット キー cmd ⌘ ⌘p ⌘⇧f ⌘\\',
    heading: true,
    Body: AppShortcuts
  },
  {
    id: 'scCompose',
    section: 'shortcuts',
    title: 'set.scGroupCompose',
    keys: ['set.scSend', 'set.scNewline', 'set.scQuickSkills', 'wb.fileSearch', 'set.scMention', 'set.scMentionNav', 'set.scMentionSub', 'set.scMentionPick', 'set.scEsc'],
    words: 'shortcut shortcuts keyboard hotkey keys mention 快捷键 热键 ショートカット キー enter esc @ / #',
    heading: true,
    Body: ComposeShortcuts
  },
  {
    id: 'about',
    section: 'about',
    title: 'set.about',
    hint: 'about.tagline',
    keys: ['about.env', 'about.cliVersions', 'about.copyEnv', 'about.website', 'about.source', 'about.license', 'update.title', 'update.checkBtn'],
    words: 'about version update upgrade release website electron chromium node macos environment license agpl gpl github source copyright 关于 版本 更新 升级 检查更新 官网 环境 协议 许可 开源 授權 原始碼 バージョン 情報 アップデート ライセンス ソース',
    Body: AboutRow
  }
]

/** Cards per section: ids that share one card. */
const LAYOUT: Record<Exclude<SettingsTab, 'about' | 'extensions' | 'engines'>, string[][]> = {
  general: [['language'], ['sendKey', 'defaultDriver'], ['networkProxy'], ['onboarding']],
  appearance: [['theme'], ['uiMode']],
  usage: [['probe', 'threshold']],
  data: [['transfer'], ['dataDir'], ['history']],
  developer: [['debugTerminal', 'gitTools'], ['diagnostics']],
  shortcuts: [['scApp'], ['scCompose']]
}

const byId = new Map(ITEMS.map((i) => [i.id, i]))
const SECTION_KEY = { general: 'set.general', appearance: 'set.appearance', engines: 'set.engines', usage: 'set.usage', extensions: 'set.extensions', data: 'set.data', developer: 'set.developer', shortcuts: 'set.shortcuts', about: 'set.about' } as const

let index: Map<string, string> | null = null
/** Lower-cased search text per item, in every language (built once). */
function searchIndex(): Map<string, string> {
  if (index) return index
  index = new Map(
    ITEMS.map((it) => {
      const keys: MsgKey[] = [it.title, ...(it.hint ? [it.hint] : []), ...(it.keys ?? []), SECTION_KEY[it.section]]
      const text = LOCALES.flatMap((l) => keys.map((k) => translate(l, k))).join(' \n ') + ' ' + (it.words ?? '')
      return [it.id, text.toLowerCase()]
    })
  )
  return index
}

const tokens = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean)

const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Latin words match from the start of a word ("esc" is not "rescan"); CJK anywhere. */
const matcher = (w: string): ((text: string) => boolean) => {
  if (!/^[a-z0-9]/.test(w)) return (text) => text.includes(w)
  const re = new RegExp(`(^|[^a-z0-9])${esc(w)}`)
  return (text) => re.test(text)
}

function searchItems(q: string): Item[] {
  const tests = tokens(q).map(matcher)
  if (!tests.length) return []
  const idx = searchIndex()
  return ITEMS.filter((it) => tests.every((test) => test(idx.get(it.id)!)))
}

/** Marks the query words in a title (case-insensitive). */
function highlight(text: string, q: string): ReactNode {
  const tk = tokens(q).filter((w) => text.toLowerCase().includes(w))
  if (!tk.length) return text
  const re = new RegExp(`(${tk.map(esc).join('|')})`, 'gi')
  return text.split(re).map((part, i) =>
    i % 2 ? (
      <mark key={i} className="rounded-[3px] bg-accent/15 px-px text-inherit">
        {part}
      </mark>
    ) : (
      part
    )
  )
}

// ---- dialog ------------------------------------------------------------------------------------------

/**
 * Settings as a centred sheet over the current page (which stays as it is: scroll position,
 * drafts). Opens with ⌘, / the sidebar / the app menu; closes with ×, Esc or a click outside.
 */
export function SettingsDialog() {
  const { settingsOpen, settingsSection: section, confirmState } = useAppOverlays()
  const { openSettings, closeSettings } = useAppActions()
  const [q, setQ] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const query = q.trim()
  const hits = useMemo(() => (query ? searchItems(query) : []), [query])
  const searching = !!query

  const clearSearch = () => {
    setQ('')
    input.current?.focus()
  }
  const onEsc = () => {
    if (q) clearSearch()
    else closeSettings()
  }

  useEffect(() => {
    if (!settingsOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (confirmState) return // a dialog on top owns the keyboard
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        input.current?.focus()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [settingsOpen, confirmState])

  const count = (id: SettingsTab) => hits.filter((h) => h.section === id).length
  const go = (id: SettingsTab) => {
    setQ('')
    openSettings(id)
  }


  return (
    <SettingsTransfer>
    <WorkspaceSheetModal
      size="lg"
      open={settingsOpen}
      onClose={closeSettings}
      onEsc={onEsc}
      onExited={() => setQ('')}
      ariaLabel={t('set.title')}
      bodyClassName="overflow-hidden"
    >
      <aside className="flex w-[min(224px,30%)] shrink-0 flex-col border-r border-hairline bg-[#F2F3F5] dark:bg-[#141518]">
        <div className="shrink-0 px-3 pt-3.5 pb-2.5">
          <div className="flex h-8 items-center gap-1.5 rounded-lg bg-black/[0.04] px-2.5 focus-within:bg-white focus-within:shadow-[0_0_0_1px_var(--accent)] dark:bg-white/[0.06] dark:focus-within:bg-[#202227]">
            <IconSearch size={14} className="shrink-0 text-ink-3" />
            <input
              ref={input}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('set.searchPlaceholder')}
              aria-label={t('set.searchPlaceholder')}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
            />
            {q && (
              <button type="button" onClick={clearSearch} title={t('set.searchClear')} aria-label={t('set.searchClear')} className="-mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-3 hover:bg-black/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent">
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>
        <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2.5 pb-3">
          {SECTIONS.map(({ id, Icon, tone }) => {
            const n = searching ? count(id) : 0
            const active = !searching && section === id
            return (
              <button
                key={id}
                onClick={() => go(id)}
                aria-current={active ? 'true' : undefined}
                className={`flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] transition-colors ${
                  active ? 'bg-[#E6E8EB] font-medium text-ink dark:bg-[#25262B]' : `${searching && !n ? 'text-ink-3' : 'text-ink'} hover:bg-fill`
                }`}
              >
                <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-[6px] ${tone}`}>
                  <Icon size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate">{t(SECTION_KEY[id])}</span>
                {n > 0 && <span className="rounded-full bg-accent/12 px-1.5 text-[11px] leading-[18px] font-medium text-accent tabular-nums">{n}</span>}
              </button>
            )
          })}
        </nav>
      </aside>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#F7F7F8] dark:bg-[#18191C]">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-hairline pr-3 pl-7">
          <h1 className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-tight text-ink">
            {searching ? t('set.searchResults') : t(SECTION_KEY[section])}
            {searching && hits.length > 0 && <span className="ml-2 text-[13px] font-normal text-ink-3 tabular-nums">{t('set.searchCount', { n: hits.length })}</span>}
          </h1>
          <SheetCloseButton onClick={closeSettings} label={t('set.close')} />
        </header>
        <div className="as-settings-scroll min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
          <div className="as-settings-content @container/settings w-full px-7 py-5">
            {searching ? <Results hits={hits} query={query} onClear={clearSearch} onOpen={go} /> : <Section id={section} onClose={closeSettings} />}
          </div>
        </div>
      </section>
    </WorkspaceSheetModal>
    </SettingsTransfer>
  )
}

function ExtensionsSettingsPanel({ onClose }: { onClose?: () => void }) {
  const { toast } = useAppActions()
  const [syncEnabled, setSyncEnabled] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    void window.agentswitch.store?.agentIndexGetSettings?.().then((res) => {
      if (alive && res) setSyncEnabled(res.syncEnabled)
    })
    return () => { alive = false }
  }, [])

  const openStore = (tab: 'installed' | 'discover') => {
    void window.agentswitch.store?.openWindow?.({ tab })
    onClose?.()
  }

  const toggleSync = async (next: boolean) => {
    setSyncEnabled(next)
    setBusy(true)
    try {
      await window.agentswitch.store?.agentIndexSetSyncEnabled?.(next)
    } finally {
      setBusy(false)
    }
  }

  const clearCache = async () => {
    setBusy(true)
    try {
      await window.agentswitch.store?.agentIndexClearCache?.()
      toast({ kind: 'success', title: t('set.agentIndexCacheCleared') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-extensions-view="true" className="space-y-4">
      <SettingsSection title={t('set.extensions')}>
        <SettingsCard>
          <SettingsRow label={t('set.extensionsStoreTitle')} hint={t('set.extensionsStoreDesc')}>
            <div className="flex items-center gap-2">
              <button type="button" className={btn} onClick={() => openStore('installed')}>
                {t('cap.view.installed')}
              </button>
              <button type="button" className="inline-flex h-7 items-center gap-1.5 rounded-md bg-(--as-primary-btn-bg) px-3 text-[12.5px] font-medium text-(--as-primary-btn-fg) transition-opacity hover:opacity-90" onClick={() => openStore('discover')}>
                {t('cap.view.discover')}
              </button>
            </div>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('set.agentIndexSection')}>
        <SettingsCard>
          <SettingsRow label={t('set.agentIndexSyncTitle')} hint={t('set.agentIndexSyncDesc')}>
            <Toggle on={syncEnabled} disabled={busy} label={t('set.agentIndexSyncTitle')} onChange={(v) => void toggleSync(v)} />
          </SettingsRow>
          <SettingsRow label={t('set.agentIndexClearCacheTitle')} hint={t('set.agentIndexClearCacheDesc')}>
            <button type="button" className={btn} disabled={busy} onClick={() => void clearCache()}>
              {t('set.agentIndexClearCacheBtn')}
            </button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  )
}

function EnginesSettingsPanel({ onClose }: { onClose?: () => void }) {
  const developer = useSettings().uiMode === 'developer'
  const { kindState, cliVersions, cliInstallStates } = useAppData()
  const { install, cancelInstall, dismissInstallState, openSettings, openCliConfig, navigate } = useAppActions()
  const [autoSync, setAutoSync] = useState<EngineAutoSyncState | null>(null)
  const [savingAutoSync, setSavingAutoSync] = useState(false)

  useEffect(() => {
    let alive = true
    void window.agentswitch.cli?.autoSyncState?.().then((state) => {
      if (alive && state) setAutoSync(state)
    })
    const off = window.agentswitch.cli?.onAutoSyncChanged?.((state) => {
      if (alive) setAutoSync(state)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [])

  const autoSyncEnabled = autoSync?.enabled ?? true
  const hasDeferred = Boolean(autoSync && Object.values(autoSync.engines).some((k) => k?.status === 'deferred'))
  const toggleAutoSync = async (next: boolean) => {
    setSavingAutoSync(true)
    setAutoSync((prev) => (prev ? { ...prev, enabled: next } : { enabled: next, running: false, lastRunAt: null, engines: {} }))
    try {
      const updated = await window.agentswitch.cli?.setAutoSyncEnabled?.(next)
      if (updated) setAutoSync(updated)
    } finally {
      setSavingAutoSync(false)
    }
  }

  const autoSyncStatusText = autoSync?.running
    ? t('eng.autoSyncRunning')
    : hasDeferred
      ? t('eng.autoSyncDeferred')
      : autoSync?.lastRunAt
        ? t('eng.autoSyncLast', { ago: fmtAgo(autoSync.lastRunAt) })
        : t('eng.autoSyncNever')

  return (
    <div data-engines-settings="true" className="space-y-4">
      <SettingsCard>
        <SettingsRow
          label={t('set.enginesAutoSync')}
          hint={
            <span className="flex flex-col gap-0.5">
              <span>{t('set.enginesAutoSyncHint')}</span>
              {autoSyncEnabled && (
                <span data-engine-autosync-status="true" className="inline-flex items-center gap-1.5 text-[11.5px] text-ink-3 tabular-nums">
                  {autoSync?.running && <Spinner size={11} />}
                  <span>{autoSyncStatusText}</span>
                </span>
              )}
            </span>
          }
        >
          <Toggle
            on={autoSyncEnabled}
            disabled={savingAutoSync}
            label={t('set.enginesAutoSync')}
            onChange={(v) => void toggleAutoSync(v)}
          />
        </SettingsRow>
      </SettingsCard>
      <SettingsSection title={t('set.engines')} hint={t('set.enginesDesc')}>
        <SettingsCard>
          {KINDS.map((kind) => {
            const meta = KIND_META[kind]
            const ks = kindState?.(kind)
            const version = cliVersions?.[kind]
            const installState = cliInstallStates?.[kind]
            const installed = Boolean(ks?.binaryPath || version)
            const installing = Boolean(ks?.installing) || (installState ? isCliInstallActiveStage(installState.stage) : false)
            const canUpdate = !getProviderCapabilities(kind).isUnmaintained || Boolean(ks?.updateCommand)
            const statusText = installing
              ? installed
                ? t('eng.updating')
                : t('eng.installing')
              : installed
                ? cliVersionText(version)
                : t('eng.notInstalled')

            return (
              <div key={kind} data-engine-row={kind}>
                <SettingsRow
                  label={
                    <span className="flex items-center gap-2.5">
                      <KindAvatar kind={kind} size={20} />
                      <span className="font-medium text-ink">{meta.cli}</span>
                    </span>
                  }
                  hint={
                    <span className="flex flex-col gap-0.5">
                      <span className="font-mono text-[12px] text-ink-3 tabular-nums">{statusText}</span>
                      {developer && ks?.binaryPath && (
                        <code data-engine-binary-path="true" className={diagnosticValue}>
                          {ks.binaryPath}
                        </code>
                      )}
                    </span>
                  }
                >
                  <div className="flex items-center gap-2">
                    {installing ? (
                      <span className="inline-flex h-7 items-center gap-1.5 rounded-md bg-fill px-2.5 text-[12px] font-medium text-ink-2">
                        <Spinner size={12} />
                        <span>{installed ? t('eng.updatingBadge') : t('eng.installingBadge')}</span>
                      </span>
                    ) : installed ? (
                      canUpdate && (
                        <button
                          type="button"
                          className={btn}
                          onClick={() => void install?.(kind, true)}
                          title={developer ? (ks?.updateCommand || ks?.installCommand) : undefined}
                        >
                          <IconRefresh size={12} /> {t('eng.checkUpdate')}
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        className={primaryUpdateBtn}
                        onClick={() => void install?.(kind, false)}
                        title={developer ? ks?.installCommand : undefined}
                      >
                        <IconDownload size={12} /> {t('eng.install')}
                      </button>
                    )}
                    {developer && (
                      <button
                        type="button"
                        data-engine-cli-settings="true"
                        className={btn + ' px-2'}
                        onClick={() => openCliConfig?.(kind)}
                        title={t('eng.cliSettings')}
                        aria-label={t('eng.cliSettings')}
                      >
                        <IconGear size={14} />
                      </button>
                    )}
                  </div>
                </SettingsRow>
                {installState && installState.stage !== 'idle' && (
                  <CliInstallPanel
                    kind={kind}
                    state={installState}
                    onCancel={() => void cancelInstall?.(kind)}
                    onRetry={() => void install?.(kind, installState.action === 'update')}
                    onDismiss={() => dismissInstallState?.(kind)}
                    onOpenProxySettings={() => openSettings?.('general')}
                  />
                )}
              </div>
            )
          })}
        </SettingsCard>
      </SettingsSection>
      <div className="flex justify-end px-1">
        <button
          type="button"
          className={btn}
          onClick={() => {
            navigate?.('engines')
            onClose?.()
          }}
        >
          {t('set.enginesOpenFull')}
        </button>
      </div>
    </div>
  )
}

function Section({ id, onClose }: { id: SettingsTab; onClose?: () => void }) {
  if (id === 'about') return <About />
  if (id === 'engines') return <EnginesSettingsPanel onClose={onClose} />
  if (id === 'extensions') return <ExtensionsSettingsPanel onClose={onClose} />
  return (
    <div className="space-y-4">
      {id === 'usage' && <UsageSummary />}
      <div className={id === 'shortcuts' ? settingsTwoColumns : 'space-y-4'}>
        {LAYOUT[id].map((ids) => {
          const items = ids.map((x) => byId.get(x)!)
          const first = items[0]
          const heading = first.heading ? first.title
            : first.id === 'language' ? 'set.preferences'
              : first.id === 'sendKey' ? 'set.chatBehavior'
                : undefined
          if (first.id === 'theme') return <ThemeBlock key={first.id} title={t(first.title)} />
          return (
            <SettingsSection key={first.id} title={heading && t(heading)}>
              <SettingsCard>
                {items.map((it) => <it.Body key={it.id} title={t(it.title)} />)}
              </SettingsCard>
            </SettingsSection>
          )
        })}
      </div>
      {id === 'shortcuts' && (
        <p className="px-1 text-[12px] text-ink-3">{t('set.scHint')} {t('set.scDeveloperHint')}</p>
      )}
    </div>
  )
}

const settingsTwoColumns = 'grid grid-cols-1 items-start gap-4 @min-[640px]/settings:grid-cols-2'

/** Hits grouped by section; every control works right here. */
function Results({ hits, query, onClear, onOpen }: { hits: Item[]; query: string; onClear: () => void; onOpen: (s: SettingsTab) => void }) {
  if (!hits.length)
    return (
      <div className="flex flex-col items-center pt-20 text-center">
        <IconSearch size={26} className="text-ink-3/60" />
        <div className="mt-3 text-[14px] font-medium text-ink">{t('set.searchEmpty')}</div>
        <div className="mt-1 max-w-[340px] text-[12.5px] leading-relaxed text-ink-3">{t('set.searchEmptyHint')}</div>
        <button className={btn + ' mt-4'} onClick={onClear}>
          {t('set.searchClear')}
        </button>
      </div>
    )
  return (
    <div className="space-y-4">
      {SECTIONS.filter(({ id }) => hits.some((h) => h.section === id)).map(({ id, Icon }) => (
        <SettingsSection key={id} title={
          <button type="button" onClick={() => onOpen(id)} className="flex items-center gap-1.5 hover:text-ink">
            <Icon size={13} /> {t(SECTION_KEY[id])}
          </button>
        } className="space-y-2">
          {hits.filter((h) => h.section === id).map((it) => {
            const title = highlight(t(it.title), query)
            if (it.id === 'theme') return <ThemeBlock key={it.id} title={title} />
            return (
              <SettingsSection key={it.id} title={it.heading ? title : undefined}>
                <SettingsCard>
                  <it.Body title={title} onOpen={() => onOpen(id)} />
                </SettingsCard>
              </SettingsSection>
            )
          })}
        </SettingsSection>
      ))}
    </div>
  )
}

// ---- building blocks ------------------------------------------------------------------------

const selectCls =
  'h-7 min-w-0 max-w-[min(300px,100%)] rounded-md bg-fill pr-7 pl-2.5 text-[13px] text-ink outline-none focus:ring-2 focus:ring-accent/30 appearance-none bg-[length:10px] bg-[right_9px_center] bg-no-repeat'
const chevron = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6' fill='none' stroke='%238e8e93' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m1 1 4 4 4-4'/%3E%3C/svg%3E")`

function Select<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <select aria-label={label} className={selectCls} style={{ backgroundImage: chevron }} value={value} onChange={(e) => onChange(e.target.value as T)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

function Toggle({ on, onChange, label, disabled = false }: { on: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-label={label}
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors duration-200 disabled:opacity-50 ${on ? 'bg-accent' : 'bg-black/[0.12] dark:bg-white/[0.16]'}`}
    >
      <span className={`absolute top-[2px] left-[2px] h-[18px] w-[18px] rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.25)] transition-transform duration-200 ${on ? 'translate-x-4' : ''}`} />
    </button>
  )
}

const btn =
  'inline-flex h-7 items-center gap-1.5 rounded-md bg-fill px-2.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-fill-hover disabled:opacity-60'

// ---- items ------------------------------------------------------------------------------------

function LanguageRow({ title }: { title: ReactNode }) {
  const { pref } = useI18n()
  return (
    <SettingsRow label={title} hint={t('set.languageHint')}>
      <Select<LanguagePref>
        label={t('set.language')}
        value={pref}
        onChange={(v) => void setLanguage(v)}
        options={[{ value: 'system', label: t('set.langSystem') }, ...LOCALES.map((l) => ({ value: l, label: LOCALE_NAMES[l] }))]}
      />
    </SettingsRow>
  )
}

function SendKeyRow({ title }: { title: ReactNode }) {
  const { sendKey } = useSettings()
  return (
    <SettingsRow label={title}>
      <Select<SendKey>
        label={t('set.sendKey')}
        value={sendKey}
        onChange={(v) => setSetting('sendKey', v)}
        options={(['enter', 'mod-enter'] as SendKey[]).map((k) => ({ value: k, label: k === 'enter' ? t('set.sendEnter') : t('set.sendMod') }))}
      />
    </SettingsRow>
  )
}

function DefaultDriverRow({ title }: { title: ReactNode }) {
  const { defaultDriver } = useSettings()
  const { profiles } = useAppData()
  return (
    <SettingsRow label={title} hint={t('set.defaultDriverHint')}>
      <Select<string>
        label={t('set.defaultDriver')}
        value={defaultDriver && profiles.some((p) => p.id === defaultDriver) ? defaultDriver : ''}
        onChange={(v) => setSetting('defaultDriver', v || null)}
        options={[{ value: '', label: t('set.followCurrent') }, ...profiles.map((p) => ({ value: p.id, label: isReady(p) ? p.name : `${p.name} (${accountBadge(p).label})` }))]}
      />
    </SettingsRow>
  )
}

function NetworkProxyRow({ title }: { title: ReactNode }) {
  const { toast } = useAppActions()
  const [value, setValue] = useState('')
  const [saved, setSaved] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void window.agentswitch.sys.getProxy().then((v) => {
      setValue(v)
      setSaved(v)
    })
  }, [])

  const dirty = value.trim() !== saved

  const save = async (next: string) => {
    setSaving(true)
    try {
      const persisted = await window.agentswitch.sys.setProxy(next.trim())
      setValue(persisted)
      setSaved(persisted)
      toast({ kind: 'success', title: persisted ? t('set.networkProxySaved') : t('set.networkProxyCleared') })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="px-4 py-3">
      <div className="text-[13px] font-medium text-ink">{title}</div>
      <div className="mt-0.5 text-[12px] leading-relaxed text-ink-3">{t('set.networkProxyHint')}</div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty && !saving) void save(value)
          }}
          placeholder={t('set.networkProxyPlaceholder')}
          aria-label={t('set.networkProxy')}
          spellCheck={false}
          className="h-8 min-w-0 flex-[1_1_12rem] rounded-md border border-hairline bg-surface px-2.5 font-mono text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus:border-accent"
        />
        {saved && (
          <button type="button" className={btn + ' h-8'} disabled={saving} onClick={() => void save('')}>
            {t('set.networkProxyClear')}
          </button>
        )}
        <button
          type="button"
          className={primaryUpdateBtn + ' h-8'}
          disabled={saving || !dirty}
          onClick={() => void save(value)}
        >
          {t('set.networkProxySave')}
        </button>
      </div>
    </div>
  )
}

function OnboardingRow({ title }: { title: ReactNode }) {
  const { closeSettings } = useAppActions()
  return (
    <SettingsRow label={title} hint={t('set.onboardingHint')}>
      <button
        className={btn}
        onClick={() => {
          closeSettings()
          openOnboarding()
        }}
      >
        {t('set.onboardingOpen')}
      </button>
    </SettingsRow>
  )
}

const THEMES: { mode: ThemeMode; key: 'set.themeSystem' | 'set.themeLight' | 'set.themeDark'; Icon: (p: { size?: number }) => ReactElement }[] = [
  { mode: 'system', key: 'set.themeSystem', Icon: IconAuto },
  { mode: 'light', key: 'set.themeLight', Icon: IconSun },
  { mode: 'dark', key: 'set.themeDark', Icon: IconMoon }
]

/** Miniature windows use their own palette so each option is readable in either theme. */
function ThemeThumb({ mode }: { mode: ThemeMode }) {
  const pane = (dark: boolean) => (
    <div className={`flex min-w-0 flex-1 flex-col ${dark ? 'bg-[#18191C]' : 'bg-[#F7F7F8]'}`}>
      <div className={`flex gap-1 px-2 py-2 ${dark ? 'bg-[#202227]' : 'bg-[#EAECF0]'}`}>
        <span className="size-1.5 rounded-full bg-[#EB6A60]" />
        <span className="size-1.5 rounded-full bg-[#E9BC4E]" />
        <span className="size-1.5 rounded-full bg-[#62C554]" />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className={`w-[28%] ${dark ? 'bg-[#141518]' : 'bg-[#EAECF0]'}`} />
        <div className="min-w-0 flex-1 space-y-1.5 p-2">
          <div className={`h-1.5 w-3/4 rounded-full ${dark ? 'bg-[#494D57]' : 'bg-[#C9CED6]'}`} />
          <div className={`h-1 w-1/2 rounded-full ${dark ? 'bg-[#383C45]' : 'bg-[#DCE0E5]'}`} />
          <div className={`ml-auto h-2.5 w-1/2 rounded-full ${dark ? 'bg-[#CED5E0]' : 'bg-[#4E596C]'}`} />
        </div>
      </div>
    </div>
  )
  return (
    <div aria-hidden="true" className="flex aspect-[2.5] min-h-[66px] max-h-[112px] w-full overflow-hidden rounded-md">
      {mode === 'system' ? <>{pane(false)}{pane(true)}</> : pane(mode === 'dark')}
    </div>
  )
}

function ThemeBlock({ title }: { title: ReactNode }) {
  const { mode } = useTheme()
  return (
    <SettingsSection title={title} hint={t('set.themeHint')}>
      <div className="grid grid-cols-3 gap-2 @min-[440px]/settings:gap-3.5" role="radiogroup" aria-label={t('set.theme')}>
        {THEMES.map(({ mode: m, key, Icon }) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => void setThemeMode(m)}
            className={`relative flex min-w-0 flex-col items-center gap-2 rounded-xl border bg-white p-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent dark:bg-[#202227] @min-[440px]/settings:p-2.5 ${
              mode === m ? 'border-accent ring-1 ring-accent/30' : 'border-black/[0.08] hover:border-accent/50 dark:border-white/[0.08]'
            }`}>
            <ThemeThumb mode={m} />
            {mode === m && (
              <span aria-hidden="true" className="absolute top-2 right-2 grid size-4 place-items-center rounded-full bg-elevated text-accent">
                <IconCheck size={12} />
              </span>
            )}
            <span className={`flex min-h-8 items-center justify-center gap-1 text-[12px] leading-4 @min-[440px]/settings:min-h-6 ${mode === m ? 'font-medium text-ink' : 'text-ink-2'}`}>
              <span aria-hidden="true" className="hidden shrink-0 @min-[440px]/settings:block"><Icon size={13} /></span> {t(key)}
            </span>
          </button>
        ))}
      </div>
    </SettingsSection>
  )
}

function UiModeRow({ title }: { title: ReactNode }) {
  const { uiMode } = useSettings()
  return (
    <SettingsRow label={title} hint={t(uiMode === 'simple' ? 'mode.simpleHint' : 'mode.developerHint')}>
      <UiModeControl />
    </SettingsRow>
  )
}

function UsageSummary() {
  const { profiles } = useAppData()
  const { probeClaude, quotaWarn } = useSettings()
  const metrics = [
    [t('set.readyAccounts'), profiles.filter(isReady).length],
    [t('set.probe'), t(probeClaude ? 'set.probeOn' : 'set.probeOff')],
    [t('set.threshold'), `${quotaWarn}%`]
  ] as const
  return (
    <SettingsCard>
      <dl className="grid grid-cols-3 divide-x divide-black/[0.06] dark:divide-white/[0.06]">
        {metrics.map(([label, value]) => (
          <div key={label} className="min-w-0 px-3 py-3 @min-[440px]/settings:px-4">
            <dt className="text-[12px] leading-4 text-ink-3 [overflow-wrap:anywhere]">{label}</dt>
            <dd className="mt-1 text-[15px] font-semibold text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </SettingsCard>
  )
}

function ProbeRow({ title }: { title: ReactNode }) {
  const { probeClaude } = useSettings()
  return (
    <SettingsRow label={title} hint={t('set.probeHint')}>
      <Toggle label={t('set.probe')} on={probeClaude} onChange={(v) => setSetting('probeClaude', v)} />
    </SettingsRow>
  )
}

function DebugTerminalRow({ title }: { title: ReactNode }) {
  const { showDebugTerminal } = useSettings()
  const { drawer } = useAppDrawer()
  const { closeDrawer } = useAppActions()
  return (
    <SettingsRow label={title} hint={t('set.debugTerminalHint')}>
      <Toggle
        label={t('set.debugTerminal')}
        on={showDebugTerminal}
        onChange={(v) => {
          setSetting('showDebugTerminal', v)
          if (!v && drawer.open) closeDrawer()
        }}
      />
    </SettingsRow>
  )
}

function GitToolsRow({ title }: { title: ReactNode }) {
  const { showGitTools } = useSettings()
  return (
    <SettingsRow label={title} hint={t('set.gitToolsHint')}>
      <Toggle on={showGitTools} onChange={(v) => setSetting('showGitTools', v)} label={t('set.gitTools')} />
    </SettingsRow>
  )
}

function ThresholdRow({ title }: { title: ReactNode }) {
  const { quotaWarn } = useSettings()
  return (
    <SettingsRow label={title} hint={t('set.thresholdHint')}>
      <div className="tabular-nums" role="group" aria-label={t('set.threshold')}>
        <Segmented size="sm" value={String(quotaWarn)} onChange={(v) => setSetting('quotaWarn', Number(v) as 70 | 80 | 90)} options={['70', '80', '90'].map((v) => ({ value: v, label: `${v}%` }))} />
      </div>
    </SettingsRow>
  )
}

const TransferActions = createContext<{ openExport: () => void; openImport: () => void; busy: boolean } | null>(null)

function TransferBlock({ title }: { title: ReactNode }) {
  const { uiMode } = useSettings()
  const actions = useContext(TransferActions)
  const chatStatus = useChatStatus()
  const disabled = !actions || actions.busy || chatStatus === 'loading' || chatStatus === 'loadFailed'
  return (
    <SettingsRow label={title} hint={t('set.transferHint')}>
      <div className="flex flex-wrap justify-end gap-2">
        <button className={btn} disabled={disabled} onClick={actions?.openExport}>
          {t('set.exportChats')}
        </button>
        <button className={btn} disabled={disabled} onClick={actions?.openImport}>
          {t('set.importChats')}
        </button>
        {uiMode === 'developer' && <button className={btn} disabled={disabled} onClick={() => openSessionVault()}>
          {t('vault.title')}
        </button>}
        {uiMode === 'developer' && <button className={btn} onClick={openRoutineSentinel}>{t('sentinel.title')}</button>}
      </div>
    </SettingsRow>
  )
}

type TransferRequest = {
  type: TransferType
  id?: string
  onPreparing?: (id: string) => Promise<void>
}

const transferError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')

function SettingsTransfer({ children }: { children: ReactNode }) {
  const { profiles } = useAppData()
  const [exportOpen, setExportOpen] = useState(false)
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null)
  const [progress, setProgress] = useState<TransferProgressEvent | null>(null)
  const [busy, setBusy] = useState(false)
  const request = useRef<TransferRequest | null>(null)

  const fail = (active: TransferRequest, error: unknown) => {
    setProgress((previous) => ({
      transferId: active.id ?? '', type: active.type, phase: 'error',
      current: previous?.current ?? 0, total: previous?.total ?? 0, percent: previous?.percent ?? 0,
      error: previous?.phase === 'error' ? previous.error : transferError(error)
    }))
  }

  useEffect(() => window.agentswitch.sys.onTransferProgress((event) => {
    const active = request.current
    if (!active || active.type !== event.type || (active.id && active.id !== event.transferId)) return
    active.id = event.transferId
    if (active.type === 'export') setExportOpen(false)
    setProgress(event)
    if (event.phase === 'preparing' && active.onPreparing) {
      const prepare = active.onPreparing
      active.onPreparing = undefined
      void prepare(event.transferId).catch((error) => {
        if (request.current === active) fail(active, error)
      })
    }
  }), [])

  const runTransfer = async (active: TransferRequest, work: () => Promise<void>) => {
    if (request.current) return
    request.current = active
    setBusy(true)
    try {
      await work()
    } catch (error) {
      if (active.type === 'export') setExportOpen(false)
      fail(active, error)
    } finally {
      request.current = null
      setBusy(false)
    }
  }

  const runExport = (selected: Set<string>, includeAttachments: boolean) => {
    const active: TransferRequest = { type: 'export' }
    return runTransfer(active, async () => {
      await flushChatsForExport()
      const result = await window.agentswitch.sys.exportThreadsFile(`AgentSwitch-chats-${todayStamp()}.zip`, {
        threadIds: [...selected],
        includeAttachments
      })
      if (!result) return
      setExportOpen(false)
      setProgress({
        transferId: active.id ?? '', type: 'export', phase: 'success',
        current: result.exportedCount, total: result.exportedCount, percent: 100, result
      })
    })
  }

  const openImport = () => runTransfer({ type: 'import' }, async () => {
    const picked = await window.agentswitch.sys.importThreadsFile()
    if (!picked) return
    setProgress(null)
    setPreview(picked)
  })

  const runImport = (input: CommitImportRequest, conflictMode: ImportConflictMode, selectedCount: number) => {
    const total = preview?.bundle.threads.length ?? selectedCount
    return runTransfer({ type: 'import' }, async () => {
      setPreview(null)
      setProgress({ transferId: '', type: 'import', phase: 'validating', current: 0, total: selectedCount, percent: 0 })
      const { threads, transferId } = await window.agentswitch.sys.commitThreadsImport(input)
      let result: TransferImportResult
      try {
        const { added, replaced } = applyThreadImport(threads, profiles, conflictMode)
        await persistThreadImport()
        result = {
          filePath: input.filePath, importedCount: threads.length, addedCount: added,
          replacedCount: replaced, skippedCount: total - selectedCount
        }
      } catch (error) {
        await window.agentswitch.sys.finishThreadImport(transferId, { error: transferError(error) }).catch(() => undefined)
        throw error
      }
      await window.agentswitch.sys.finishThreadImport(transferId, { result })
      setProgress({
        transferId, type: 'import', phase: 'success', current: threads.length, total: threads.length, percent: 100, result
      })
    })
  }

  return (
    <TransferActions.Provider value={{ openExport: () => setExportOpen(true), openImport, busy }}>
      {children}
      {exportOpen && <ExportThreadsDialog busy={busy} onClose={() => setExportOpen(false)} onExport={runExport} />}
      {preview && <ImportThreadsDialog preview={preview} onClose={() => setPreview(null)} onImport={runImport} />}
      {progress && <TransferProgressModal progress={progress} onClose={() => setProgress(null)} />}
    </TransferActions.Provider>
  )
}

function DataDirBlock({ title }: { title: ReactNode }) {
  const { info } = useAppData()
  const { toast } = useAppActions()
  const path = info?.userData
  const copy = async () => {
    if (!path) return
    await window.agentswitch.sys.copy(path)
    toast({ kind: 'success', title: t('set.dataPathCopied') })
  }
  return (
    <SettingsRow label={title} hint={
      <>
        {t('set.dataDirHint')}
        <code className="mt-1 block truncate font-mono text-[12.5px] text-ink-2 tabular-nums select-text" title={path}>{path ?? '…'}</code>
      </>
    }>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={btn} disabled={!path} onClick={() => void copy()} title={t('set.copyDataPath')} aria-label={t('set.copyDataPath')}>
          <IconCopy size={14} />
        </button>
        <button type="button" className={btn} disabled={!info} onClick={() => void window.agentswitch.sys.showDataDir()}>
          <IconFolder size={14} /> {t('common.showInFinder')}
        </button>
      </div>
    </SettingsRow>
  )
}

function HistoryBlock({ title }: { title: ReactNode }) {
  const { toast } = useAppActions()
  const [items, setItems] = useState<HistoryEntry[] | null>(null)
  const [scanning, setScanning] = useState(false)
  useEffect(() => {
    void window.agentswitch.history.list(false).then(setItems)
  }, [])
  const rescan = async () => {
    setScanning(true)
    try {
      const list = await window.agentswitch.history.list(true)
      setItems(list)
      toast({ kind: 'success', title: t('set.rescanned', { n: list.length }) })
    } finally {
      setScanning(false)
    }
  }
  const count = (k: ProfileKind) => items?.filter((e) => e.kind === k).length ?? 0
  return (
    <>
        <SettingsRow label={title} hint={t('set.historyHint')}>
          <button className={btn} disabled={scanning} onClick={() => void rescan()}>
            {scanning ? <Spinner size={12} /> : <IconRefresh size={13} />} {scanning ? t('set.scanning') : t('set.rescan')}
          </button>
        </SettingsRow>
        <div className="grid grid-cols-2 @min-[420px]/settings:grid-cols-3 @min-[650px]/settings:grid-cols-5">
          {KINDS.map((k) => (
            <div key={k} className="flex items-center gap-2.5 px-4 py-3">
              <KindAvatar kind={k} size={22} />
              <div className="min-w-0">
                <div className="truncate text-[12px] text-ink-3">{KIND_META[k].cli}</div>
                <div className="text-[15px] font-semibold text-ink tabular-nums">{items ? count(k) : '—'}</div>
              </div>
            </div>
          ))}
        </div>
        <div className="px-4 py-2 text-[12px] text-ink-3 tabular-nums">{items ? t('set.historyTotal', { n: items.length }) : t('hist.scanning')}</div>
    </>
  )
}

function ShortcutRow({ label, keys }: { label: string; keys: string[] }) {
  return (
    <SettingsRow label={label} compact>
      {keys.map((x) => (
        <SettingsKbd key={x}>{x}</SettingsKbd>
      ))}
    </SettingsRow>
  )
}

function AppShortcuts() {
  return (
    <>
      <ShortcutRow label={t('set.scNewChat')} keys={['⌘', 'N']} />
      <ShortcutRow label={t('set.scSearch')} keys={['⌘', 'K']} />
      <ShortcutRow label={t('set.scToggleSidebar')} keys={['⌘', '\\']} />
      <ShortcutRow label={t('editor.quickOpenTitle')} keys={['⌘', 'P']} />
      <ShortcutRow label={t('editor.searchShortcutHint')} keys={['⌘', '⇧', 'F']} />
      <ShortcutRow label={t('set.scSettings')} keys={['⌘', ',']} />
      <ShortcutRow label={t('set.scQuit')} keys={['⌘', 'Q']} />
    </>
  )
}

function ComposeShortcuts() {
  const { sendKey } = useSettings()
  const k = sendKeys(sendKey)
  return (
    <>
      <ShortcutRow label={t('set.scSend')} keys={k.send === '⌘↩' ? ['⌘', '↩'] : ['↩']} />
      <ShortcutRow label={t('set.scNewline')} keys={k.newline === '⇧↩' ? ['⇧', '↩'] : ['↩']} />
      <ShortcutRow label={t('set.scQuickSkills')} keys={['/']} />
      <ShortcutRow label={t('set.scMention')} keys={['@']} />
      <ShortcutRow label={t('wb.fileSearch')} keys={['#']} />
      <ShortcutRow label={t('set.scMentionNav')} keys={['↑', '↓']} />
      <ShortcutRow label={t('set.scMentionSub')} keys={['→', '←']} />
      <ShortcutRow label={t('set.scMentionPick')} keys={['↩', 'Tab']} />
      <ShortcutRow label={t('set.scEsc')} keys={['Esc']} />
    </>
  )
}

/** Search hit for the About page: version, and a way there. */
function AboutRow({ title, onOpen }: { title: ReactNode; onOpen?: () => void }) {
  const { info } = useAppData()
  return (
    <SettingsRow label={title} hint={info ? `AgentSwitch · ${t('about.version', { v: info.version })}` : undefined}>
      <button className={btn} onClick={onOpen}>
        {t('set.aboutOpen')}
      </button>
    </SettingsRow>
  )
}

const primaryUpdateBtn =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-(--as-primary-btn-bg) px-3 text-[12.5px] font-medium text-(--as-primary-btn-fg) transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-desktop)] enabled:hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60'

function AboutProductCard() {
  const { info } = useAppData()
  const { settingsOpen, settingsSection, settingsAutoDownloadSeq } = useAppOverlays()
  const { consumeSettingsAutoDownload, toast } = useAppActions()
  const update = useAppUpdate()
  const [notesOpen, setNotesOpen] = useState(false)
  const [installing, setInstalling] = useState(false)
  const handledSeqRef = useRef(0)

  useEffect(() => {
    if (!settingsOpen || settingsSection !== 'about' || settingsAutoDownloadSeq <= 0) return
    if (handledSeqRef.current === settingsAutoDownloadSeq) return
    handledSeqRef.current = settingsAutoDownloadSeq
    consumeSettingsAutoDownload(settingsAutoDownloadSeq)
    if (shouldAutoTriggerDownload(update, true)) {
      void downloadAppUpdate()
    }
  }, [settingsOpen, settingsSection, settingsAutoDownloadSeq, consumeSettingsAutoDownload, update])

  const currentVer = info?.version ? info.version.replace(/^v/i, '') : update.currentVersion
  const release = update.release
  const releaseUrl = release?.htmlUrl || GITHUB_RELEASES_PAGE_URL
  const canCheck = update.status === 'idle' || update.status === 'up-to-date'

  const handleInstall = async () => {
    if (installing) return
    setInstalling(true)
    try {
      const res = await installAppUpdate()
      if (!res.ok) {
        setInstalling(false)
        if (res.restriction === 'dev-mode') {
          toast({ kind: 'info', title: t('update.devModeHint') })
        } else if (res.restriction === 'read-only-volume' || res.restriction === 'app-translocation') {
          toast({ kind: 'warn', title: t('update.moveToAppsTitle'), desc: t('update.moveToAppsDesc') })
        } else if (res.error) {
          toast({ kind: 'error', title: t('update.installFailed'), desc: res.error })
        }
      }
    } catch (e) {
      setInstalling(false)
      toast({ kind: 'error', title: t('update.installFailed'), desc: e instanceof Error ? e.message : String(e) })
    }
  }

  const restrictionNotice =
    update.installRestriction === 'dev-mode'
      ? t('update.devModeHint')
      : update.installRestriction === 'read-only-volume' || update.installRestriction === 'app-translocation'
        ? t('update.moveToAppsDesc')
        : null

  const errorDetail =
    update.errorCode === 'checksum'
      ? t('update.errChecksum')
      : update.errorCode === 'no-asset'
        ? t('update.errNoAsset')
        : update.errorCode === 'extract'
          ? t('update.errExtract')
          : t('update.errNetwork')

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start gap-4 px-4 py-4 @min-[440px]/settings:px-5">
        <BrandMark size={52} />
        <div className="min-w-0 flex-[1_1_12rem]">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[21px] leading-7 font-semibold tracking-tight text-ink">AgentSwitch</h2>
            {currentVer && <span className="rounded-full bg-fill px-2 py-0.5 font-mono text-[11.5px] text-ink-2 tabular-nums">v{currentVer}</span>}
          </div>
          <p className="mt-0.5 text-[13px] leading-relaxed text-ink-2">{t('about.tagline')}</p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
            {([
              ['about.website', WEBSITE], ['about.source', GITHUB_REPO], ['about.license', LICENSE_URL]
            ] as const).map(([label, url]) => (
              <button key={label} type="button" className="inline-flex items-center gap-1 text-[12px] font-medium text-accent hover:text-accent-hover" onClick={() => void window.agentswitch.sys.openExternal(url)}>
                {t(label)} <IconExternal size={12} />
              </button>
            ))}
          </div>
        </div>
        {canCheck && (
          <button type="button" className={btn + ' ml-auto'} onClick={() => void checkForAppUpdate(true)}>
            <IconRefresh size={13} /> {t('update.checkBtn')}
          </button>
        )}
      </div>

      <div className="px-4 py-3.5 @min-[440px]/settings:px-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
          <h3 className="text-[12px] font-medium text-ink-3">{t('update.title')}</h3>
          {update.checkedAt && canCheck && (
            <span className="text-[11.5px] text-ink-3 tabular-nums">{t('update.lastChecked', { ago: fmtAgo(update.checkedAt) })}</span>
          )}
        </div>
        {canCheck && (
          <div>
            <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              {update.status === 'up-to-date' && <IconCheck size={14} className="shrink-0 text-ok" />}
              <span>{t('update.upToDate')}</span>
            </div>
            <p className="mt-0.5 text-[12px] text-ink-3">{t('update.upToDateHint')}</p>
          </div>
        )}

        {update.status === 'checking' && (
          <div className="flex items-center gap-2.5 py-0.5 text-[13px] text-ink-2">
            <Spinner size={14} className="shrink-0 text-accent" />
            <span>{t('update.checking')}</span>
          </div>
        )}

        {update.status === 'available' && release && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                  <span>{t('update.availableTitle')}</span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-accent/25 bg-info-soft px-2 py-0.5 font-mono text-[11.5px] font-medium text-info tabular-nums">
                    v{currentVer} → v{release.version}
                  </span>
                </div>
                <div className="mt-0.5 text-[12px] text-ink-3 tabular-nums">
                  {release.asset.name}{release.asset.size > 0 ? ` · ${formatBytes(release.asset.size)}` : ''}
                </div>
              </div>
              <button type="button" className={primaryUpdateBtn} onClick={() => void downloadAppUpdate()}>
                <IconDownload size={13} /> {t('update.downloadBtn')}
              </button>
            </div>
            {release.releaseNotes && (
              <div className="border-t border-hairline">
                <button
                  type="button"
                  onClick={() => setNotesOpen((v) => !v)}
                  aria-expanded={notesOpen}
                  className="flex h-8 w-full items-center justify-between text-[12px] font-medium text-ink-2 transition-colors hover:text-ink"
                >
                  <span>{t('update.releaseNotes')}</span>
                  <IconChevronDown size={13} className={`transition-transform duration-150 ${notesOpen ? '' : '-rotate-90'}`} />
                </button>
                {notesOpen && (
                  <div className="max-h-40 overflow-y-auto overscroll-contain pb-2 text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-2 select-text">
                    {release.releaseNotes}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {update.status === 'downloading' && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
                <div className="text-[13px] font-medium text-ink">
                  {t('update.downloading', { v: release?.version ?? '' })}
                </div>
                <div className="mt-0.5 text-[12px] text-ink-3 tabular-nums">
                  {update.progress
                    ? `${update.progress.percent}% · ${formatBytes(update.progress.transferredBytes)}${update.progress.totalBytes > 0 ? ` / ${formatBytes(update.progress.totalBytes)}` : ''}${update.progress.bytesPerSecond > 0 ? ` · ${formatTransferSpeed(update.progress.bytesPerSecond)}` : ''}`
                    : '0%'}
                </div>
              </div>
              <button type="button" className={btn} onClick={() => void cancelAppUpdate()}>
                {t('common.cancel')}
              </button>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-fill">
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-150 ease-out"
                style={{ width: `${Math.min(100, Math.max(2, update.progress?.percent ?? 0))}%` }}
              />
            </div>
          </div>
        )}

        {update.status === 'extracting' && (
          <div className="flex items-center gap-2.5 py-0.5 text-[13px] text-ink-2">
            <Spinner size={14} className="shrink-0 text-accent" />
            <span>{t('update.extracting')}</span>
          </div>
        )}

        {update.status === 'ready' && release && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-[1_1_12rem] [overflow-wrap:anywhere]">
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                  <IconCheck size={14} className="shrink-0 text-ok" />
                  <span>{t('update.readyTitle', { v: release.version })}</span>
                </div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-ink-2">
                  {restrictionNotice ?? t('update.readyDesc', { v: release.version })}
                </div>
              </div>
              {update.installRestriction === 'read-only-volume' || update.installRestriction === 'app-translocation' ? (
                <button type="button" className={btn} onClick={() => void revealUpdateInstaller()}>
                  <IconFolder size={13} /> {t('update.revealInstaller')}
                </button>
              ) : (
                <button
                  type="button"
                  className={primaryUpdateBtn}
                  disabled={installing || update.installRestriction === 'dev-mode'}
                  onClick={() => void handleInstall()}
                >
                  {installing ? <Spinner size={12} /> : <IconArrowUp size={13} strokeWidth={2.2} />} {t('update.restartBtn')}
                </button>
              )}
            </div>
          </div>
        )}

        {update.status === 'error' && (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <IconAlert size={15} className="mt-0.5 shrink-0 text-danger" />
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-ink">{t('update.errorTitle')}</div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-ink-3">{errorDetail}</div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className={btn}
                onClick={() => void (release ? downloadAppUpdate() : checkForAppUpdate(true))}
              >
                <IconRefresh size={13} /> {t('update.retryBtn')}
              </button>
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-accent transition-colors hover:bg-fill"
                onClick={() => void window.agentswitch.sys.openExternal(releaseUrl)}
              >
                {t('update.manualGithub')} <IconExternal size={12} />
              </button>
            </div>
          </div>
        )}
      </div>
    </SettingsCard>
  )
}

function cliVersionText(version: string | null | undefined): string {
  return version === undefined ? t('about.checking') : version ? `v${version.replace(/^v/i, '')}` : t('about.notInstalled')
}

function nodeRuntimeText(runtime: NodeRuntimeInfo): string {
  if (runtime.source === 'system') return t('about.nodeSystem', { path: runtime.path ?? '' })
  if (runtime.source === 'bundled') {
    return runtime.version ? t('about.nodeBundledVer', { v: runtime.version }) : t('about.nodeBundled')
  }
  return t('about.notInstalled')
}

const diagnosticValue = 'font-mono text-[12.5px] text-ink-2 tabular-nums select-text [overflow-wrap:anywhere]'

function Diagnostics() {
  const { info, profiles, cliVersions } = useAppData()
  return (
    <>
      <SettingsRow label={t('about.cliNode')} hint={info?.nodeRuntime.path && info.nodeRuntime.source === 'bundled' ? (
        <code className={diagnosticValue}>{info.nodeRuntime.path}</code>
      ) : undefined}>
        <code className={diagnosticValue + ' text-right'}>{info ? nodeRuntimeText(info.nodeRuntime) : '—'}</code>
      </SettingsRow>
      {KINDS.map((kind) => {
        const paths = [...new Set(profiles.filter((profile) => profile.kind === kind).map((profile) => profile.binaryPath).filter(Boolean))]
        return (
          <SettingsRow key={kind} label={<span className="flex items-center gap-2"><KindAvatar kind={kind} size={18} />{KIND_META[kind].cli}</span>}
            hint={paths.length > 0 ? <code className={diagnosticValue + ' whitespace-pre-line'}>{paths.join('\n')}</code> : undefined}>
            <code className={diagnosticValue + ' text-right'}>{cliVersionText(cliVersions[kind])}</code>
          </SettingsRow>
        )
      })}
    </>
  )
}

function About() {
  const { info, cliVersions } = useAppData()
  const { toast } = useAppActions()
  const [copied, setCopied] = useState(false)
  const environment = info
    ? [
        ['macOS', `${info.osVersion} (${info.arch})`],
        ['Electron', info.electron],
        ['Chromium', info.chrome],
        ['Node.js', info.node],
        [t('about.cliNode'), nodeRuntimeText(info.nodeRuntime)]
      ]
    : []
  const copy = async () => {
    if (!info) return
    const rows = [
      ['AgentSwitch', info.version],
      ...environment,
      ...KINDS.map((kind) => [KIND_META[kind].cli, cliVersionText(cliVersions[kind])])
    ]
    await window.agentswitch.sys.copy(rows.map(([name, value]) => `${name}: ${value}`).join('\n'))
    setCopied(true)
    toast({ kind: 'success', title: t('about.envCopied') })
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="space-y-4">
      <AboutProductCard />
      <div className={settingsTwoColumns}>
        <SettingsSection title={t('about.env')}>
          <SettingsCard>
            {environment.map(([name, value]) => (
              <SettingsRow key={name} label={name} compact>
                <span className={diagnosticValue + ' text-right'}>{value}</span>
              </SettingsRow>
            ))}
            <div className="flex justify-end px-3.5 py-2">
              <button type="button" className={btn} onClick={() => void copy()} disabled={!info}>
                {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />} {t('about.copyEnv')}
              </button>
            </div>
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t('about.cliVersions')}>
          <SettingsCard>
            {KINDS.map((kind) => (
              <SettingsRow key={kind} label={<span className="flex items-center gap-2"><KindAvatar kind={kind} size={16} />{KIND_META[kind].cli}</span>} compact>
                <span className={diagnosticValue + ' text-right'}>{cliVersionText(cliVersions[kind])}</span>
              </SettingsRow>
            ))}
          </SettingsCard>
        </SettingsSection>
      </div>
      <p className="px-1 text-[12px] text-ink-3 tabular-nums">© 2026 yitian_builds</p>
    </div>
  )
}
