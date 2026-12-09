import { describe, expect, it } from 'vitest'
import {
  acpMcpServers, capabilityId, claudeHookSettings, claudeMcpConfig, codexMcpTable, compatibleHooks, engineMcpSupport, mcpFingerprint,
  McpJsonError, parseMcpServersJson, partitionMcpForEngine, splitCodexMcpSecrets, tomlInline, type RuntimeHook, type RuntimeMcpServer
} from './capabilities'

const server = (name: string, config: RuntimeMcpServer['config'], sourcePaths: string[] = []): RuntimeMcpServer =>
  ({ id: capabilityId('mcp', name), name, config, sourcePaths })

describe('parseMcpServersJson', () => {
  it('reads the standard mcpServers object with stdio and http entries', () => {
    const drafts = parseMcpServersJson(JSON.stringify({
      mcpServers: {
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { KEY: 'v' } },
        figma: { type: 'http', url: 'https://mcp.figma.com/mcp', headers: { Authorization: 'Bearer x' } }
      }
    }))
    expect(drafts).toEqual([
      { name: 'context7', config: { transport: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { KEY: 'v' } } },
      { name: 'figma', config: { transport: 'http', url: 'https://mcp.figma.com/mcp', headers: { Authorization: 'Bearer x' } } }
    ])
  })

  it('accepts a bare map, a pasted inner fragment and fenced code', () => {
    expect(parseMcpServersJson('{"gh": {"command": "gh-mcp"}}')[0].name).toBe('gh')
    expect(parseMcpServersJson('"gh": {"command": "gh-mcp"},')[0].config.command).toBe('gh-mcp')
    expect(parseMcpServersJson('```json\n{"mcpServers":{"a":{"url":"https://x.dev/sse","type":"sse"}}}\n```')[0].config.transport).toBe('sse')
  })

  it('rejects broken or empty input with a typed error', () => {
    expect(() => parseMcpServersJson('not json')).toThrow(McpJsonError)
    expect(() => parseMcpServersJson('{"mcpServers": {}}')).toThrow(McpJsonError)
  })
})

describe('mcpFingerprint', () => {
  it('matches the same launch command regardless of server name', () => {
    expect(mcpFingerprint({ transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] }))
      .toBe(mcpFingerprint({ transport: 'stdio', command: 'npx', args: ['-y', 'pkg'] }))
    expect(mcpFingerprint({ transport: 'stdio', command: 'npx', args: ['pkg-a'] }))
      .not.toBe(mcpFingerprint({ transport: 'stdio', command: 'npx', args: ['pkg-b'] }))
  })
})

describe('engine MCP compatibility', () => {
  const stdio = server('fs', { transport: 'stdio', command: 'fs' })
  const http = server('figma', { transport: 'http', url: 'https://mcp.figma.com/mcp' })
  const sse = server('legacy', { transport: 'sse', url: 'https://x.dev/sse' })
  const nativeKiro = server('kiro-own', { transport: 'stdio', command: 'k' }, ['/home/.kiro/settings/mcp.json'])

  it('replace channels carry every launchable transport; unsupported ones are skipped, not fatal', () => {
    const codex = partitionMcpForEngine([stdio, http, sse], engineMcpSupport('codex'))
    expect(codex.usable.map((s) => s.name)).toEqual(['fs', 'figma'])
    expect(codex.skipped).toEqual([{ server: sse, reason: 'transport' }])
    expect(partitionMcpForEngine([stdio, http, sse], engineMcpSupport('claude')).usable).toHaveLength(3)
  })

  it('ACP channels add only what the CLI does not already load natively', () => {
    const kiro = partitionMcpForEngine([stdio, http, nativeKiro], engineMcpSupport('kiro', { acp: true }), ['/home/.kiro'])
    expect(kiro.usable.map((s) => s.name)).toEqual(['fs'])
    expect(kiro.skipped.map((s) => [s.server.name, s.reason])).toEqual([['figma', 'transport'], ['kiro-own', 'native']])
  })

  it('engines without a non-invasive channel skip everything', () => {
    expect(partitionMcpForEngine([stdio], engineMcpSupport('reasonix')).skipped[0].reason).toBe('channel')
    expect(partitionMcpForEngine([stdio], engineMcpSupport('gemini', { acp: false })).skipped[0].reason).toBe('channel')
  })

  it('renders each engine format from the same server list', () => {
    expect(claudeMcpConfig([stdio, http]).mcpServers).toEqual({
      fs: { type: 'stdio', command: 'fs', args: [] },
      figma: { type: 'http', url: 'https://mcp.figma.com/mcp' }
    })
    expect(codexMcpTable([stdio, http])).toEqual({ fs: { command: 'fs', args: [] }, figma: { url: 'https://mcp.figma.com/mcp' } })
    expect(acpMcpServers([stdio])).toEqual([{ name: 'fs', command: 'fs', args: [], env: [] }])
    expect(tomlInline({ fs: { command: 'fs', args: ['a "b"'], enabled: true } })).toBe('{"fs" = {"command" = "fs", "args" = ["a \\"b\\""], "enabled" = true}}')
  })
})

