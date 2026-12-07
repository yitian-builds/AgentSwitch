import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  detectKiroBinary,
  extractLastPtyErrorLine,
  extractLatestPtyRunOutput,
  isKiroAlreadyLoggedInOutput,
  isKiroExplicitlyLoggedOut,
  KIRO_WHOAMI_RETRY_DELAYS_MS,
  kiroProfileLockKey,
  kiroRedactor,
  kiroSecretStream,
  parseKiroVersion,
  parseKiroWhoami,
  probeKiroWhoami,
  reconcileKiroIdentityProbe,
  withKiroProfileLock
} from './kiro'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentswitch-kiro-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Kiro CLI detection', () => {
  it('checks executable paths under HOME before PATH', () => {
    const home = tempDir()
    const local = join(home, '.local', 'bin')
    const kiro = join(home, '.kiro', 'bin')
    const path = join(home, 'path')
    for (const dir of [local, kiro, path]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'kiro-cli'), '#!/bin/sh\n', { mode: 0o755 })
    }
    expect(detectKiroBinary(path, home)).toBe(join(local, 'kiro-cli'))
    chmodSync(join(local, 'kiro-cli'), 0o644)
    expect(detectKiroBinary(path, home)).toBe(join(kiro, 'kiro-cli'))
  })

  it('parses versions and rejects unrelated stdout', () => {
    expect(parseKiroVersion('kiro-cli 3.8.0\n')).toBe('3.8.0')
    expect(parseKiroVersion('kiro-cli v3.8.0-beta.1')).toBe('3.8.0-beta.1')
    expect(parseKiroVersion('update available 3.8.0')).toBeNull()
  })
})

