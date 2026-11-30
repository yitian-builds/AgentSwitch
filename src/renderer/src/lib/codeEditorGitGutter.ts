import { RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  gutter,
  keymap,
  type DecorationSet
} from '@codemirror/view'
import { computeRevertHunkChange, type GitDiffHunk } from './editorGitDiff'

export interface GitGutterLabels {
  beforeChange: string
  revertHunk: string
  close: string
  addedOnlyHint: string
}

export const setGitDiffHunksEffect = StateEffect.define<readonly GitDiffHunk[]>()
export const setPeekHunkEffect = StateEffect.define<string | null>()

class GitBarMarker extends GutterMarker {
  constructor(
    readonly kind: 'added' | 'modified' | 'deleted',
    readonly deletedAtTop: boolean
  ) {
    super()
  }

  eq(other: GutterMarker): boolean {
    return other instanceof GitBarMarker && other.kind === this.kind && other.deletedAtTop === this.deletedAtTop
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-git-bar cm-git-bar-${this.kind}${this.deletedAtTop ? ' cm-git-bar-deleted-top' : ''}`
    return el
  }
}

const addedMarker = new GitBarMarker('added', false)
const modifiedMarker = new GitBarMarker('modified', false)
const deletedMarker = new GitBarMarker('deleted', false)
const deletedTopMarker = new GitBarMarker('deleted', true)

function findHunkAtLine(hunks: readonly GitDiffHunk[], lineNumber: number): GitDiffHunk | null {
  for (const h of hunks) {
    if (lineNumber >= h.startLine && lineNumber <= h.endLine) return h
  }
  return null
}

function buildGutterMarkers(state: EditorView['state'], hunks: readonly GitDiffHunk[]) {
  const builder = new RangeSetBuilder<GutterMarker>()
  if (!hunks.length) return builder.finish()
  const maxLine = state.doc.lines
  // Map each 1-based line number to highest-priority marker (modified/added/deleted) in ascending line order.
  const byLine = new Map<number, GutterMarker>()
  for (const h of hunks) {
    if (h.type === 'deleted') {
      const ln = Math.max(1, Math.min(h.startLine, maxLine))
      if (!byLine.has(ln)) {
        byLine.set(ln, h.deletedAtTop ? deletedTopMarker : deletedMarker)
      }
      continue
    }
    const marker = h.type === 'added' ? addedMarker : modifiedMarker
    const start = Math.max(1, Math.min(h.startLine, maxLine))
    const end = Math.max(start, Math.min(h.endLine, maxLine))
    for (let ln = start; ln <= end; ln++) {
      byLine.set(ln, marker)
    }
  }
  const sortedLines = [...byLine.keys()].sort((a, b) => a - b)
  for (const ln of sortedLines) {
    const line = state.doc.line(ln)
    builder.add(line.from, line.from, byLine.get(ln)!)
  }
  return builder.finish()
}

class PeekDiffWidget extends WidgetType {
  constructor(
    readonly hunk: GitDiffHunk,
    readonly labels: GitGutterLabels
  ) {
    super()
  }

  eq(other: WidgetType): boolean {
    if (!(other instanceof PeekDiffWidget)) return false
    return (
      other.hunk.id === this.hunk.id &&
      other.hunk.oldLines.length === this.hunk.oldLines.length &&
      other.hunk.oldLines.every((l, i) => l === this.hunk.oldLines[i]) &&
      other.labels.revertHunk === this.labels.revertHunk
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement('div')
    root.className = 'cm-git-peek'
    root.setAttribute('role', 'region')
    root.setAttribute('aria-label', this.labels.beforeChange)

    const header = document.createElement('div')
    header.className = 'cm-git-peek-header'

    const meta = document.createElement('div')
    meta.className = 'cm-git-peek-meta'
    const title = document.createElement('span')
    title.className = 'cm-git-peek-title'
    title.textContent = `${this.labels.beforeChange} (HEAD)`
    const range = document.createElement('span')
    range.className = 'cm-git-peek-range'
    range.textContent =
      this.hunk.startLine === this.hunk.endLine
        ? `L${this.hunk.startLine}`
        : `L${this.hunk.startLine}–${this.hunk.endLine}`
    meta.append(title, range)

    const actions = document.createElement('div')
    actions.className = 'cm-git-peek-actions'

    const revertBtn = document.createElement('button')
    revertBtn.type = 'button'
    revertBtn.className = 'cm-git-peek-btn cm-git-peek-btn-revert'
    revertBtn.textContent = this.labels.revertHunk
    revertBtn.addEventListener('mousedown', (e) => e.preventDefault())
    revertBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const change = computeRevertHunkChange(view.state.doc.toString(), this.hunk)
      if (!change) {
        view.dispatch({ effects: setPeekHunkEffect.of(null) })
        return
      }
      view.dispatch({
        changes: change,
        effects: setPeekHunkEffect.of(null)
      })
      view.focus()
    })

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'cm-git-peek-btn'
    closeBtn.textContent = this.labels.close
    closeBtn.addEventListener('mousedown', (e) => e.preventDefault())
    closeBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      view.dispatch({ effects: setPeekHunkEffect.of(null) })
      view.focus()
    })

    actions.append(revertBtn, closeBtn)
    header.append(meta, actions)
    root.append(header)

    const body = document.createElement('div')
    body.className = 'cm-git-peek-body'
    if (this.hunk.oldLines.length > 0) {
      const pre = document.createElement('pre')
      pre.className = 'cm-git-peek-code'
      for (const line of this.hunk.oldLines) {
        const row = document.createElement('div')
        row.className = 'cm-git-peek-line'
        const prefix = document.createElement('span')
        prefix.className = 'cm-git-peek-prefix'
        prefix.textContent = '−'
        const content = document.createElement('span')
        content.className = 'cm-git-peek-text'
        content.textContent = line || ' '
        row.append(prefix, content)
        pre.append(row)
      }
      body.append(pre)
    } else {
      const empty = document.createElement('div')
      empty.className = 'cm-git-peek-empty'
      empty.textContent = this.labels.addedOnlyHint
      body.append(empty)
    }
    root.append(body)
    return root
  }

  ignoreEvent(): boolean {
    return true
  }
}

export const gitDiffHunksField = StateField.define<readonly GitDiffHunk[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGitDiffHunksEffect)) return effect.value
    }
    return value
  }
})

export const gitPeekHunkIdField = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    let next = value
    for (const effect of tr.effects) {
      if (effect.is(setPeekHunkEffect)) next = effect.value
      if (effect.is(setGitDiffHunksEffect) && next !== null) {
        if (!effect.value.some((h) => h.id === next)) next = null
      }
    }
    return next
  }
})

export function buildGitGutterExtension(getLabels: () => GitGutterLabels): Extension {
  const peekDecorationField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(_prev, tr) {
      const peekId = tr.state.field(gitPeekHunkIdField)
      if (!peekId) return Decoration.none
      const hunks = tr.state.field(gitDiffHunksField)
      const hunk = hunks.find((h) => h.id === peekId)
      if (!hunk) return Decoration.none
      const maxLine = tr.state.doc.lines
      const targetLineNum = hunk.deletedAtTop
        ? 1
        : Math.max(1, Math.min(hunk.endLine, maxLine))
      const line = tr.state.doc.line(targetLineNum)
      const pos = hunk.deletedAtTop ? line.from : line.to
      const side = hunk.deletedAtTop ? -1 : 1
      const widget = Decoration.widget({
        widget: new PeekDiffWidget(hunk, getLabels()),
        block: true,
        side
      })
      return Decoration.set([widget.range(pos)])
    },
    provide: (f) => EditorView.decorations.from(f)
  })

  const gitGutter = gutter({
    class: 'cm-git-gutter',
    markers: (view) => buildGutterMarkers(view.state, view.state.field(gitDiffHunksField)),
    domEventHandlers: {
      mousedown(view, line) {
        const lineNum = view.state.doc.lineAt(line.from).number
        const hunks = view.state.field(gitDiffHunksField)
        const hunk = findHunkAtLine(hunks, lineNum)
        if (!hunk) return false
        const currentPeek = view.state.field(gitPeekHunkIdField)
        view.dispatch({
          effects: setPeekHunkEffect.of(currentPeek === hunk.id ? null : hunk.id)
        })
        return true
      }
    }
  })

  const peekEscapeKeymap = keymap.of([
    {
      key: 'Escape',
      run(view) {
        if (!view.state.field(gitPeekHunkIdField)) return false
        view.dispatch({ effects: setPeekHunkEffect.of(null) })
        return true
      }
    }
  ])

  return [gitDiffHunksField, gitPeekHunkIdField, peekDecorationField, gitGutter, peekEscapeKeymap]
}
