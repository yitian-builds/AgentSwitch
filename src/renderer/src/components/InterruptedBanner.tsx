import type { AssistantMessage, Message, Thread } from '@shared/chat'
import { IconAlert, IconX } from './icons'
import { t } from '../state/i18n'

export interface InterruptedStepArtifact {
  stepNumber: number
  relPath: string
  absPath: string | null
  agentName: string
  outputs: string[]
}

export interface InterruptedTurnInfo {
  turnId: string
  runDirRel: string | null
  interruptedSteps: AssistantMessage[]
  parallelInterruptedCount: number
  doneStepArtifacts: InterruptedStepArtifact[]
  modifiedFiles: string[]
}

export interface InterruptedBannerProps {
  parallelInterruptedCount?: number
  stepArtifactCount?: number
  runDirRel?: string | null
  disabled?: boolean
  onResume: () => void
  onDismiss: () => void
}

const btnBase =
  'inline-flex h-7 shrink-0 items-center justify-center rounded-lg text-[12px] font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

export function deriveInterruptedTurn(thread: Thread | null, messages: Message[]): InterruptedTurnInfo | null {
  if (!thread || thread.activeTurn || thread.pause) return null
  let lastNonSystem: Message | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'system') {
      lastNonSystem = messages[i]
      break
    }
  }
  if (!lastNonSystem || lastNonSystem.role === 'user' || !lastNonSystem.turnId) return null
  const turnId = lastNonSystem.turnId
  if (thread.interruptedDismissedTurnId === turnId) return null

  const turnSteps = messages.filter(
    (m): m is AssistantMessage => m.role === 'assistant' && m.turnId === turnId
  )
  const interruptedSteps = turnSteps.filter((m) => m.status === 'interrupted')
  if (!interruptedSteps.length) return null

  const parallelInterruptedCount = interruptedSteps.filter(
    (m) => m.batchMode === 'parallel' || !!m.dispatchedBy
  ).length

  const sanitizedTurnId = turnId.replace(/[^\w-]/g, '')
  const runDirRel = sanitizedTurnId ? `.agentswitch/runs/${sanitizedTurnId}` : null
  const baseDir = (thread.workdir ?? thread.projectDir)?.replace(/[\\/]+$/, '') ?? null

  const doneStepArtifacts: InterruptedStepArtifact[] = []
  const modifiedSet = new Set<string>()

  turnSteps.forEach((step, idx) => {
    for (const act of step.activity) {
      if (act.type === 'write' && act.target) modifiedSet.add(act.target)
    }
    if (step.status === 'done' && runDirRel) {
      const stepNumber = idx + 1
      const relPath = `${runDirRel}/step-${stepNumber}.md`
      doneStepArtifacts.push({
        stepNumber,
        relPath,
        absPath: baseDir ? `${baseDir}/${relPath}` : null,
        agentName: step.agent.name,
        outputs: step.outputs
      })
    }
  })

  return {
    turnId,
    runDirRel,
    interruptedSteps,
    parallelInterruptedCount,
    doneStepArtifacts,
    modifiedFiles: [...modifiedSet]
  }
}

export function buildInterruptedResumePrompt(
  info: InterruptedTurnInfo,
  existingStepPaths?: Readonly<Partial<Record<string, boolean>>>
): string {
  const lines: string[] = [
    t('wb.interruptedResumePromptHeader'),
    '',
    t('wb.interruptedResumePromptChecks')
  ]

  const confirmedArtifacts = existingStepPaths
    ? info.doneStepArtifacts.filter((a) => !!a.absPath && existingStepPaths[a.absPath] === true)
    : info.doneStepArtifacts

  if (info.runDirRel && (confirmedArtifacts.length > 0 || !existingStepPaths)) {
    lines.push(t('wb.interruptedResumePromptRunDir', { dir: `${info.runDirRel}/` }))
  }

  const doneFiles: string[] = []
  for (const artifact of confirmedArtifacts) {
    doneFiles.push(`${artifact.relPath} (${artifact.agentName})`)
    for (const out of artifact.outputs) {
      if (!doneFiles.includes(out)) doneFiles.push(out)
    }
  }
  if (doneFiles.length > 0) {
    lines.push(t('wb.interruptedResumePromptDoneSteps', { files: doneFiles.join(', ') }))
  }

  const pendingParts = info.interruptedSteps.map((step) => {
    const tags: string[] = []
    if (step.batchMode === 'parallel') tags.push(t('wb.parallelBatchTitle'))
    if (step.dispatchedBy) tags.push(t('wb.dispatchedBy', { name: step.dispatchedBy.name }))
    if (step.files?.length) tags.push(step.files.join(', '))
    return tags.length ? `${step.agent.name} (${tags.join(' · ')})` : step.agent.name
  })
  if (pendingParts.length > 0) {
    lines.push(t('wb.interruptedResumePromptPendingSteps', { steps: pendingParts.join(', ') }))
  }

  if (info.modifiedFiles.length > 0) {
    const maxFiles = 12
    const listed = info.modifiedFiles.slice(0, maxFiles).join(', ')
    const suffix = info.modifiedFiles.length > maxFiles ? ` (+${info.modifiedFiles.length - maxFiles})` : ''
    lines.push(t('wb.interruptedResumePromptModifiedFiles', { files: `${listed}${suffix}` }))
  }

  return lines.join('\n')
}

export function InterruptedBanner({
  parallelInterruptedCount = 0,
  stepArtifactCount = 0,
  runDirRel = null,
  disabled = false,
  onResume,
  onDismiss
}: InterruptedBannerProps) {
  const dirLabel = runDirRel ? `${runDirRel}/` : ''
  const hintText =
    parallelInterruptedCount > 0 && stepArtifactCount > 0
      ? t('wb.interruptedBannerHintBoth', { parallel: parallelInterruptedCount, steps: stepArtifactCount, dir: dirLabel })
      : parallelInterruptedCount > 0
        ? t('wb.interruptedBannerHintParallel', { n: parallelInterruptedCount })
        : stepArtifactCount > 0
          ? t('wb.interruptedBannerHintSteps', { n: stepArtifactCount, dir: dirLabel })
          : null

  return (
    <div
      role="status"
      data-interrupted-banner
      className="relative mb-2 overflow-hidden rounded-xl border border-editor-hairline bg-surface-2"
    >
      <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-r-full bg-warn" />
      <div className="flex flex-col gap-2.5 py-2.5 pr-3 pl-4 @min-[720px]/chat-pane:flex-row @min-[720px]/chat-pane:items-center @min-[720px]/chat-pane:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <IconAlert size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-snug font-medium text-ink">
              {t('wb.interruptedBannerTitle')}
            </p>
            {hintText && (
              <p
                title={hintText}
                className="mt-0.5 truncate text-[12px] leading-relaxed text-ink-2 tabular-nums"
              >
                {hintText}
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-6 @min-[720px]/chat-pane:pl-0">
          <button
            type="button"
            disabled={disabled}
            onClick={onResume}
            className={`${btnBase} bg-(--as-primary-btn-bg) px-2.5 text-(--as-primary-btn-fg) hover:opacity-90`}
          >
            {t('wb.interruptedContinue')}
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className={`${btnBase} px-2 text-ink-2 hover:bg-fill hover:text-ink`}
          >
            {t('wb.interruptedDismiss')}
          </button>
          <button
            type="button"
            onClick={onDismiss}
            title={t('wb.interruptedCloseAria')}
            aria-label={t('wb.interruptedCloseAria')}
            className={`${btnBase} w-7 text-ink-3 hover:bg-fill hover:text-ink`}
          >
            <IconX size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
