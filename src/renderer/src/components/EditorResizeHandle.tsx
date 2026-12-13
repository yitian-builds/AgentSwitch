import { useLayoutEffect, useRef } from 'react'
import { t } from '../state/i18n'

export function EditorResizeHandle({
  edge, inside = false, size, min, max, controls, label = t('chg.resize'), title = label, onResize, onReset
}: {
  edge: 'left' | 'right' | 'top'
  inside?: boolean
  size?: number
  min?: number
  max?: number
  controls?: string
  label?: string
  title?: string
  onResize: (size: number) => void
  onReset: () => void
}) {
  const finishDrag = useRef<(() => void) | null>(null)
  const resize = useRef(onResize)
  resize.current = onResize
  const vertical = edge === 'top'
  const cursor = vertical ? 'row-resize' : 'col-resize'
  const edgeClass = {
    left: 'inset-y-0 -left-1 w-2 cursor-col-resize items-stretch justify-center',
    right: inside
      ? 'inset-y-0 right-0 w-2 cursor-col-resize items-stretch justify-end'
      : 'inset-y-0 -right-1 w-2 cursor-col-resize items-stretch justify-center',
    top: 'inset-x-0 -top-1 h-2 cursor-row-resize items-center justify-stretch'
  }[edge]
  const lineClass = vertical ? 'h-[2px] w-full' : 'h-full w-[2px]'

  useLayoutEffect(() => () => finishDrag.current?.(), [edge])

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size !== undefined ? Math.round(size) : undefined}
      title={title || undefined}
      tabIndex={0}
      className={`group/splitter no-drag absolute z-20 flex touch-none select-none focus:outline-none ${edgeClass}`}
      onKeyDown={(event) => {
        if (event.key === 'Home') {
          event.preventDefault()
          onReset()
          return
        }
        const step = event.shiftKey ? 48 : 16
        const currentSize = size ?? (vertical ? event.currentTarget.parentElement?.offsetHeight : event.currentTarget.parentElement?.offsetWidth) ?? 0
        if (vertical && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault()
          onResize(currentSize + (event.key === 'ArrowUp' ? step : -step))
        } else if (!vertical && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault()
          const sign = edge === 'right' ? 1 : -1
          onResize(currentSize + (event.key === 'ArrowRight' ? step * sign : -step * sign))
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || finishDrag.current) return
        event.preventDefault()
        const { currentTarget: handle, pointerId } = event
        const start = vertical ? event.clientY : event.clientX
        const pane = handle.parentElement
        const startSize = size ?? (vertical ? pane?.offsetHeight : pane?.offsetWidth) ?? 0
        const body = document.body.style
        const previousCursor = body.cursor
        const previousUserSelect = body.userSelect
        body.cursor = cursor
        body.userSelect = 'none'
        handle.dataset.dragging = 'true'

        let rafId = 0
        let pendingSize = startSize
        const move = (pointer: PointerEvent) => {
          if (pointer.pointerId !== pointerId || !(pointer.buttons & 1)) return
          const delta = (vertical ? pointer.clientY : pointer.clientX) - start
          pendingSize = startSize + (edge === 'right' ? delta : -delta)
          if (!rafId) {
            rafId = requestAnimationFrame(() => {
              rafId = 0
              resize.current(pendingSize)
            })
          }
        }
        const finish = () => {
          finishDrag.current = null
          if (rafId) {
            cancelAnimationFrame(rafId)
            rafId = 0
            resize.current(pendingSize)
          }
          delete handle.dataset.dragging
          window.removeEventListener('pointermove', move, true)
          window.removeEventListener('pointerup', stop, true)
          window.removeEventListener('pointercancel', stop, true)
          window.removeEventListener('blur', finish)
          handle.removeEventListener('lostpointercapture', stop)
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
          body.cursor = previousCursor
          body.userSelect = previousUserSelect
        }
        const stop = (pointer: PointerEvent) => {
          if (pointer.pointerId === pointerId) finish()
        }

        finishDrag.current = finish
        handle.setPointerCapture(pointerId)
        window.addEventListener('pointermove', move, true)
        window.addEventListener('pointerup', stop, true)
        window.addEventListener('pointercancel', stop, true)
        window.addEventListener('blur', finish)
        handle.addEventListener('lostpointercapture', stop)
      }}
      onDoubleClick={onReset}
    >
      <span
        aria-hidden="true"
        className={`${lineClass} pointer-events-none bg-transparent transition-colors duration-150 delay-100 group-hover/splitter:bg-ink-3/45 group-focus-visible/splitter:delay-0 group-focus-visible/splitter:bg-accent group-data-[dragging]/splitter:delay-0 group-data-[dragging]/splitter:bg-accent/75 dark:group-hover/splitter:bg-ink-3/55`}
      />
    </div>
  )
}
