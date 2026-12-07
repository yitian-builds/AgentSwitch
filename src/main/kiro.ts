import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

export function detectKiroBinary(pathVar: string, home: string): string | null {
  const dirs = [join(home, '.local/bin'), join(home, '.kiro/bin'), '/usr/local/bin', '/opt/homebrew/bin', ...pathVar.split(delimiter).filter(Boolean)]
  for (const dir of dirs) {
    const path = resolve(dir, 'kiro-cli')
    try {
      if (!statSync(path).isFile()) continue
      accessSync(path, constants.X_OK)
      return path
    } catch { /* Try the next directory. */ }
  }
  return null
}

export const parseKiroVersion = (stdout: string): string | null =>
  /\bkiro-cli\s+v?(\d+\.\d+\.\d+[-+\w.]*)/i.exec(stdout)?.[1] ?? null

export interface KiroIdentity {
  loggedIn: boolean
  email: string | null
  authType: string | null
}

const signedOut: KiroIdentity = { loggedIn: false, email: null, authType: null }
const emailOf = (text: string): string | null => /[\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+\.[a-z]{2,}/i.exec(text)?.[0] ?? null
const authOf = (text: string): string | null => {
  for (const [label, pattern] of [
    ['API Key', /api[ _-]?key/i],
    ['Builder ID', /builder[ _-]?id/i],
    ['IAM Identity Center', /identity[ _-]?center|\bsso\b|enterprise/i],
    ['External IdP', /external[ _-]?idp/i],
    ['GitHub', /github/i],
    ['Google', /google/i],
    ['OAuth', /\boauth\b/i]
  ] as const) {
    if (pattern.test(text)) return label
  }
  return null
}

/** Explicit unauthenticated markers emitted by `kiro-cli whoami` or `kiro-cli` commands. */
export const KIRO_UNAUTHENTICATED_RE =
  /not logged in|not signed in|unauthenticated|login required|authentication required|please (?:log|sign) in|no active (?:account|session)|logged out|signed out/i

/** Explicit already-authenticated marker emitted by `kiro-cli login` when a session already exists. */
export const KIRO_ALREADY_LOGGED_IN_RE = /\balready (?:logged|signed) in\b/i

/** Strips ANSI CSI/OSC sequences and control chars. */
export function stripKiroAnsi(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\r/g, '')
}

/**
 * Returns true ONLY when output explicitly indicates that the Kiro account is not logged in.
 * Non-zero exit codes due to SQLite locks, timeouts, or network errors do NOT match this.
 */
export function isKiroExplicitlyLoggedOut(output: string): boolean {
  const clean = stripKiroAnsi(output).trim()
  if (!clean) return false
  try {
    const root = JSON.parse(clean)
    if (root && typeof root === 'object') {
      if (root.account === null || root.loggedIn === false || root.authenticated === false) return true
    }
  } catch {
    if (/"account"\s*:\s*null|"loggedIn"\s*:\s*false|"authenticated"\s*:\s*false/i.test(clean)) return true
  }
  return KIRO_UNAUTHENTICATED_RE.test(clean)
}

/**
 * Returns true when `whoami` output explicitly confirms an authenticated Kiro identity.
 */
export function isKiroExplicitlyLoggedIn(output: string): boolean {
  const clean = stripKiroAnsi(output).trim()
  if (!clean || isKiroExplicitlyLoggedOut(clean)) return false
  try {
    const root = JSON.parse(clean)
    if (!root || typeof root !== 'object' || root.account === null || root.loggedIn === false || root.authenticated === false) {
      return false
    }
    const parsed = parseKiroWhoami(clean)
    return parsed.loggedIn
  } catch {
    const email = emailOf(clean)
    const authType = authOf(clean)
    return Boolean(email || authType || /\blogged in\b|\bsigned in\b/i.test(clean))
  }
}

export function isKiroAlreadyLoggedInOutput(output: string): boolean {
  return KIRO_ALREADY_LOGGED_IN_RE.test(stripKiroAnsi(output))
}

