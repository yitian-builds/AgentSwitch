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
    handoffTokens: '16k',
    compacting: false,
    exporting: false,
    canAiHandoff: true,
    aiHandoffSourceName: 'Gemini',
    handoffFailedMessage: null,
    onQuickHandoff: vi.fn(),
    onAiHandoff: vi.fn(),
    onExportHandoff: vi.fn(),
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
    expect(html).toContain('继续将全价重读约 215k，交接新会话仅约 16k（历史完整保留）')

    // Restrained rounded-lg buttons (no oversized rounded-full pills, no redundant left close button)
    expect(html).toContain('快速交接')
    expect(html).toContain('AI 总结交接')
    expect(html).toContain('继续当前')
    expect(html).toContain('title="立即新开会话并交接核心上下文，仅需约 16k"')
    expect(html).toContain('title="让 Gemini 生成交接摘要并开启新会话"')
    expect(html).not.toContain('rounded-full')
    expect(html).not.toContain('aria-label="关闭"')
  })

  it('uses plain language in Simple mode and keeps exact token comparison in the tooltip', () => {
    const html = renderToStaticMarkup(createElement(CacheColdBanner, makeProps({ uiMode: 'simple' })))
    expect(html).toContain('对话较长，开新窗口继续更省额度')
    expect(html).toContain('系统会自动带上当前讨论重点，历史记录完整保留')
    expect(html).toContain('title="继续将全价重读约 215k，交接新会话仅约 16k（历史完整保留）"')
    expect(html).toContain('省额度继续')
    expect(html).toContain('AI 整理后继续')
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
    expect(props.onExportHandoff).not.toHaveBeenCalled()
  })

  it('falls back to export handoff and displays failure reason when AI handoff is unavailable', () => {
    const props = makeProps({
      canAiHandoff: false,
      handoffFailedMessage: 'Gemini 生成交接失败，可改为导出最近对话'
    })
    const html = renderToStaticMarkup(createElement(CacheColdBanner, props))
    expect(html).toContain('导出交接')
    expect(html).toContain('Gemini 生成交接失败，可改为导出最近对话')
    expect(html).not.toContain('AI 总结交接')

    const buttons = collectButtons(CacheColdBanner(props))
    expect(buttons).toHaveLength(3)
    ;(buttons[1].props.onClick as () => void)()
    expect(props.onExportHandoff).toHaveBeenCalledTimes(1)
  })

  it('disables quick handoff while compacting and export handoff while exporting', () => {
    const compactingButtons = collectButtons(CacheColdBanner(makeProps({ compacting: true })))
    expect(compactingButtons[0].props.disabled).toBe(true)

    const exportingButtons = collectButtons(CacheColdBanner(makeProps({ canAiHandoff: false, exporting: true })))
    expect(exportingButtons[1].props.disabled).toBe(true)
    expect(exportingButtons[1].props.children).toBe('导出中…')
  })
})
