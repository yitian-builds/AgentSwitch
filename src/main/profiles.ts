import { parseUpstream } from './security/upstreamDialer'
import { claudeSecurityPolicy, migrateLegacyClaudeSecurity, validateClaudeSecurityPolicy, type ExitBaseline } from '@shared/claudeSecurity'
import { claudeSecurityManager } from './security/guardSessionManager'
import { isOfficialBase, sameBaseline, type PreflightInput } from './security/preflight'
import type { RateLimitState } from '@shared/rateLimit'
import { app } from 'electron'
import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  KINDS,
  REASONIX_MODELS,
  type ApiKeyConfig,
  type EnvPreview,
  type KindConfig,
  type ProfileConfig,
  type ProfileId,
  type ProfileKind,
  type ProfileState,
  type ProfileStatus,
  type ReasonixConnect,
  type PtyMode
} from '@shared/types'
import { canUseOAuthLogin, getProviderCapabilities, resolvePermissionMode } from '@shared/providerCapabilities'
import { findOnPath, getBaseEnv, realHome, refreshRuntimePaths, strippedVarNames } from './shellEnv'
import { bundledNpmInstallEnv, isBundledTool, resolveBundledRuntime } from './runtime'
import { loadStore, saveStore, type StoreData } from './store'
import { i18nState, t } from './i18n'
import { keyEnvName, readReasonixConfig, reasonixHasKey, managedReasonixPath, removeReasonixKey, renderConfigToml, REASONIX_KEY_ENV, writeEnvFile } from './reasonix'
import { apiKeyEnv, maskEnv, resolveApiKeyConfig, stripCredentials, validateApiKeyConfig } from './apiKey'
import { secrets } from './secrets'
import { detectKiroBinary, KIRO_PRIVACY_ENV, parseKiroVersion, probeKiroWhoami, type KiroIdentity } from './kiro'
import { agyAcpPool, kiroAcpPool } from './acp/pool'

const SHELL = '/bin/zsh'

/** Files from the real HOME that get symlinked into an isolated HOME (gemini). */
const HOME_LINKS = ['.gitconfig', '.npmrc', '.ssh']

/**
 * Global agy rules/skills shared from the real `~/.gemini` into an isolated HOME (only when present),
 * so every account sees the same customizations. MCP servers, plugins, hooks and credentials stay per-account.
 */
const AGY_SHARED_LINKS = [
  '.gemini/GEMINI.md',
  '.gemini/AGENTS.md',
  '.gemini/config/GEMINI.md',
  '.gemini/config/AGENTS.md',
  '.gemini/config/rules',
  '.gemini/config/rules.json',
  '.gemini/config/skills',
  '.gemini/config/skills.json',
  '.gemini/config/agents.json'
]

/**
 * Host vars that make agy silently switch to API-key / Vertex auth or another billing project,
 * bypassing the isolated account's OAuth login. Removed from isolated Gemini envs
 * (an account's own extraEnv may still set them explicitly).
 */
const AGY_AUTH_LEAK_VARS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT_ID',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA'
]

const isIsolatedGemini = (cfg: ProfileConfig, dir: string): boolean => cfg.kind === 'gemini' && safeRealpath(dir) !== safeRealpath(realHome)

/** Symlinks `rel` (relative to both HOMEs) from the real HOME when it exists there and is absent here. */
function linkFromRealHome(dir: string, rel: string): void {
  const src = join(realHome, rel)
  const dst = join(dir, rel)
  if (!existsSync(src)) return // missing (or dangling link) in real HOME -> skip silently
  try {
    lstatSync(dst)
    return // already present (file, dir or link) -> leave untouched
  } catch {
    /* not present */
  }
  try {
    mkdirSync(dirname(dst), { recursive: true })
    symlinkSync(src, dst)
  } catch (e) {
    console.warn(`[profiles] symlink ${dst} -> ${src} failed`, e)
  }
}

export const KIND_LABEL: Record<ProfileKind, string> = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex', reasonix: 'Reasonix', kiro: 'Kiro' }

export const KIND_DEFAULTS: Record<ProfileKind, Omit<KindConfig, 'kind'>> = {
  // claude --model accepts aliases for the latest model of a family (verified via `claude --help`)
  claude: {
    binary: 'claude',
    installCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    updateCommand: 'claude update',
    models: ['opus', 'sonnet', 'fable', 'haiku']
  },
  // Gemini = Google Antigravity CLI (`agy`). Static fallback measured with `agy models` (2026-11-21);
  // the live list is fetched per account (src/main/models.ts).
  gemini: {
    binary: 'agy',
    installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    updateCommand: 'agy update',
    // agy bakes reasoning effort into the id; the UI folds these into one row per base model
    models: ['gemini-4-neon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash'].flatMap((b) => ['low', 'medium', 'high'].map((e) => `${b}-${e}`))
  },
  // codex -m/--model. Static fallback measured from `codex debug models` (2026-11-21).
  codex: {
    binary: 'codex',
    installCommand: 'npm install -g @openai/codex',
    updateCommand: 'npm install -g @openai/codex@latest',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-luna']
  },
  kiro: {
    binary: 'kiro-cli',
    installCommand: 'curl -fsSL https://cli.kiro.dev/install | bash',
    updateCommand: 'kiro-cli update',
    models: ['auto', 'claude-sonnet-4', 'claude-opus-4', 'claude-haiku-4.5']
  },
  reasonix: {
    binary: 'reasonix',
    installCommand: 'npm i -g reasonix',
    updateCommand: '',
    models: [...REASONIX_MODELS]
  }
}

const COMMAND_DEFAULTS: Record<ProfileKind, Pick<ProfileConfig, 'loginCommand' | 'runCommand'>> = {
  // `claude auth login` prints the OAuth URL straight away; `claude /login` opens the TUI,
  // which first asks for a theme and a login method, so it stalls until someone answers.
  claude: { loginCommand: 'claude auth login', runCommand: 'claude' },
  // agy has no login subcommand: the interactive TUI prompts for sign-in (or `/login`).
  gemini: { loginCommand: 'agy', runCommand: 'agy' },
  codex: { loginCommand: 'codex login', runCommand: 'codex' },
  kiro: { loginCommand: 'kiro-cli login', runCommand: 'kiro-cli' },
  reasonix: { loginCommand: '', runCommand: 'reasonix' }
}

export function expandHome(p: string): string {
  if (p === '~') return realHome
  if (p.startsWith('~/')) return join(realHome, p.slice(2))
  return resolve(p)
}

export const managedProfileRoot = (id: ProfileId): string => join(app.getPath('userData'), 'profiles', id)
const managedDir = (id: ProfileId, kind: ProfileKind): string =>
  join(managedProfileRoot(id), ...(kind === 'gemini' ? ['home'] : []))

const profileDirEnv = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', gemini: 'HOME', reasonix: 'REASONIX_HOME', kiro: 'KIRO_HOME' } as const

export function resolveProfileDir(cfg: ProfileConfig): string {
  if (cfg.apiKey && (cfg.kind === 'kiro' || cfg.kind === 'claude')) return managedDir(cfg.id, cfg.kind)
  const dir = expandHome(cfg.extraEnv?.[profileDirEnv[cfg.kind]] || cfg.configDir)
  return cfg.kind === 'claude' && safeRealpath(dir) === safeRealpath(realHome) ? join(realHome, '.claude') : dir
}

/** Resolve existing ancestors too, so a missing path under a symlink cannot escape containment. */
export function safeRealpath(path: string): string {
  const seen = new Set<string>()
  const canonical = (candidate: string): string => {
    try {
      return realpathSync(candidate)
    } catch {
      const parent = dirname(candidate)
      if (parent === candidate || seen.has(candidate)) return candidate
      seen.add(candidate)
      let link: string
      try {
        link = readlinkSync(candidate)
      } catch {
        return join(canonical(parent), basename(candidate))
      }
      return canonical(resolve(canonical(parent), link))
    }
  }
  return canonical(path)
}

