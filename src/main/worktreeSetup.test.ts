import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getSetupCommand, runSetupCommand, setSetupCommand, SETUP_SETTINGS_KEY } from './worktreeSetup'

let base: string
let settings: Record<string, unknown>
const io = {
  read: () => settings,
  write: (patch: Record<string, unknown>) => { settings = { ...settings, ...patch } }
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'as-wt-setup-')))
  settings = { other: 1 }
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('worktree setup command settings', () => {
  it('stores one command per project, keyed by its real path', () => {
    const a = join(base, 'a')
    const b = join(base, 'b')
    mkdirSync(a)
    mkdirSync(b)
    symlinkSync(a, join(base, 'link'))
    expect(getSetupCommand(io, a)).toBe('')
    expect(setSetupCommand(io, a, '  pnpm install --offline  ')).toBe('pnpm install --offline')
    expect(getSetupCommand(io, join(base, 'link'))).toBe('pnpm install --offline')
    expect(getSetupCommand(io, b)).toBe('')
    expect(settings.other).toBe(1)
    setSetupCommand(io, a, '')
    expect(settings[SETUP_SETTINGS_KEY]).toEqual({})
  })

  it('rejects missing folders, overlong commands and malformed stored values', () => {
    expect(() => setSetupCommand(io, join(base, 'missing'), 'x')).toThrow()
    expect(() => setSetupCommand(io, base, 'x'.repeat(1001))).toThrow()
    settings = { [SETUP_SETTINGS_KEY]: { [base]: 42, relative: 'x' } }
    expect(getSetupCommand(io, base)).toBe('')
    settings = { [SETUP_SETTINGS_KEY]: 'nope' }
    expect(getSetupCommand(io, base)).toBe('')
  })
})

describe('runSetupCommand', () => {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' }

  it('runs in the worktree folder and writes an ignored log', async () => {
    const r = await runSetupCommand({ command: 'pwd; echo hello >&2', cwd: base, env })
    expect(r).toMatchObject({ ok: true, exitCode: 0, timedOut: false, stopped: false })
    expect(r.tail).toContain(base)
    expect(r.tail).toContain('hello')
    expect(readFileSync(r.logPath, 'utf8')).toContain('$ pwd; echo hello >&2')
    expect(readFileSync(join(base, '.agentswitch', '.gitignore'), 'utf8')).toBe('*\n')
  })

  it('reports a failing exit code with the last lines', async () => {
    const r = await runSetupCommand({ command: 'for i in $(seq 1 30); do echo line$i; done; exit 3', cwd: base, env })
    expect(r).toMatchObject({ ok: false, exitCode: 3 })
    expect(r.tail.split('\n')).toHaveLength(12)
    expect(r.tail.endsWith('line30')).toBe(true)
  })

  it('kills the command (and its children) on timeout or stop', async () => {
    const timed = await runSetupCommand({ command: 'sleep 30 & wait', cwd: base, env, timeoutMs: 200 })
    expect(timed).toMatchObject({ ok: false, timedOut: true })
    expect(timed.ms).toBeLessThan(5000)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 200)
    const stopped = await runSetupCommand({ command: 'sleep 30', cwd: base, env, signal: controller.signal })
    expect(stopped).toMatchObject({ ok: false, stopped: true })
  })
})
