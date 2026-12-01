import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectKiroBinary, kiroRedactor, kiroSecretStream, parseKiroVersion, parseKiroWhoami, probeKiroWhoami } from './kiro'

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
})