const systemKiroDir = () => expandHome(getBaseEnv().KIRO_HOME || '~/.kiro')
const globalDirs = () => ['', '.claude', '.codex', '.gemini', '.reasonix', '.kiro'].map((name) => join(realHome, name)).concat(systemKiroDir())
const within = (path: string, root: string) => path === root || path.startsWith(root + sep)

export function isGlobalDefaultDir(cfg: ProfileConfig, dir = resolveProfileDir(cfg)): boolean {
  const actual = safeRealpath(dir)
  return globalDirs().some((path) => path === dir || safeRealpath(path) === actual)
}

export function isManagedProfileDir(cfg: ProfileConfig): boolean {
  if (cfg.imported || !cfg.id || basename(cfg.id) !== cfg.id || cfg.id === '.' || cfg.id === '..') return false
  const dir = resolveProfileDir(cfg)
  const root = managedProfileRoot(cfg.id)
  if (!within(dir, root)) return false
  const expectedRoot = join(safeRealpath(app.getPath('userData')), 'profiles', cfg.id)
  const actual = safeRealpath(dir)
  for (let path = dir; within(path, root); path = dirname(path)) {
    try {
      if (lstatSync(path).isSymbolicLink()) return false
    } catch {
      // The directory may be new.
    }
  }
  const protectedDirs = globalDirs().slice(1)
  return !isGlobalDefaultDir(cfg, dir) && safeRealpath(root) === expectedRoot && within(actual, expectedRoot) &&
    !protectedDirs.some((path) => within(dir, path) || within(actual, safeRealpath(path)))
}

export function claudeCredentialService(dir: string): string {
  return isSystemClaudeDir(dir) ? 'Claude Code-credentials' :
    `Claude Code-credentials-${createHash('sha256').update(safeRealpath(dir)).digest('hex').slice(0, 8)}`
}

const newId = (kind: ProfileKind): ProfileId => `${kind}-${randomBytes(3).toString('hex')}`

// ---- store ---------------------------------------------------------------------

let store: StoreData = { version: 2, profiles: [], kinds: {} }

const persist = (): void => saveStore(store)

/**
 * First launch: import only setups that already exist on this Mac.
 * Imported accounts point at the user's own dirs; AgentSwitch never deletes them.
 */
function detectExisting(): ProfileConfig[] {
  const out: ProfileConfig[] = []
  const now = Date.now()
  const add = (kind: ProfileKind, configDir: string, name: string) =>
    out.push({
      id: newId(kind),
      name,
      kind,
      configDir,
      imported: true,
      ...COMMAND_DEFAULTS[kind],
      extraEnv: {},
      defaultModel: '',
      autoApprove: 'cli',
      createdAt: now + out.length
    })

  const h = (p: string) => join(realHome, p)
  claudeDirs().forEach((name, i) => add('claude', `~/${name}`, defaultName('claude', i + 1)))
  if (hasAgySetup(realHome)) add('gemini', '~', defaultName('gemini', 1))
  if (existsSync(h('.codex/auth.json')) || existsSync(h('.codex/config.toml'))) add('codex', '~/.codex', defaultName('codex', 1))
  if (existsSync(systemKiroDir())) add('kiro', systemKiroDir(), defaultName('kiro', 1))
  return out
}

/**
 * Claude config dirs in the home folder: `~/.claude` plus extra ones people create for a second
 * account (`~/.claude2`, `~/.claude-work`, ...), recognised by Claude's own files inside.
 * Nothing is hard-coded beyond the `.claude` prefix.
 */
export function claudeDirs(): string[] {
  let names: string[]
  try {
    names = readdirSync(realHome)
  } catch {
    return []
  }
  const looksLikeClaude = (dir: string) =>
    ['settings.json', '.claude.json', '.credentials.json', 'projects', 'history.jsonl'].some((f) => existsSync(join(dir, f)))
  return names
    .filter((n) => /^\.claude([0-9]+|[-_][\w-]+)?$/.test(n))
    .filter((n) => {
      const p = join(realHome, n)
      try {
        return statSync(p).isDirectory() && (n === '.claude' || looksLikeClaude(p))
      } catch {
        return false
      }
    })
    .sort((a, b) => (a === '.claude' ? -1 : b === '.claude' ? 1 : a.localeCompare(b, undefined, { numeric: true })))
}

/** agy (Antigravity CLI) already used with this HOME: signed in, or has CLI state. */
const hasAgySetup = (home: string): boolean =>
  agyKeychainItem(home) !== null || existsSync(join(home, '.gemini', 'antigravity-cli'))

const MIGRATIONS = ['agy-import', 'claude-auth-login', 'kiro-import', 'claude-dynamic-default']

/** true when this run created the account store (a brand-new install). */
export let firstRun = false

export function initProfiles(): void {
  const loaded = loadStore()
  if (!loaded) {
    firstRun = true
    store = { version: 2, profiles: detectExisting(), kinds: {}, migrations: [...MIGRATIONS] }
    persist()
    return
  }
  store = loaded
  const done = new Set(store.migrations ?? [])
  if (!done.has('agy-import')) {
    // Gemini switched from `gemini` to Antigravity `agy`: fix old default commands,
    // and import the existing ~/.gemini agy setup once if no Gemini account exists yet.
    for (const p of store.profiles)
      if (p.kind === 'gemini') {
        if (p.loginCommand === 'gemini') p.loginCommand = 'agy'
        if (p.runCommand === 'gemini') p.runCommand = 'agy'
      }
    if (store.kinds.gemini?.binary === 'gemini') delete store.kinds.gemini.binary
    if (!store.profiles.some((p) => p.kind === 'gemini') && hasAgySetup(realHome)) {
      const used = new Set(store.profiles.map((p) => p.name))
      store.profiles.push({
        id: newId('gemini'),
        name: used.has(defaultName('gemini', 1)) ? suggestName('gemini') : defaultName('gemini', 1),
        kind: 'gemini',
        configDir: '~',
        imported: true,
        ...COMMAND_DEFAULTS.gemini,
        extraEnv: {},
        defaultModel: '',
        autoApprove: 'cli',
        createdAt: Date.now()
      })
    }
    done.add('agy-import')
  }
  if (!done.has('claude-auth-login')) {
    // Only rewrite the old default; a custom login command stays as the user set it.
    for (const p of store.profiles) if (p.kind === 'claude' && p.loginCommand === 'claude /login') p.loginCommand = COMMAND_DEFAULTS.claude.loginCommand
    done.add('claude-auth-login')
  }
  if (!done.has('kiro-import')) {
    const dir = systemKiroDir()
    if (!store.profiles.some((profile) => profile.kind === 'kiro') && existsSync(dir)) {
      store.profiles.push({
        id: newId('kiro'), name: suggestName('kiro'), kind: 'kiro', configDir: dir, imported: true,
        ...COMMAND_DEFAULTS.kiro, extraEnv: {}, defaultModel: '', autoApprove: 'cli', createdAt: Date.now()
      })
    }
    done.add('kiro-import')
  }
  if (!done.has('claude-dynamic-default')) {
    for (const p of store.profiles) {
      const migrated = migrateLegacyClaudeSecurity(p)
      if (migrated && migrated !== p.claudeSecurity) p.claudeSecurity = migrated
    }
    done.add('claude-dynamic-default')
  }
  store.migrations = [...done]
  persist()
}

