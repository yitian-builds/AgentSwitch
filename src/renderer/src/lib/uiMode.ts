import type { ProfileKind } from '@shared/types'

export type UiMode = 'simple' | 'developer'

type ModePreferences = { showGitTools?: unknown; showDebugTerminal?: unknown }

export function resolveUiMode(value: unknown, settings: ModePreferences = {}): UiMode {
  if (value === 'simple' || value === 'developer') return value
  return value === undefined && (settings.showGitTools === true || settings.showDebugTerminal === true)
    ? 'developer'
    : 'simple'
}

export function getUiModeVisibility(mode: UiMode, settings: ModePreferences) {
  const developer = mode === 'developer'
  return {
    sidebarEngineering: developer,
    gitStatus: developer && settings.showGitTools === true,
    debugTerminal: developer && settings.showDebugTerminal === true,
    composerAdvanced: developer,
    readerMode: !developer,
    quickSkillsSimple: !developer,
    plainLanguage: !developer
  }
}

const copy = {
  cacheTitle: ['mode.cacheTitle', 'wb.ctxColdTitle'],
  cacheDescription: ['mode.cacheDescription', 'wb.ctxColdDesc'],
  cacheQuick: ['mode.cacheQuick', 'wb.ctxColdQuickHandoff'],
  cacheAi: ['mode.cacheAi', 'wb.ctxColdAiHandoff'],
  cacheContinue: ['mode.cacheContinue', 'wb.ctxColdContinue'],
  compact: ['mode.compact', 'wb.ctxCompact'],
  skills: ['mode.skills', 'ext.quickSkills']
} as const

export function getModeCopyKey<K extends keyof typeof copy>(mode: UiMode, key: K): (typeof copy)[K][number] {
  return copy[key][mode === 'simple' ? 0 : 1]
}

export function getSimpleEngineNameKey(kind: ProfileKind) {
  return `mode.engine.${kind}` as const
}

export function getThreadMenuDisclosure(mode: UiMode) {
  const projectActions = mode === 'developer'
  return { projectActions, deleteMessage: projectActions ? 'del.message' : 'del.simpleMessage' } as const
}
