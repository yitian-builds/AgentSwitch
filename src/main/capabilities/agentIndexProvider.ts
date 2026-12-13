import { net } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import type {
  AgentIndexCatalogItem,
  AgentIndexCatalogPayload,
  AgentIndexInstallSpec,
  AgentIndexInstallSpecPreview,
  AgentIndexInstallSpecsPayload,
  AgentIndexL1InstallResult,
  AgentIndexManifest,
  AgentIndexRuntime,
  AgentIndexSettings,
  AgentIndexSnapshot
} from '@shared/agentIndex'
import { normalizeCapabilityName, type CapabilityItem, type McpConfig } from '@shared/capabilities'
import { readSettings, writeSettings } from '../appSettings'
import { findOnPath } from '../shellEnv'
import { assertInsideLibrary, capabilityRoot, managedDir, updateRegistry, writeLibraryFile } from './registry'
import { getCatalog, invalidateCapabilities, saveMcp } from './service'
import { BUNDLED_AGENTINDEX_CATALOG, BUNDLED_AGENTINDEX_INSTALL_SPECS } from './bundledAgentIndexSnapshot'

export const AGENTINDEX_BASE_URL = 'https://agentindex.app/registry/v1'
const RAW_CONTENT_HOST = 'raw.githubusercontent.com'
const FETCH_TIMEOUT_MS = 10_000
const COMMIT_SHA_RE = /^[a-f0-9]{40}$/
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const MAX_SKILL_FILE_BYTES = 256 * 1024

interface EtagCache {
  manifest?: string
  catalog?: string
  installSpecs?: string
  lastSyncedAt?: number
}

export interface AgentIndexFetcher {
  fetchText(url: string, headers?: Record<string, string>): Promise<{ status: number; text: string; etag: string | null }>
}

const defaultFetcher: AgentIndexFetcher = {
  async fetchText(url: string, headers: Record<string, string> = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const res = await net.fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain',
          ...headers
        },
        signal: controller.signal
      })
      const etag = res.headers.get('etag')
      if (res.status === 304) return { status: 304, text: '', etag }
      const text = await res.text()
      return { status: res.status, text, etag }
    } finally {
      clearTimeout(timer)
    }
  }
}

export function isSafeRelativeRepoPath(rel: string): boolean {
  if (typeof rel !== 'string') return false
  const trimmed = rel.trim()
  if (!trimmed || trimmed.length > 300) return false
  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) return false
  const normalized = posix.normalize(trimmed)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return false
  }
  return trimmed.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

export function isValidCommitSha(sha: string): boolean {
  return typeof sha === 'string' && COMMIT_SHA_RE.test(sha)
}

function cacheDir(): string {
  return assertInsideLibrary(join(capabilityRoot(), 'cache', 'agentindex'))
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  const safe = assertInsideLibrary(filePath)
  mkdirSync(cacheDir(), { recursive: true, mode: 0o700 })
  writeFileSync(safe, JSON.stringify(data, null, 2), { mode: 0o600 })
}

function readEtags(): EtagCache {
  return readJsonFile<EtagCache>(join(cacheDir(), 'etags.json')) ?? {}
}

function writeEtags(etags: EtagCache): void {
  writeJsonFile(join(cacheDir(), 'etags.json'), etags)
}

export function isAgentIndexSyncEnabled(): boolean {
  return readSettings().agentIndexSyncEnabled !== false
}

export function setAgentIndexSyncEnabled(enabled: boolean): AgentIndexSettings {
  writeSettings({ agentIndexSyncEnabled: enabled })
  return getAgentIndexSettings()
}

export function getAgentIndexCacheBytes(): number {
  const dir = cacheDir()
  if (!existsSync(dir)) return 0
  let total = 0
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      try {
        const st = statSync(p)
        if (st.isFile()) total += st.size
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return total
}

export function getAgentIndexSettings(): AgentIndexSettings {
  const etags = readEtags()
  return {
    syncEnabled: isAgentIndexSyncEnabled(),
    cacheBytes: getAgentIndexCacheBytes(),
    lastSyncedAt: typeof etags.lastSyncedAt === 'number' ? etags.lastSyncedAt : null
  }
}

export function clearAgentIndexCache(): AgentIndexSettings {
  const dir = cacheDir()
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true })
  }
  return getAgentIndexSettings()
}