const withDefaults = (p: ProfileConfig): ProfileConfig => {
  const extraEnv = { ...p.extraEnv }
  // Apply the same pinned-directory constraint to older Reasonix records as to settings edits.
  if (p.kind === 'reasonix') delete extraEnv.REASONIX_HOME
  if (p.kind === 'kiro') delete extraEnv.KIRO_API_KEY
  const { claudeSecurity, ...base } = p
  return {
    ...base,
    ...(p.kind === 'claude' && claudeSecurity ? { claudeSecurity } : {}),
    defaultModel: p.defaultModel ?? '',
    autoApprove: resolvePermissionMode(p.kind, p.autoApprove),
    ...(getProviderCapabilities(p.kind).supportsInteractiveTransport
      ? { agyTransport: p.agyTransport === 'acp' ? ('acp' as const) : ('print' as const) }
      : {}),
    extraEnv
  }
}

export const listConfigs = (): ProfileConfig[] => store.profiles.map(withDefaults)

export function hasProfile(id: unknown): id is ProfileId {
  return typeof id === 'string' && store.profiles.some((p) => p.id === id)
}

export function getConfig(id: ProfileId): ProfileConfig {
  const p = store.profiles.find((x) => x.id === id)
  if (!p) throw new Error(`unknown account: ${id}`)
  return withDefaults(p)
}

export function getKindConfig(kind: ProfileKind): KindConfig {
  return { kind, ...KIND_DEFAULTS[kind], ...(store.kinds[kind] ?? {}) }
}

/**
 * CLI args selecting a sub-model. All three CLIs accept `--model <id>`
 * (claude: alias or full name; codex: -m/--model; agy: --model). '' -> CLI default.
 * Phase 2: appended to run commands for each turn.
 */
export const modelArgs = (model: string | null | undefined): string[] => (model?.trim() ? ['--model', model.trim()] : [])

export function updateKindConfig(kind: ProfileKind, patch: Partial<KindConfig>): KindConfig {
  const before = getKindConfig(kind).binary
  const { kind: _k, ...rest } = patch
  if (rest.models) rest.models = [...new Set(rest.models.map((m) => m.trim()).filter(Boolean))]
  store.kinds[kind] = { ...(store.kinds[kind] ?? {}), ...rest }
  const config = getKindConfig(kind)
  if (before !== config.binary) invalidateCliVersionCache(kind)
  persist()
  return config
}

export function resetKindConfig(kind: ProfileKind): KindConfig {
  const before = getKindConfig(kind).binary
  delete store.kinds[kind]
  const config = getKindConfig(kind)
  if (before !== config.binary) invalidateCliVersionCache(kind)
  persist()
  return config
}

/** "<Kind> 账号 N" in the UI language. */
const defaultName = (kind: ProfileKind, n: number): string => t('acct.defaultName', { kind: KIND_LABEL[kind], n })

/** Next free "<Kind> 账号 N" name. */
function suggestName(kind: ProfileKind): string {
  const used = new Set(store.profiles.map((p) => p.name))
  for (let n = 1; ; n++) {
    const name = defaultName(kind, n)
    if (!used.has(name)) return name
  }
}

/** Next free name from an i18n pattern with `{n}` (e.g. "DeepSeek N"). */
function suggestNameFrom(key: 'acct.deepseekName' | 'acct.customName'): string {
  const used = new Set(store.profiles.map((p) => p.name))
  for (let n = 1; ; n++) {
    const name = t(key, { n })
    if (!used.has(name)) return name
  }
}

/** True for accounts that connect with an API key instead of the CLI's own sign-in. */
export function isApiKeyAccount(cfg: ProfileConfig): boolean {
  return !!cfg.apiKey || (!canUseOAuthLogin(cfg.kind) && !cfg.imported)
}

export function addProfile(kind: ProfileKind, name?: string, apiKey?: ApiKeyConfig): ProfileConfig {
  if (!KINDS.includes(kind)) throw new Error(`bad kind ${kind}`)
  if (!canUseOAuthLogin(kind)) throw new Error(t('reasonix.badConnection'))
  let conn: ApiKeyConfig | undefined
  if (apiKey) {
    const c: ApiKeyConfig = { provider: apiKey.provider, baseUrl: apiKey.baseUrl, models: apiKey.models ? [...apiKey.models] : undefined }
    const err = validateApiKeyConfig(kind, c)
    if (err) throw new Error(t(err as Parameters<typeof t>[0]))
    conn = resolveApiKeyConfig(kind, c)
  }
  const id = newId(kind)
  const fallbackName =
    conn?.provider === 'deepseek' ? suggestNameFrom('acct.deepseekName') : conn?.provider === 'custom' ? suggestNameFrom('acct.customName') : suggestName(kind)
  const p: ProfileConfig = {
    id,
    name: name?.trim() || fallbackName,
    kind,
    configDir: managedDir(id, kind),
    imported: false,
    ...COMMAND_DEFAULTS[kind],
    extraEnv: {},
    defaultModel: '',
    autoApprove: 'cli',
    ...(conn ? { apiKey: conn } : {}),
    createdAt: Date.now()
  }
  store.profiles.push(p)
  persist()
  return getConfig(id)
}

const REASONIX_IMPORT_DIR = '~/.reasonix'
const reasonixProfilesRoot = () => join(app.getPath('userData'), 'profiles')

export function reasonixCanImport(): boolean {
  try {
    return statSync(expandHome(REASONIX_IMPORT_DIR)).isDirectory()
  } catch {
    return false
  }
}

export function reasonixManagedProfilePath(cfg: ProfileConfig): string | null {
  if (cfg.imported) return null
  try {
    const actual = managedReasonixPath(resolveProfileDir(cfg), reasonixProfilesRoot(), cfg.id)
    let imported = expandHome(REASONIX_IMPORT_DIR)
    try {
      imported = realpathSync(imported)
    } catch {
      // The external setup may not exist.
    }
    return actual === imported || actual.startsWith(imported + sep) ? null : actual
  } catch {
    return null
  }
}

export function addReasonixProfile(name: string | undefined, connect: ReasonixConnect): ProfileConfig {
  const id = newId('reasonix')
  const imported = connect.reasonix === 'import'
  const cfg: ProfileConfig = {
    id,
    name: name?.trim() || suggestName('reasonix'),
    kind: 'reasonix',
    configDir: imported ? REASONIX_IMPORT_DIR : managedDir(id, 'reasonix'),
    imported,
    ...COMMAND_DEFAULTS.reasonix,
    extraEnv: {},
    defaultModel: '',
    autoApprove: 'cli',
    createdAt: Date.now()
  }
  if (connect.reasonix === 'import') {
    if (!reasonixCanImport()) throw new Error(t('reasonix.importUnavailable'))
    const target = realpathSync(expandHome(REASONIX_IMPORT_DIR))
    const duplicate = store.profiles.some((p) => {
      const path = expandHome(p.configDir)
      if (path === expandHome(REASONIX_IMPORT_DIR)) return true
      try {
        return realpathSync(path) === target
      } catch {
        return false
      }
    })
    if (duplicate) throw new Error(t('reasonix.importDuplicate'))
    store.profiles.push(cfg)
    try {
      persist()
    } catch (e) {
      store.profiles.pop()
      throw e
    }
    return getConfig(id)
  }

  if (!REASONIX_MODELS.includes(connect.defaultModel)) throw new Error(t('reasonix.badConnection'))
  validateReasonixKey(connect.key)
  let created = false
  try {
    const root = reasonixProfilesRoot()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (realpathSync(root) !== join(realpathSync(dirname(root)), 'profiles')) throw new Error('Invalid managed Reasonix root')
    mkdirSync(cfg.configDir, { mode: 0o700 })
    created = true
    const dir = reasonixManagedProfilePath(cfg)
    if (!dir) throw new Error('Invalid managed Reasonix directory')
    writeFileSync(join(dir, 'config.toml'), renderConfigToml({ defaultModel: connect.defaultModel, language: i18nState().locale }), { flag: 'wx', mode: 0o600 })
    writeEnvFile(dir, REASONIX_KEY_ENV, connect.key.trim(), root)
    store.profiles.push(cfg)
    persist()
    return getConfig(id)
  } catch {
    store.profiles = store.profiles.filter((p) => p.id !== id)
    if (created) rmSync(cfg.configDir, { recursive: true, force: true })
    throw new Error(t('reasonix.writeFailed'))
  }
}

