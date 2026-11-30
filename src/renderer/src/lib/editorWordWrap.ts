import { Compartment, type Extension, type StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { StorageLike } from './editorPersistence'

export const EDITOR_WORD_WRAP_STORAGE_KEY = 'agentswitch.editor.wordWrap'
export const DEFAULT_EDITOR_WORD_WRAP = true

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * Loads the persisted global editor word-wrap preference.
 * Defaults to `true` when unset, unavailable, or corrupted.
 */
export function loadEditorWordWrap(storage: StorageLike | null = getDefaultStorage()): boolean {
  if (!storage) return DEFAULT_EDITOR_WORD_WRAP
  try {
    const raw = storage.getItem(EDITOR_WORD_WRAP_STORAGE_KEY)
    if (raw === null) return DEFAULT_EDITOR_WORD_WRAP
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === '0') return false
    if (normalized === 'true' || normalized === '1') return true
    return DEFAULT_EDITOR_WORD_WRAP
  } catch {
    return DEFAULT_EDITOR_WORD_WRAP
  }
}

/** Persists the global editor word-wrap preference. */
export function saveEditorWordWrap(enabled: boolean, storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(EDITOR_WORD_WRAP_STORAGE_KEY, enabled ? 'true' : 'false')
  } catch {
    /* Ignore storage quota or security errors. */
  }
}

/** Returns the CodeMirror 6 extension for the requested word-wrap state. */
export function buildWordWrapExtension(enabled: boolean): Extension {
  return enabled ? EditorView.lineWrapping : []
}

/** Creates a Compartment reconfiguration effect for toggling word wrap in place. */
export function reconfigureWordWrap(compartment: Compartment, enabled: boolean): StateEffect<unknown> {
  return compartment.reconfigure(buildWordWrapExtension(enabled))
}
