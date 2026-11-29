import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseRateLimitDuration, parseRateLimitTimestamp, readRateLimitResetAt } from '@shared/rateLimit'
import { cleanModelName } from '@shared/modelSpec'
import { cleanTitle } from '@shared/markers'
import { expandHome } from '../profiles'
import type { ProfileConfig } from '@shared/types'
import { RATE_LIMIT_RE } from '../agentRunner'
import { agyConversationDb, pbAll, withDb } from '../history'
import type { AgyTotals } from '../usageDelta'
import { t } from '../i18n'
import { sanitize } from './stderr'

const ERROR_MESSAGE = 17
const MAX_PAYLOAD = 16 * 1024

export interface AgyOutcome {
  error: string
  rateLimited: boolean
  resetAt?: number | null
}

export function readAgyConversationTitle(cfg: ProfileConfig, id: string, home = expandHome(cfg.configDir)): string | null {
  if (!/^[\w-]+$/.test(id)) return null
  const dbPath = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  if (!existsSync(dbPath)) return null
  try {
    const row = withDb(dbPath, (db) => db.prepare('select title from conversation_summaries where conversation_id = ?').get(id) as { title?: unknown } | undefined)
    return cleanTitle(row?.title)
  } catch {
    return null
  }
}

/** Generation rows from a resumed conversation must not supply the previous turn's model. */
export function readAgyGenerationCheckpoint(cfg: ProfileConfig, sessionId: string, home: string): number {
  if (!/^[\w-]+$/.test(sessionId)) return -1
  const path = agyConversationDb({ ...cfg, configDir: home }, sessionId)
  return withDb(path, (db) => Number(db.prepare('select max(idx) as idx from gen_metadata').get()?.idx ?? -1)) ?? -1
}

export function readAgyLatestModel(cfg: ProfileConfig, sessionId: string, home = expandHome(cfg.configDir), after = -1): string | null {
  if (!/^[\w-]+$/.test(sessionId)) return null
  const path = agyConversationDb({ ...cfg, configDir: home }, sessionId)
  return withDb(path, (db) => {
    const stmt = db.prepare('select data from gen_metadata where idx > ? order by idx desc')
    for (const { data } of stmt.iterate(after)) {
      if (!(data instanceof Uint8Array)) continue
      const value = pbAll(Buffer.from(data), [1, 19])[0]
      const model = Buffer.isBuffer(value) ? cleanModelName(value.toString('utf8')) : null
      if (model) return model
    }
    return null
  })
}

/**
 * Running usage totals of an agy conversation: gen_metadata has one row per model call, its
 * protobuf 1.4 the call's usage (2 uncached input · 3 output incl. thinking · 5 cache read ·
 * 9 thinking, see usage.ts agyFileDays). null: no db / unreadable.
 */
export function readAgyConversationTotals(cfg: ProfileConfig, id: string, home = expandHome(cfg.configDir)): AgyTotals | null {
  if (!/^[\w-]+$/.test(id)) return null
  const path = agyConversationDb({ ...cfg, configDir: home }, id)
  if (!existsSync(path)) return null
  try {
    const rows = withDb(path, (db) => db.prepare('select data from gen_metadata').all() as { data: Uint8Array | null }[])
    if (!rows) return null
    const t: AgyTotals = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
    for (const r of rows) {
      if (!r.data) continue
      const b = Buffer.from(r.data)
      const int = (f: number): number => {
        const v = pbAll(b, [1, 4, f])[0]
        return typeof v === 'number' ? v : 0
      }
      t.input += int(2)
      t.output += int(3)
      t.cacheRead += int(5)
      t.reasoning += int(9)
    }
    return t
  } catch {
    return null
  }
}

export function agyOutcomeReader(cfg: ProfileConfig, id: string, onLog: (text: string) => void, home = expandHome(cfg.configDir)) {
  const path = /^[\w-]+$/.test(id) ? agyConversationDb({ ...cfg, configDir: home }, id) : null

  function read<T>(query: (db: DatabaseSync) => T): T | null {
    if (!path || !existsSync(path)) return null
    try {
      const result = withDb(path, query)
      if (result !== null) return result
    } catch {
      // The result still has a stop reason if the database is unavailable.
    }
    onLog(`[ACP] Could not read agy session steps (${id})\n`)
    return null
  }

  return {
    checkpoint(): number | null {
      if (!path) return null
      if (!existsSync(path)) return -1
      return read((db) => {
        const row = db.prepare('select max(idx) as idx from steps').get()
        return Number(row?.idx ?? -1)
      })
    },
    after(start: number | null): AgyOutcome | null {
      if (start === null) return null
      const last = read((db) => db.prepare('select step_type, substr(step_payload, 1, ?) as payload from steps where idx > ? order by idx desc limit 1').get(MAX_PAYLOAD, start) ?? {})
      if (last?.step_type !== ERROR_MESSAGE) return null
      const payload = last.payload instanceof Uint8Array ? Buffer.from(last.payload).toString('utf8') : String(last.payload ?? '')
      return interpretError(payload, home)
    }
  }
}

function interpretError(payload: string, home: string): AgyOutcome {
  const text = payload.replace(/[^\P{Cc}\n\t]/gu, ' ')
  if (/thinking\.signature:\s*Field required|Invalid `signature` in `thinking` block/i.test(text)) {
    return { error: t('main.acpThinkingHistory'), rateLimited: false }
  }

  const wide = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+|\d{3}[^,\n]*)/s.exec(text)
  const concise = /([A-Z_]+) \(code (\d{3})\): ([^\n]+)/.exec(text)
  const code = wide?.[1] ?? concise?.[2]
  const rateLimited = code === '429' || /\bHTTP\s+429\b|reason\s*:\s*QUOTA_EXHAUSTED|\bRESOURCE_EXHAUSTED\b/i.test(text) || RATE_LIMIT_RE.test(text)
  const readable = wide?.[0] ?? concise?.[0] ?? text.match(/[ -~\p{L}\p{N}]{4,}/gu)?.sort((a, b) => b.length - a.length)[0]
  const error = sanitize(readable ?? '', home).trim().slice(0, 2000) || t('main.acpUpstreamError')
  const reset = resetHint(text)
  return { error: reset ? `${error}\n${reset}` : error, rateLimited, ...(rateLimited ? { resetAt: readRateLimitResetAt(null, text) } : {}) }
}

function resetHint(text: string): string | null {
  const stamp = /\bquotaResetTimeStamp:([^\s\]"',]+)/.exec(text)?.[1]
  const at = parseRateLimitTimestamp(stamp)
  if (at !== null) return t('main.acpResetAt', { time: new Date(at).toISOString() })

  for (const field of ['quotaResetDelay', 'retryDelay'] as const) {
    const duration = new RegExp(`\\b${field}:([^\\s\\]"',]+)`).exec(text)?.[1]
    const ms = duration && parseRateLimitDuration(duration)
    if (ms) return t(field === 'quotaResetDelay' ? 'main.acpResetDelay' : 'main.acpRetryDelay', { seconds: Math.ceil(ms / 1000) })
  }
  return null
}