function validateReasonixKey(key: string): void {
  if (!key.trim()) throw new Error(t('apikey.empty'))
  if (/[\r\n\0]/.test(key)) throw new Error(t('reasonix.invalidKey'))
}

export function setReasonixKey(cfg: ProfileConfig, key: string): void {
  if (cfg.imported) throw new Error(t('reasonix.importedKeyReadonly'))
  validateReasonixKey(key)
  const dir = reasonixManagedProfilePath(cfg)
  if (!dir) throw new Error(t('reasonix.writeFailed'))
  try {
    writeEnvFile(dir, REASONIX_KEY_ENV, key.trim(), reasonixProfilesRoot())
  } catch {
    throw new Error(t('reasonix.writeFailed'))
  }
}

export function updateProfile(id: ProfileId, patch: Partial<ProfileConfig>): ProfileConfig {
  const i = store.profiles.findIndex((p) => p.id === id)
  if (i < 0) throw new Error(`unknown account: ${id}`)
  const { id: _i, kind: _k, imported: _m, createdAt: _c, ...rest } = patch
  if (rest.name !== undefined) rest.name = rest.name.trim() || store.profiles[i].name
  if (rest.defaultModel !== undefined) rest.defaultModel = rest.defaultModel.trim()
  const cur = store.profiles[i]
  if (rest.autoApprove !== undefined) rest.autoApprove = resolvePermissionMode(cur.kind, rest.autoApprove)
  // The connection (subscription vs key, and which provider) is fixed at creation; only a
  // custom endpoint's model list may change.
  if (!getProviderCapabilities(cur.kind).supportsInteractiveTransport) delete rest.agyTransport
  else if (rest.agyTransport !== undefined && rest.agyTransport !== 'acp') rest.agyTransport = 'print'
  delete rest.apiKey
  if (cur.kind !== 'claude') delete rest.claudeSecurity
  else if (Object.hasOwn(rest, 'claudeSecurity')) {
    if (!rest.claudeSecurity) throw new Error('Missing Claude security policy')
    validateClaudeSecurityPolicy(cur, rest.claudeSecurity)
    if (rest.claudeSecurity.upstreamProxyUrl?.trim()) parseUpstream(rest.claudeSecurity.upstreamProxyUrl.trim())
    const existing = claudeSecurityPolicy(cur).baseline
    if (existing.locked && !sameBaseline(existing, rest.claudeSecurity.baseline)) {
      throw new Error('Confirm a replacement baseline through Claude Guard')
    }
  }
  if (cur.kind === 'reasonix') {
    delete rest.loginCommand
    if (rest.extraEnv) {
      rest.extraEnv = stripCredentials('reasonix', rest.extraEnv)
      delete rest.extraEnv.REASONIX_HOME
    }
  }
  if (cur.kind === 'kiro' && rest.extraEnv) rest.extraEnv = stripCredentials('kiro', rest.extraEnv)
  if (cur.apiKey || !canUseOAuthLogin(cur.kind)) delete rest.configDir // API-key accounts always live in their managed dir
  if (patch.apiKey?.models && cur.apiKey?.provider === 'custom') {
    const next: ApiKeyConfig = { ...cur.apiKey, models: [...patch.apiKey.models] }
    const err = validateApiKeyConfig(cur.kind, next)
    if (err) throw new Error(t(err as Parameters<typeof t>[0]))
    rest.apiKey = next
  }
  store.profiles[i] = { ...cur, ...rest }
  persist()
  // New settings (env, HOME, transport) need a fresh agy process, but never cut off a running turn.
  if (cur.kind === 'gemini') agyAcpPool.retireWhenIdle(id)
  if (cur.kind === 'kiro') {
    kiroIdentities.delete(id)
    kiroAcpPool.retireWhenIdle(id)
  }
  return getConfig(id)
}

/** Restores default commands / env (keeps name and directory). */
export function resetProfile(id: ProfileId): ProfileConfig {
  const p = getConfig(id)
  return updateProfile(id, { ...COMMAND_DEFAULTS[p.kind], extraEnv: {} })
}

/** Removes the account and any credential file owned by AgentSwitch. */
export function removeProfile(id: ProfileId): void {
  const cfg = store.profiles.find((p) => p.id === id)
  if (cfg?.kind === 'claude') {
    claudeSecurityManager.stopProfile(id)
    cleanClaudeHostConflicts.delete(id)
  }
  if (cfg?.kind === 'reasonix') {
    removeReasonixKey({
      dir: expandHome(cfg.configDir),
      accountId: id,
      profilesRoot: reasonixProfilesRoot(),
      importedDir: expandHome(REASONIX_IMPORT_DIR),
      imported: cfg.imported
    })
  }
  if (cfg && cfg.kind !== 'reasonix') {
    agyAcpPool.retire(id)
    if (cfg.kind === 'kiro') {
      kiroAcpPool.retire(id)
      kiroIdentities.delete(id)
    }
    deleteManagedProfileDir(withDefaults(cfg))
    clearProfileKeychainCache(resolveProfileDir(withDefaults(cfg)))
  }
  store.profiles = store.profiles.filter((p) => p.id !== id)
  persist()
  if (cfg?.kind === 'reasonix') return
  try {
    secrets().remove(id)
  } catch (e) {
    console.warn('[profiles] removing API key failed', e)
  }
}

// ---- detection -----------------------------------------------------------------

/** PATH lookup without spawning a shell. */
export function which(bin: string, pathVar: string): string | null {
  if (bin.includes('/')) {
    try {
      accessSync(bin, constants.X_OK)
      return bin
    } catch {
      return null
    }
  }
  for (const dir of pathVar.split(':')) {
    if (!dir) continue
    const p = join(dir, bin)
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {
      /* next */
    }
  }
  return null
}

export function kindBinaryPath(kind: ProfileKind): string | null {
  const binary = getKindConfig(kind).binary
  const path = getBaseEnv().PATH ?? ''
  return kind === 'kiro' && binary === 'kiro-cli' ? detectKiroBinary(path, realHome) : which(binary, path)
}

export const isSystemClaudeDir = (dir: string): boolean => safeRealpath(dir) === safeRealpath(join(realHome, '.claude'))

