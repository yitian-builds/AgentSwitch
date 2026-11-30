import { Compartment, type Extension, type StateEffect } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { getSearchQuery } from '@codemirror/search'
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight'
import { gitDiffHunksField, setGitDiffHunksEffect } from './codeEditorGitGutter'
import {
  computeMinimapLayout,
  mapGitHunksToMinimapMarkers,
  mapLineRangeToMinimapBand,
  MINIMAP_LINE_STEP_PX,
  MINIMAP_WIDTH_PX,
  minimapDragDeltaToScrollTop,
  minimapYToScrollTop,
  shouldShowMinimap,
  type MinimapDiffIndicatorSide,
  type MinimapLayout
} from './editorMinimap'

export interface MinimapExtensionOptions {
  dark: boolean
  enabled: boolean
  diffIndicatorSide?: MinimapDiffIndicatorSide
}

const lightMinimapHighlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.moduleKeyword], class: '#af00db' },
  { tag: [t.string, t.special(t.string), t.inserted], class: '#a31515' },
  { tag: [t.number, t.bool, t.null, t.atom], class: '#098658' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: '#8c959f' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: '#795e26' },
  { tag: [t.typeName, t.className, t.namespace], class: '#267f99' },
  { tag: [t.propertyName, t.attributeName], class: '#0451a5' },
  { tag: [t.tagName], class: '#800000' },
  { tag: [t.variableName, t.definition(t.variableName)], class: '#24292f' },
  { tag: [t.heading], class: '#0451a5' },
  { tag: [t.link, t.url], class: '#0066d6' }
])

const darkMinimapHighlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.moduleKeyword], class: '#c586c0' },
  { tag: [t.string, t.special(t.string), t.inserted], class: '#ce9178' },
  { tag: [t.number, t.bool, t.null, t.atom], class: '#b5cea8' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: '#6e7681' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: '#dcdcaa' },
  { tag: [t.typeName, t.className, t.namespace], class: '#4ec9b0' },
  { tag: [t.propertyName, t.attributeName], class: '#9cdcfe' },
  { tag: [t.tagName], class: '#569cd6' },
  { tag: [t.variableName, t.definition(t.variableName)], class: '#c9d1d9' },
  { tag: [t.heading], class: '#64a8ff' },
  { tag: [t.link, t.url], class: '#409cff' }
])

const CHAR_WIDTH_PX = 1.35
const GLYPH_HEIGHT_PX = 2
const MAX_LINE_SCAN_CHARS = 120
const MAX_SEARCH_MATCHES = 400
const DRAW_DEBOUNCE_MS = 90

interface ColorSpan {
  from: number
  to: number
  color: string
}

function collectTokenSpans(view: EditorView, from: number, to: number, dark: boolean): ColorSpan[] {
  const spans: ColorSpan[] = []
  const tree = syntaxTree(view.state)
  if (!tree.length) return spans
  const highlighter = dark ? darkMinimapHighlighter : lightMinimapHighlighter
  highlightTree(
    tree,
    highlighter,
    (spanFrom, spanTo, color) => {
      if (!color || spanTo <= from || spanFrom >= to) return
      spans.push({
        from: Math.max(from, spanFrom),
        to: Math.min(to, spanTo),
        color
      })
    },
    from,
    to
  )
  return spans
}

function collectSearchMatchLines(view: EditorView, startLine: number, endLine: number): number[] {
  const query = getSearchQuery(view.state)
  if (!query.valid || !query.search) return []
  const doc = view.state.doc
  const from = doc.line(startLine).from
  const to = doc.line(endLine).to
  const cursor = query.getCursor(doc, from, to)
  const lines = new Set<number>()
  let count = 0
  for (let next = cursor.next(); !next.done && count < MAX_SEARCH_MATCHES; next = cursor.next()) {
    const lineNum = doc.lineAt(next.value.from).number
    lines.add(lineNum)
    count++
  }
  return [...lines]
}

