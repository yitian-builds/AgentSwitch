import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Earlier auto-compaction for long chats, so a conversation compacts around 147k–150k instead of
 * rolling to ~367k (Claude's default on a 400k window) and paying the long-context tier on every
 * request. The user's own configuration always wins; `compactGuard: false` in settings.json turns
 * the whole thing off.
 *
 * Claude Code (measured on 2.1.340 with `/context`): compaction fires at the window minus a fixed
 * 33k buffer, so CLAUDE_CODE_AUTO_COMPACT_WINDOW=180000 compacts at 147k. CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
 * only lowers that point (85% of 180k = 153k changes nothing), so it is not set.
 */
export const CLAUDE_COMPACT_WINDOW = 180_000
export const CODEX_COMPACT_LIMIT = 150_000
export const CODEX_PROJECT_DOC_MAX_BYTES = 16_384
export const AGY_COMPACT_LIMIT = 150_000

const CLAUDE_USER_KEYS = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']

/**
 * Env to add to a Claude run. `env` is the env the CLI would otherwise start with (shell + account
 * extra env); `settings` is the account's settings.json. Any compaction setting of the user's skips it.
 */
export function claudeCompactEnv(env: Record<string, string | undefined>, settings: unknown, enabled = true): Record<string, string> {
  if (!enabled) return {}
  if (CLAUDE_USER_KEYS.some((k) => env[k] !== undefined && env[k] !== '')) return {}
  if (settings && typeof settings === 'object') {
    const s = settings as Record<string, unknown>
    if (s.autoCompactWindow !== undefined || s.autoCompactEnabled === false) return {}
    const se = s.env
    if (se && typeof se === 'object' && CLAUDE_USER_KEYS.some((k) => k in (se as object))) return {}
  }
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(CLAUDE_COMPACT_WINDOW) }
}

/** Top-level keys set in codex config.toml (user's own choices win over AgentSwitch's overrides). */
export function codexTopKeys(codexHome: string): Set<string> {
  const out = new Set<string>()
  try {
    for (const line of readFileSync(join(codexHome, 'config.toml'), 'utf8').split('\n')) {
      const l = line.trim()
      if (l.startsWith('[')) break
      const m = /^([\w-]+)\s*=/.exec(l)
      if (m) out.add(m[1])
    }
  } catch {
    /* no config */
  }
  return out
}

/** Codex: `model_auto_compact_token_limit`, unless config.toml already sets it at the top level. */
export function codexCompactLimit(topKeys: Set<string>, enabled = true): number | null {
  if (!enabled || topKeys.has('model_auto_compact_token_limit')) return null
  return CODEX_COMPACT_LIMIT
}

/** Codex: `project_doc_max_bytes` (16 KiB instead of 32 KiB default), unless config.toml already sets it. */
export function codexProjectDocMaxBytes(topKeys: Set<string>, enabled = true): number | null {
  if (!enabled || topKeys.has('project_doc_max_bytes')) return null
  return CODEX_PROJECT_DOC_MAX_BYTES
}

/** agy (>= 1.5.15): AGY_CLI_AUTO_COMPACT_OVERRIDE takes a token count, `800K` / `0.5M`, or `80%`. */
export function agyCompactEnv(env: Record<string, string | undefined>, enabled = true): Record<string, string> {
  if (!enabled || (env.AGY_CLI_AUTO_COMPACT_OVERRIDE !== undefined && env.AGY_CLI_AUTO_COMPACT_OVERRIDE !== '')) return {}
  return { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(AGY_COMPACT_LIMIT) }
}