function readJson(p: string): any {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/**
 * agy keeps its OAuth token in the macOS keychain (service `gemini`, account `antigravity`).
 * The keychain search list is resolved from $HOME, so an isolated HOME has its own (initially
 * empty) list and never sees or overwrites the real login keychain item.
 * Returns the item's modification date (metadata only; the secret is never read), or null.
 * Cached briefly: state snapshots are rebuilt often.
 */
const keychainCache = new Map<string, { at: number; value: string | null }>()
export function clearProfileKeychainCache(dir?: string): void {
  if (dir === undefined) keychainCache.clear()
  else {
    const actual = safeRealpath(dir)
    for (const key of keychainCache.keys()) if (key === dir || safeRealpath(key) === actual) keychainCache.delete(key)
  }
}

/** Only follow paths within the profile when searching for or removing sensitive data. */
function localPath(dir: string, path: string): boolean {
  return within(safeRealpath(dirname(path)), safeRealpath(dir))
}

export function isolatedKeychainFiles(dir: string): string[] {
  return [ISOLATED_KEYCHAIN, ISOLATED_KEYCHAIN_LINK].map((name) => join(dir, 'Library', 'Keychains', name))
    .filter((path) => localPath(dir, path) && within(safeRealpath(path), safeRealpath(dir)) && existsSync(path))
}

export function clearIsolatedCredentials(cfg: ProfileConfig): void {
  if (!isManagedProfileDir(cfg)) return
  const dir = resolveProfileDir(cfg)
  const remove = (path: string) => {
    if (localPath(dir, path)) rmSync(path, { recursive: true, force: true })
  }
  if (cfg.kind === 'gemini') {
    if (process.platform === 'darwin') {
      const env = { HOME: dir, PATH: '/usr/bin:/bin', USER: process.env.USER ?? '' }
      for (const path of new Set(isolatedKeychainFiles(dir).map(safeRealpath))) {
        spawnSync('/usr/bin/security', ['delete-generic-password', '-s', 'gemini', '-a', 'antigravity', path], { env, timeout: 3000 })
      }
    }
    for (const name of [ISOLATED_KEYCHAIN, ISOLATED_KEYCHAIN_LINK, ISOLATED_KEYCHAIN_PASS]) remove(join(dir, 'Library', 'Keychains', name))
    for (const path of agyTokenFiles(dir, true)) remove(path)
    remove(join(dir, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt'))
  } else if (cfg.kind === 'claude') {
    remove(join(dir, '.credentials.json'))
    const path = join(dir, '.claude.json')
    if (within(safeRealpath(path), safeRealpath(dir))) {
      const data = readJson(path)
      if (data?.oauthAccount !== undefined) {
        delete data.oauthAccount
        const temp = join(dir, `.claude.json.${randomBytes(8).toString('hex')}`)
        try {
          writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
          renameSync(temp, path)
        } finally {
          rmSync(temp, { force: true })
        }
      }
    }
    if (process.platform === 'darwin') {
      const result = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', claudeCredentialService(dir)], {
        encoding: 'utf8', timeout: 3000
      })
      if (result.status !== 0 && result.status !== 44 && !/could not be found/i.test(result.stderr ?? '')) {
        throw new Error('Could not remove isolated Claude OAuth credentials from Keychain')
      }
    }
  } else if (cfg.kind === 'codex') {
    remove(join(dir, 'auth.json'))
  }
  clearProfileKeychainCache(dir)
}

export function deleteManagedProfileDir(cfg: ProfileConfig): boolean {
  if (cfg.kind === 'reasonix' || !isManagedProfileDir(cfg)) return false
  clearIsolatedCredentials(cfg)
  if (!isManagedProfileDir(cfg)) return false
  rmSync(managedProfileRoot(cfg.id), { recursive: true, force: true })
  clearProfileKeychainCache(resolveProfileDir(cfg))
  return true
}

function agyKeychainItem(home: string): string | null {
  const hit = keychainCache.get(home)
  if (hit && Date.now() - hit.at < 1000) return hit.value
  const paths = safeRealpath(home) === safeRealpath(realHome) ? [] : isolatedKeychainFiles(home)
  if (!paths.length && safeRealpath(home) !== safeRealpath(realHome)) return null
  const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', ...paths], {
    env: { HOME: home, PATH: '/usr/bin:/bin', USER: process.env.USER ?? '' },
    encoding: 'utf8',
    timeout: 3000
  })
  const value = r.status === 0 ? (r.stdout.match(/"mdat"<timedate>=([^\n]*)/)?.[1]?.trim() ?? 'present') : null
  keychainCache.set(home, { at: Date.now(), value })
  return value
}

/**
 * When the keychain is unavailable (e.g. isolated HOME) agy falls back to file storage.
 * The exact file isn't documented, so look for token-like files under ~/.gemini (depth 2).
 */
export function agyTokenFiles(home: string, forCleanup = false): string[] {
  const root = join(home, '.gemini')
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (!within(safeRealpath(dir), safeRealpath(home))) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const n of names) {
      const p = join(dir, n)
      if (/token|credential|keyring|secret|oauth/i.test(n)) {
        if (forCleanup || within(safeRealpath(p), safeRealpath(home))) out.push(p)
      } else if (depth > 0 && n !== 'conversations' && n !== 'log' && n !== 'skills' && n !== 'plugins') {
        try {
          if (statSync(p).isDirectory()) walk(p, depth - 1)
        } catch {
          /* ignore */
        }
      }
    }
  }
  walk(root, 2)
  return out.sort()
}

const kiroIdentities = new Map<ProfileId, { bin: string; at: number; identity: KiroIdentity | null; pending?: Promise<KiroIdentity | null> }>()

export function refreshKiroIdentity(cfg: ProfileConfig, force = false): Promise<KiroIdentity | null> {
  if (cfg.kind !== 'kiro' || cfg.apiKey) return Promise.resolve(null)
  const bin = kindBinaryPath('kiro')
  if (!bin) return Promise.resolve(null)
  const cached = kiroIdentities.get(cfg.id)
  if (!force && cached?.bin === bin) {
    if (cached.pending) return cached.pending
    if (Date.now() - cached.at < 15_000) return Promise.resolve(cached.identity)
  }
  const entry: NonNullable<ReturnType<typeof kiroIdentities.get>> = { bin, at: 0, identity: cached?.identity ?? null }
  const pending = Promise.resolve().then(() => probeKiroWhoami(bin, buildSpawnSpec(cfg.id, 'run', undefined, false).env))
    .catch(() => null).then((identity) => {
      if (kiroIdentities.get(cfg.id) !== entry) return null
      entry.at = Date.now()
      entry.identity = identity
      delete entry.pending
      return identity
    })
  entry.pending = pending
  kiroIdentities.set(cfg.id, entry)
  return pending
}

export function cachedKiroIdentity(id: ProfileId): KiroIdentity | null {
  return kiroIdentities.get(id)?.identity ?? null
}

/** Best-effort "has this account completed OAuth" check, by kind. */
function detectLoggedIn(cfg: ProfileConfig, dir = resolveProfileDir(cfg)): boolean {
  if (cfg.apiKey && canUseOAuthLogin(cfg.kind)) return secrets().has(cfg.id)
  switch (cfg.kind) {
    case 'claude': {
      // Default dir keeps its global config at ~/.claude.json; custom CLAUDE_CONFIG_DIR at <dir>/.claude.json.
      const globalJson = isSystemClaudeDir(dir) ? join(realHome, '.claude.json') : join(dir, '.claude.json')
      const j = readJson(globalJson)
      if (j && (j.oauthAccount || j.primaryApiKey)) return true
      return existsSync(join(dir, '.credentials.json'))
    }
    case 'gemini':
      // dir is the HOME agy runs with (real HOME for the imported account)
      return agyKeychainItem(dir) !== null || agyTokenFiles(dir).length > 0
    case 'codex':
      return existsSync(join(dir, 'auth.json'))
    case 'kiro': return cachedKiroIdentity(cfg.id)?.loggedIn === true
    case 'reasonix': {
      if (!cfg.imported && !reasonixManagedProfilePath(cfg)) return false
      const name = keyEnvName(readReasonixConfig(dir))
      return !!name && reasonixHasKey(dir, name, cfg.imported)
    }
  }
}

export function isLoggedIn(id: ProfileId): boolean {
  const cfg = getConfig(id)
  return detectLoggedIn(cfg)
}

