import { useRef, useState } from 'react'
import type { EditorDockPosition, EditorFileTreePosition } from '../lib/editorLayout'
import { menuItemCls, menuSepCls } from '../lib/ui'
import { AnchoredPopover } from './AnchoredPopover'
import type { MsgKey } from '@shared/i18n'
import { t } from '../state/i18n'
import { IconCheck, IconDockBottom, IconDockLeft, IconDockRight, IconFolderTree, IconLayout, IconMaximize, IconX } from './icons'

const docks = [
  { value: 'left', label: 'editor.dockLeft', Icon: IconDockLeft },
  { value: 'right', label: 'editor.dockRight', Icon: IconDockRight },
  { value: 'bottom', label: 'editor.dockBottom', Icon: IconDockBottom },
  { value: 'maximized', label: 'editor.dockMaximized', Icon: IconMaximize }
] as const

const trees = [
  { value: 'left', label: 'editor.treeLeft', Icon: IconDockLeft },
  { value: 'right', label: 'editor.treeRight', Icon: IconDockRight },
  { value: 'hidden', label: 'editor.treeHide', Icon: IconX }
] as const

type TreePlacement = EditorFileTreePosition | 'hidden'

export function EditorLayoutMenu({ dockPosition, treePosition, onDock, onTree }: {
  dockPosition: EditorDockPosition
  treePosition: TreePlacement
  onDock: (value: EditorDockPosition) => void
  onTree: (value: TreePlacement) => void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  const option = (label: MsgKey, Icon: typeof IconLayout, selected: boolean, choose: () => void) => (
    <button key={label} type="button" aria-pressed={selected}
      className={menuItemCls()}
      onClick={() => { choose(); close() }}>
      <Icon size={14} className="shrink-0 text-ink-3" />
      <span className="min-w-0 flex-1 truncate whitespace-nowrap">{t(label)}</span>
      {selected && <IconCheck size={13} className="shrink-0 text-accent" />}
    </button>
  )

  return (
    <div className="no-drag">
      <button ref={trigger} type="button" aria-expanded={open}
        aria-label={t('editor.layoutMenu')} title={t('editor.layoutMenu')}
        onClick={() => setOpen((value) => !value)}
        className={`no-drag grid size-[22px] shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill hover:text-ink ${open ? 'bg-fill' : ''}`}>
        <IconLayout size={15} />
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} onClose={() => setOpen(false)}
          placement={dockPosition === 'bottom' ? 'top-end' : 'bottom-end'}
          className="min-w-[min(200px,calc(100vw-24px))] max-w-[min(320px,calc(100vw-24px))]">
          <div role="group" aria-label={t('editor.layoutPanelGroup')}>
            <div className="px-2 py-1 text-[11px] text-ink-3">{t('editor.layoutPanelGroup')}</div>
            {docks.map(({ value, label, Icon }) => option(label, Icon, value === dockPosition, () => onDock(value)))}
          </div>
          <div role="separator" className={menuSepCls} />
          <div role="group" aria-label={t('editor.layoutTreeGroup')} className="pt-1">
            <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-ink-3">
              <IconFolderTree size={12} />{t('editor.layoutTreeGroup')}
            </div>
            {trees.map(({ value, label, Icon }) => option(label, Icon, value === treePosition, () => onTree(value)))}
          </div>
        </AnchoredPopover>
      )}
    </div>
  )
}
