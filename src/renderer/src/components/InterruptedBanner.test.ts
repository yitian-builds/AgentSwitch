import { describe, expect, it, vi } from 'vitest'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AssistantMessage, Thread } from '@shared/chat'

vi.hoisted(() => {
  Object.assign(globalThis, {
    document: { documentElement: { lang: '' } },
    window: {
      agentswitch: {
        i18n: { get: () => ({ locale: 'zh-CN', pref: 'zh-CN' }), onChanged: vi.fn(() => () => {}) }
      }
    }
  })
})

import {
  InterruptedBanner,
  buildInterruptedResumePrompt,
  deriveInterruptedTurn,
  type InterruptedBannerProps
} from './InterruptedBanner'

function makeProps(overrides: Partial<InterruptedBannerProps> = {}): InterruptedBannerProps {
  return {
    parallelInterruptedCount: 2,
    stepArtifactCount: 1,
    runDirRel: '.agentswitch/runs/turn123',
    disabled: false,
    onResume: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides
  }
}

function collectButtons(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = []
): ReactElement<Record<string, unknown>>[] {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out)
    return out
  }
  if (!isValidElement(node)) return out
  const el = node as ReactElement<Record<string, unknown>>
  if (el.type === 'button') out.push(el)
  if (el.props?.children) collectButtons(el.props.children as ReactNode, out)
  return out
}

const agent = { profileId: 'p1', name: 'Codex', kind: 'codex' as const, model: null }

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    id: 'step-1',
    turnId: 'turn-1',
    agent,
    actualModel: null,
    dispatchedBy: null,
    status: 'interrupted',
    content: '',
    activity: [],
    thinking: null,
    usage: null,
    others: [],
    outputs: [],
    error: null,
    notices: [],
    review: false,
    retry: 0,
    verdict: null,
    startedAt: 100,
    endedAt: 200,
    ...overrides
  }
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'th-1',
    title: 'Test Thread',
    projectDir: '/tmp/proj',
    workdir: '/tmp/proj',
    participants: ['p1'],
    driver: { profileId: 'p1', model: null },
    messages: [],
    activeTurn: null,
    pause: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  }
}

describe('InterruptedBanner', () => {
  it('renders opaque neutral surface, amber accent, responsive chat-pane layout, tabular-nums, and no forbidden glass styles', () => {
    const html = renderToStaticMarkup(createElement(InterruptedBanner, makeProps()))

    expect(html).toContain('role="status"')
    expect(html).toContain('data-interrupted-banner')
    expect(html).toContain('bg-surface-2')
    expect(html).toContain('border-editor-hairline')
    expect(html).toContain('w-0.5')
    expect(html).toContain('bg-warn')
    expect(html).toContain('flex-col')
    expect(html).toContain('@min-[720px]/chat-pane:flex-row')
    expect(html).toContain('tabular-nums')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('backdrop-filter')
    expect(html).not.toContain('bg-warn-soft')
    expect(html).not.toContain('rounded-full')

    expect(html).toContain('上次对话因应用异常退出而中断，已保留中断前的内容')
    expect(html).toContain('本轮有 2 个并行子步骤未完成，已保留 1 份前序步骤输出（.agentswitch/runs/turn123/）')
    expect(html).toContain('继续未完成任务')
    expect(html).toContain('忽略')
    expect(html).toContain('aria-label="关闭中断恢复提示"')
  })

  it('renders appropriate hint copy for parallel-only, step-artifacts-only, and plain states', () => {
    const parallelOnly = renderToStaticMarkup(
      createElement(InterruptedBanner, makeProps({ parallelInterruptedCount: 3, stepArtifactCount: 0 }))
    )
    expect(parallelOnly).toContain('本轮有 3 个并行子步骤未完成')

    const stepsOnly = renderToStaticMarkup(
      createElement(InterruptedBanner, makeProps({ parallelInterruptedCount: 0, stepArtifactCount: 2 }))
    )
    expect(stepsOnly).toContain('已保留 2 份前序步骤输出（.agentswitch/runs/turn123/）')

    const plain = renderToStaticMarkup(
      createElement(InterruptedBanner, makeProps({ parallelInterruptedCount: 0, stepArtifactCount: 0 }))
    )
    expect(plain).toContain('上次对话因应用异常退出而中断，已保留中断前的内容')
    expect(plain).not.toContain('前序步骤输出')
  })

  it('triggers callbacks for all three buttons and respects disabled state on primary action', () => {
    const props = makeProps()
    const buttons = collectButtons(InterruptedBanner(props))
    expect(buttons).toHaveLength(3)

    const [resumeBtn, dismissBtn, closeBtn] = buttons
    ;(resumeBtn.props.onClick as () => void)()
    ;(dismissBtn.props.onClick as () => void)()
    ;(closeBtn.props.onClick as () => void)()

    expect(props.onResume).toHaveBeenCalledTimes(1)
    expect(props.onDismiss).toHaveBeenCalledTimes(2)

    const disabledButtons = collectButtons(InterruptedBanner(makeProps({ disabled: true })))
    expect(disabledButtons[0].props.disabled).toBe(true)
  })
})