describe('hook protocol guard', () => {
  const claudeHook: RuntimeHook = { id: 'h1', event: 'PreToolUse', matcher: 'Bash', protocol: 'claude', handlers: [{ type: 'command', command: 'x' }], sourcePaths: ['/h/.claude2/settings.json'] }
  const codexHook: RuntimeHook = { id: 'h2', event: 'PreToolUse', protocol: 'codex', handlers: [{ type: 'command', command: 'y' }], sourcePaths: ['/h/.codex/hooks.json'] }

  it('only injects hooks written in the target protocol into engines that accept them', () => {
    expect(compatibleHooks('claude', [claudeHook, codexHook])).toEqual([claudeHook])
    for (const kind of ['codex', 'gemini', 'kiro', 'reasonix'] as const) expect(compatibleHooks(kind, [claudeHook, codexHook])).toEqual([])
  })

  it('skips hooks the account already loads from its own folder', () => {
    expect(compatibleHooks('claude', [claudeHook], ['/h/.claude2'])).toEqual([])
    expect(claudeHookSettings([claudeHook])).toEqual({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }] }] } })
    expect(claudeHookSettings([])).toBeNull()
  })
})

describe('splitCodexMcpSecrets', () => {
  const table = codexMcpTable([
    server('github', { transport: 'stdio', command: 'gh-mcp', env: { GITHUB_TOKEN: 'ghp_secret', PATH: '/custom/bin' } }),
    server('figma', { transport: 'http', url: 'https://mcp.figma.com/mcp', headers: { Authorization: 'Bearer figma_secret' } })
  ])

  it('moves env and header values off the command line into the Codex process env', () => {
    const { table: out, env } = splitCodexMcpSecrets(table, {})
    const args = tomlInline(out)
    expect(args).not.toContain('ghp_secret')
    expect(args).not.toContain('figma_secret')
    expect(out.github).toMatchObject({ command: 'gh-mcp', env_vars: ['GITHUB_TOKEN'] })
    expect(out.figma).toEqual({ url: 'https://mcp.figma.com/mcp', env_http_headers: { Authorization: 'AGENTSWITCH_MCP_HEADER_TOKEN_0' } })
    expect(env).toEqual({ GITHUB_TOKEN: 'ghp_secret', AGENTSWITCH_MCP_HEADER_TOKEN_0: 'Bearer figma_secret' })
  })

  it('keeps names Codex itself reads inline so the Codex process is unaffected', () => {
    const { table: out, env } = splitCodexMcpSecrets(table, {})
    expect(out.github.env).toEqual({ PATH: '/custom/bin' })
    expect(env.PATH).toBeUndefined()
  })

  it('never overwrites a variable that already has a different value', () => {
    const clash = codexMcpTable([
      server('a', { transport: 'stdio', command: 'a', env: { TOKEN: 'one' } }),
      server('b', { transport: 'stdio', command: 'b', env: { TOKEN: 'two', SAME: 'x' } })
    ])
    const { table: out, env } = splitCodexMcpSecrets(clash, { SAME: 'x' })
    expect(env.TOKEN).toBe('one')
    expect(out.a).toMatchObject({ env_vars: ['TOKEN'] })
    expect(out.b).toMatchObject({ env: { TOKEN: 'two' }, env_vars: ['SAME'] })
  })
})

describe('compact MCP labels (composer panel)', () => {
  it('extracts the program name from stdio launch lines without exposing paths', async () => {
    const { mcpProgramName } = await import('./capabilities')
    expect(mcpProgramName('npx -y chrome-devtools-mcp@latest')).toBe('chrome-devtools-mcp')
    expect(mcpProgramName('npx @playwright/mcp@latest')).toBe('@playwright/mcp')
    expect(mcpProgramName('/Users/someone/.local/share/zivacode/bin/zivacode --stdio')).toBe('zivacode')
    expect(mcpProgramName('node /Users/someone/tools/blender-mcp/dist/index.js')).toBe('blender-mcp')
    expect(mcpProgramName('uvx --from git+x drawio-mcp')).toBe('drawio-mcp')
    expect(mcpProgramName('/Applications/Xcode.app/Contents/Developer/usr/bin/mcpbridge')).toBe('mcpbridge')
  })

  it('shows the host of HTTP endpoints and prefers readable descriptions', async () => {
    const { mcpBrief, mcpSourceLabel } = await import('./capabilities')
    expect(mcpSourceLabel({ transport: 'http', url: 'https://mcp.figma.com/mcp' })).toBe('mcp.figma.com')
    expect(mcpSourceLabel({ transport: 'http', url: 'http://127.0.0.1:3845/mcp' })).toBe('127.0.0.1:3845')
    const brief = mcpBrief({ description: '', mcp: { transport: 'stdio', command: '/Users/someone/very/long/path/server-bin --flag /Users/someone/data' } })
    expect(brief).toBe('server-bin')
    expect(brief).not.toContain('/Users/')
    expect(mcpBrief({ description: 'Debug pages', translatedDescription: '调试网页', mcp: { transport: 'stdio', command: 'x' } })).toBe('调试网页')
    expect(mcpBrief({ description: 'Debug pages', translatedDescription: '调试网页' }, true)).toBe('Debug pages')
  })

  it('recognizes MCP servers private to the ChatGPT / Codex desktop apps', async () => {
    const { isHostPrivateMcp } = await import('./capabilities')
    expect(isHostPrivateMcp({ command: '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl' })).toBe(true)
    expect(isHostPrivateMcp({ command: 'node server.js', paths: ['/Users/x/.codex/plugins/cache/openai-bundled/codex-app-tools/1.0/.mcp.json'] })).toBe(true)
    expect(isHostPrivateMcp({ command: 'npx -y chrome-devtools-mcp@latest', paths: ['/Users/x/.codex/config.toml'] })).toBe(false)
    expect(isHostPrivateMcp({ command: '/Applications/Xcode.app/Contents/Developer/usr/bin/mcpbridge' })).toBe(false)
  })
})
