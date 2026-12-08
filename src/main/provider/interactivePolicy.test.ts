import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProfileConfig } from '@shared/types'
import type { RunSpec } from './types'

const dirs = vi.hoisted(() => ({ claude: '' }))
vi.mock('../i18n', () => ({ t: (key: string) => key }))
vi.mock('../models', () => ({ claudeConfigDir: () => dirs.claude, resolveRunModel: (_c: unknown, f: unknown, m: unknown) => f ?? m, codexDefaultModel: () => null, readCodexConfig: () => ({}) }))
vi.mock('../attachmentInline', () => ({ prepareAdapterPrompt: (s: RunSpec) => s.prompt }))
vi.mock('../threadHistoryConfig', () => ({ threadHistoryArgs: () => [] }))

const { claudeAdapter } = await import('./claude')
const { codexRunPolicy } = await import('./codex')

/** Permission behaviour when approvals can be answered in the chat (stream-json / app-server) vs one-shot runs. */
describe('interactive permission policy', () => {
  let root: string
  const cfg = (autoApprove: ProfileConfig['autoApprove']) => ({ id: 'p', kind: 'claude', name: 'x', autoApprove, configDir: '~/.c', extraEnv: {} }) as unknown as ProfileConfig
  const spec = (autoApprove: ProfileConfig['autoApprove'], extra: Partial<RunSpec> = {}) =>
    ({ cfg: cfg(autoApprove), model: null, prompt: 'hi', system: null, cwd: join(root, 'proj'), images: [], resume: null, outDir: root, ...extra }) as RunSpec
  const mode = (args: string[]) => args[args.indexOf('--permission-mode') + 1]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'policy-'))
    dirs.claude = join(root, 'claude')
    mkdirSync(dirs.claude)
    mkdirSync(join(root, 'proj'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('keeps Claude ask-modes only when prompts reach the user', () => {
    writeFileSync(join(dirs.claude, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'default' } }))
    expect(mode(claudeAdapter(spec('cli')).args)).toBe('auto')
    expect(mode(claudeAdapter(spec('cli'), Date.now(), { interactive: true }).args)).toBe('default')
    writeFileSync(join(dirs.claude, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }))
    expect(mode(claudeAdapter(spec('cli'), Date.now(), { interactive: true }).args)).toBe('acceptEdits')
    expect(mode(claudeAdapter(spec('full'), Date.now(), { interactive: true }).args)).toBe('bypassPermissions')
    expect(mode(claudeAdapter(spec('cli', { readOnly: true }), Date.now(), { interactive: true }).args)).toBe('plan')
  })

  it('lets sandboxed Codex ask (on-request) only on app-server', () => {
    const home = join(root, 'codex')
    mkdirSync(home)
    expect(codexRunPolicy(spec('cli'), home)).toEqual({ sandbox: 'workspace-write', approval: 'never' })
    expect(codexRunPolicy(spec('cli'), home, true)).toEqual({ sandbox: 'workspace-write', approval: 'on-request' })
    expect(codexRunPolicy(spec('edits'), home, true)).toEqual({ sandbox: 'workspace-write', approval: 'on-request' })
    expect(codexRunPolicy(spec('full'), home, true)).toEqual({ sandbox: 'danger-full-access', approval: 'never' })
    expect(codexRunPolicy(spec('cli', { readOnly: true }), home, true)).toEqual({ sandbox: 'read-only', approval: 'never' })
    // the user's own approval_policy wins under "CLI default"
    writeFileSync(join(home, 'config.toml'), 'approval_policy = "untrusted"\n')
    expect(codexRunPolicy(spec('cli'), home, true)).toEqual({ sandbox: 'workspace-write', approval: null })
  })
})