export function parseKiroWhoami(stdout: string): KiroIdentity {
  const clean = stripKiroAnsi(stdout).trim()
  try {
    const root = JSON.parse(clean)
    if (!root || typeof root !== 'object' || root.account === null || root.loggedIn === false || root.authenticated === false) return signedOut
    const acct = root.account
    const email = emailOf([acct?.email, root.email, acct?.userEmail, root.userEmail, acct?.user?.email, typeof acct === 'string' ? acct : ''].join(' '))
    const authType = authOf([acct?.authMethod, acct?.provider, acct?.type, acct?.loginType, acct?.accountType, root.authMethod, root.provider, root.accountType, root.license, acct?.license].join(' '))
    return acct || email || authType || root.loggedIn === true ? { loggedIn: true, email, authType } : signedOut
  } catch {
    if (KIRO_UNAUTHENTICATED_RE.test(clean)) return signedOut
    const email = emailOf(clean)
    const authType = authOf(clean)
    return email || authType || /\blogged in\b|\bsigned in\b/i.test(clean) ? { loggedIn: true, email, authType } : signedOut
  }
}

/**
 * Canonical lock key for a Kiro profile's credential database (`data.sqlite3`),
 * preventing concurrent `kiro-cli` processes (`whoami` and `_kiro/account/getUsage`)
 * from contending on the same profile directory.
 */
export function kiroProfileLockKey(envOrDir?: NodeJS.ProcessEnv | string): string {
  const raw =
    typeof envOrDir === 'string'
      ? envOrDir.trim()
      : (envOrDir?.KIRO_HOME?.trim() || envOrDir?.XDG_DATA_HOME?.trim() || envOrDir?.HOME?.trim() || 'default-kiro')
  if (!raw || raw === 'default-kiro') return 'default-kiro'
  try {
    return realpathSync(resolve(raw))
  } catch {
    return resolve(raw)
  }
}

const kiroProfileQueues = new Map<string, Promise<unknown>>()

/**
 * Serializes operations targeting the same Kiro profile directory so multiple `kiro-cli`
 * child processes never contend on `data.sqlite3` concurrently.
 */
export function withKiroProfileLock<T>(
  envOrDir: NodeJS.ProcessEnv | string | undefined,
  task: () => Promise<T>
): Promise<T> {
  const key = kiroProfileLockKey(envOrDir)
  const previous = kiroProfileQueues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(task)
  const settled = next.then(() => undefined, () => undefined)
  kiroProfileQueues.set(key, settled)
  void settled.then(() => {
    if (kiroProfileQueues.get(key) === settled) kiroProfileQueues.delete(key)
  })
  return next
}

export const KIRO_WHOAMI_RETRY_DELAYS_MS = [500, 1000] as const

export interface ProbeKiroWhoamiOptions {
  /** Backoff delays (ms) for transient failures (SQLite lock, timeout, temporary refresh errors). Defaults to [500, 1000]. */
  retryDelaysMs?: readonly number[]
  /** Per-command timeout in milliseconds. Defaults to 4000. */
  timeoutMs?: number
  /** Whether to deduplicate in-flight probes for the same binary and profile lock key. Defaults to true unless `runCommand` is provided. */
  dedupe?: boolean
  /** Custom sleep implementation (for unit tests). */
  sleep?: (ms: number) => Promise<void>
  /** Custom command runner (for unit tests). */
  runCommand?: (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>
}

export interface KiroIdentityProbeState {
  identity: KiroIdentity | null
  probeTimedOut: boolean
}

/**
 * Reconciles a new `probeKiroWhoami` result with the previous cached identity.
 * On transient failure (`probed === null`), an existing logged-in identity is preserved
 * and `probeTimedOut` is set to `true` so the account is never falsely downgraded to logged out.
 */
export function reconcileKiroIdentityProbe(
  previous: KiroIdentity | null,
  probed: KiroIdentity | null
): KiroIdentityProbeState {
  if (probed !== null) {
    return { identity: probed, probeTimedOut: false }
  }
  if (previous?.loggedIn) {
    return { identity: previous, probeTimedOut: true }
  }
  return { identity: previous, probeTimedOut: true }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function defaultRunWhoamiCommand(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      const rawCode = (error as { code?: unknown } | null)?.code
      const code = !error ? 0 : typeof rawCode === 'number' ? rawCode : null
      resolve({
        ok: !error,
        code,
        stdout: stdout ?? '',
        stderr: stderr ?? (error?.message ?? '')
      })
    })
    child.stdin?.end()
  })
}

