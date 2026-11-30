import { describe, expect, it } from 'vitest'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { StorageLike } from './editorPersistence'
import {
  buildWordWrapExtension,
  DEFAULT_EDITOR_WORD_WRAP,
  EDITOR_WORD_WRAP_STORAGE_KEY,
  loadEditorWordWrap,
  reconfigureWordWrap,
  saveEditorWordWrap
} from './editorWordWrap'

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) }
  }
}

describe('editorWordWrap', () => {
  it('defaults to true when storage is empty, unavailable, or contains invalid values', () => {
    const storage = createMemoryStorage()
    expect(DEFAULT_EDITOR_WORD_WRAP).toBe(true)
    expect(loadEditorWordWrap(storage)).toBe(true)
    expect(loadEditorWordWrap(null)).toBe(true)

    storage.setItem(EDITOR_WORD_WRAP_STORAGE_KEY, 'not-a-boolean')
    expect(loadEditorWordWrap(storage)).toBe(true)

    storage.setItem(EDITOR_WORD_WRAP_STORAGE_KEY, '')
    expect(loadEditorWordWrap(storage)).toBe(true)

    const throwingStorage: StorageLike = {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('blocked') }
    }
    expect(loadEditorWordWrap(throwingStorage)).toBe(true)
    expect(() => saveEditorWordWrap(false, throwingStorage)).not.toThrow()
  })

  it('persists and restores boolean word-wrap preference across reads', () => {
    const storage = createMemoryStorage()
    saveEditorWordWrap(false, storage)
    expect(storage.getItem(EDITOR_WORD_WRAP_STORAGE_KEY)).toBe('false')
    expect(loadEditorWordWrap(storage)).toBe(false)

    saveEditorWordWrap(true, storage)
    expect(storage.getItem(EDITOR_WORD_WRAP_STORAGE_KEY)).toBe('true')
    expect(loadEditorWordWrap(storage)).toBe(true)
  })

  it('dynamically toggles EditorView.lineWrapping via Compartment without losing document or selection', () => {
    const wordWrapCompartment = new Compartment()
    const doc = 'const longLine = "' + 'a'.repeat(240) + '"\nconst second = 2\n'
    let state = EditorState.create({
      doc,
      selection: { anchor: 10, head: 24 },
      extensions: [wordWrapCompartment.of(buildWordWrapExtension(true))]
    })

    expect(wordWrapCompartment.get(state)).toBe(EditorView.lineWrapping)
    expect(state.facet(EditorView.contentAttributes)).toContainEqual({ class: 'cm-lineWrapping' })

    // Toggle off
    state = state.update({ effects: reconfigureWordWrap(wordWrapCompartment, false) }).state
    expect(wordWrapCompartment.get(state)).toEqual([])
    expect(state.facet(EditorView.contentAttributes)).not.toContainEqual({ class: 'cm-lineWrapping' })
    expect(state.doc.toString()).toBe(doc)
    expect(state.selection.main.anchor).toBe(10)
    expect(state.selection.main.head).toBe(24)

    // Toggle back on
    state = state.update({ effects: reconfigureWordWrap(wordWrapCompartment, true) }).state
    expect(wordWrapCompartment.get(state)).toBe(EditorView.lineWrapping)
    expect(state.facet(EditorView.contentAttributes)).toContainEqual({ class: 'cm-lineWrapping' })
    expect(state.doc.toString()).toBe(doc)
    expect(state.selection.main.anchor).toBe(10)
    expect(state.selection.main.head).toBe(24)
  })
})