describe('Kiro identity', () => {
  it('reads both signed-in and signed-out JSON and plain output', () => {
    const signedOut = { loggedIn: false, email: null, authType: null }
    expect(parseKiroWhoami('{"account":null}')).toEqual(signedOut)
    expect(parseKiroWhoami('Not logged in')).toEqual(signedOut)
    expect(parseKiroWhoami('{"account":{"email":"dev@example.test","authMethod":"Builder ID"}}'))
      .toEqual({ loggedIn: true, email: 'dev@example.test', authType: 'Builder ID' })
    expect(parseKiroWhoami('{"account":{"accountType":"IamIdentityCenter","email":"dev@example.test"}}'))
      .toEqual({ loggedIn: true, email: 'dev@example.test', authType: 'IAM Identity Center' })
    expect(parseKiroWhoami('Signed in as dev@example.test using GitHub'))
      .toEqual({ loggedIn: true, email: 'dev@example.test', authType: 'GitHub' })
  })

  it('uses plain whoami on a CLI that rejects --format', async () => {
    const bin = join(tempDir(), 'kiro-cli')
    writeFileSync(bin, '#!/bin/sh\n[ "$2" = "--format" ] && exit 2\nprintf "Logged in as qa@example.test via Google\\n"\n', { mode: 0o755 })
    expect(await probeKiroWhoami(bin, {})).toEqual({ loggedIn: true, email: 'qa@example.test', authType: 'Google' })
  })

  it('redacts saved and recognizable Kiro keys', () => {
    expect(kiroRedactor('local-key')('local-key ksk_example999')).toBe('[redacted] [redacted]')
    const stream = kiroSecretStream('ksk_test_secret')
    expect(stream.push('value=ksk_t')).toBe('value=')
    expect(stream.push('est_secret done')).toBe('[redacted] done')
    expect(stream.flush()).toBe('')
  })

  it('retries transient SQLite lock / timeout failures with 500ms & 1000ms backoff and recovers', async () => {
    const delays: number[] = []
    let calls = 0
    const runCommand = vi.fn(async () => {
      calls++
      if (calls === 1) return { ok: false, code: 1, stdout: '', stderr: 'Error: database is locked (data.sqlite3)' }
      if (calls === 2) return { ok: false, code: null, stdout: '', stderr: 'Command timed out' }
      return { ok: true, code: 0, stdout: '{"account":{"email":"dev@example.test","authMethod":"Builder ID"}}', stderr: '' }
    })

    const res = await probeKiroWhoami('/usr/local/bin/kiro-cli', { KIRO_HOME: tempDir() }, {
      sleep: async (ms) => { delays.push(ms) },
      runCommand
    })

    expect(res).toEqual({ loggedIn: true, email: 'dev@example.test', authType: 'Builder ID' })
    expect(delays).toEqual([...KIRO_WHOAMI_RETRY_DELAYS_MS])
    expect(runCommand).toHaveBeenCalledTimes(3)
  })

  it('returns null on persistent transient failures and preserves previous logged-in state', async () => {
    const delays: number[] = []
    const runCommand = vi.fn(async () => ({
      ok: false,
      code: 1,
      stdout: '',
      stderr: 'sqlite error: database is locked'
    }))

    const probed = await probeKiroWhoami('/usr/local/bin/kiro-cli', { KIRO_HOME: tempDir() }, {
      sleep: async (ms) => { delays.push(ms) },
      runCommand
    })

    expect(probed).toBeNull()
    expect(delays).toEqual([500, 1000])
    expect(runCommand).toHaveBeenCalledTimes(3)

    const prev = { loggedIn: true, email: 'dev@example.test', authType: 'Builder ID' }
    expect(reconcileKiroIdentityProbe(prev, probed)).toEqual({
      identity: prev,
      probeTimedOut: true
    })
    expect(reconcileKiroIdentityProbe(prev, { loggedIn: true, email: 'dev@example.test', authType: 'Builder ID' })).toEqual({
      identity: prev,
      probeTimedOut: false
    })
  })

  it('marks logged out immediately without retrying ONLY on explicit unauthenticated output', async () => {
    expect(isKiroExplicitlyLoggedOut('Error: database is locked')).toBe(false)
    expect(isKiroExplicitlyLoggedOut('Not logged in')).toBe(true)
    expect(isKiroExplicitlyLoggedOut('Error: login required')).toBe(true)
    expect(isKiroExplicitlyLoggedOut('unauthenticated')).toBe(true)

    const delays: number[] = []
    const runCommand = vi.fn(async () => ({
      ok: false,
      code: 1,
      stdout: '',
      stderr: 'Error: not logged in. Run kiro-cli login.'
    }))

    const res = await probeKiroWhoami('/usr/local/bin/kiro-cli', { KIRO_HOME: tempDir() }, {
      sleep: async (ms) => { delays.push(ms) },
      runCommand
    })

    expect(res).toEqual({ loggedIn: false, email: null, authType: null })
    expect(delays).toEqual([])
    expect(runCommand).toHaveBeenCalledTimes(1)
  })

  it('detects Already logged in output and extracts the last key error line from PTY scrollback', () => {
    expect(isKiroAlreadyLoggedInOutput('\x1b[31merror: Already logged in as dev@example.test\x1b[0m')).toBe(true)
    expect(isKiroAlreadyLoggedInOutput('Not logged in')).toBe(false)

    const raw = [
      '── [kiro-1] login: /bin/zsh "-fc" "kiro-cli login"',
      '   env: KIRO_HOME=/Users/me/.kiro',
      '   cwd: /Users/me',
      'error: old failure from earlier run',
      '── [kiro-1] process exited (code 1)',
      '── [kiro-1] login: /bin/zsh "-fc" "kiro-cli login"',
      '   env: KIRO_HOME=/Users/me/.kiro',
      '   cwd: /Users/me',
      '\x1b[31merror: Already logged in, please logout with kiro-cli logout first\x1b[0m',
      '── [kiro-1] process exited (code 1)'
    ].join('\r\n')

    expect(extractLatestPtyRunOutput(raw)).toBe('error: Already logged in, please logout with kiro-cli logout first')
    expect(extractLastPtyErrorLine(raw)).toBe('error: Already logged in, please logout with kiro-cli logout first')
  })

  it('serializes concurrent operations on the same Kiro profile lock key and deduplicates in-flight whoami probes', async () => {
    const dir = tempDir()
    expect(kiroProfileLockKey({ KIRO_HOME: dir })).toBe(kiroProfileLockKey(dir))

    let active = 0
    let maxActive = 0
    const order: string[] = []
    const work = (label: string, ms: number) =>
      withKiroProfileLock({ KIRO_HOME: dir }, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        order.push(`start:${label}`)
        await new Promise((r) => setTimeout(r, ms))
        order.push(`end:${label}`)
        active--
      })

    await Promise.all([work('whoami', 30), work('usage', 20)])
    expect(maxActive).toBe(1)
    expect(order).toEqual(['start:whoami', 'end:whoami', 'start:usage', 'end:usage'])

    // In-flight deduplication for probeKiroWhoami
    const runCommand = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20))
      return { ok: true, code: 0, stdout: '{"account":{"email":"dedupe@example.test"}}', stderr: '' }
    })
    const [a, b] = await Promise.all([
      probeKiroWhoami('/usr/local/bin/kiro-cli', { KIRO_HOME: dir }, { dedupe: true, runCommand }),
      probeKiroWhoami('/usr/local/bin/kiro-cli', { KIRO_HOME: dir }, { dedupe: true, runCommand })
    ])
    expect(a).toEqual({ loggedIn: true, email: 'dedupe@example.test', authType: null })
    expect(b).toEqual(a)
    expect(runCommand).toHaveBeenCalledTimes(1)
  })
})
