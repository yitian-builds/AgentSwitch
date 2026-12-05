import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AssistantMessage } from '@shared/chat'

vi.hoisted(() => {
  const noopUnsub = () => () => {}
  const asyncArray = async () => []
  const asyncNull = async () => null
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const defaultNs = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (typeof prop === 'string' && prop.startsWith('on')) return vi.fn(noopUnsub)
        return vi.fn(asyncNull)
      }
    }
  )
  const agentswitch = new Proxy(
    {
      i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(noopUnsub) },
      theme: {
        get: () => ({ dark: true, pref: 'dark', windowMaterial: 'opaque' }),
        onChanged: vi.fn(noopUnsub)
      },
      settings: {
        get: async () => ({
          uiMode: 'developer',
          theme: 'dark',
          locale: 'zh-CN'
        }),
        onChanged: vi.fn(noopUnsub)
      },
      profiles: { list: asyncArray, onChanged: vi.fn(noopUnsub) },
      usage: { get: async () => ({ byProfile: {}, updatedAt: 0 }), onChanged: vi.fn(noopUnsub) },
      chat: {
        open: async () => ({ threads: [], activeId: null, session: 1, hasBackup: false, migrationComplete: true }),
        loadThread: asyncNull,
        onEvent: vi.fn(noopUnsub),
        onFlushRequest: vi.fn(noopUnsub),
        active: asyncArray,
        pendingPermissions: asyncArray,
        stopStep: vi.fn()
      },
      history: { stat: asyncNull },
      checkpoint: { list: asyncArray, onChanged: vi.fn(noopUnsub) },
      git: { status: asyncNull, onChanged: vi.fn(noopUnsub) },
      sys: { info: asyncNull, copy: vi.fn(), showInFolder: vi.fn() }
    },
    {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver)
        return defaultNs
      }
    }
  )
  Object.assign(globalThis, {
    document: {
      documentElement: {
        lang: '',
        dataset: {},
        classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
        style: {}
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    },
    localStorage: storage,
    window: {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      agentswitch
    }
  })
})

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useSyncExternalStore: <T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T
    ): T => actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot)
  }
})

vi.mock('../state/AppContext', () => ({
  useAppData: () => ({ profiles: [], byId: () => undefined, loaded: true, info: null })
}))

import {
  AssistantBlock,
  ParallelBatchStrip,
  isParallelBatchAllFolded,
  isParallelStepFolded,
  setParallelStepFolded,
  toggleParallelBatchFold,
  type ParallelFoldState
} from './WorkbenchPage'

function makeParallelStep(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: overrides.id ?? 'step-1',
    turnId: overrides.turnId ?? 'turn-1',
    role: 'assistant',
    agent: overrides.agent ?? {
      profileId: 'claude-1',
      name: 'Claude Reviewer',
      kind: 'claude',
      model: 'claude-sonnet-4-6'
    },
    actualModel: overrides.actualModel ?? 'claude-sonnet-4-6',
    dispatchedBy: overrides.dispatchedBy ?? {
      profileId: 'driver-1',
      name: 'Lead Orchestrator',
      kind: 'claude',
      model: 'claude-opus-4-6'
    },
    batchId: 'batchId' in overrides ? overrides.batchId : 'batch-alpha',
    batchMode: 'batchMode' in overrides ? overrides.batchMode : 'parallel',
    access: overrides.access ?? 'write',
    worktreeIsolated: overrides.worktreeIsolated ?? true,
    content: overrides.content ?? 'Short reply under 360px height.',
    thinking:
      'thinking' in overrides
        ? (overrides.thinking ?? null)
        : { text: 'Inspecting module boundaries...', tokens: 42, startedAt: 1000, endedAt: null },
    usage: overrides.usage ?? null,
    activity:
      overrides.activity ?? [
        {
          id: 'act-1',
          type: 'read',
          target: 'src/main/orchestrator.ts',
          status: 'running'
        }
      ],
    others: overrides.others ?? [{ kind: 'raw_event', payload: 'raw-debug-event' }],
    outputs: overrides.outputs ?? ['src/output-demo.ts'],
    error: overrides.error ?? null,
    notices: overrides.notices ?? [],
    review: overrides.review ?? false,
    verdict: overrides.verdict ?? null,
    status: overrides.status ?? 'streaming',
    phase: overrides.phase ?? { tool: 'Read', bytes: 128, since: 1000 },
    tail: overrides.tail ?? 'tool',
    retry: overrides.retry ?? 0,
    startedAt: overrides.startedAt ?? 1000,
    endedAt: overrides.endedAt ?? null
  }
}