function sanitizeCatalogPayload(raw: unknown): AgentIndexCatalogPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o.items)) return null
  const items: AgentIndexCatalogItem[] = []
  for (const entry of o.items) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    if (typeof e.slug !== 'string' || !e.slug || typeof e.name !== 'string' || !e.name) continue
    const kind = e.kind === 'mcp' || e.kind === 'skill' || e.kind === 'rule' || e.kind === 'tool' ? e.kind : 'tool'
    const actionTier =
      e.actionTier === 'l1-install' || e.actionTier === 'l2-ai-assist' || e.actionTier === 'l3-browse'
        ? e.actionTier
        : 'l3-browse'
    items.push({
      ...(e as unknown as AgentIndexCatalogItem),
      slug: e.slug,
      name: e.name,
      kind,
      actionTier,
      tagline: typeof e.tagline === 'string' ? e.tagline : '',
      category: typeof e.category === 'string' && e.category ? e.category : 'Other',
      repoUrl: typeof e.repoUrl === 'string' ? e.repoUrl : '',
      pageUrl: typeof e.pageUrl === 'string' ? e.pageUrl : `https://agentindex.app/en/tool/${e.slug}`,
      stars: typeof e.stars === 'number' && Number.isFinite(e.stars) ? e.stars : 0
    })
  }
  const bestLists = Array.isArray(o.bestLists) ? (o.bestLists as AgentIndexCatalogPayload['bestLists']) : []
  return {
    schemaVersion: 1,
    generatedAt: typeof o.generatedAt === 'string' ? o.generatedAt : new Date().toISOString(),
    items,
    bestLists
  }
}

function sanitizeInstallSpecsPayload(raw: unknown): AgentIndexInstallSpecsPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!o.specs || typeof o.specs !== 'object' || Array.isArray(o.specs)) return null
  return {
    schemaVersion: 1,
    generatedAt: typeof o.generatedAt === 'string' ? o.generatedAt : new Date().toISOString(),
    specs: o.specs as Record<string, AgentIndexInstallSpec>
  }
}

export function detectMissingRuntimes(
  required: AgentIndexRuntime[] | undefined,
  findBinary: (bin: string) => string | null = findOnPath
): AgentIndexRuntime[] {
  if (!required?.length) return []
  const missing: AgentIndexRuntime[] = []
  for (const rt of required) {
    if (rt === 'node') {
      if (!findBinary('node') && !findBinary('npx')) missing.push('node')
    } else if (rt === 'python') {
      if (!findBinary('python3') && !findBinary('python')) missing.push('python')
    } else if (rt === 'uv') {
      if (!findBinary('uvx') && !findBinary('uv')) missing.push('uv')
    } else if (rt === 'docker') {
      if (!findBinary('docker')) missing.push('docker')
    }
  }
  return missing
}

