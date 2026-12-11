import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agyCompactEnv, claudeCompactEnv, CODEX_PROJECT_DOC_MAX_BYTES, codexCompactLimit, codexProjectDocMaxBytes, codexTopKeys } from './compactGuard'

describe('claudeCompactEnv', () => {
  it('caps the window at 180k so compaction lands at 147k', () => {
    expect(claudeCompactEnv({}, null)).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '180000' })
  })

  it.each([
    [{ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }, null],
    [{ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' }, null],
    [{ DISABLE_AUTO_COMPACT: '1' }, null],
    [{}, { autoCompactWindow: 500_000 }],
    [{}, { autoCompactEnabled: false }],
    [{}, { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' } }]
  ])('respects the user setting %j / %j', (env, settings) => {
    expect(claudeCompactEnv(env, settings)).toEqual({})
  })

  it('is off when the switch is off', () => {
    expect(claudeCompactEnv({}, null, false)).toEqual({})
  })
})

describe('codex and agy compaction', () => {
  it('reads top-level config.toml keys and keeps the user limit', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-compact-'))
    try {
      writeFileSync(join(home, 'config.toml'), 'model = "x"\nmodel_auto_compact_token_limit = 90000\n[profiles.a]\nsandbox_mode = "x"\n')
      const keys = codexTopKeys(home)
      expect([...keys]).toEqual(['model', 'model_auto_compact_token_limit'])
      expect(codexCompactLimit(keys)).toBeNull()
      expect(codexCompactLimit(codexTopKeys(join(home, 'missing')))).toBe(150_000)
      expect(codexCompactLimit(new Set(), false)).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('sets agy to 150k unless the user already overrides it', () => {
    expect(agyCompactEnv({})).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '150000' })
    expect(agyCompactEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%' })).toEqual({})
    expect(agyCompactEnv({}, false)).toEqual({})
  })

  it('caps Codex project_doc_max_bytes at 16KB unless the user configured it', () => {
    expect(codexProjectDocMaxBytes(new Set())).toBe(CODEX_PROJECT_DOC_MAX_BYTES)
    expect(codexProjectDocMaxBytes(new Set(['project_doc_max_bytes']))).toBeNull()
    expect(codexProjectDocMaxBytes(new Set(), false)).toBeNull()
  })
})
