import type { AgentIndexInstallSpecsPayload } from '@shared/agentIndex'

export const BUNDLED_AGENTINDEX_GENERATED_AT = '2026-12-10T00:00:00Z'

export const BUNDLED_AGENTINDEX_INSTALL_SPECS: AgentIndexInstallSpecsPayload = {
  schemaVersion: 1,
  generatedAt: BUNDLED_AGENTINDEX_GENERATED_AT,
  specs: {
    'context7-mcp': {
      slug: 'context7-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@latest'],
        requiresRuntime: ['node'],
        authType: 'none'
      }
    },
    'playwright-mcp': {
      slug: 'playwright-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
        requiresRuntime: ['node'],
        authType: 'none'
      }
    },
    'github-mcp-server': {
      slug: 'github-mcp-server',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        requiresRuntime: ['node'],
        authType: 'api-key',
        requiredEnv: [
          {
            key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
            label: 'GitHub Personal Access Token',
            secret: true,
            required: true,
            helpUrl: 'https://github.com/settings/tokens'
          }
        ]
      }
    },
    'sequential-thinking-mcp': {
      slug: 'sequential-thinking-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
        requiresRuntime: ['node'],
        authType: 'none'
      }
    },
    'filesystem-mcp': {
      slug: 'filesystem-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
        requiresRuntime: ['node'],
        authType: 'none'
      }
    },
    'fetch-mcp': {
      slug: 'fetch-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        requiresRuntime: ['uv'],
        authType: 'none'
      }
    },
    'linear-mcp': {
      slug: 'linear-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        authType: 'oauth'
      }
    },
    'supabase-mcp': {
      slug: 'supabase-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@supabase/mcp-server-supabase@latest'],
        requiresRuntime: ['node'],
        authType: 'api-key',
        requiredEnv: [
          {
            key: 'SUPABASE_ACCESS_TOKEN',
            label: 'Supabase Personal Access Token',
            secret: true,
            required: true,
            helpUrl: 'https://supabase.com/dashboard/account/tokens'
          }
        ]
      }
    },
    'figma-mcp': {
      slug: 'figma-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'http',
        url: 'https://mcp.figma.com/mcp',
        authType: 'oauth'
      }
    },
    'sentry-mcp': {
      slug: 'sentry-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'http',
        url: 'https://mcp.sentry.dev/mcp',
        authType: 'oauth'
      }
    },
    'firecrawl-mcp': {
      slug: 'firecrawl-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'firecrawl-mcp'],
        requiresRuntime: ['node'],
        authType: 'api-key',
        requiredEnv: [
          {
            key: 'FIRECRAWL_API_KEY',
            label: 'Firecrawl API Key',
            secret: true,
            required: true,
            helpUrl: 'https://www.firecrawl.dev/app/api-keys'
          }
        ]
      }
    },
    'memory-mcp': {
      slug: 'memory-mcp',
      kind: 'mcp',
      mcp: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        requiresRuntime: ['node'],
        authType: 'none'
      }
    },
    'frontend-design-skill': {
      slug: 'frontend-design-skill',
      kind: 'skill',
      skill: {
        repo: 'anthropics/skills',
        commitSha: '1c7e2f4b8a9d3065e1f2c4a8b7d6e5f4a3b2c1d0',
        files: ['skills/frontend-design/SKILL.md'],
        hasExecutableScripts: false
      }
    },
    'systematic-debugging-skill': {
      slug: 'systematic-debugging-skill',
      kind: 'skill',
      skill: {
        repo: 'obra/superpowers',
        commitSha: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
        files: ['skills/systematic-debugging/SKILL.md'],
        hasExecutableScripts: false
      }
    },
    'code-review-rule': {
      slug: 'code-review-rule',
      kind: 'rule',
      skill: {
        repo: 'obra/superpowers',
        commitSha: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
        files: ['skills/requesting-code-review/SKILL.md'],
        hasExecutableScripts: false
      }
    },
    'mcp-builder-skill': {
      slug: 'mcp-builder-skill',
      kind: 'skill',
      skill: {
        repo: 'anthropics/skills',
        commitSha: '1c7e2f4b8a9d3065e1f2c4a8b7d6e5f4a3b2c1d0',
        files: ['skills/mcp-builder/SKILL.md'],
        hasExecutableScripts: false
      }
    }
  }
}
