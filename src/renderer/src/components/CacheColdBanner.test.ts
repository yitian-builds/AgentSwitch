import { describe, expect, it, vi } from 'vitest'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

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

import { CacheColdBanner, type CacheColdBannerProps } from './CacheColdBanner'

function makeProps(overrides: Partial<CacheColdBannerProps> = {}): CacheColdBannerProps {
  return {
    accountName: 'Gemini',
    ago: '32 分钟前',
    fullTokens: '215k',
    compacting: false,
    exporting: false,
    canAiHandoff: true,
    aiHandoffSourceName: 'Gemini',
    handoffFailedMessage: null,
    onQuickHandoff: vi.fn(),
    onAiHandoff: vi.fn(),
    onContinue: vi.fn(),
    ...overrides
  }
}

function collectButtons(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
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

describe('CacheColdBanner', () => {
  it('renders opaque neutral surface, compact copy, tabular-nums, responsive chat-pane layout, and tooltips', () => {
    const html = renderToStaticMarkup(createElement(CacheColdBanner, makeProps()))

    // Opaque neutral surface with subtle left amber accent — never translucent amber or backdrop-blur
    expect(html).toContain('bg-surface-2')
    expect(html).toContain('w-0.5')
    expect(html).toContain('border-editor-hairline')
    expect(html).toContain('bg-warn')
    expect(html).not.toContain('bg-warn-soft')
    expect(html).not.toContain('backdrop-blur')
    expect(html).not.toContain('backdrop-filter')

    // Responsive chat-pane container query (stacked narrow -> single-row wide >= 720px)
    expect(html).toContain('flex-col')
    expect(html).toContain('@min-[720px]/chat-pane:flex-row')
    expect(html).toContain('tabular-nums')

    // Compact title, age, and token comparison
    expect(html).toContain('Gemini 缓存可能已失效')
    expect(html).toContain('· 32 分钟前')
    expect(html).toContain('继续原对话可能要重新读取约 215k Token。可带着整理好的进度开新对话。')

    // Restrained rounded-lg buttons (no oversized rounded-full pills, no redundant left close button)
    expect(html).toContain('带进度开新对话')
    expect(html).toContain('AI 润色交接')
    expect(html).toContain('继续当前')
    expect(html).toContain('title="整理当前进度，再开一个新对话继续。"')
    expect(html).toContain('title="请 Gemini 整理交接，会使用模型额度。"')
    expect(html).not.toContain('rounded-full')
    expect(html).not.toContain('aria-label="关闭"')
  })

  it('uses plain language throughout Simple mode', () => {
    const html = renderToStaticMarkup(createElement(CacheColdBanner, makeProps({ uiMode: 'simple' })))
    expect(html).toContain('对话较长，开新窗口继续更省额度')
    expect(html).toContain('整理当前进度，再开一个新对话继续。')
    expect(html).not.toContain('215k')
    expect(html).toContain('带进度开新对话')
    expect(html).toContain('AI 润色交接')
    expect(html).toContain('继续当前')
  })

  it('invokes quick handoff, AI summary handoff, and continue callbacks for the three actions', () => {
    const props = makeProps()
    const tree = CacheColdBanner(props)
    const buttons = collectButtons(tree)
    expect(buttons).toHaveLength(3)

    const [quickBtn, aiBtn, continueBtn] = buttons
    ;(quickBtn.props.onClick as () => void)()
    ;(aiBtn.props.onClick as () => void)()
    ;(continueBtn.props.onClick as () => void)()

    expect(props.onQuickHandoff).toHaveBeenCalledTimes(1)
    expect(props.onAiHandoff).toHaveBeenCalledTimes(1)
    expect(props.onContinue).toHaveBeenCalledTimes(1)
  })

  it('keeps the deterministic handoff available when AI handoff is unavailable', () => {
    const props = makeProps({
      canAiHandoff: false,
      handoffFailedMessage: 'Gemini 生成交接失败，可改为导出最近对话'
    })
    const html = renderToStaticMarkup(createElement(CacheColdBanner, props))
    expect(html).toContain('带进度开新对话')
    expect(html).toContain('Gemini 生成交接失败，可改为导出最近对话')
    expect(html).not.toContain('AI 润色交接')

    const buttons = collectButtons(CacheColdBanner(props))
    expect(buttons).toHaveLength(2)
    ;(buttons[0].props.onClick as () => void)()
    expect(props.onQuickHandoff).toHaveBeenCalledOnce()
  })

  it('disables quick handoff while another context operation is running', () => {
    const compactingButtons = collectButtons(CacheColdBanner(makeProps({ compacting: true })))
    expect(compactingButtons[0].props.disabled).toBe(true)

    const exportingButtons = collectButtons(CacheColdBanner(makeProps({ canAiHandoff: false, exporting: true })))
    expect(exportingButtons[0].props.disabled).toBe(true)
    expect(exportingButtons[0].props.children).toBe('导出中…')
  })
})
