import { app, safeStorage } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CAPABILITY_CLI_ORDER, normalizeAuthorizationHeader, type CapabilityAuthMethod } from '@shared/capabilities'
import type { ProfileKind } from '@shared/types'

/**
 * Unified encrypted credential vault for AgentSwitch Capabilities.
 *
 * All OAuth tokens, API keys / headers, script trust hashes, system permission checks and
 * per-CLI sharing toggles live strictly inside `<userData>/capabilities-auth.enc.json`
 * (encrypted via Electron `safeStorage`, atomically written with mode `0600`).
 *
 * Local CLI config folders (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.kiro`) are NEVER written,
 * and plaintext secrets NEVER cross IPC to the renderer.
 */

export interface VaultCipher {
  available(): boolean
  encrypt(plain: string): string
  decrypt(encoded: string): string
}

export interface StoredOAuthCredential {
  accessToken: string
  refreshToken?: string
  tokenType?: string
  tokenEndpoint?: string
  clientId?: string
  clientSecret?: string
  tokenEndpointAuthMethod?: string
  scopes?: string[]
  expiresAt?: number
}

export interface StoredScriptTrust {
  paths: string[]
  sha256: string
}

export interface StoredSystemPermission {
  target: 'automation' | 'accessibility' | 'xcode'
  granted: boolean
  checkedAt: number
}

export interface CapabilityAuthRecord {
  method: CapabilityAuthMethod
  authorizedAt: number
  expiresAt?: number
  accountLabel?: string
  expired?: boolean
  oauth?: StoredOAuthCredential
  env?: Record<string, string>
  headers?: Record<string, string>
  scriptTrust?: StoredScriptTrust
  systemPermission?: StoredSystemPermission
  /** Compatible CLIs allowed to share this single authorization. */
  sharedClis: ProfileKind[]
  updatedAt: number
}

interface VaultEnvelope {
  v: 1
  enc: 'safeStorage'
  payload: string
}

const VALID_CLIS = new Set<ProfileKind>(CAPABILITY_CLI_ORDER)

const normalizeClis = (clis: readonly ProfileKind[]): ProfileKind[] => {
  const unique = new Set<ProfileKind>()
  for (const c of clis) if (VALID_CLIS.has(c)) unique.add(c)
  return CAPABILITY_CLI_ORDER.filter((c) => unique.has(c))
}

const electronCipher: VaultCipher = {
  available: () => {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  },
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (encoded) => safeStorage.decryptString(Buffer.from(encoded, 'base64'))
}

export interface CapabilityAuthVaultOptions {
  filePath?: string
  cipher?: VaultCipher
}

export class CapabilityAuthVault {
  private readonly getFilePath: () => string
  private readonly cipher: VaultCipher
  private cache: Record<string, CapabilityAuthRecord> | null = null
  private listeners = new Set<() => void>()

