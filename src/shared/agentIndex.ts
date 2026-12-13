import type { ProfileKind } from './types'

export type AgentIndexActionTier = 'l1-install' | 'l2-ai-assist' | 'l3-browse'

export type AgentIndexRuntime = 'node' | 'python' | 'uv' | 'docker'

export interface AgentIndexEnvVar {
  key: string
  label: string
  secret: boolean
  required?: boolean
  helpUrl?: string
}

export interface AgentIndexMcpSpec {
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  url?: string
  requiresRuntime?: AgentIndexRuntime[]
  authType?: 'none' | 'oauth' | 'api-key'
  requiredEnv?: AgentIndexEnvVar[]
}

export interface AgentIndexSkillSpec {
  repo: string
  commitSha: string
  files: string[]
  hasExecutableScripts?: boolean
}

export interface AgentIndexInstallSpec {
  slug: string
  kind: 'mcp' | 'skill' | 'rule'
  mcp?: AgentIndexMcpSpec
  skill?: AgentIndexSkillSpec
}

export interface AgentIndexCatalogItem {
  slug: string
  name: string
  kind: 'mcp' | 'skill' | 'rule' | 'tool'
  actionTier: AgentIndexActionTier
  tagline: string
  taglineI18n?: Partial<Record<'zh-CN' | 'zh-TW' | 'ja', string>>
  category: string
  tags?: string[]
  repoUrl: string
  pageUrl: string
  license?: string
  stars: number
  starsDelta7d?: number
  commitWeeks12?: number
  updatedAt?: string
  installCommand?: string
  engineCompat?: ProfileKind[]
  editorsPick?: {
    date: string
    why: string
    whyI18n?: Partial<Record<'zh-CN' | 'zh-TW' | 'ja', string>>
  }
}

export interface AgentIndexBestList {
  id: string
  title: string
  titleI18n?: Partial<Record<'zh-CN' | 'zh-TW' | 'ja', string>>
  description: string
  descriptionI18n?: Partial<Record<'zh-CN' | 'zh-TW' | 'ja', string>>
  itemSlugs: string[]
}

export interface AgentIndexManifest {
  schemaVersion: 1
  generatedAt: string
  itemCount?: number
  totalCount?: number
  editorsPickSlugs?: string[]
  bestLists?: AgentIndexBestList[]
  catalogUrl?: string
  installSpecsUrl?: string
  files?: {
    catalog?: { path: string; sha256?: string }
    installSpecs?: { path: string; sha256?: string }
  }
}

export interface AgentIndexCatalogPayload {
  schemaVersion: 1
  generatedAt: string
  items: AgentIndexCatalogItem[]
  bestLists: AgentIndexBestList[]
}

export interface AgentIndexInstallSpecsPayload {
  schemaVersion: 1
  generatedAt: string
  specs: Record<string, AgentIndexInstallSpec>
}

export type AgentIndexDataSource = 'live' | 'cache' | 'bundled'

export interface AgentIndexSnapshot {
  source: AgentIndexDataSource
  syncEnabled: boolean
  generatedAt: string
  lastSyncedAt: number | null
  syncError: string | null
  items: AgentIndexCatalogItem[]
  bestLists: AgentIndexBestList[]
  /** Slug -> installed capability id in AgentSwitch's local or managed library. */
  installedBySlug: Record<string, string>
}

export interface AgentIndexInstallSpecPreview {
  spec: AgentIndexInstallSpec | null
  missingRuntimes: AgentIndexRuntime[]
  installedId: string | null
}

export interface AgentIndexL1InstallResult {
  ok: boolean
  capabilityId?: string
  needsAuth?: boolean
  needsScriptTrust?: boolean
  missingRuntimes?: AgentIndexRuntime[]
  error?: string
}

export interface AgentIndexSettings {
  syncEnabled: boolean
  cacheBytes: number
  lastSyncedAt: number | null
}

// ---- Standalone Store Window IPC contracts ----

export type StoreWindowTab = 'installed' | 'discover'
export type StoreWindowFilter = 'all' | 'enabled' | 'needs-auth' | 'pinned'

export interface StoreOpenParams {
  tab?: StoreWindowTab
  category?: string
  capabilityId?: string
  drawerTab?: 'auth' | 'config'
  discoverSlug?: string
  filter?: StoreWindowFilter
  cwd?: string | null
}

export interface StoreOpenWindowResult {
  ok: boolean
  reused?: boolean
  error?: string
}

export interface StoreNavigateEvent extends StoreOpenParams {
  at: number
}

export interface StoreSendToChatPayload {
  prompt: string
  title?: string
  focusMain?: boolean
}

export interface StoreWorkspaceChangedEvent {
  cwd: string | null
}
