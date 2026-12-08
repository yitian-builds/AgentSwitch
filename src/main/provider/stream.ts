import type { AgentEvent, AutoApprove } from '@shared/types'
import { readRateLimitResetAt } from '@shared/rateLimit'
import { t } from '../i18n'
import { prepareAdapterPrompt } from '../attachmentInline'
import type { Emit, RunSpec } from './types'

/** Helpers shared by every provider's event normalisation. */

export const RATE_LIMIT_RE = /rate[ _-]?limit(ed)?|usage[ _-]limit|too many requests|quota[ _-](?:exceeded|exhausted)|RESOURCE_EXHAUSTED|hit your limit|\bHTTP\s*429\b/i

export function emitLimitError(emit: Emit, message: string, payload?: unknown, code?: unknown): void {
  if (String(code) !== '429' && !RATE_LIMIT_RE.test(`${message} ${typeof code === 'string' ? code : ''}`)) return
  emit({ t: 'rate_limited', resetAt: readRateLimitResetAt(payload, message), reason: 'rate_limited' })
}

export const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg)$/i

export const full = (s: RunSpec, prompt = prepareAdapterPrompt(s)): string => (s.system ? `${s.system}\n\n---\n\n${prompt}` : prompt)

// ---- payload helpers -----------------------------------------------------------------------

const MAX_OUT = 8 * 1024
export const MAX_IN = 4 * 1024
const MAX_OTHER = 4 * 1024

/** Keeps head and tail of long text (command output is most useful at both ends). */
export function capText(v: unknown, max = MAX_OUT): string {
  const s = typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v, null, 2)
  if (s.length <= max) return s
  const half = Math.floor(max / 2)
  return `${s.slice(0, half)}\n${t('main.omitted', { n: s.length - max })}\n${s.slice(-half)}`
}

export const capJson = (v: unknown, max = MAX_IN): string => capText(typeof v === 'string' ? v : JSON.stringify(v, null, 2), max)

export const other = (kind: string, payload: unknown): AgentEvent => ({ t: 'other_event', kind, payload: capText(payload, MAX_OTHER) })

/** Text of an Anthropic tool_result content (string or content blocks). */
export function resultText(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === 'text' ? b.text : b?.type === 'image' ? t('main.image') : JSON.stringify(b))).join('\n')
  return c === undefined || c === null ? '' : JSON.stringify(c)
}

/** Whole-file "created" diff. */
export function createdDiff(file: string, content: string): string {
  const lines = content.replace(/\n$/, '').split('\n')
  return capText([`--- /dev/null`, `+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => '+' + l)].join('\n') + '\n', 16 * 1024)
}

/** `/bin/zsh -lc "cmd"` → `cmd` (codex wraps every command in a login shell). */
export function unwrapShell(cmd: string): string {
  const m = /^\/bin\/(?:ba|z)?sh -lc (?:(["'])([\s\S]*)\1|([^"'\s][\s\S]*))$/.exec(cmd.trim())
  if (!m) return cmd
  if (m[3] !== undefined) return m[3]
  return m[1] === '"' ? m[2].replace(/\\(["\\$`])/g, '$1') : m[2]
}

export function deniedText(tools: string[], level: AutoApprove): string {
  const names = [...new Set(tools)].join(t('common.listSep'))
  return level === 'full'
    ? t('main.deniedTools', { n: tools.length, names })
    : level === 'cli'
      ? t('main.deniedByCli', { n: tools.length, names })
      : t('main.deniedByEdits', { n: tools.length, names })
}
