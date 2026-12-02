/**
 * Lightweight bridge so WorkbenchPage can read the active CodeEditor selection on ⌘⇧F
 * without statically importing `@codemirror/view` into the main renderer entry chunk.
 */
type SelectionReader = (host: HTMLElement) => string | null

let reader: SelectionReader | null = null

export function registerCodeEditorSelectionReader(fn: SelectionReader): void {
  reader = fn
}

export function readCodeEditorSelection(host: HTMLElement): string | null {
  return reader ? reader(host) : null
}
