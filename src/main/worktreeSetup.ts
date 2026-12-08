import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { WorktreeSetupResult } from '@shared/types'

/**
 * Per-project "worktree setup" command (e.g. `pnpm install --offline`), run in a chat's worktree right
 * after it is created or rebuilt, so the agent finds dependencies that Git doesn't track.
 *
 * The command is only ever set by the user on the Mac (settings.json, keyed by the project's real path);
 * nothing in the repo or from a paired device can set it.
 */

export const SETUP_SETTINGS_KEY = 'worktreeSetup'
export const SETUP_MAX_LENGTH = 1000
export const SETUP_TIMEOUT_MS = 10 * 60_000
const TAIL_LINES = 12
const LOG_LIMIT = 2 * 1024 * 1024

export interface SetupSettingsIO {
  read: () => Record<string, unknown>
  write: (patch: Record<string, unknown>) => void
}

/** Settings key for a project: its real path, so symlinked and direct paths share one command. */
export function setupKey(projectDir: string): string | null {
  if (!isAbsolute(projectDir)) return null
  try {
    return realpathSync(projectDir)
  } catch {
    return null
  }
}

function commands(io: SetupSettingsIO): Record<string, string> {
  const raw = io.read()[SETUP_SETTINGS_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>))
    if (typeof v === 'string' && v.trim() && isAbsolute(k)) out[k] = v
  return out
}

export function getSetupCommand(io: SetupSettingsIO, projectDir: string): string {
  const key = setupKey(projectDir)
  return key ? commands(io)[key] ?? '' : ''
}

/** Empty clears it. Throws on a command that is too long or has a NUL byte. */
export function setSetupCommand(io: SetupSettingsIO, projectDir: string, command: string): string {
  const key = setupKey(projectDir)
  if (!key) throw new Error('Project folder not found')
  const value = command.trim()
  if (value.length > SETUP_MAX_LENGTH || value.includes('\0')) throw new Error('Invalid setup command')
  const all = commands(io)
  if (value) all[key] = value
  else delete all[key]
  io.write({ [SETUP_SETTINGS_KEY]: all })
  return value
}

export interface RunSetupOptions {
  command: string
  /** Where to run it: the chat's working folder inside its worktree. */
  cwd: string
  env: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

/** Runs the command with the user's login PATH under zsh; never throws. Output goes to `.agentswitch/worktree-setup.log`. */
export async function runSetupCommand(options: RunSetupOptions): Promise<WorktreeSetupResult> {
  const { command, cwd } = options
  const logDir = join(cwd, '.agentswitch')
  const logPath = join(logDir, 'worktree-setup.log')
  const started = Date.now()
  let output = ''
  const append = (chunk: Buffer | string): void => {
    output += chunk.toString()
    if (output.length > LOG_LIMIT) output = output.slice(-LOG_LIMIT)
  }
  const result = await new Promise<{ exitCode: number | null; timedOut: boolean; stopped: boolean }>((resolve) => {
    let timedOut = false
    let stopped = false
    let child: ReturnType<typeof spawn>
    try {
      // Own process group so a timeout or stop also ends whatever the command started (pnpm → node …).
      child = spawn('/bin/zsh', ['-c', command], { cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      append(String(error))
      resolve({ exitCode: null, timedOut, stopped })
      return
    }
    const kill = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch { /* already gone */ }
      }, 3000).unref()
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, options.timeoutMs ?? SETUP_TIMEOUT_MS)
    const onAbort = (): void => { stopped = true; kill() }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error) => append(`\n${String(error)}\n`))
    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode: code, timedOut, stopped })
    })
  })
  // The folder ignores itself, so the log never shows up in the chat's changes.
  await mkdir(logDir, { recursive: true }).catch(() => {})
  await writeFile(join(logDir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {})
  await writeFile(logPath, `$ ${command}\n\n${output}`).catch(() => {})
  const tail = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trimEnd().split('\n').slice(-TAIL_LINES).join('\n')
  return {
    command,
    ok: result.exitCode === 0 && !result.timedOut && !result.stopped,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    stopped: result.stopped,
    ms: Date.now() - started,
    logPath,
    tail
  }
}
