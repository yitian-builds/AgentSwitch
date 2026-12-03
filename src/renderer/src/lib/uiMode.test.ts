import { expect, it } from 'vitest'
import { getModeCopyKey, getThreadMenuDisclosure, getSimpleEngineNameKey, getUiModeVisibility, resolveUiMode } from './uiMode'

it('uses explicit mode first and strict booleans only for legacy settings', () => {
  expect(resolveUiMode('simple', { showGitTools: true })).toBe('simple')
  expect(resolveUiMode('developer', {})).toBe('developer')
  expect(resolveUiMode(undefined, { showDebugTerminal: true })).toBe('developer')
  expect(resolveUiMode(undefined, { showGitTools: 'true' })).toBe('simple')
  expect(resolveUiMode(null, { showGitTools: true })).toBe('simple')
})

it('hides advanced controls only in Simple mode and respects individual preferences in Developer mode', () => {
  const preferences = { showGitTools: true, showDebugTerminal: true }
  expect(getUiModeVisibility('simple', preferences)).toEqual({
    sidebarEngineering: false, gitStatus: false, debugTerminal: false, composerAdvanced: false,
    readerMode: true, quickSkillsSimple: true, plainLanguage: true
  })
  expect(getUiModeVisibility('developer', preferences)).toEqual({
    sidebarEngineering: true, gitStatus: true, debugTerminal: true, composerAdvanced: true,
    readerMode: false, quickSkillsSimple: false, plainLanguage: false
  })
  expect(getUiModeVisibility('developer', {})).toMatchObject({ gitStatus: false, debugTerminal: false })
})

it('maps simple labels while retaining the existing developer translation keys', () => {
  expect(getModeCopyKey('simple', 'cacheTitle')).toBe('mode.cacheTitle')
  expect(getModeCopyKey('developer', 'cacheTitle')).toBe('wb.ctxColdTitle')
  expect(getModeCopyKey('simple', 'compact')).toBe('mode.compact')
  expect(getModeCopyKey('developer', 'skills')).toBe('ext.quickSkills')
})


it('maps all five real engine kinds to friendly locale keys', () => {
  expect(['claude', 'codex', 'gemini', 'reasonix', 'kiro'].map((kind) =>
    getSimpleEngineNameKey(kind as Parameters<typeof getSimpleEngineNameKey>[0])
  )).toEqual(['mode.engine.claude', 'mode.engine.codex', 'mode.engine.gemini', 'mode.engine.reasonix', 'mode.engine.kiro'])
})

it('keeps folder actions and the original-session cleanup wording in Developer mode only', () => {
  expect(getThreadMenuDisclosure('simple')).toEqual({ projectActions: false, deleteMessage: 'del.simpleMessage' })
  expect(getThreadMenuDisclosure('developer')).toEqual({ projectActions: true, deleteMessage: 'del.message' })
})
