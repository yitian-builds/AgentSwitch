import { describe, expect, it, vi } from 'vitest'
import { AUTO_MODEL_ID, isAutoModel, pickModelForTier, supportsAutoRouting } from '@shared/modelRouter'
import type { ModelOption, ProfileConfig } from '@shared/types'

vi.mock('./models', () => ({
  getAvailableModelsSync: vi.fn(() => [])
}))

import { classifyTaskTier, routeModel } from './modelRouter'

const CLAUDE_MODELS: ModelOption[] = [
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', group: 'main' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: 'main' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: 'main' }
]

const CODEX_MODELS: ModelOption[] = [
  { id: 'gpt-5.4', label: 'GPT-5.4', group: 'main', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', group: 'main', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
]

const GEMINI_MODELS: ModelOption[] = [
  { id: 'gemini-3-pro', label: 'Gemini 3 Pro', group: 'main', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash', group: 'main' }
]

const makeCfg = (kind: ProfileConfig['kind'], defaultModel = AUTO_MODEL_ID): ProfileConfig =>
  ({ id: `${kind}-1`, kind, name: kind, defaultModel }) as ProfileConfig

describe('classifyTaskTier', () => {
  it('routes deep reasoning keywords to deep', () => {
    expect(classifyTaskTier({ text: '请帮我做一次完整的架构设计和重构方案', stepKind: 'own' })).toMatchObject({
      tier: 'deep',
      reason: 'deep_reasoning'
    })
    expect(classifyTaskTier({ text: 'Investigate deadlock and memory leak in worker pool', stepKind: 'own' })).toMatchObject({
      tier: 'deep',
      reason: 'deep_reasoning'
    })
  })

  it('routes long structured prompts with stack traces to deep', () => {
    const longPrompt = `${'背景说明与上下文描述。'.repeat(160)}\n1. 排查链路\n2. 修复并发竞态\n\`\`\`\nTypeError: Cannot read properties of undefined\n    at worker.ts:42:10\n\`\`\``
    expect(classifyTaskTier({ text: longPrompt, stepKind: 'own' })).toMatchObject({
      tier: 'deep',
      reason: 'deep_reasoning'
    })
  })

  it('routes lightweight i18n/translation/copy tasks to fast', () => {
    expect(classifyTaskTier({ text: '帮我把这几条 i18n 词条翻译成日语和繁体中文', stepKind: 'own' })).toMatchObject({
      tier: 'fast',
      reason: 'lightweight_task',
      codeEdit: false
    })
    expect(classifyTaskTier({ text: '修改 locales/zh-CN.ts 的 i18n 词条翻译', stepKind: 'own' })).toMatchObject({
      tier: 'fast',
      reason: 'lightweight_task',
      codeEdit: true
    })
    expect(classifyTaskTier({ text: '帮我写一个简洁的 commit message', stepKind: 'own' })).toMatchObject({
      tier: 'fast',
      reason: 'lightweight_task',
      codeEdit: false
    })
  })

  it('routes short pure Q&A without attachments or edit verbs to fast, but keeps edit prompts balanced', () => {
    expect(classifyTaskTier({ text: 'TypeScript 的 satisfies 关键字有什么用？', stepKind: 'own' })).toMatchObject({
      tier: 'fast',
      reason: 'lightweight_task'
    })
    expect(classifyTaskTier({ text: '修复登录页按钮点击无响应的问题', stepKind: 'own' })).toMatchObject({
      tier: 'balanced',
      reason: 'standard_dev'
    })
    expect(classifyTaskTier({ text: '这个报错什么意思？', stepKind: 'own', hasAttachments: true })).toMatchObject({
      tier: 'balanced',
      reason: 'standard_dev'
    })
  })

  it('routes dispatch read-only subtasks to fast and multi-file write subtasks to deep', () => {
    expect(classifyTaskTier({
      text: '查找项目中所有调用 useModels 的位置',
      stepKind: 'dispatch',
      access: 'read'
    })).toMatchObject({ tier: 'fast', reason: 'readonly_subtask' })

    expect(classifyTaskTier({
      text: '做一次全仓安全审计并检查权限绕过风险',
      stepKind: 'dispatch',
      access: 'read'
    })).toMatchObject({ tier: 'deep', reason: 'deep_reasoning' })

    expect(classifyTaskTier({
      text: '更新所有渲染组件以支持新主题变量',
      stepKind: 'dispatch',
      access: 'write',
      files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']
    })).toMatchObject({ tier: 'deep', reason: 'deep_reasoning' })
  })

  it('defaults regular development tasks to balanced', () => {
    expect(classifyTaskTier({
      text: '给 ModelCapsule 增加一个下拉选项并补两条单测，确保样式对齐设计规范和深浅色主题切换正常。',
      stepKind: 'own'
    })).toMatchObject({
      tier: 'balanced',
      reason: 'standard_dev'
    })
  })
})

describe('pickModelForTier & supportsAutoRouting', () => {
  it('picks opus/sonnet/haiku for claude and floors fast to sonnet on codeEdit', () => {
    expect(pickModelForTier('claude', CLAUDE_MODELS, 'deep')).toBe('claude-opus-4-6')
    expect(pickModelForTier('claude', CLAUDE_MODELS, 'balanced')).toBe('claude-sonnet-4-6')
    expect(pickModelForTier('claude', CLAUDE_MODELS, 'fast')).toBe('claude-haiku-4-5')
    expect(pickModelForTier('claude', CLAUDE_MODELS, 'fast', { codeEdit: true })).toBe('claude-sonnet-4-6')
  })

  it('maps codex tiers to effort levels on the primary model', () => {
    expect(pickModelForTier('codex', CODEX_MODELS, 'fast')).toBe('gpt-5.4:low')
    expect(pickModelForTier('codex', CODEX_MODELS, 'balanced')).toBe('gpt-5.4:medium')
    expect(pickModelForTier('codex', CODEX_MODELS, 'deep')).toBe('gpt-5.4:high')
  })

  it('maps gemini tiers to flash/low, medium, high', () => {
    expect(pickModelForTier('gemini', GEMINI_MODELS, 'fast')).toBe('gemini-3-flash')
    expect(pickModelForTier('gemini', GEMINI_MODELS, 'balanced')).toBe('gemini-3-pro:medium')
    expect(pickModelForTier('gemini', GEMINI_MODELS, 'deep')).toBe('gemini-3-pro:high')
  })

  it('falls back safely to null for single-model without efforts or empty list, never returning auto', () => {
    const single: ModelOption[] = [{ id: 'custom-only', label: 'Custom Only', group: 'main' }]
    expect(supportsAutoRouting('reasonix', single)).toBe(false)
    expect(pickModelForTier('reasonix', single, 'deep')).toBeNull()
    expect(pickModelForTier('claude', [], 'balanced')).toBeNull()
    expect(isAutoModel(AUTO_MODEL_ID)).toBe(true)
    expect(isAutoModel('AUTO')).toBe(true)
  })
})

describe('routeModel', () => {
  it('strictly preserves lockedModel on warm resumed sessions even with deep keywords', () => {
    const decision = routeModel({
      cfg: makeCfg('claude'),
      availableModels: CLAUDE_MODELS,
      text: '现在来做一次彻底的架构重构和并发死锁排查',
      stepKind: 'own',
      resuming: true,
      lockedModel: 'claude-sonnet-4-6'
    })
    expect(decision).toEqual({
      tier: 'balanced',
      model: 'claude-sonnet-4-6',
      reason: 'standard_dev',
      auto: true,
      locked: true
    })
  })

  it('routes freshly on cold start and falls back cleanly when account has no model list', () => {
    const cold = routeModel({
      cfg: makeCfg('claude'),
      availableModels: CLAUDE_MODELS,
      text: '排查内存泄漏和并发死锁根因',
      stepKind: 'own',
      resuming: false
    })
    expect(cold).toEqual({
      tier: 'deep',
      model: 'claude-opus-4-6',
      reason: 'deep_reasoning',
      auto: true,
      locked: false
    })

    const fallback = routeModel({
      cfg: makeCfg('claude'),
      availableModels: [],
      text: '排查内存泄漏和并发死锁根因',
      stepKind: 'own',
      resuming: false
    })
    expect(fallback.model).toBeNull()
    expect(fallback.reason).toBe('fallback')
    expect(isAutoModel(fallback.model)).toBe(false)
  })
})