const WHOAMI_FORMAT_UNSUPPORTED_RE =
  /unexpected argument ['"]?--format|unknown (?:flag|option) ['"]?--format|unrecognized option ['"]?--format|found argument ['"]?--format['"]? which wasn't expected/i

const WHOAMI_TRANSIENT_FAILURE_RE =
  /database is locked|sqlite|busy|locked|timed?\s*out|etimedout|econnreset|econnrefused|enotfound|eai_again|network|temporary|5\d{2}\b/i

const whoamiInflight = new Map<string, Promise<KiroIdentity | null>>()

/**
 * Probes `kiro-cli whoami` with profile-level mutex serialization, in-flight deduplication,
 * and automatic 2-step backoff retry ([500ms, 1000ms]) on transient failures (SQLite lock, timeout, network).
 *
 * Returns:
 * - `{ loggedIn: true, ... }` when authenticated
 * - `{ loggedIn: false, email: null, authType: null }` ONLY when output explicitly contains unauthenticated markers
 * - `null` when all attempts fail transiently (caller MUST preserve existing logged-in state and surface a timeout warning)
 */
export function probeKiroWhoami(
  bin: string,
  env: NodeJS.ProcessEnv,
  opts?: ProbeKiroWhoamiOptions
): Promise<KiroIdentity | null> {
  const lockKey = kiroProfileLockKey(env)
  const dedupeKey = `${bin}::${lockKey}`
  const shouldDedupe = opts?.dedupe ?? !opts?.runCommand
  if (shouldDedupe) {
    const existing = whoamiInflight.get(dedupeKey)
    if (existing) return existing
  }

  const retryDelays = opts?.retryDelaysMs ?? KIRO_WHOAMI_RETRY_DELAYS_MS
  const timeoutMs = opts?.timeoutMs ?? 4000
  const sleep = opts?.sleep ?? defaultSleep
  const runCmd = opts?.runCommand ?? defaultRunWhoamiCommand

  const task = withKiroProfileLock(lockKey, async (): Promise<KiroIdentity | null> => {
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      if (attempt > 0) {
        const delayMs = retryDelays[attempt - 1] ?? 0
        if (delayMs > 0) await sleep(delayMs)
      }

      const first = await runCmd(bin, ['whoami', '--format', 'json'], env, timeoutMs)
      const firstCombined = `${first.stdout}\n${first.stderr}`
      if (isKiroExplicitlyLoggedOut(firstCombined)) return signedOut
      if (first.ok && isKiroExplicitlyLoggedIn(first.stdout || firstCombined)) {
        return parseKiroWhoami(first.stdout || firstCombined)
      }
      if (!first.ok && isKiroExplicitlyLoggedIn(first.stdout)) {
        return parseKiroWhoami(first.stdout)
      }

      const formatUnsupported =
        first.code === 2 ||
        WHOAMI_FORMAT_UNSUPPORTED_RE.test(firstCombined) ||
        (!WHOAMI_TRANSIENT_FAILURE_RE.test(firstCombined) && !first.ok)

      if (formatUnsupported) {
        const plain = await runCmd(bin, ['whoami'], env, timeoutMs)
        const plainCombined = `${plain.stdout}\n${plain.stderr}`
        if (isKiroExplicitlyLoggedOut(plainCombined)) return signedOut
        if (plain.ok && isKiroExplicitlyLoggedIn(plain.stdout || plainCombined)) {
          return parseKiroWhoami(plain.stdout || plainCombined)
        }
        if (!plain.ok && isKiroExplicitlyLoggedIn(plain.stdout)) {
          return parseKiroWhoami(plain.stdout)
        }
      }
    }
    return null
  }).finally(() => {
    if (whoamiInflight.get(dedupeKey) === task) whoamiInflight.delete(dedupeKey)
  })

  if (shouldDedupe) {
    whoamiInflight.set(dedupeKey, task)
  }
  return task
}