function normalizeMcpUrl(raw?: string): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw.trim())
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '').toLowerCase()}`
  } catch {
    return raw.trim().replace(/\/+$/, '').toLowerCase() || null
  }
}

export function extractMcpPackageFingerprints(command?: string, args?: string[]): string[] {
  const tokens = [command ?? '', ...(args ?? [])].flatMap((s) => s.trim().split(/\s+/)).filter(Boolean)
  const pkgs = new Set<string>()
  const skip = new Set(['npx', 'node', 'uvx', 'uv', 'python', 'python3', 'docker', 'run', '-y', '--yes', '-p', '--package', '-i', '--rm'])
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    if (lower.startsWith('-') || skip.has(lower)) continue
    if (lower.startsWith('@') && lower.includes('/')) {
      // Scoped npm package: @scope/pkg@version -> @scope/pkg
      const atIdx = lower.indexOf('@', 1)
      pkgs.add(atIdx > 0 ? lower.slice(0, atIdx) : lower)
    } else if (/^[a-z0-9][a-z0-9._-]{2,}$/.test(lower) && (lower.includes('mcp') || lower.includes('-'))) {
      pkgs.add(lower.replace(/@[^@]+$/, '').replace(/==.+$/, ''))
    }
  }
  return [...pkgs]
}

export function matchInstalledAgentIndexMap(
  items: AgentIndexCatalogItem[],
  specs: Record<string, AgentIndexInstallSpec>,
  installed: CapabilityItem[]
): Record<string, string> {
  const byStoreId = new Map<string, string>()
  const byNormName = new Map<string, string>()
  const byUrl = new Map<string, string>()
  const byCommandSig = new Map<string, string>()
  const byPackage = new Map<string, string>()

  for (const cap of installed) {
    if (cap.storeId) byStoreId.set(cap.storeId, cap.id)
    byNormName.set(`${cap.kind}:${normalizeCapabilityName(cap.name)}`, cap.id)
    const normUrl = normalizeMcpUrl(cap.mcp?.url)
    if (normUrl) byUrl.set(normUrl, cap.id)
    if (cap.mcp?.command) {
      const full = cap.mcp.command.trim().toLowerCase()
      byCommandSig.set(full, cap.id)
      for (const pkg of extractMcpPackageFingerprints(cap.mcp.command)) {
        if (!byPackage.has(pkg)) byPackage.set(pkg, cap.id)
      }
    }
  }

  const result: Record<string, string> = {}
  for (const item of items) {
    const direct = byStoreId.get(`agentindex:${item.slug}`) ?? byStoreId.get(item.slug)
    if (direct) {
      result[item.slug] = direct
      continue
    }
    const capKind = item.kind === 'mcp' ? 'mcp' : item.kind === 'rule' ? 'rule' : 'skill'
    const bySlugName = byNormName.get(`${capKind}:${normalizeCapabilityName(item.slug)}`)
    if (bySlugName) {
      result[item.slug] = bySlugName
      continue
    }
    const byTitleName = byNormName.get(`${capKind}:${normalizeCapabilityName(item.name)}`)
    if (byTitleName) {
      result[item.slug] = byTitleName
      continue
    }
    const spec = specs[item.slug]
    const specUrl = normalizeMcpUrl(spec?.mcp?.url)
    if (specUrl) {
      const hit = byUrl.get(specUrl)
      if (hit) {
        result[item.slug] = hit
        continue
      }
    }
    if (spec?.mcp?.command) {
      const fullCmd = [spec.mcp.command, ...(spec.mcp.args ?? [])].join(' ').trim().toLowerCase()
      const hit = byCommandSig.get(fullCmd)
      if (hit) {
        result[item.slug] = hit
        continue
      }
      for (const pkg of extractMcpPackageFingerprints(spec.mcp.command, spec.mcp.args)) {
        const pkgHit = byPackage.get(pkg)
        if (pkgHit) {
          result[item.slug] = pkgHit
          break
        }
      }
    }
  }
  return result
}

export class AgentIndexStoreProvider {
  private readonly fetcher: AgentIndexFetcher
  private readonly findBinary: (bin: string) => string | null

  constructor(options?: { fetcher?: AgentIndexFetcher; findBinary?: (bin: string) => string | null }) {
    this.fetcher = options?.fetcher ?? defaultFetcher
    this.findBinary = options?.findBinary ?? findOnPath
  }

  private readCachedCatalog(): AgentIndexCatalogPayload | null {
    return sanitizeCatalogPayload(readJsonFile(join(cacheDir(), 'catalog.json')))
  }

  private readCachedSpecs(): AgentIndexInstallSpecsPayload | null {
    return sanitizeInstallSpecsPayload(readJsonFile(join(cacheDir(), 'install-specs.json')))
  }

  private activeSpecs(): Record<string, AgentIndexInstallSpec> {
    const cached = this.readCachedSpecs()
    return {
      ...BUNDLED_AGENTINDEX_INSTALL_SPECS.specs,
      ...(cached?.specs ?? {})
    }
  }

  async getSnapshot(options?: { cwd?: string | null; refresh?: boolean }): Promise<AgentIndexSnapshot> {
    const syncEnabled = isAgentIndexSyncEnabled()
    let catalog = this.readCachedCatalog()
    let source: AgentIndexSnapshot['source'] = catalog ? 'cache' : 'bundled'
    let syncError: string | null = null
    const etags = readEtags()

    if (syncEnabled && (options?.refresh === true || !catalog || !etags.lastSyncedAt || Date.now() - etags.lastSyncedAt > 15 * 60_000)) {
      try {
        const refreshed = await this.syncRemote(etags)
        if (refreshed.catalog) {
          catalog = refreshed.catalog
          source = 'live'
        } else if (refreshed.notModified && catalog) {
          source = 'live'
        }
      } catch (err) {
        syncError = err instanceof Error ? err.message : String(err)
      }
    }

    const effectiveCatalog = catalog ?? BUNDLED_AGENTINDEX_CATALOG
    if (!catalog) source = 'bundled'

    const installedCatalog = getCatalog(options?.cwd ?? null, 'en', false)
    const installedBySlug = matchInstalledAgentIndexMap(
      effectiveCatalog.items,
      this.activeSpecs(),
      installedCatalog.items
    )

    const latestEtags = readEtags()
    return {
      source,
      syncEnabled,
      generatedAt: effectiveCatalog.generatedAt,
      lastSyncedAt: typeof latestEtags.lastSyncedAt === 'number' ? latestEtags.lastSyncedAt : null,
      syncError,
      items: effectiveCatalog.items,
      bestLists: effectiveCatalog.bestLists,
      installedBySlug
    }
  }

  private async syncRemote(etags: EtagCache): Promise<{ catalog: AgentIndexCatalogPayload | null; notModified: boolean }> {
    const manifestHeaders: Record<string, string> = etags.manifest ? { 'If-None-Match': etags.manifest } : {}
    const manifestRes = await this.fetcher.fetchText(`${AGENTINDEX_BASE_URL}/manifest.json`, manifestHeaders)
    let manifest: AgentIndexManifest | null = null
    if (manifestRes.status === 200) {
      manifest = JSON.parse(manifestRes.text) as AgentIndexManifest
      writeJsonFile(join(cacheDir(), 'manifest.json'), manifest)
      if (manifestRes.etag) etags.manifest = manifestRes.etag
    } else if (manifestRes.status !== 304) {
      throw new Error(`HTTP ${manifestRes.status}`)
    }

    const resolveManifestUrl = (explicit?: string, relPath?: string, fallbackName = 'catalog.json'): string => {
      if (explicit) return explicit
      if (relPath) {
        if (/^https?:\/\//i.test(relPath)) return relPath
        return `${AGENTINDEX_BASE_URL}/${relPath.replace(/^\/+/, '')}`
      }
      return `${AGENTINDEX_BASE_URL}/${fallbackName}`
    }

    const catalogUrl = resolveManifestUrl(manifest?.catalogUrl, manifest?.files?.catalog?.path, 'catalog.json')
    const catalogHeaders: Record<string, string> = etags.catalog ? { 'If-None-Match': etags.catalog } : {}
    const catalogRes = await this.fetcher.fetchText(catalogUrl, catalogHeaders)
    let nextCatalog: AgentIndexCatalogPayload | null = null
    if (catalogRes.status === 200) {
      const parsed = sanitizeCatalogPayload(JSON.parse(catalogRes.text))
      if (!parsed) throw new Error('Invalid AgentIndex catalog payload')
      if (parsed.bestLists.length === 0 && Array.isArray(manifest?.bestLists) && manifest.bestLists.length > 0) {
        parsed.bestLists = manifest.bestLists
      }
      writeJsonFile(join(cacheDir(), 'catalog.json'), parsed)
      nextCatalog = parsed
      if (catalogRes.etag) etags.catalog = catalogRes.etag
    } else if (catalogRes.status !== 304) {
      throw new Error(`HTTP ${catalogRes.status}`)
    }

    const specsUrl = resolveManifestUrl(manifest?.installSpecsUrl, manifest?.files?.installSpecs?.path, 'install-specs.json')
    const specsHeaders: Record<string, string> = etags.installSpecs ? { 'If-None-Match': etags.installSpecs } : {}
    const specsRes = await this.fetcher.fetchText(specsUrl, specsHeaders)
    if (specsRes.status === 200) {
      const parsedSpecs = sanitizeInstallSpecsPayload(JSON.parse(specsRes.text))
      if (parsedSpecs) {
        writeJsonFile(join(cacheDir(), 'install-specs.json'), parsedSpecs)
        if (specsRes.etag) etags.installSpecs = specsRes.etag
      }
    }

    etags.lastSyncedAt = Date.now()
    writeEtags(etags)
    return { catalog: nextCatalog, notModified: catalogRes.status === 304 }
  }

  getInstallSpecPreview(slug: string, cwd: string | null = null): AgentIndexInstallSpecPreview {
    const specs = this.activeSpecs()
    const spec = specs[slug] ?? null
    const missingRuntimes = spec?.mcp ? detectMissingRuntimes(spec.mcp.requiresRuntime, this.findBinary) : []
    const catalog = this.readCachedCatalog() ?? BUNDLED_AGENTINDEX_CATALOG
    const item = catalog.items.find((i) => i.slug === slug)
    const installedCatalog = getCatalog(cwd, 'en', false)
    const installedMap = item ? matchInstalledAgentIndexMap([item], specs, installedCatalog.items) : {}
    return {
      spec,
      missingRuntimes,
      installedId: installedMap[slug] ?? null
    }
  }

  async installL1(slug: string, cwd: string | null = null): Promise<AgentIndexL1InstallResult> {
    const catalog = this.readCachedCatalog() ?? BUNDLED_AGENTINDEX_CATALOG
    const item = catalog.items.find((i) => i.slug === slug)
    const spec = this.activeSpecs()[slug]
    if (!item || !spec) {
      return { ok: false, error: `Install spec not found for ${slug}` }
    }

    if (spec.kind === 'mcp' && spec.mcp) {
      const missingRuntimes = detectMissingRuntimes(spec.mcp.requiresRuntime, this.findBinary)
      if (missingRuntimes.length > 0) {
        return {
          ok: false,
          missingRuntimes,
          error: `Missing required runtime: ${missingRuntimes.join(', ')}`
        }
      }

      const config: McpConfig =
        spec.mcp.transport === 'stdio'
          ? {
              transport: 'stdio',
              command: spec.mcp.command ?? '',
              ...(spec.mcp.args?.length ? { args: [...spec.mcp.args] } : {}),
              ...(spec.mcp.requiredEnv?.length
                ? { env: Object.fromEntries(spec.mcp.requiredEnv.map((e) => [e.key, ''])) }
                : {})
            }
          : {
              transport: spec.mcp.transport,
              url: spec.mcp.url ?? ''
            }

      const capabilityId = saveMcp({
        name: normalizeCapabilityName(item.slug),
        description: item.tagline,
        config
      })

      const key = normalizeCapabilityName(item.slug)
      updateRegistry((state) => {
        if (state.mcp[key]) {
          state.mcp[key].storeId = `agentindex:${item.slug}`
        }
      })
      invalidateCapabilities()

      const needsAuth =
        spec.mcp.authType === 'oauth' ||
        spec.mcp.authType === 'api-key' ||
        Boolean(spec.mcp.requiredEnv?.some((e) => e.required !== false))

      getCatalog(cwd, 'en', true)

      return {
        ok: true,
        capabilityId,
        needsAuth
      }
    }

    if ((spec.kind === 'skill' || spec.kind === 'rule') && spec.skill) {
      const { repo, commitSha, files, hasExecutableScripts } = spec.skill
      if (!REPO_SLUG_RE.test(repo)) {
        return { ok: false, error: 'Invalid repository identifier in install spec' }
      }
      if (!isValidCommitSha(commitSha)) {
        return { ok: false, error: 'Install spec commitSha must be a 40-character lowercase hex SHA' }
      }
      if (!Array.isArray(files) || files.length === 0) {
        return { ok: false, error: 'Install spec contains no files' }
      }
      for (const rel of files) {
        if (!isSafeRelativeRepoPath(rel)) {
          return { ok: false, error: `Unsafe file path rejected: ${rel}` }
        }
      }

      const safeSlug = normalizeCapabilityName(item.slug)
      if (!safeSlug) return { ok: false, error: 'Invalid capability slug' }

      const downloaded: Array<{ rel: string; text: string }> = []
      for (const rel of files) {
        const rawUrl = `https://${RAW_CONTENT_HOST}/${repo}/${commitSha}/${rel}`
        const res = await this.fetcher.fetchText(rawUrl)
        if (res.status !== 200) {
          return { ok: false, error: `Failed to fetch ${rel} (HTTP ${res.status})` }
        }
        if (Buffer.byteLength(res.text, 'utf8') > MAX_SKILL_FILE_BYTES) {
          return { ok: false, error: `File exceeds safety size limit: ${rel}` }
        }
        downloaded.push({ rel, text: res.text })
      }

      if (spec.kind === 'rule') {
        const targetFile = join(managedDir('rules'), `${safeSlug}.md`)
        writeLibraryFile(targetFile, downloaded[0].text)
      } else {
        const targetDir = join(managedDir('skills'), safeSlug)
        for (let i = 0; i < downloaded.length; i += 1) {
          const entry = downloaded[i]
          const fileName = i === 0 && entry.rel.toLowerCase().endsWith('skill.md') ? 'SKILL.md' : posix.basename(entry.rel)
          if (!isSafeRelativeRepoPath(fileName)) {
            return { ok: false, error: `Unsafe output filename: ${fileName}` }
          }
          writeLibraryFile(join(targetDir, fileName), entry.text)
        }
      }

      const capabilityId = `${spec.kind}:${safeSlug}`
      updateRegistry((state) => {
        state.items[capabilityId] = {
          ...(state.items[capabilityId] ?? {}),
          enabled: !hasExecutableScripts
        }
      })
      invalidateCapabilities()
      getCatalog(cwd, 'en', true)

      return {
        ok: true,
        capabilityId,
        needsAuth: Boolean(hasExecutableScripts),
        needsScriptTrust: Boolean(hasExecutableScripts)
      }
    }

    return { ok: false, error: `Unsupported L1 install kind: ${spec.kind}` }
  }
}

export const agentIndexProvider = new AgentIndexStoreProvider()
