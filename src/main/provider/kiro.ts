import { splitSpec, cleanModelName } from '@shared/modelSpec'
import type { ProfileConfig } from '@shared/types'
import { cliVersion } from '../profiles'
import { t } from '../i18n'
import { kiroRedactor } from '../kiro'
import { kiroTurnEvents } from '../acp/kiroSession'
import { full } from './stream'
import type { Emit, Log, RunHandle, RunResult, RunSpec, StreamAdapter } from './types'
import { runPrintAgent, type PrintDriver } from './printRuntime'

/** Kiro print mode: `kiro chat --no-interactive --output-format stream-json`. */

export function kiroAdapter(spec: RunSpec, startedAt = Date.now(), key?: string, v3 = false): StreamAdapter {
  const redact = kiroRedactor(key)
  const { model, effort } = splitSpec(spec.model || spec.cfg.defaultModel, 'kiro')
  const args = ['chat', '--no-interactive', '--output-format', 'stream-json']
  if (v3) args.push('--v3')
  if (spec.resume) args.push('--resume-id', spec.resume)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (!spec.readOnly && spec.cfg.autoApprove === 'full' && !spec.ephemeralProbe) args.push('--trust-all-tools')
  else args.push('--trust-tools=')
  const prompt = full(spec)
  let id = spec.resume
  let selectedModel = model
  let emitEvent: Emit = () => {}
  let textSeen = false
  let result: ReturnType<StreamAdapter['result']> = null
  const events = kiroTurnEvents((event) => {
    if (event.t === 'text') textSeen = true
    emitEvent(event)
  }, key)
  return {
    args, stdin: prompt, sessionId: () => id, model: () => selectedModel, result: () => result,
    onLine(record, emit) {
      emitEvent = emit
      const data = record?.data ?? record?.params ?? record
      if (!data || typeof data !== 'object') return
      if (typeof data.sessionId === 'string' && data.sessionId && (id !== data.sessionId || record.type === 'runStarted')) {
        id = redact(data.sessionId)
        emit({ t: 'session', id, model: selectedModel })
      }
      selectedModel = cleanModelName(typeof (data.modelId ?? data.model) === 'string' ? redact(data.modelId ?? data.model) : null) ?? selectedModel
      const update = data.update ?? (data.sessionUpdate ? data : null)
      if (update && typeof update === 'object') events.update(update)
      if (record.type === 'runError') {
        result = { ok: false, error: typeof data.message === 'string' ? redact(data.message) : t('main.kiroRunFailed') }
      }
      if (record.type === 'runInterrupted') result = { ok: false, error: t('main.acpStopReason', { reason: 'cancelled' }) }
      if (record.type !== 'runFinished') return
      if (!textSeen && typeof data.finalText === 'string' && data.finalText) {
        events.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: data.finalText } })
      }
      selectedModel = events.model() ?? selectedModel
      const usage = events.finish(data, prompt)
      emit({ t: 'usage', usage })
      const ok = !data.stopReason || data.stopReason === 'end_turn'
      if (ok) emit({ t: 'request_usage', model: selectedModel, usage, startedAt, firstTokenAt: events.firstTokenAt(), endedAt: Date.now(), streaming: true, rawUsage: usage })
      result = { ok, error: ok ? null : t('main.acpStopReason', { reason: redact(String(data.stopReason)) }) }
    }
  }
}

export function runKiroPrintAgent(spec: RunSpec, cfg: ProfileConfig, emit: Emit, onLog: Log): RunHandle {
  let stopped = false
  let active: RunHandle | undefined
  const done = Promise.resolve().then(() => cliVersion('kiro')).catch(() => null).then((version): Promise<RunResult> | RunResult => {
    if (stopped) return { ok: false, stopped, text: '', sessionId: spec.resume, model: spec.model, error: null, rateLimited: false }
    active = runPrintAgent(spec, cfg, emit, onLog, kiroPrintDriver(Number(version?.split('.')[0]) >= 3))
    return active.done
  })
  return { done, kill(force) { stopped = true; active?.kill(force) } }
}

export function kiroPrintDriver(v3: boolean): PrintDriver {
  return {
    open: (spec, cfg, env, startedAt) => {
      const redact = kiroRedactor(env.KIRO_API_KEY)
      return {
        adapter: kiroAdapter({ ...spec, cfg }, startedAt, env.KIRO_API_KEY, v3),
        redact,
        preflight: () => (cfg.apiKey && !env.KIRO_API_KEY ? t('main.kiroNoKey') : null),
        privateLogs: true,
        flushTrailingLine: true,
        stderrTail: 65536,
        requireCleanExit: true,
        mapError: redact
      }
    }
  }
}