/**
 * Fingerprint of the credential files a login writes. A login session is considered
 * successful when this changes AND the account reads as logged in, so re-logging an
 * already-logged-in account (account switch) is detected too.
 */
export function loginSignature(id: ProfileId): string {
  const cfg = getConfig(id)
  const dir = resolveProfileDir(cfg)
  const stamp = (p: string): string => {
    try {
      const st = statSync(p)
      return `${p}:${st.mtimeMs}:${st.size}`
    } catch {
      return `${p}:-`
    }
  }
  switch (cfg.kind) {
    case 'claude': {
      const globalJson = isSystemClaudeDir(dir) ? join(realHome, '.claude.json') : join(dir, '.claude.json')
      // .claude.json is rewritten constantly (usage counters); only the account block matters.
      const acct = readJson(globalJson)?.oauthAccount ?? null
      return JSON.stringify(acct) + '|' + stamp(join(dir, '.credentials.json'))
    }
    case 'gemini':
      keychainCache.delete(dir)
      return [
        `kc:${agyKeychainItem(dir) ?? '-'}`,
        ...agyTokenFiles(dir).map(stamp)
      ].join('|')
    case 'codex':
      return stamp(join(dir, 'auth.json'))
    case 'kiro':
      return JSON.stringify(cachedKiroIdentity(id))
    case 'reasonix':
      return [stamp(join(dir, 'config.toml')), stamp(join(dir, '.env'))].join('|')
  }
}

const VERSION_TTL = 5 * 60_000
const versionCache = new Map<ProfileKind, { binaryPath: string; version: string | null; at: number }>()
const versionInflight = new Map<ProfileKind, { binaryPath: string; request: Promise<string | null> }>()

export function invalidateCliVersionCache(kind?: ProfileKind): void {
  if (kind === undefined) {
    versionCache.clear()
    versionInflight.clear()
  } else {
    versionCache.delete(kind)
    versionInflight.delete(kind)
  }
}

export function invalidateCliPathCache(): void {
  refreshRuntimePaths()
}

/** `<bin> --version` with the base env; null if missing/failed. */
export function cliVersion(kind: ProfileKind, force = false): Promise<string | null> {
  const bin = kindBinaryPath(kind)
  if (!bin) {
    invalidateCliVersionCache(kind)
    return Promise.resolve(null)
  }
  const running = versionInflight.get(kind)
  if (!force && running?.binaryPath === bin) return running.request
  const cached = versionCache.get(kind)
  if (!force && cached?.binaryPath === bin && Date.now() - cached.at < VERSION_TTL) return Promise.resolve(cached.version)
  versionCache.delete(kind)
  const base = getBaseEnv()
  delete base.KIRO_API_KEY
  const env = kind === 'gemini' ? { ...base, AGY_CLI_DISABLE_AUTO_UPDATE: '1' } :
    kind === 'kiro' ? { ...base, ...KIRO_PRIVACY_ENV } :
      kind === 'claude' ? { HOME: realHome, PATH: base.PATH, DISABLE_AUTOUPDATER: '1' } : base
  const request = new Promise<string | null>((res) => {
    const child = execFile(bin, ['--version'], { env, timeout: 8000 }, (err, stdout) => {
      if (err) return res(null)
      if (kind === 'kiro') return res(parseKiroVersion(stdout))
      const line = stdout.trim().split('\n')[0] ?? ''
      res(line.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? (line.slice(0, 40) || null))
    })
    child.stdin?.end()
  }).then((version) => {
    if (versionInflight.get(kind)?.request === request) versionCache.set(kind, { binaryPath: bin, version, at: Date.now() })
    return version
  }).finally(() => {
    if (versionInflight.get(kind)?.request === request) versionInflight.delete(kind)
  })
  versionInflight.set(kind, { binaryPath: bin, request })
  return request
}

// ---- spawning ------------------------------------------------------------------

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"

const ISOLATED_KEYCHAIN = 'agentswitch.keychain-db'
const ISOLATED_KEYCHAIN_LINK = 'login.keychain-db'
const ISOLATED_KEYCHAIN_PASS = '.passphrase'

/**
 * Ensures an isolated macOS HOME has its own unlocked default keychain so `agy` can store and
 * refresh its OAuth token without triggering macOS's "A keychain cannot be found" alert.
 *
 * macOS Security.framework resolves `$HOME/Library/Keychains/login.keychain-db` automatically
 * without touching `com.apple.security.plist`. Because `securityd` treats a file literally named
 * `login.keychain-db` specially and rejects `unlock-keychain -p` for it (exit 51), we create
 * `agentswitch.keychain-db` and point `login.keychain-db` at it via a relative symlink.
 */
export function ensureIsolatedKeychain(dir: string, required = true): void {
  if (process.platform !== 'darwin' || safeRealpath(dir) === safeRealpath(realHome)) return
  const kcDir = join(dir, 'Library', 'Keychains')
  const kcPath = join(kcDir, ISOLATED_KEYCHAIN)
  const loginLink = join(kcDir, ISOLATED_KEYCHAIN_LINK)
  const passPath = join(kcDir, ISOLATED_KEYCHAIN_PASS)
  const env = { HOME: dir, PATH: '/usr/bin:/bin', USER: process.env.USER ?? '' }
  if (![kcPath, passPath].every((path) => within(safeRealpath(path), safeRealpath(dir))) || !localPath(dir, loginLink)) {
    throw new Error('Isolated Keychain path escapes the account directory')
  }

  let loginStat: ReturnType<typeof lstatSync> | null = null
  try {
    loginStat = lstatSync(loginLink)
  } catch {
    /* not present */
  }
  // If a regular (non-symlink) login.keychain-db already exists here, leave it untouched.
  if (loginStat?.isSymbolicLink() && existsSync(loginLink) && !within(safeRealpath(loginLink), safeRealpath(dir))) {
    throw new Error('Isolated login Keychain points outside the account directory')
  }
  if (loginStat && !loginStat.isSymbolicLink() && !existsSync(kcPath)) return

  try {
    mkdirSync(kcDir, { recursive: true, mode: 0o700 })
    let pw = ''
    if (existsSync(passPath)) {
      pw = readFileSync(passPath, 'utf8').trim()
    }
    if (!existsSync(kcPath)) {
      if (!pw) {
        pw = randomBytes(24).toString('hex')
        writeFileSync(passPath, pw + '\n', { mode: 0o600 })
      }
      const created = spawnSync('/usr/bin/security', ['create-keychain', '-p', pw, kcPath], { env, encoding: 'utf8', timeout: 5000 })
      if (created.status !== 0 || !existsSync(kcPath)) {
        throw new Error('Could not create the isolated Gemini Keychain')
      }
      // Disable auto-lock timeout and lock-on-sleep so background refreshes stay unlocked.
      spawnSync('/usr/bin/security', ['set-keychain-settings', kcPath], { env, encoding: 'utf8', timeout: 5000 })
    }
    if (!loginStat) {
      symlinkSync(ISOLATED_KEYCHAIN, loginLink)
    } else if (loginStat.isSymbolicLink() && !existsSync(loginLink)) {
      unlinkSync(loginLink)
      symlinkSync(ISOLATED_KEYCHAIN, loginLink)
    }
    if (!pw && required) throw new Error('Isolated Gemini Keychain password is missing')
    if (pw) {
      const unlocked = spawnSync('/usr/bin/security', ['unlock-keychain', '-p', pw, kcPath], { env, encoding: 'utf8', timeout: 5000 })
      if (unlocked.status !== 0) {
        throw new Error('Could not unlock the isolated Gemini Keychain')
      }
    }
  } catch (e) {
    if (required) throw e
    console.warn(`[profiles] ensureIsolatedKeychain failed for ${dir}`, e)
  }
}

