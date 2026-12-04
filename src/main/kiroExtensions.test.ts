import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { extOverview, prepareRuleTarget } from './extensions'

const fixture = vi.hoisted(() => ({ root: '', kiroHome: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }))
vi.mock('./profiles', () => ({
  getConfig: (id: string) => ({ id, kind: 'kiro', configDir: '/unused', extraEnv: { KIRO_HOME: fixture.kiroHome } }),
  resolveProfileDir: (cfg: { extraEnv: { KIRO_HOME: string } }) => cfg.extraEnv.KIRO_HOME
}))

fixture.root = mkdtempSync(join(tmpdir(), 'agentswitch-kiro-ext-'))
fixture.kiroHome = join(fixture.root, 'custom-kiro')
afterAll(() => rmSync(fixture.root, { force: true, recursive: true }))

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

describe('Kiro extension discovery', () => {
  it('lists workspace and KIRO_HOME entries in each of the five capability categories', async () => {
    const project = join(fixture.root, 'project')
    const local = join(project, '.kiro')
    for (const [root, prefix] of [[fixture.kiroHome, 'global'], [local, 'project']]) {
      write(join(root, 'settings/mcp.json'), JSON.stringify({ mcpServers: {
        [prefix]: { command: 'mcp-server', env: { KIRO_API_KEY: 'ksk_never_read' } }
      } }))
      write(join(root, 'steering', prefix + '.md'), '# Project guidelines\n')
      write(join(root, 'agents', prefix + '.json'), JSON.stringify({ name: prefix + '-agent', tools: ['read'], model: 'auto' }))
      write(join(root, 'skills', prefix, 'SKILL.md'), `---\nname: ${prefix}-skill\n---\n# Details\n`)
    }
    write(join(local, 'agents', 'helper.md'), '---\nname: helper\n---\n# Helper')
    write(join(local, 'hooks', 'lint.json'), '{"hooks":[{"name":"lint","trigger":"PostToolUse","action":{"type":"command","command":"npm run lint"}}]}')
    write(join(fixture.kiroHome, 'hooks', 'legacy.kiro.hook'), '{"name":"legacy","when":{"type":"agentStop"},"then":{"type":"runCommand","command":"date"}}')
    const result = await extOverview('kiro-test', project, true)
    expect(result).toMatchObject({
      mcp: expect.arrayContaining([
        expect.objectContaining({ name: 'global', source: 'global', envKeys: ['KIRO_API_KEY'] }),
        expect.objectContaining({ name: 'project', source: 'project' })
      ]),
      rules: expect.arrayContaining([
        expect.objectContaining({ path: join(local, 'steering/project.md'), scope: 'project' }),
        expect.objectContaining({ path: join(fixture.kiroHome, 'steering/global.md'), scope: 'global' })
      ]),
      hooks: expect.arrayContaining([
        expect.objectContaining({ name: 'lint', source: 'project', event: 'PostToolUse' }),
        expect.objectContaining({ name: 'legacy', source: 'global', event: 'agentStop' })
      ]),
      agents: expect.arrayContaining([
        expect.objectContaining({ name: 'project-agent', source: 'project' }),
        expect.objectContaining({ name: 'global-agent', source: 'global' }),
        expect.objectContaining({ name: 'helper', source: 'project' })
      ]),
      skills: expect.arrayContaining([
        expect.objectContaining({ insert: '/project-skill', source: 'project' }),
        expect.objectContaining({ insert: '/global-skill', source: 'global' })
      ])
    })
    expect(JSON.stringify(result)).not.toContain('ksk_never_read')
    expect(prepareRuleTarget('kiro-test', project, 'project').path).toBe(join(local, 'steering/rules.md'))
    expect(prepareRuleTarget('kiro-test', null, 'global').path).toBe(join(fixture.kiroHome, 'steering/rules.md'))
  })
})