function createMinimapPlugin(dark: boolean, diffIndicatorSide: MinimapDiffIndicatorSide) {
  return ViewPlugin.fromClass(
    class MinimapPlugin {
      readonly root: HTMLDivElement
      readonly canvas: HTMLCanvasElement
      readonly slider: HTMLDivElement
      readonly ctx: CanvasRenderingContext2D | null
      readonly resizeObserver: ResizeObserver | null
      private visible = false
      private layout: MinimapLayout | null = null
      private lastDrawnSlice = ''
      private drawTimer: number | null = null
      private rafId = 0
      private dragging: { pointerId: number; startY: number; startScrollTop: number } | null = null

      constructor(readonly view: EditorView) {
        this.root = document.createElement('div')
        this.root.className = 'cm-minimap'
        this.root.setAttribute('aria-hidden', 'true')

        this.canvas = document.createElement('canvas')
        this.canvas.className = 'cm-minimap-canvas'
        this.ctx = this.canvas.getContext('2d')

        this.slider = document.createElement('div')
        this.slider.className = 'cm-minimap-slider'

        this.root.append(this.canvas, this.slider)
        this.view.dom.appendChild(this.root)

        this.view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
        this.root.addEventListener('pointerdown', this.onPointerDown)
        this.root.addEventListener('pointermove', this.onPointerMove)
        this.root.addEventListener('pointerup', this.onPointerUp)
        this.root.addEventListener('pointercancel', this.onPointerUp)
        this.root.addEventListener('lostpointercapture', this.onPointerUp)

        this.resizeObserver = typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => this.scheduleSync(true))
          : null
        this.resizeObserver?.observe(this.view.dom)
        this.resizeObserver?.observe(this.view.scrollDOM)

        this.scheduleSync(true)
      }

      update(update: ViewUpdate): void {
        const hunksChanged = update.transactions.some((tr) =>
          tr.effects.some((effect) => effect.is(setGitDiffHunksEffect))
        )
        if (update.docChanged) {
          this.scheduleDebouncedRedraw()
          return
        }
        if (update.selectionSet || update.geometryChanged || update.viewportChanged || hunksChanged) {
          this.scheduleSync(true)
        }
      }

      destroy(): void {
        if (this.drawTimer !== null) window.clearTimeout(this.drawTimer)
        if (this.rafId) cancelAnimationFrame(this.rafId)
        this.resizeObserver?.disconnect()
        this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
        this.root.removeEventListener('pointerdown', this.onPointerDown)
        this.root.removeEventListener('pointermove', this.onPointerMove)
        this.root.removeEventListener('pointerup', this.onPointerUp)
        this.root.removeEventListener('pointercancel', this.onPointerUp)
        this.root.removeEventListener('lostpointercapture', this.onPointerUp)
        this.view.dom.classList.remove('cm-has-minimap')
        this.root.remove()
      }

      private onScroll = (): void => {
        this.scheduleSync(false)
      }

      private scheduleDebouncedRedraw(): void {
        this.scheduleSync(false)
        if (this.drawTimer !== null) window.clearTimeout(this.drawTimer)
        this.drawTimer = window.setTimeout(() => {
          this.drawTimer = null
          this.scheduleSync(true)
        }, DRAW_DEBOUNCE_MS)
      }

      private scheduleSync(forceCanvasRedraw: boolean): void {
        if (forceCanvasRedraw) this.lastDrawnSlice = ''
        if (this.rafId) return
        this.rafId = requestAnimationFrame(() => {
          this.rafId = 0
          this.sync()
        })
      }

      private sync(): void {
        const editorWidth = this.view.dom.clientWidth
        const nextVisible = shouldShowMinimap(true, editorWidth)
        if (nextVisible !== this.visible) {
          this.visible = nextVisible
          this.view.dom.classList.toggle('cm-has-minimap', nextVisible)
          this.root.style.display = nextVisible ? 'block' : 'none'
          if (nextVisible) this.view.requestMeasure()
        }
        if (!nextVisible) return

        const scroller = this.view.scrollDOM
        const top = scroller.offsetTop
        const containerHeight = scroller.clientHeight
        if (containerHeight <= 0) return

        this.root.style.top = `${top}px`
        this.root.style.height = `${containerHeight}px`

        const layout = computeMinimapLayout({
          totalLines: this.view.state.doc.lines,
          containerHeight,
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          lineStep: MINIMAP_LINE_STEP_PX
        })
        this.layout = layout

        this.slider.style.height = `${Math.round(layout.sliderHeight)}px`
        this.slider.style.transform = `translate3d(0, ${Math.round(layout.sliderTop)}px, 0)`

        const sliceKey = `${layout.visibleStartLine}:${layout.visibleEndLine}:${Math.round(layout.canvasOffsetY)}:${containerHeight}`
        if (sliceKey !== this.lastDrawnSlice) {
          this.lastDrawnSlice = sliceKey
          this.renderCanvas(layout)
        }
      }

      private renderCanvas(layout: MinimapLayout): void {
        const ctx = this.ctx
        if (!ctx) return

        const dpr = Math.max(1, window.devicePixelRatio || 1)
        const cssWidth = MINIMAP_WIDTH_PX
        const cssHeight = Math.max(1, Math.floor(layout.containerHeight))
        const pixelWidth = Math.round(cssWidth * dpr)
        const pixelHeight = Math.round(cssHeight * dpr)

        if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
          this.canvas.width = pixelWidth
          this.canvas.height = pixelHeight
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, cssWidth, cssHeight)

        const doc = this.view.state.doc
        const startLine = layout.visibleStartLine
        const endLine = layout.visibleEndLine

        // 1. Current cursor line & selection background highlight
        const sel = this.view.state.selection.main
        const selStartLine = doc.lineAt(sel.from).number
        const selEndLine = doc.lineAt(sel.to).number
        const selBand = mapLineRangeToMinimapBand(selStartLine, selEndLine, layout)
        if (selBand) {
          ctx.fillStyle = sel.empty
            ? (dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.055)')
            : (dark ? 'rgba(10, 132, 255, 0.24)' : 'rgba(0, 122, 255, 0.16)')
          ctx.fillRect(0, Math.round(selBand.y), cssWidth, Math.round(selBand.height))
        }

        // 2. Search match line highlights
        const matchLines = collectSearchMatchLines(this.view, startLine, endLine)
        if (matchLines.length > 0) {
          ctx.fillStyle = dark ? 'rgba(255, 159, 10, 0.42)' : 'rgba(255, 159, 10, 0.36)'
          for (const ln of matchLines) {
            const band = mapLineRangeToMinimapBand(ln, ln, layout)
            if (band) {
              ctx.fillRect(0, Math.round(band.y), cssWidth, Math.max(2, Math.round(band.height)))
            }
          }
        }

        // 3. Syntax-highlighted miniature code bars
        const sliceFrom = doc.line(startLine).from
        const sliceTo = doc.line(endLine).to
        const spans = collectTokenSpans(this.view, sliceFrom, sliceTo, dark)
        const defaultCodeColor = dark ? '#9aa4b2' : '#57606a'
        const codeLeftPad = diffIndicatorSide === 'left' ? 8 : 6
        const codeRightPad = diffIndicatorSide === 'left' ? 5 : 8
        const maxCodeX = cssWidth - codeRightPad
        let spanIdx = 0

        ctx.globalAlpha = dark ? 0.68 : 0.62
        for (let ln = startLine; ln <= endLine; ln++) {
          const line = doc.line(ln)
          const text = line.text
          if (!text) continue
          const y = Math.round((ln - 1) * layout.lineStep - layout.canvasOffsetY)
          if (y + GLYPH_HEIGHT_PX < 0 || y > cssHeight) continue

          while (spanIdx < spans.length && spans[spanIdx].to <= line.from) spanIdx++

          let col = 0
          let runStartCol = -1
          let runColor = defaultCodeColor
          const limit = Math.min(text.length, MAX_LINE_SCAN_CHARS)

          const flushRun = (endCol: number) => {
            if (runStartCol < 0 || endCol <= runStartCol) return
            const x = codeLeftPad + runStartCol * CHAR_WIDTH_PX
            if (x >= maxCodeX) return
            const w = Math.min(maxCodeX - x, Math.max(1.5, (endCol - runStartCol) * CHAR_WIDTH_PX))
            ctx.fillStyle = runColor
            ctx.fillRect(x, y, w, GLYPH_HEIGHT_PX)
          }

          let localSpan = spanIdx
          for (let i = 0; i < limit; i++) {
            const ch = text.charCodeAt(i)
            if (ch === 32 || ch === 9) {
              flushRun(col)
              runStartCol = -1
              col += ch === 9 ? 2 : 1
              continue
            }
            const pos = line.from + i
            while (localSpan < spans.length && spans[localSpan].to <= pos) localSpan++
            const color =
              localSpan < spans.length && spans[localSpan].from <= pos && spans[localSpan].to > pos
                ? spans[localSpan].color
                : defaultCodeColor
            if (runStartCol < 0) {
              runStartCol = col
              runColor = color
            } else if (color !== runColor) {
              flushRun(col)
              runStartCol = col
              runColor = color
            }
            col += 1
          }
          flushRun(col)
        }
        ctx.globalAlpha = 1

        // 4. Git diff overview markers (aligned with Gutter Diff palette)
        const hunks = this.view.state.field(gitDiffHunksField, false) ?? []
        const markers = mapGitHunksToMinimapMarkers(hunks, layout)
        const markerX = diffIndicatorSide === 'left' ? 1 : cssWidth - 4
        for (const marker of markers) {
          ctx.fillStyle =
            marker.type === 'added'
              ? (dark ? 'rgba(63, 185, 80, 0.9)' : 'rgba(45, 164, 78, 0.88)')
              : marker.type === 'modified'
                ? (dark ? 'rgba(88, 166, 255, 0.92)' : 'rgba(9, 105, 218, 0.88)')
                : (dark ? 'rgba(248, 81, 73, 0.95)' : 'rgba(207, 34, 46, 0.92)')
          ctx.fillRect(markerX, Math.round(marker.y), 3, Math.max(2, Math.round(marker.height)))
        }
      }

      private onPointerDown = (event: PointerEvent): void => {
        if (event.button !== 0 || !this.layout) return
        event.preventDefault()
        event.stopPropagation()

        const rect = this.root.getBoundingClientRect()
        const localY = event.clientY - rect.top
        const scroller = this.view.scrollDOM

        const insideSlider =
          localY >= this.layout.sliderTop &&
          localY <= this.layout.sliderTop + this.layout.sliderHeight

        if (!insideSlider) {
          scroller.scrollTop = minimapYToScrollTop(
            localY,
            this.layout,
            scroller.scrollHeight,
            scroller.clientHeight
          )
        }

        this.dragging = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startScrollTop: scroller.scrollTop
        }
        this.root.classList.add('cm-minimap-dragging')
        this.root.setPointerCapture(event.pointerId)
      }

      private onPointerMove = (event: PointerEvent): void => {
        if (!this.dragging || event.pointerId !== this.dragging.pointerId || !this.layout) return
        event.preventDefault()
        const scroller = this.view.scrollDOM
        const deltaY = event.clientY - this.dragging.startY
        scroller.scrollTop = minimapDragDeltaToScrollTop(
          this.dragging.startScrollTop,
          deltaY,
          this.layout,
          scroller.scrollHeight,
          scroller.clientHeight
        )
      }

      private onPointerUp = (event: PointerEvent): void => {
        if (!this.dragging || event.pointerId !== this.dragging.pointerId) return
        this.dragging = null
        this.root.classList.remove('cm-minimap-dragging')
        if (this.root.hasPointerCapture(event.pointerId)) {
          this.root.releasePointerCapture(event.pointerId)
        }
      }
    }
  )
}

/** Builds the CodeMirror 6 minimap extension (returns empty extension when disabled). */
export function buildMinimapExtension({ dark, enabled, diffIndicatorSide = 'left' }: MinimapExtensionOptions): Extension {
  if (!enabled) return []
  return createMinimapPlugin(dark, diffIndicatorSide)
}

/** Reconfigures a minimap Compartment in place without rebuilding the EditorView. */
export function reconfigureMinimap(
  compartment: Compartment,
  options: MinimapExtensionOptions
): StateEffect<unknown> {
  return compartment.reconfigure(buildMinimapExtension(options))
}