  constructor(options: CapabilityAuthVaultOptions = {}) {
    this.getFilePath = () => options.filePath ?? join(app.getPath('userData'), 'capabilities-auth.enc.json')
    this.cipher = options.cipher ?? electronCipher
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private readAll(): Record<string, CapabilityAuthRecord> {
    if (this.cache) return this.cache
    const file = this.getFilePath()
    if (!existsSync(file)) {
      this.cache = {}
      return this.cache
    }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<VaultEnvelope>
      if (raw?.v === 1 && raw.enc === 'safeStorage' && typeof raw.payload === 'string') {
        if (!this.cipher.available()) {
          this.cache = {}
          return this.cache
        }
        const parsed = JSON.parse(this.cipher.decrypt(raw.payload))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.cache = parsed as Record<string, CapabilityAuthRecord>
          return this.cache
        }
      }
    } catch {
      // Corrupt or unreadable vault: start empty in memory without overwriting disk until next save.
    }
    this.cache = {}
    return this.cache
  }

  private writeAll(records: Record<string, CapabilityAuthRecord>): void {
    if (!this.cipher.available()) {
      throw new Error('OS encryption storage (safeStorage) is unavailable; refusing to persist plaintext credentials.')
    }
    const file = this.getFilePath()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const envelope: VaultEnvelope = {
      v: 1,
      enc: 'safeStorage',
      payload: this.cipher.encrypt(JSON.stringify(records))
    }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(envelope, null, 2), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(tmp, file)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* preserve original error */ }
      throw error
    }
    this.cache = records
    this.notify()
  }

  /** Force re-reading from disk (useful in tests). */
  resetCache(): void {
    this.cache = null
  }

  /** Main-process only: returns the full decrypted record (never send over IPC). */
  getRecord(capabilityId: string): CapabilityAuthRecord | null {
    const record = this.readAll()[capabilityId]
    return record ? structuredClone(record) : null
  }

  listIds(): string[] {
    return Object.keys(this.readAll())
  }

  hasSecretKey(capabilityId: string, target: 'env' | 'header', key: string): boolean {
    const record = this.readAll()[capabilityId]
    if (!record) return false
    const map = target === 'env' ? record.env : record.headers
    return Boolean(map && typeof map[key] === 'string' && map[key].length > 0)
  }

  isSharedWith(capabilityId: string, cli: ProfileKind): boolean {
    const record = this.readAll()[capabilityId]
    if (!record || record.expired) return false
    return record.sharedClis.includes(cli)
  }

  saveOAuth(
    capabilityId: string,
    oauth: StoredOAuthCredential,
    opts: { accountLabel?: string; sharedClis?: ProfileKind[]; defaultSharedClis: ProfileKind[] }
  ): CapabilityAuthRecord {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    const now = Date.now()
    const sharedClis = normalizeClis(opts.sharedClis ?? existing?.sharedClis ?? opts.defaultSharedClis)
    const next: CapabilityAuthRecord = {
      method: 'oauth',
      authorizedAt: now,
      ...(oauth.expiresAt ? { expiresAt: oauth.expiresAt } : {}),
      ...(opts.accountLabel ? { accountLabel: opts.accountLabel } : existing?.accountLabel ? { accountLabel: existing.accountLabel } : {}),
      expired: false,
      oauth: { ...oauth },
      sharedClis,
      updatedAt: now
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  updateOAuthTokens(
    capabilityId: string,
    patch: Partial<StoredOAuthCredential> & { accessToken: string }
  ): CapabilityAuthRecord | null {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    if (!existing) return null
    const now = Date.now()
    const mergedOAuth: StoredOAuthCredential = {
      ...(existing.oauth ?? { accessToken: patch.accessToken }),
      ...patch
    }
    const next: CapabilityAuthRecord = {
      ...existing,
      expired: false,
      expiresAt: mergedOAuth.expiresAt,
      oauth: mergedOAuth,
      updatedAt: now
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  markExpired(capabilityId: string): void {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    if (!existing || existing.expired) return
    records[capabilityId] = { ...existing, expired: true, updatedAt: Date.now() }
    this.writeAll(records)
  }

  saveSecrets(
    capabilityId: string,
    input: {
      env?: Record<string, string>
      headers?: Record<string, string>
      replaceHeaders?: boolean
      accountLabel?: string
      sharedClis?: ProfileKind[]
      defaultSharedClis: ProfileKind[]
      method?: CapabilityAuthMethod
    }
  ): CapabilityAuthRecord {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    const now = Date.now()
    const nextEnv: Record<string, string> = { ...(existing?.env ?? {}) }
    if (input.env) {
      for (const [k, v] of Object.entries(input.env)) {
        const trimmed = v.replace(/[\r\n]+/gu, '').trim()
        if (trimmed) nextEnv[k] = trimmed
      }
    }
    const nextHeaders: Record<string, string> = input.replaceHeaders ? {} : { ...(existing?.headers ?? {}) }
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        const key = k.replace(/[\r\n]+/gu, '').trim()
        const trimmed = v.replace(/[\r\n]+/gu, '').trim()
        if (!key || !trimmed) continue
        if (/^authorization$/iu.test(key) && /^bearer\s+/iu.test(trimmed)) {
          const normalized = normalizeAuthorizationHeader(trimmed)
          if (normalized) nextHeaders[key] = normalized
        } else {
          nextHeaders[key] = trimmed
        }
      }
    }
    const sharedClis = normalizeClis(input.sharedClis ?? existing?.sharedClis ?? input.defaultSharedClis)
    const next: CapabilityAuthRecord = {
      method: input.method ?? 'api-key',
      authorizedAt: existing?.authorizedAt ?? now,
      ...(input.accountLabel ? { accountLabel: input.accountLabel } : existing?.accountLabel ? { accountLabel: existing.accountLabel } : {}),
      expired: false,
      ...(Object.keys(nextEnv).length ? { env: nextEnv } : {}),
      ...(Object.keys(nextHeaders).length ? { headers: nextHeaders } : {}),
      sharedClis,
      updatedAt: now
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  saveScriptTrust(
    capabilityId: string,
    trust: StoredScriptTrust,
    opts: { sharedClis?: ProfileKind[]; defaultSharedClis: ProfileKind[] }
  ): CapabilityAuthRecord {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    const now = Date.now()
    const sharedClis = normalizeClis(opts.sharedClis ?? existing?.sharedClis ?? opts.defaultSharedClis)
    const next: CapabilityAuthRecord = {
      method: 'script-trust',
      authorizedAt: now,
      expired: false,
      scriptTrust: { paths: [...trust.paths], sha256: trust.sha256 },
      sharedClis,
      updatedAt: now
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  saveSystemPermission(
    capabilityId: string,
    perm: Omit<StoredSystemPermission, 'checkedAt'>,
    opts: { sharedClis?: ProfileKind[]; defaultSharedClis: ProfileKind[] }
  ): CapabilityAuthRecord {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    const now = Date.now()
    const sharedClis = normalizeClis(opts.sharedClis ?? existing?.sharedClis ?? opts.defaultSharedClis)
    const next: CapabilityAuthRecord = {
      method: 'system-permission',
      authorizedAt: perm.granted ? (existing?.authorizedAt ?? now) : 0,
      expired: !perm.granted,
      systemPermission: { ...perm, checkedAt: now },
      sharedClis,
      updatedAt: now
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  setSharedClis(capabilityId: string, clis: ProfileKind[]): CapabilityAuthRecord | null {
    const records = { ...this.readAll() }
    const existing = records[capabilityId]
    if (!existing) return null
    const next: CapabilityAuthRecord = {
      ...existing,
      sharedClis: normalizeClis(clis),
      updatedAt: Date.now()
    }
    records[capabilityId] = next
    this.writeAll(records)
    return structuredClone(next)
  }

  revoke(capabilityId: string): boolean {
    const records = { ...this.readAll() }
    if (!(capabilityId in records)) return false
    delete records[capabilityId]
    this.writeAll(records)
    return true
  }
}

export function createCapabilityAuthVault(options?: CapabilityAuthVaultOptions): CapabilityAuthVault {
  return new CapabilityAuthVault(options)
}

export const capabilityAuthVault = new CapabilityAuthVault()