/** Ensures the isolation dir exists. Never touches existing dirs/symlinks (e.g. ~/.claude2/projects). */
export function prepareProfileDir(cfg: ProfileConfig): string {
  const dir = resolveProfileDir(cfg)
  if (cfg.kind === 'reasonix') {
    if (!cfg.imported && !reasonixManagedProfilePath(cfg)) throw new Error(t('reasonix.writeFailed'))
    return dir
  }
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  if (isIsolatedGemini(cfg, dir)) {
    for (const rel of [...HOME_LINKS, ...AGY_SHARED_LINKS]) linkFromRealHome(dir, rel)
    ensureIsolatedKeychain(dir, !cfg.apiKey)
  }
  if (cfg.kind === 'gemini' && isApiKeyAccount(cfg)) ensureAgyGeminiProvider(dir)
  return dir
}

/** agy only reads GEMINI_API_KEY when its settings select the Gemini API provider. */
function ensureAgyGeminiProvider(home: string): void {
  const file = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  const cur = readJson(file)
  const obj = cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}
  if (obj.modelProvider === 'gemini') return
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...obj, modelProvider: 'gemini' }, null, 2))
  } catch (e) {
    console.warn('[profiles] writing agy settings failed', e)
  }
}

/** Env vars injected on top of the base login env for isolated modes. */
function isolationEnv(cfg: ProfileConfig, dir: string): Record<string, string> {
  const env: Record<string, string> = {}
  switch (cfg.kind) {
    case 'claude':
      if (isSystemClaudeDir(dir)) env.HOME = realHome
      else env.CLAUDE_CONFIG_DIR = dir
      break
    case 'gemini':
      env.HOME = dir
      // Background calls (agy models, /usage, chat turns) must not stall on or trigger self-updates.
      env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
      break
    case 'codex':
      env.CODEX_HOME = dir
      break
    case 'kiro':
      env.KIRO_HOME = dir
      Object.assign(env, KIRO_PRIVACY_ENV)
      env.KIRO_NO_AUTO_UPDATE = '1'
      if (cfg.apiKey || (!cfg.imported && isManagedProfileDir(cfg))) {
        env.HOME = dir
        env.XDG_CONFIG_HOME = join(dir, 'config')
        env.XDG_DATA_HOME = join(dir, 'data')
        env.XDG_STATE_HOME = join(dir, 'state')
      }
      break
    case 'reasonix':
      env.REASONIX_HOME = dir
      break
  }
  env.AGENTSWITCH_PROFILE = cfg.id
  return env
}

/** The account's key env, or {} (subscription account, or no key saved yet). */
function accountKeyEnv(cfg: ProfileConfig): Record<string, string> {
  if (!cfg.apiKey || !canUseOAuthLogin(cfg.kind)) return {}
  const key = secrets().get(cfg.id)
  return key ? apiKeyEnv(cfg.kind, cfg.apiKey, key, cfg.defaultModel) : {}
}

export interface SpawnSpec {
  shell: string
  args: string[]
  env: Record<string, string>
  cwd: string
  injected: Record<string, string>
}

export function installCommand(kind: ProfileKind, update = false): string {
  const k = getKindConfig(kind)
  return (update && k.updateCommand.trim()) || k.installCommand
}

const NODE_TOOLS = ['npm', 'npx', 'pnpm', 'yarn', 'bun', 'node']

/**
 * A package-manager install (e.g. `npm install -g ...`) needs that tool on PATH. Returns the
 * missing tool's name, or null when the command can run.
 */
export function missingInstallTool(kind: ProfileKind, update = false): string | null {
  const first = installCommand(kind, update).trim().split(/\s+/)[0] ?? ''
  if (!NODE_TOOLS.includes(first)) return null
  return findOnPath(first) ? null : first
}

/**
 * Install: uses the user's real HOME (so `~/.npmrc` and proxy env vars still apply).
 * When `npm`/`npx` resolves to the bundled fallback runtime (a Mac without Node), installs
 * write into `<userData>/runtime/npm-global` instead of the read-only `.app` bundle.
 */
export function buildInstallSpec(kind: ProfileKind, update = false, prepare = true): SpawnSpec {
  let cmd = installCommand(kind, update)
  const base = getBaseEnv()
  delete base.KIRO_API_KEY
  if (kind === 'kiro') {
    Object.assign(base, KIRO_PRIVACY_ENV)
    const bin = update && cmd === KIND_DEFAULTS.kiro.updateCommand ? kindBinaryPath('kiro') : null
    if (bin) cmd = quoteShell(bin) + ' update'
  }
  const first = cmd.trim().split(/\s+/)[0] ?? ''
  const bundled = resolveBundledRuntime()
  if (bundled && (first === 'npm' || first === 'npx') && isBundledTool(findOnPath(first), bundled)) {
    const { env, injected } = bundledNpmInstallEnv(base, { bundled, createDirs: prepare })
    if (prepare) refreshRuntimePaths()
    // `-fc`: skip login rc / macOS path_helper so the bundled runtime stays on PATH.
    return { shell: SHELL, args: ['-fc', cmd], env, cwd: realHome, injected }
  }
  return { shell: SHELL, args: [kind === 'kiro' ? '-fc' : '-ilc', cmd], env: base, cwd: realHome, injected: {} }
}

export function buildSpawnSpec(id: ProfileId, mode: Exclude<PtyMode, 'install'>, command?: string, prepare = true): SpawnSpec {
  const cfg = getConfig(id)
  const base = getBaseEnv()
  delete base.KIRO_API_KEY
  const dir = resolveProfileDir(cfg)
  if (cfg.kind !== 'reasonix' && !cfg.imported && within(dir, managedProfileRoot(cfg.id)) && !isManagedProfileDir(cfg)) {
    throw new Error('Managed account directory escapes its profile')
  }
  if (canUseOAuthLogin(cfg.kind) && !cfg.apiKey && !isGlobalDefaultDir(cfg, dir)) {
    const credentialPaths = cfg.kind === 'gemini' ? ['.gemini', '.gemini/antigravity-cli'] :
      cfg.kind === 'claude' ? ['.credentials.json', '.claude.json'] : cfg.kind === 'codex' ? ['auth.json'] : []
    if (credentialPaths.some((path) => !within(safeRealpath(join(dir, path)), safeRealpath(dir)))) {
      throw new Error('OAuth credential path escapes the account directory')
    }
  }
  if (cfg.kind === 'kiro' && cfg.apiKey) {
    const actual = safeRealpath(dir)
    if (!isManagedProfileDir(cfg) || ['config', 'data', 'state'].some((name) => !within(safeRealpath(join(dir, name)), actual))) {
      throw new Error(t('main.kiroIsolationFailed'))
    }
  }
  if (prepare) prepareProfileDir(cfg)
  if (isIsolatedGemini(cfg, dir)) for (const k of AGY_AUTH_LEAK_VARS) delete base[k]
  // Inherited credential vars are always dropped, so a global `export ANTHROPIC_BASE_URL=…`
  // can't redirect a subscription account, and an API-key account gets only its own key.
  const isolation = isolationEnv(cfg, dir)
  const extra = { ...cfg.extraEnv }
  delete extra[profileDirEnv[cfg.kind]]
  if (cfg.kind === 'claude') delete base.CLAUDE_CONFIG_DIR
  delete extra.KIRO_API_KEY
  const added = cfg.kind === 'reasonix'
    ? { ...stripCredentials('reasonix', cfg.extraEnv), ...isolation }
    : { ...accountKeyEnv(cfg), ...extra, ...isolation }
  const env = { ...stripCredentials(cfg.kind, base), ...added }
  const injected = maskEnv(added)
  const cwd = realHome
  if (mode === 'shell') return { shell: SHELL, args: ['-i'], env, cwd, injected }
  let cmd = command ?? (mode === 'login' ? cfg.loginCommand : mode === 'run' ? cfg.runCommand : 'echo "no command"')
  if (cfg.kind === 'kiro' && command === undefined &&
    ((mode === 'login' && cmd === COMMAND_DEFAULTS.kiro.loginCommand) || (mode === 'run' && cmd === COMMAND_DEFAULTS.kiro.runCommand))) {
    const binary = kindBinaryPath('kiro')
    if (binary) cmd = quoteShell(binary) + (mode === 'login' ? ' login' : '')
  }
  // Non-login, no rc files: PATH already resolved from the real login shell,
  // and an isolated HOME must not pick up a half-working ~/.zshrc.
  return { shell: SHELL, args: ['-fc', cmd], env, cwd, injected }
}

