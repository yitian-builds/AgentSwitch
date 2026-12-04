import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { extOverview, prepareRuleTarget } from './extensions'

const fixture = vi.hoisted(() => ({ root: '', reasonixHome: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }))
vi.mock('./profiles', () => ({
  getConfig: (id: string) => ({ id, kind: 'reasonix', configDir: '/unused', extraEnv: { REASONIX_HOME: fixture.reasonixHome } }),
  resolveProfileDir: (cfg: { extraEnv: { REASONIX_HOME: string } }) => cfg.extraEnv.REASONIX_HOME
}))

fixture.root = mkdtempSync(join(tmpdir(), 'agentswitch-reasonix-ext-'))
fixture.reasonixHome = join(fixture.root, 'custom-reasonix')
afterAll(() => rmSync(fixture.root, { force: true, recursive: true }))

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

describe('Reasonix extension discovery', () => {
  it('lists global and project skills, runAs subagents, MCP servers, rules, and hooks', async () => {
    const project = join(fixture.root, 'project')

    // Global skills & subagents
    write(join(fixture.reasonixHome, 'skills', 'global-skill', 'SKILL.md'), '---\nname: global-skill\ndescription: Global skill\n---\n# Body\n')
    write(
      join(fixture.reasonixHome, 'skills', 'global-agent', 'SKILL.md'),
      '---\nname: global-agent\ndescription: Global subagent\nrunAs: subagent\nmodel: deepseek-v4\n---\n# Agent\n'
    )
    write(join(fixture.reasonixHome, 'AGENTS.md'), '# Global rules\n')
    write(join(fixture.reasonixHome, 'rules', 'asc.md'), '# ASC rules\n')
    write(
      join(fixture.reasonixHome, 'config.toml'),
      '[[plugins]]\nname = "chrome-devtools"\ncommand = "chrome-devtools-mcp"\nargs = ["--browserUrl", "http://127.0.0.1:9223"]\nenv = { API_KEY = "sk_secret_never_leak" }\n'
    )
    write(
      join(fixture.reasonixHome, 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: '/usr/bin/python3 /path/to/dispatch-hook.py claude validate-commit', match: 'Bash|PowerShell' }],
          SessionStart: [{ command: '/usr/bin/python3 /path/to/dispatch-hook.py claude session-start' }]
        }
      })
    )

    // Project skills, subagents, MCP, rules, hooks
    write(join(project, '.reasonix', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Project skill\n---\n# Body\n')
    write(
      join(project, '.reasonix', 'skills', 'proj-agent', 'SKILL.md'),
      '---\nname: proj-agent\ndescription: Project subagent\nrunAs: subagent\n---\n# Agent\n'
    )
    write(join(project, 'AGENTS.md'), '# Project rules\n')
    write(join(project, '.reasonix', 'rules', 'local.md'), '# Local rules\n')
    write(join(project, 'reasonix.toml'), '[[plugins]]\nname = "proj-mcp"\ntype = "http"\nurl = "https://mcp.example.com"\n')
    write(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { 'json-mcp': { command: 'npx', args: ['-y', 'demo-mcp'] } } }))
    write(
      join(project, '.reasonix', 'settings.json'),
      JSON.stringify({ hooks: { PostToolUse: [{ command: 'npm run lint', match: 'Write|Edit' }] } })
    )

    const result = await extOverview('reasonix-test', project, true)

    expect(result.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'global-skill', insert: '/global-skill', source: 'global' }),
        expect.objectContaining({ name: 'proj-skill', insert: '/proj-skill', source: 'project' })
      ])
    )
    // runAs: subagent entries must appear in agents, not skills
    expect(result.skills.map((s) => s.name)).not.toContain('global-agent')
    expect(result.skills.map((s) => s.name)).not.toContain('proj-agent')
    expect(result.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'global-agent', source: 'global', model: 'deepseek-v4' }),
        expect.objectContaining({ name: 'proj-agent', source: 'project' })
      ])
    )
    expect(result.mcp).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'chrome-devtools', source: 'global', transport: 'stdio', envKeys: ['API_KEY'] }),
        expect.objectContaining({ name: 'proj-mcp', source: 'project', transport: 'http', url: 'https://mcp.example.com' }),
        expect.objectContaining({ name: 'json-mcp', source: 'project', transport: 'stdio' })
      ])
    )
    expect(result.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: join(fixture.reasonixHome, 'AGENTS.md'), scope: 'global' }),
        expect.objectContaining({ path: join(fixture.reasonixHome, 'rules', 'asc.md'), scope: 'global' }),
        expect.objectContaining({ path: join(project, 'AGENTS.md'), scope: 'project' }),
        expect.objectContaining({ path: join(project, '.reasonix', 'rules', 'local.md'), scope: 'project' })
      ])
    )
    expect(result.hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'PreToolUse', source: 'global', matcher: 'Bash|PowerShell' }),
        expect.objectContaining({ event: 'SessionStart', source: 'global' }),
        expect.objectContaining({ event: 'PostToolUse', source: 'project', matcher: 'Write|Edit' })
      ])
    )
    expect(JSON.stringify(result)).not.toContain('sk_secret_never_leak')
    expect(prepareRuleTarget('reasonix-test', project, 'project').path).toBe(join(project, 'AGENTS.md'))
    expect(prepareRuleTarget('reasonix-test', null, 'global').path).toBe(join(fixture.reasonixHome, 'AGENTS.md'))
  })
})
