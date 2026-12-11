import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@shared/types'
import { claudeAdapter } from './claude'
import type { RunSpec } from './types'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/fixture-user-data' }, safeStorage: {} }))

const spec: RunSpec = {
  cfg: {
    id: 'claude-test', kind: 'claude', name: 'Test', configDir: '/tmp/claude-fixture',
    imported: false, runCommand: '', loginCommand: '', extraEnv: {}, defaultModel: '', autoApprove: 'edits', createdAt: 0
  },
  cwd: '/tmp', outDir: '/tmp', model: null, prompt: 'Message', system: null, images: [], resume: null
}

const rootModel = 'claude-sonnet'
const childModel = 'claude-haiku'
const tool = { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/example' } }

function assistant(id: string, usage: Record<string, unknown>, parent: string | null = null, content: unknown[] = []) {
  return {
    type: 'assistant', parent_tool_use_id: parent,
    message: { id, model: parent ? childModel : rootModel, usage, content }
  }
}

function runUsage(lines: Record<string, unknown>[], result: Record<string, unknown>, costBefore?: number) {
  const adapter = claudeAdapter(spec, 0, { costBefore })
  const events: AgentEvent[] = []
  const emit = (event: AgentEvent) => { events.push(event) }
  for (const line of lines) adapter.onLine(line, emit)
  adapter.onLine({ type: 'result', subtype: 'success', ...result }, emit)
  const usageEvents = events.filter((event) => event.t === 'usage')
  expect(usageEvents).toHaveLength(1)
  return usageEvents[0].usage
}

describe('Claude result usage', () => {
  it('takes the larger source per field after a tool round trip', () => {
    const usage = runUsage([
      assistant('first', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }, null, [tool]),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'contents' }] } },
      assistant('second', { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 130 })
    ], {
      usage: { input_tokens: 35, output_tokens: 8, cache_read_input_tokens: 225, cache_creation_input_tokens: 50 }
    })

    expect(usage).toStrictEqual({
      input: 35, output: 12, cacheRead: 230, cacheWrite: 50,
      cacheWrite1h: undefined, reasoning: undefined, costUsd: undefined, context: 157
    })
  })

  it('retains streamed counts when compaction is followed by a zero result', () => {
    const reported = {
      input_tokens: 3, output_tokens: 20, cache_read_input_tokens: 200, cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_1h_input_tokens: 15 }, output_tokens_details: { thinking_tokens: 6 }
    }
    const zero = {
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_1h_input_tokens: 0 }, output_tokens_details: { thinking_tokens: 0 }
    }
    const usage = runUsage([
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'first', model: rootModel, usage: reported } } },
      { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 23 } } },
      assistant('first', reported),
      { type: 'system', subtype: 'compact_boundary' },
      assistant('second', zero)
    ], { usage: zero, total_cost_usd: 7.75 })

    expect(usage).toEqual({
      input: 3, output: 23, cacheRead: 200, cacheWrite: 50,
      cacheWrite1h: 15, reasoning: 6, costUsd: 7.75, context: 273
    })
  })

  it('includes child requests without using cumulative model usage or child context', () => {
    const usage = runUsage([
      assistant('first', { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300 }),
      assistant('second', { input_tokens: 40, output_tokens: 8, cache_read_input_tokens: 100 }),
      assistant('child', { input_tokens: 15, output_tokens: 3, cache_read_input_tokens: 900 }, 'agent-tool')
    ], {
      usage: { input_tokens: 140, output_tokens: 28, cache_read_input_tokens: 400 },
      modelUsage: {
        [rootModel]: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 3000 },
        [childModel]: { inputTokens: 150, outputTokens: 30, cacheReadInputTokens: 900 }
      },
      total_cost_usd: 4
    }, 3)

    expect(usage).toEqual(expect.objectContaining({ input: 155, output: 31, cacheRead: 1300, context: 148, costUsd: 1 }))
  })

  it.each([3, 4])('uses model totals only for a positive run cost with no other counts (prior cost %s)', (costBefore) => {
    const usage = runUsage([assistant('first', { input_tokens: 0 })], {
      usage: { output_tokens: 0 },
      modelUsage: {
        [rootModel]: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40 },
        [childModel]: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 },
        '<synthetic>': { inputTokens: 1000, outputTokens: 1000, cacheReadInputTokens: 1000, cacheCreationInputTokens: 1000 }
      },
      total_cost_usd: 4
    }, costBefore)

    const counts = costBefore === 3
      ? { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 }
      : { input: undefined, output: undefined, cacheRead: undefined, cacheWrite: undefined }
    expect(usage).toEqual({ ...counts, costUsd: 4 - costBefore, context: undefined })
  })
})
