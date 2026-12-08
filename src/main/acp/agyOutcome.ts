import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { queryHistory } from '../historySqlite'
import { parseRateLimitDuration, parseRateLimitTimestamp, readRateLimitResetAt } from '@shared/rateLimit'
import { cleanModelName } from '@shared/modelSpec'
import { cleanTitle } from '@shared/markers'
import { expandHome } from '../profiles'
import type { ProfileConfig } from '@shared/types'
import { RATE_LIMIT_RE } from '../provider/stream'
import { agyConversationDb, pbAll } from '../history'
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

export async function readAgyConversationTitle(cfg: ProfileConfig, id: string, home = expandHome(cfg.configDir)): Promise<string | null> {
  if (!/^[\w-]+$/.test(id)) return null
  const path = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  const rows = await queryHistory<[{ title?: unknown } | null]>(path, [
    { sql: 'select title from conversation_summaries where conversation_id = ?', args: [id], first: true }
  ])
  return cleanTitle(rows?.[0]?.title)
}

/** Generation rows from a resumed conversation must not supply the previous turn's model. */
export async function readAgyGenerationCheckpoint(cfg: ProfileConfig, sessionId: string, home: string): Promise<number> {
  if (!/^[\w-]+$/.test(sessionId)) return -1
  const path = agyConversationDb({ ...cfg, configDir: home }, sessionId)
  const rows = await queryHistory<[{ idx?: number } | null]>(path, [
    { sql: 'select max(idx) as idx from gen_metadata', first: true }
  ])
  return Number(rows?.[0]?.idx ?? -1)
}

type GenerationRows = [{ data: Uint8Array | null }[]]

export async function readAgyLatestModel(cfg: ProfileConfig, sessionId: string, home = expandHome(cfg.configDir), after = -1): Promise<string | null> {
  if (!/^[\w-]+$/.test(sessionId)) return null
  const path = agyConversationDb({ ...cfg, configDir: home }, sessionId)
  const rows = await queryHistory<GenerationRows>(path, [
    { sql: 'select data from gen_metadata where idx > ? order by idx desc', args: [after] }
  ])
  for (const { data } of rows?.[0] ?? []) {
    if (!data) continue
    const value = pbAll(Buffer.from(data), [1, 19])[0]
    const model = Buffer.isBuffer(value) ? cleanModelName(value.toString('utf8')) : null
    if (model) return model
  }
  return null
}

/** Sum the usage of the model calls recorded before the current turn. */
export async function readAgyConversationTotals(cfg: ProfileConfig, id: string, home = expandHome(cfg.configDir)): Promise<AgyTotals | null> {
  if (!/^[\w-]+$/.test(id)) return null
  const path = agyConversationDb({ ...cfg, configDir: home }, id)
  const rows = await queryHistory<GenerationRows>(path, [{ sql: 'select data from gen_metadata' }])
  if (!rows) return null
  const totals: AgyTotals = { input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  for (const { data } of rows[0]) {
    if (!data) continue
    const b = Buffer.from(data)
    const int = (field: number): number => {
      const value = pbAll(b, [1, 4, field])[0]
      return typeof value === 'number' ? value : 0
    }
    totals.input += int(2)
    totals.output += int(3)
    totals.cacheRead += int(5)
    totals.reasoning += int(9)
  }
  return totals
}

export function agyOutcomeReader(cfg: ProfileConfig, id: string, onLog: (text: string) => void, home = expandHome(cfg.configDir)) {
  const path = /^[\w-]+$/.test(id) ? agyConversationDb({ ...cfg, configDir: home }, id) : null
  const exists = (file: string) => access(file).then(() => true, () => false)

  return {
    async checkpoint(): Promise<number | null> {
      if (!path) return null
      if (!await exists(path)) return -1
      const rows = await queryHistory<[{ idx?: number } | null]>(path, [
        { sql: 'select max(idx) as idx from steps', first: true }
      ])
      if (rows) return Number(rows[0]?.idx ?? -1)
      onLog(`[ACP] Could not read agy session steps (${id})\n`)
      return null
    },
    async after(start: number | null): Promise<AgyOutcome | null> {
      if (!path || start === null || !await exists(path)) return null
      const rows = await queryHistory<[{ step_type: number; payload: Uint8Array | string | null } | null]>(path, [{
        sql: 'select step_type, substr(step_payload, 1, ?) as payload from steps where idx > ? order by idx desc limit 1',
        args: [MAX_PAYLOAD, start], first: true
      }])
      if (!rows) onLog(`[ACP] Could not read agy session steps (${id})\n`)
      const last = rows?.[0]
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