describe('Parallel batch fold/expand state & AssistantBlock rendering', () => {
  it('folds and restores streaming parallel subtasks with short content (< 360px), hiding ThinkingCard, ActivityBar, Markdown, Outputs, and LiveProgress while keeping compact SpeakerLine', () => {
    const streamingStep = makeParallelStep({
      id: 'step-streaming',
      status: 'streaming',
      content: 'Short streaming line (< 360px).'
    })
    const steps = [streamingStep]

    let state: ParallelFoldState = { foldedBatches: {}, stepFoldOverrides: {} }
    expect(isParallelStepFolded(state, streamingStep)).toBe(false)

    // Click "折叠本批子任务"
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)
    expect(isParallelBatchAllFolded(state, 'batch-alpha', steps)).toBe(true)
    expect(isParallelStepFolded(state, streamingStep)).toBe(true)

    const foldedHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: streamingStep,
        fileExists: {},
        latest: true,
        batchFolded: true,
        stepFolded: isParallelStepFolded(state, streamingStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )

    // Folded card renders compact single-line header only
    expect(foldedHtml).toContain('data-step-folded="true"')
    expect(foldedHtml).toContain('data-step-fold-toggle')
    expect(foldedHtml).toContain('aria-expanded="false"')
    expect(foldedHtml).toContain('Claude Reviewer')
    // Markdown body, ThinkingCard, ActivityBar, Outputs, and LiveProgress are hidden
    expect(foldedHtml).not.toContain('Short streaming line (&lt; 360px).')
    expect(foldedHtml).not.toContain('Inspecting module boundaries...')
    expect(foldedHtml).not.toContain('orchestrator.ts')
    expect(foldedHtml).not.toContain('src/output-demo.ts')

    // Click "展开本批子任务"
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)
    expect(isParallelBatchAllFolded(state, 'batch-alpha', steps)).toBe(false)
    expect(isParallelStepFolded(state, streamingStep)).toBe(false)

    const expandedHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: streamingStep,
        fileExists: {},
        latest: true,
        batchFolded: false,
        stepFolded: isParallelStepFolded(state, streamingStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )

    expect(expandedHtml).toContain('data-step-folded="false"')
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('Short streaming line (&lt; 360px).')
    expect(expandedHtml).toContain('Inspecting module boundaries...')
    expect(expandedHtml).toContain('orchestrator.ts')
    expect(expandedHtml).toContain('src/output-demo.ts')
  })

  it('folds and expands completed (done and error) parallel subtasks regardless of short content height (< 360px)', () => {
    const doneStep = makeParallelStep({
      id: 'step-done',
      status: 'done',
      content: 'Short completed summary.',
      thinking: { text: 'Completed reasoning', tokens: 20, startedAt: 1000, endedAt: 2000 },
      startedAt: 1000,
      endedAt: 4200
    })
    const errorStep = makeParallelStep({
      id: 'step-error',
      status: 'error',
      content: 'Partial output before error.',
      error: 'CLI exited with code 1',
      startedAt: 1000,
      endedAt: 3100
    })
    const steps = [doneStep, errorStep]

    let state: ParallelFoldState = { foldedBatches: {}, stepFoldOverrides: {} }
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)

    const foldedDoneHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: doneStep,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, doneStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )
    expect(foldedDoneHtml).toContain('data-step-folded="true"')
    expect(foldedDoneHtml).not.toContain('Short completed summary.')
    expect(foldedDoneHtml).not.toContain('Completed reasoning')

    const foldedErrorHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: errorStep,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, errorStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )
    expect(foldedErrorHtml).toContain('data-step-folded="true"')
    expect(foldedErrorHtml).not.toContain('Partial output before error.')
    expect(foldedErrorHtml).not.toContain('CLI exited with code 1')

    // Expand batch again
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)
    const expandedDoneHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: doneStep,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, doneStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )
    const expandedErrorHtml = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: errorStep,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, errorStep),
        onToggleStepFold: () => {},
        threadId: 'thread-1'
      })
    )
    expect(expandedDoneHtml).toContain('Short completed summary.')
    expect(expandedErrorHtml).toContain('CLI exited with code 1')
  })

  it('supports single-step expand/collapse override and auto-expands a folded step when its capsule in ParallelBatchStrip is clicked, while batch toggle clears overrides', () => {
    const step1 = makeParallelStep({ id: 'step-1', content: 'Step 1 full output' })
    const step2 = makeParallelStep({
      id: 'step-2',
      agent: { profileId: 'codex-1', name: 'Codex Builder', kind: 'codex', model: 'gpt-5.4' },
      content: 'Step 2 full output'
    })
    const steps = [step1, step2]

    // Fold entire batch first
    let state: ParallelFoldState = { foldedBatches: {}, stepFoldOverrides: {} }
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)
    expect(isParallelStepFolded(state, step1)).toBe(true)
    expect(isParallelStepFolded(state, step2)).toBe(true)

    // Clicking capsule for step-2 in ParallelBatchStrip triggers onJumpToStep -> setParallelStepFolded(state, 'step-2', false)
    const onJumpToStep = vi.fn((stepId: string) => {
      state = setParallelStepFolded(state, stepId, false)
    })

    const stripHtml = renderToStaticMarkup(
      React.createElement(ParallelBatchStrip, {
        steps,
        folded: isParallelBatchAllFolded(state, 'batch-alpha', steps),
        onToggleFold: () => {},
        onJumpToStep,
        threadId: 'thread-1',
        scrollerRef: { current: null }
      })
    )
    expect(stripHtml).toContain('data-parallel-batch-strip')
    expect(stripHtml).toContain('Claude 旗舰')
    expect(stripHtml).toContain('Codex 编程')

    // Simulate capsule click handler invocation
    onJumpToStep('step-2')
    expect(onJumpToStep).toHaveBeenCalledWith('step-2')
    expect(isParallelStepFolded(state, step1)).toBe(true)
    expect(isParallelStepFolded(state, step2)).toBe(false)
    expect(isParallelBatchAllFolded(state, 'batch-alpha', steps)).toBe(false)

    // Verify step-1 stays folded while step-2 renders expanded
    const step1Html = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: step1,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, step1)
      })
    )
    const step2Html = renderToStaticMarkup(
      React.createElement(AssistantBlock, {
        msg: step2,
        fileExists: {},
        latest: true,
        stepFolded: isParallelStepFolded(state, step2)
      })
    )
    expect(step1Html).toContain('data-step-folded="true"')
    expect(step1Html).not.toContain('Step 1 full output')
    expect(step2Html).toContain('data-step-folded="false"')
    expect(step2Html).toContain('Step 2 full output')

    // Toggling the batch button clears per-step overrides and uniformly folds all steps in the batch
    state = toggleParallelBatchFold(state, 'batch-alpha', steps)
    expect(state.stepFoldOverrides).toEqual({})
    expect(isParallelBatchAllFolded(state, 'batch-alpha', steps)).toBe(true)
    expect(isParallelStepFolded(state, step1)).toBe(true)
    expect(isParallelStepFolded(state, step2)).toBe(true)
  })
})