const cleanClaudeHostConflicts = new Set<ProfileId>()

export function cleanClaudeConflicts(id: ProfileId): void {
  const cfg = getConfig(id)
  if (cfg.kind !== 'claude') throw new Error('Expected a Claude account')
  const extraEnv = { ...cfg.extraEnv }
  if (cfg.apiKey?.provider === 'deepseek' || cfg.apiKey?.provider === 'custom' ||
    (extraEnv.ANTHROPIC_BASE_URL && !isOfficialBase(extraEnv.ANTHROPIC_BASE_URL))) delete extraEnv.ANTHROPIC_BASE_URL
  delete extraEnv.CLAUDE_CODE_OAUTH_TOKEN
  delete extraEnv.NO_PROXY
  delete extraEnv.no_proxy
  updateProfile(id, { extraEnv })
  cleanClaudeHostConflicts.add(id)
}

export function saveClaudeBaseline(id: ProfileId, baseline: ExitBaseline): void {
  const cfg = getConfig(id)
  if (cfg.kind !== 'claude') throw new Error('Expected a Claude account')
  const policy = { ...claudeSecurityPolicy(cfg), baseline }
  validateClaudeSecurityPolicy(cfg, policy)
  const index = store.profiles.findIndex((p) => p.id === id)
  const previous = store.profiles[index]
  store.profiles[index] = { ...previous, claudeSecurity: policy }
  try { persist() } catch (error) {
    store.profiles[index] = previous
    throw error
  }
  if (baseline.locked) claudeSecurityManager.applyBaseline(id, baseline)
}

function claudeLaunchSettings(configDir: string, cwd: string): NonNullable<PreflightInput['settings']> {
  const paths = new Set([join(configDir, 'settings.json')])
  const managed = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' :
    process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode') : '/etc/claude-code'
  paths.add(join(managed, 'managed-settings.json'))
  const overrides = join(managed, 'managed-settings.d')
  const settings: NonNullable<PreflightInput['settings']> = []
  try {
    for (const name of readdirSync(overrides).sort()) {
      if (!name.startsWith('.') && name.endsWith('.json')) paths.add(join(overrides, name))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') settings.push({ path: overrides, invalid: true })
  }
  const projectPaths = (dir: string): void => {
    paths.add(join(dir, '.claude/settings.json'))
    paths.add(join(dir, '.claude/settings.local.json'))
  }
  const realCwd = safeRealpath(cwd)
  projectPaths(realCwd)
  for (let root = realCwd; dirname(root) !== root; root = dirname(root)) {
    if (!existsSync(join(root, '.git'))) continue
    projectPaths(root)
    break
  }
  for (const path of paths) {
    try {
      const stat = statSync(path)
      if (!stat.isFile() || stat.size > 1024 * 1024) {
        settings.push({ path, invalid: true })
        continue
      }
      const value = JSON.parse(readFileSync(path, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        settings.push({ path, invalid: true })
        continue
      }
      settings.push({ path, env: value.env, credentialHelper: !!(value.apiKeyHelper || value.policyHelper || value.forceLoginGatewayUrl) })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') settings.push({ path, invalid: true })
    }
  }
  return settings
}

export function claudeLaunchInput(id: ProfileId, mode: Exclude<PtyMode, 'install'>, context: { cwd?: string; args?: unknown; oauthQuota?: boolean }, command?: string): PreflightInput {
  const cfg = getConfig(id)
  if (cfg.kind !== 'claude') throw new Error('Expected a Claude account')
  const configDir = safeRealpath(resolveProfileDir(cfg))
  const spec = buildSpawnSpec(id, mode, command, false)
  const cwd = context.cwd && existsSync(context.cwd) ? context.cwd : spec.cwd
  return {
    cfg,
    env: { ...spec.env, HOME: realHome },
    hostEnv: getBaseEnv(),
    credentials: accountKeyEnv(cfg),
    configDir,
    systemDir: isSystemClaudeDir(configDir),
    otherDirs: listConfigs().filter((other) => other.kind === 'claude' && other.id !== id)
      .map((other) => safeRealpath(resolveProfileDir(other))).sort(),
    launchContext: { mode, shell: spec.shell, args: spec.args, bin: kindBinaryPath('claude'), cwd, context },
    settings: context.oauthQuota ? undefined : claudeLaunchSettings(configDir, cwd),
    cleanHostConflicts: cleanClaudeHostConflicts.has(id)
  }
}

export function envPreview(id: ProfileId, mode: PtyMode): EnvPreview {
  const cfg = getConfig(id)
  const s = mode === 'install' ? buildInstallSpec(cfg.kind, false, false) : buildSpawnSpec(id, mode, undefined, false)
  const removed = strippedVarNames()
  if (mode !== 'install' && isIsolatedGemini(cfg, resolveProfileDir(cfg))) removed.push(...AGY_AUTH_LEAK_VARS)
  return { injected: s.injected, removed, shell: s.shell, args: s.args, cwd: s.cwd }
}

/**
 * Canonical session-storage key for an account (`${kind}:${realpath(sessionsDir)}`).
 * Two accounts of the same CLI vendor with the same key (e.g. symlinked `projects/`,
 * `sessions/`, or `conversations/`) can natively `--resume` each other's sessions.
 */
export function sessionStoreKeyOf(cfg: ProfileConfig): string {
  const dir = resolveProfileDir(cfg)
  const sub =
    cfg.kind === 'claude'
      ? join(dir, 'projects')
      : cfg.kind === 'codex'
        ? join(dir, 'sessions')
        : cfg.kind === 'reasonix'
          ? join(dir, 'projects')
          : cfg.kind === 'kiro' ? dir : join(dir, '.gemini', 'antigravity-cli', 'conversations')
  let real: string
  try {
    real = realpathSync(sub)
  } catch {
    real = resolve(sub)
  }
  return `${cfg.kind}:${real}`
}

export function getState(
  cfg: ProfileConfig,
  binaryPath: string | null,
  sessionMode: PtyMode | null,
  rateLimit: RateLimitState | null,
  installing: boolean
): ProfileState {
  const dir = resolveProfileDir(cfg)
  const loggedIn = binaryPath ? detectLoggedIn(cfg, dir) : false
  let status: ProfileStatus
  if (sessionMode) status = 'running'
  else if (!binaryPath) status = 'uninstalled'
  else if (!loggedIn) status = 'not_logged_in'
  else if (rateLimit) status = 'rate_limited'
  else status = 'idle'
  return { ...cfg, status, rateLimitedUntil: rateLimit?.until ?? null, rateLimitReason: rateLimit?.reason ?? null, binaryPath, loggedIn, resolvedConfigDir: dir, isManagedDir: isManagedProfileDir(cfg), isGlobalDir: isGlobalDefaultDir(cfg, dir), sessionStoreKey: sessionStoreKeyOf(cfg), sessionMode, installing }
}