describe('deriveInterruptedTurn and buildInterruptedResumePrompt', () => {
  it('derives interrupted turn summary, parallel count, step artifacts, modified files, and builds structured resume prompt', () => {
    const messages = [
      { role: 'user' as const, id: 'u1', turnId: 'turn-abc', text: 'implement feature', attachments: [], driver: agent, mentions: [], createdAt: 10 },
      makeAssistant({
        id: 's1',
        turnId: 'turn-abc',
        status: 'done',
        agent: { ...agent, name: 'Claude' },
        outputs: ['/tmp/proj/docs/plan.md']
      }),
      makeAssistant({
        id: 's2',
        turnId: 'turn-abc',
        status: 'interrupted',
        agent: { ...agent, name: 'Codex' },
        batchMode: 'parallel',
        dispatchedBy: { ...agent, name: 'Claude' },
        files: ['src/main/index.ts'],
        activity: [{ id: 'a1', type: 'write', target: 'src/main/index.ts', status: 'error' }]
      }),
      { role: 'system' as const, id: 'sys-1', turnId: '', kind: 'compact' as const, createdAt: 300 }
    ]
    const thread = makeThread({ messages })

    const info = deriveInterruptedTurn(thread, messages)
    expect(info).not.toBeNull()
    expect(info!.turnId).toBe('turn-abc')
    expect(info!.parallelInterruptedCount).toBe(1)
    expect(info!.runDirRel).toBe('.agentswitch/runs/turn-abc')
    expect(info!.doneStepArtifacts).toHaveLength(1)
    expect(info!.doneStepArtifacts[0].absPath).toBe('/tmp/proj/.agentswitch/runs/turn-abc/step-1.md')
    expect(info!.modifiedFiles).toEqual(['src/main/index.ts'])

    const prompt = buildInterruptedResumePrompt(info!, {
      '/tmp/proj/.agentswitch/runs/turn-abc/step-1.md': true
    })
    expect(prompt).toContain('git status')
    expect(prompt).toContain('.agentswitch/runs/turn-abc/')
    expect(prompt).toContain('.agentswitch/runs/turn-abc/step-1.md (Claude)')
    expect(prompt).toContain('/tmp/proj/docs/plan.md')
    expect(prompt).toContain('Codex')
    expect(prompt).toContain('src/main/index.ts')
  })

  it('returns null when dismissed, busy, paused, or followed by a newer user turn', () => {
    const messages = [
      { role: 'user' as const, id: 'u1', turnId: 't1', text: 'hi', attachments: [], driver: agent, mentions: [], createdAt: 10 },
      makeAssistant({ id: 's1', turnId: 't1', status: 'interrupted' })
    ]
    expect(deriveInterruptedTurn(makeThread({ messages, interruptedDismissedTurnId: 't1' }), messages)).toBeNull()
    expect(deriveInterruptedTurn(makeThread({ messages, activeTurn: 't2' }), messages)).toBeNull()
    expect(deriveInterruptedTurn(makeThread({ messages, pause: { turnId: 't1', reason: 'review' } }), messages)).toBeNull()

    const withNewUser = [
      ...messages,
      { role: 'user' as const, id: 'u2', turnId: 't2', text: 'next', attachments: [], driver: agent, mentions: [], createdAt: 20 }
    ]
    expect(deriveInterruptedTurn(makeThread({ messages: withNewUser }), withNewUser)).toBeNull()
  })
})
