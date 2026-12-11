import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { upsertThread } from './__fixtures__/upsertThread'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, Message, StoredThread } from '@shared/chat'
import type { ProfileConfig } from '@shared/types'
import { ChatStore } from './chatStore'
import { diagnoseThreadContext } from './contextDoctor'
import { blobDirectory } from './vaultBlobs'

vi.mock('electron', () => ({ app: { getPath: () => '/synthetic/app-data' } }))

const epoch = Date.parse('2025-01-01T00:00:00Z')
const agent = { profileId: 'claude-example', name: 'Example', kind: 'claude' as const, model: null }
const bigOutput = 'synthetic build log line\n'.repeat(12_000)

function reply(n: number, context: number, activity: AssistantMessage['activity'] = []): AssistantMessage {
  return {
    role: 'assistant', id: `reply-${n}`, turnId: `turn-${n}`, agent, content: `Answer ${n}`, actualModel: 'model-a',
    dispatchedBy: null, status: 'done', activity, others: [], thinking: null, outputs: [], error: null, notices: [],
    usage: { input: 1_000, cacheRead: context - 2_000, cacheWrite: 1_000, context, contextWindow: 1_000_000 },
    review: false, retry: 0, verdict: null, startedAt: epoch + n * 10_000, endedAt: epoch + n * 10_000 + 1_000
  }
}
function user(n: number): Message {
  return { role: 'user', id: `user-${n}`, turnId: `turn-${n}`, driver: agent, attachments: [], mentions: [], text: `Q${n}`, createdAt: epoch + n * 10_000 - 1 }
}
function thread(messages: Message[]): StoredThread {
  return { id: 'example', title: 'Example', projectDir: null, workdir: null, participants: [], driver: { profileId: agent.profileId, model: null },
    messages, activeTurn: null, pause: null, createdAt: epoch, updatedAt: epoch + 100_000 }
}
const accounts = {
  profiles: () => [{ id: 'claude-example', kind: 'claude' }, { id: 'codex-example', kind: 'codex' }] as ProfileConfig[],
  isHealthy: (profile: ProfileConfig) => profile.id === 'codex-example'
}
const noCapabilities = () => ({ mcp: [], hooks: [], rules: [], skills: [], agents: [], mcpProfile: 'project' as const, syncCrossCliRules: false })

function tree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else out.push(`${relative(root, path)}:${statSync(path).size}:${statSync(path).mtimeMs}`)
    }
  }
  walk(root)
  return out.sort()
}

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'agentswitch-context-doctor-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('diagnoseThreadContext', () => {
  it('sizes externalized payloads from disk refs without reading blobs or writing any file', async () => {
    const big = { type: 'run' as const, target: 'build', detail: { tool: 'Bash', output: bigOutput, exitCode: 0 } }
    const chat = thread([user(1), reply(1, 60_000), user(2), reply(2, 61_000, [big]), user(3), reply(3, 62_000)])
    await upsertThread(new ChatStore(root), chat, { setActive: true })
    const blobs = blobDirectory(join(root, 'chats'), chat.id)
    expect(readdirSync(blobs).length).toBe(1)
    rmSync(blobs, { recursive: true })
    const before = tree(root)

    const store = new ChatStore(root)
    const diagnosis = await diagnoseThreadContext(store, chat.id, accounts, epoch + 200_000, noCapabilities)

    expect(tree(root)).toEqual(before)
    expect(diagnosis?.causes[0]).toMatchObject({ kind: 'tool_bloat', turnId: 'turn-2', label: { vars: { tool: 'Bash' } } })
    expect(diagnosis?.causes[0].impactTokens).toBeGreaterThan(70_000)
    expect(diagnosis?.health).toBe('critical')
    expect(diagnosis?.actions).toEqual([
      { type: 'trim-tool-logs', label: { key: 'doctor.trim' } },
      { type: 'switch-account', targetProfileId: 'codex-example' }
    ])
  })

  it('stays healthy for a short conversation and never reads capabilities for it', async () => {
    const chat = thread([user(1), reply(1, 120_000), user(2), reply(2, 120_000)])
    await upsertThread(new ChatStore(root), chat)
    const capabilities = vi.fn(noCapabilities)
    const diagnosis = await diagnoseThreadContext(new ChatStore(root), chat.id, accounts, epoch, capabilities)
    expect(diagnosis).toMatchObject({ health: 'healthy', causes: [], actions: [] })
    expect(capabilities).not.toHaveBeenCalled()
  })

  it('flags the 200k redline even in a short conversation, without reading capabilities', async () => {
    const chat = thread([user(1), reply(1, 300_000), user(2), reply(2, 300_000)])
    await upsertThread(new ChatStore(root), chat)
    const capabilities = vi.fn(noCapabilities)
    const diagnosis = await diagnoseThreadContext(new ChatStore(root), chat.id, accounts, epoch, capabilities)
    expect(diagnosis?.health).toBe('critical')
    expect(diagnosis?.causes[0]?.kind).toBe('context_redline')
    expect(diagnosis?.actions[0]?.type).toBe('relay-new-thread')
    expect(capabilities).not.toHaveBeenCalled()
  })

  it('only considers replies after the latest compaction divider', async () => {
    const big = { type: 'run' as const, target: 'build', detail: { tool: 'Bash', output: bigOutput, exitCode: 0 } }
    const chat = thread([
      user(1), reply(1, 60_000, [big]),
      { role: 'system', id: 'divider', turnId: '', kind: 'compact', profileIds: [agent.profileId], createdAt: epoch + 15_000 },
      user(2), reply(2, 30_000), user(3), reply(3, 31_000), user(4), reply(4, 32_000)
    ])
    await upsertThread(new ChatStore(root), chat)
    const diagnosis = await diagnoseThreadContext(new ChatStore(root), chat.id, accounts, epoch + 200_000, noCapabilities)
    expect(diagnosis?.causes.some((cause) => cause.kind === 'tool_bloat')).toBe(false)
  })

  it('returns null for an unknown conversation', async () => {
    expect(await diagnoseThreadContext(new ChatStore(root), 'missing', accounts, epoch, noCapabilities)).toBeNull()
  })
})
