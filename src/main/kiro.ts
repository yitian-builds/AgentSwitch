import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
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

export function parseKiroWhoami(stdout: string): KiroIdentity {
  try {
    const root = JSON.parse(stdout)
    if (!root || typeof root !== 'object' || root.account === null || root.loggedIn === false) return signedOut
    const acct = root.account
    const email = emailOf([acct?.email, root.email, acct?.userEmail, root.userEmail, acct?.user?.email, typeof acct === 'string' ? acct : ''].join(' '))
    const authType = authOf([acct?.authMethod, acct?.provider, acct?.type, acct?.loginType, acct?.accountType, root.authMethod, root.provider, root.accountType, root.license, acct?.license].join(' '))
    return acct || email || authType || root.loggedIn === true ? { loggedIn: true, email, authType } : signedOut
  } catch {
    if (/not logged in|not signed in|unauthenticated/i.test(stdout)) return signedOut
    const email = emailOf(stdout)
    const authType = authOf(stdout)
    return email || authType || /\blogged in\b|\bsigned in\b/i.test(stdout) ? { loggedIn: true, email, authType } : signedOut
  }
}

export async function probeKiroWhoami(bin: string, env: NodeJS.ProcessEnv): Promise<KiroIdentity | null> {
  const run = (args: string[]) => new Promise<{ ok: boolean; stdout: string }>((resolve) => {
    const child = execFile(bin, args, { env, timeout: 4000, maxBuffer: 64 * 1024 }, (error, stdout) =>
      resolve({ ok: !error, stdout }))
    child.stdin?.end()
  })
  const first = await run(['whoami', '--format', 'json'])
  if (first.ok || /"account"\s*:\s*null/.test(first.stdout)) return parseKiroWhoami(first.stdout)
  const plain = await run(['whoami'])
  return plain.ok || /not logged in|not signed in/i.test(plain.stdout) ? parseKiroWhoami(plain.stdout) : null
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