const PTY_BANNER_HEADER_RE = /^──\s*\[[^\]]+\]\s*(?:login|run|test|shell|install):/
const PTY_BANNER_META_RE = /^(?:env:\s|cwd:\s)/
const PTY_FOOTER_RE = /^──\s*\[[^\]]+\]\s*(?:process exited|killed)\b/
const KEY_ERROR_LINE_RE =
  /\b(?:error|failed|failure|denied|unable|invalid|locked|sqlite|timeout|timed out|exception|panic|refused|unauthorized|unauthenticated|already logged in|already signed in)\b|错误|失败|超时|拒绝|未登录/i

/**
 * Returns the cleaned output lines of the latest command run from a PTY scrollback buffer,
 * stripping ANSI codes and AgentSwitch's own `── [...]` session banners and exit footers.
 */
export function extractLatestPtyRunOutput(rawBuffer: string): string {
  if (!rawBuffer) return ''
  const clean = stripKiroAnsi(rawBuffer)
  const allLines = clean.split('\n').map((line) => line.trim())

  // Slice after the latest command start banner so old scrollback from earlier runs is ignored.
  let startIdx = 0
  for (let i = allLines.length - 1; i >= 0; i--) {
    if (PTY_BANNER_HEADER_RE.test(allLines[i])) {
      startIdx = i + 1
      break
    }
  }

  const contentLines: string[] = []
  for (let i = startIdx; i < allLines.length; i++) {
    const line = allLines[i]
    if (!line) continue
    if (PTY_BANNER_HEADER_RE.test(line) || PTY_BANNER_META_RE.test(line) || PTY_FOOTER_RE.test(line)) continue
    contentLines.push(line)
  }
  return contentLines.join('\n')
}

/**
 * Extracts the last meaningful error/output line from a PTY scrollback buffer for the latest command run,
 * stripping ANSI codes and ignoring AgentSwitch's own `── [...]` session banners and exit footers.
 */
export function extractLastPtyErrorLine(rawBuffer: string): string | null {
  const latest = extractLatestPtyRunOutput(rawBuffer)
  if (!latest) return null
  const contentLines = latest.split('\n').filter(Boolean)
  if (contentLines.length === 0) return null

  for (let i = contentLines.length - 1; i >= 0; i--) {
    if (KEY_ERROR_LINE_RE.test(contentLines[i])) {
      return contentLines[i].slice(0, 220)
    }
  }
  return contentLines[contentLines.length - 1].slice(0, 220)
}

export function kiroRedactor(key?: string): (value: string) => string {
  return (value) => {
    const text = key ? value.replaceAll(key, '[redacted]') : value
    return text.replace(/\bksk_[a-z\d_-]+/gi, '[redacted]')
  }
}

export function buildKiroAcpArgs(engine: 'v2' | 'v3'): string[] {
  return engine === 'v3' ? ['acp', '--agent-engine=v3'] : ['acp']
}

export async function startKiroAcp<T>(start: (args: string[]) => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await start(buildKiroAcpArgs('v3'))
  } catch {
    signal?.throwIfAborted()
    return start(buildKiroAcpArgs('v2'))
  }
}

export function redactKiroPayload<T>(value: T, redact: (value: string) => string): T {
  if (typeof value === 'string') return redact(value) as T
  if (Array.isArray(value)) return value.map((entry) => redactKiroPayload(entry, redact)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactKiroPayload(entry, redact)])) as T
  }
  return value
}

export const KIRO_PRIVACY_ENV = {
  DO_NOT_TRACK: '1',
  KIRO_DISABLE_TELEMETRY: '1',
  Q_DISABLE_TELEMETRY: '1',
  KIRO_DISABLE_TOOLKIT_TELEMETRY: '1',
  KIRO_CONTENT_COLLECTION_ENABLED: '0'
}

/** Holds only possible key prefixes so adjacent terminal or text chunks cannot expose the key. */
export function kiroSecretStream(key: string | undefined, redact = kiroRedactor(key)) {
  let pending = ''
  return {
    push(chunk: string): string {
      if (!key) return redact(chunk)
      const text = (pending + chunk).replaceAll(key, '[redacted]')
      let length = Math.min(key.length - 1, text.length)
      while (length > 0 && !key.startsWith(text.slice(-length))) length--
      pending = length ? text.slice(-length) : ''
      return redact(text.slice(0, text.length - length))
    },
    flush(): string {
      const text = pending
      pending = ''
      return redact(text)
    }
  }
}
