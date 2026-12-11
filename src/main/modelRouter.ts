import type { DispatchAccess, ModelOption, ProfileConfig } from '@shared/types'
import {
  isAutoModel,
  pickModelForTier,
  type ModelRouteReason,
  type ModelTier,
  type RouteDecision
} from '@shared/modelRouter'
import { getAvailableModelsSync } from './models'

export type RouteStepKind = 'own' | 'mention' | 'dispatch' | 'summary'

export interface RouteTaskInput {
  cfg: ProfileConfig
  text: string
  stepKind: RouteStepKind
  access?: DispatchAccess | null
  files?: readonly string[]
  hasAttachments?: boolean
  availableModels?: readonly ModelOption[]
  lockedModel?: string | null
  resuming?: boolean
}

const DEEP_KEYWORDS_RE =
  /架构设计|系统架构|架构评审|跨端协议|协议设计|状态机|数据迁移|重构|并发|竞态|死锁|内存泄漏|内存泄露|崩溃|闪退|堆栈|调用栈|安全审计|安全漏洞|漏洞分析|权限绕过|性能优化|性能瓶颈|深度排查|根因分析|终审|架构审查|architecture|architectural|refactor|redesign|protocol\s*design|state\s*machine|schema\s*migration|concurrency|race\s*condition|deadlock|memory\s*leak|crash|stack\s*trace|backtrace|security\s*audit|vulnerability|performance\s*optimi|bottleneck|root\s*cause|deep\s*dive|final\s*review/i

const FINAL_OR_ARCH_REVIEW_RE =
  /终审|架构评审|架构审查|安全审计|final\s*review|architecture\s*review|security\s*audit/i

const LIGHTWEIGHT_KEYWORDS_RE =
  /多语言|i18n|国际化|翻译|词条|文案润色|润色|commit\s*message|提交信息|格式化|总结摘要|摘要|总结一下|起名|命名建议|translate|translation|copyedit|polish\s*(?:text|copy)|summarize|summary|format\s*(?:json|yaml|markdown|code)|naming/i

const CODE_EDIT_OR_DEBUG_RE =
  /修改|修复|实现|编写|新建|创建|删除|重构|调试|排查|报错|异常|错误|测试|单测|跑一下|运行|构建|部署|提交|补齐|接入|改造|优化|升级|fix|implement|write|create|delete|debug|error|exception|bug|test|run|build|deploy|edit|modify|add|remove|update|patch|refactor/i

const STRUCTURED_CODE_EDIT_RE =
  /修改|修复|实现|补齐|更新|编辑|写入|代码|组件|接口|函数|文件|i18n\/|locales\/|\.(?:ts|tsx|js|jsx|swift|py|go|rs|json|css)\b|edit|modify|update|patch|implement|fix/i

const STACK_OR_CODE_RE =
  /```|^\s*at\s+\S+\s+\([^)]+:\d+:\d+\)|\b(?:Error|Exception|TypeError|ReferenceError|RangeError|Panic|FATAL)\s*:/m

const MULTI_STAGE_LIST_RE = /(?:^|\n)\s*(?:\d+[.)、]|[-*]\s+|#{2,3}\s+)/g

function isLongComplexTask(text: string): boolean {
  if (text.length <= 1500) return false
  if (STACK_OR_CODE_RE.test(text)) return true
  const listMatches = text.match(MULTI_STAGE_LIST_RE)
  return (listMatches?.length ?? 0) >= 3
}

/**
 * Pure 0-token local classifier:
 *   1. High-risk / complex reasoning -> `deep`
 *   2. Clear lightweight / read-only subtask -> `fast`
 *   3. Everything else -> `balanced` (conservative default)
 */
export function classifyTaskTier(input: {
  text: string
  stepKind: RouteStepKind
  access?: DispatchAccess | null
  files?: readonly string[]
  hasAttachments?: boolean
}): { tier: ModelTier; reason: ModelRouteReason; codeEdit: boolean } {
  const trimmed = input.text.trim()
  const filesCount = input.files?.length ?? 0
  const isDispatch = input.stepKind === 'dispatch'

  // 1. High-risk / deep reasoning always wins.
  if (DEEP_KEYWORDS_RE.test(trimmed)) {
    return { tier: 'deep', reason: 'deep_reasoning', codeEdit: true }
  }
  if (isLongComplexTask(trimmed)) {
    return { tier: 'deep', reason: 'deep_reasoning', codeEdit: true }
  }
  if (isDispatch && input.access !== 'read') {
    if (filesCount >= 5 || FINAL_OR_ARCH_REVIEW_RE.test(trimmed)) {
      return { tier: 'deep', reason: 'deep_reasoning', codeEdit: true }
    }
  }

  // 2. Clear read-only dispatch subtasks drop to fast (unless they hit deep keywords above).
  if (isDispatch && input.access === 'read') {
    return { tier: 'fast', reason: 'readonly_subtask', codeEdit: false }
  }

  // 3. Explicit lightweight tasks (translation, copy polish, commit message, formatting, summary, naming).
  if (LIGHTWEIGHT_KEYWORDS_RE.test(trimmed)) {
    const codeEdit = STRUCTURED_CODE_EDIT_RE.test(trimmed) || filesCount > 0
    return { tier: 'fast', reason: 'lightweight_task', codeEdit }
  }

  // 4. Very short pure Q&A without attachments or code-edit/debug verbs.
  if (
    trimmed.length > 0 &&
    trimmed.length < 120 &&
    !input.hasAttachments &&
    !CODE_EDIT_OR_DEBUG_RE.test(trimmed)
  ) {
    return { tier: 'fast', reason: 'lightweight_task', codeEdit: false }
  }

  // 5. Default to balanced for standard development, UI tweaks, tests, and clear bug fixes.
  return { tier: 'balanced', reason: 'standard_dev', codeEdit: true }
}

/**
 * 0-token local Auto model router.
 * Protects warm-session prompt caches by returning `lockedModel` untouched when `resuming` is true.
 */
export function routeModel(input: RouteTaskInput): RouteDecision {
  const { cfg, resuming, lockedModel } = input
  if (resuming && lockedModel && !isAutoModel(lockedModel)) {
    return {
      tier: 'balanced',
      model: lockedModel,
      reason: 'standard_dev',
      auto: true,
      locked: true
    }
  }

  const { tier, reason, codeEdit } = classifyTaskTier({
    text: input.text,
    stepKind: input.stepKind,
    access: input.access,
    files: input.files,
    hasAttachments: input.hasAttachments
  })

  const models = input.availableModels ?? getAvailableModelsSync(cfg)
  const resolved = pickModelForTier(cfg.kind, models, tier, {
    codeEdit,
    defaultModel: isAutoModel(cfg.defaultModel) ? null : cfg.defaultModel
  })

  if (!resolved || isAutoModel(resolved)) {
    return {
      tier,
      model: null,
      reason: 'fallback',
      auto: true,
      locked: false
    }
  }

  return {
    tier,
    model: resolved,
    reason,
    auto: true,
    locked: false
  }
}
