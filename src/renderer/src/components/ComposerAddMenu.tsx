import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { MsgKey } from '@shared/i18n'
import type { UiMode } from '../lib/uiMode'
import { menuSepCls } from '../lib/ui'
import { t } from '../state/i18n'
import { AnchoredPopover } from './AnchoredPopover'
import { IconAt, IconClipboard, IconFile, IconFolder, IconPaperclip, IconPlug, IconPlus, IconSlash } from './icons'

export type ComposerAddMenuItemId = 'files' | 'folders' | 'clipboardImage' | 'refFile' | 'mention' | 'skills' | 'mcp'
export type ComposerAddMenuGroupId = 'media' | 'context' | 'capabilities'

export interface ComposerAddMenuItem {
  id: ComposerAddMenuItemId
  labelKey: MsgKey
  shortcut?: '#' | '@' | '/'
  disabled?: boolean
  disabledTitleKey?: MsgKey
}

export interface ComposerAddMenuGroup {
  id: ComposerAddMenuGroupId
  items: ComposerAddMenuItem[]
}

export interface ComposerAddMenuOptions {
  uiMode: UiMode
  hasProject: boolean
  canReadClipboardImage: boolean
  showSkills: boolean
  showMcp: boolean
}

export function buildComposerAddMenuGroups({
  uiMode,
  hasProject,
  canReadClipboardImage,
  showSkills,
  showMcp
}: ComposerAddMenuOptions): ComposerAddMenuGroup[] {
  const simple = uiMode === 'simple'
  const mediaItems: ComposerAddMenuItem[] = [
    { id: 'files', labelKey: 'wb.addMenu.files' }
  ]
  // + 菜单不区分简介模型，所以始终加入 folders
  mediaItems.push({ id: 'folders', labelKey: 'wb.addMenu.folders' })
  if (canReadClipboardImage) {
    mediaItems.push({ id: 'clipboardImage', labelKey: 'wb.addMenu.clipboardImage' })
  }

  const contextItems: ComposerAddMenuItem[] = [
    {
      id: 'refFile',
      labelKey: simple ? 'wb.addMenu.refFileSimple' : 'wb.addMenu.refFile',
      shortcut: simple ? undefined : '#',
      disabled: !hasProject,
      disabledTitleKey: !hasProject ? 'wb.addMenu.noProject' : undefined
    },
    {
      id: 'mention',
      labelKey: simple ? 'wb.addMenu.mentionSimple' : 'wb.addMenu.mention',
      shortcut: simple ? undefined : '@'
    }
  ]

  const capabilityItems: ComposerAddMenuItem[] = []
  if (showSkills) {
    capabilityItems.push({
      id: 'skills',
      labelKey: simple ? 'wb.addMenu.skillsSimple' : 'wb.addMenu.skills',
      shortcut: simple ? undefined : '/'
    })
  }
  if (!simple && showMcp) {
    capabilityItems.push({
      id: 'mcp',
      labelKey: 'wb.addMenu.mcp'
    })
  }

  const groups: ComposerAddMenuGroup[] = [
    { id: 'media', items: mediaItems },
    { id: 'context', items: contextItems }
  ]
  if (capabilityItems.length) {
    groups.push({ id: 'capabilities', items: capabilityItems })
  }
  return groups
}

/**
 * Inserts `#` or `@` at the caret with clean boundaries so the corresponding
 * inline completion menu (`matchFileTrigger` / `@` mention regex) opens immediately.
 */
export function insertComposerTrigger(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  trigger: '#' | '@'
): { value: string; caret: number } {
  const start = Math.max(0, Math.min(selectionStart, value.length))
  const end = Math.max(start, Math.min(selectionEnd, value.length))
  const before = value.slice(0, start)
  const after = value.slice(end)

  if (trigger === '#') {
    // matchFileTrigger requires next char to be EOF or newline when query is empty.
    if (after && !/^[ \t]*(\r?\n|$)/.test(after)) {
      const lead = value && !/\s$/u.test(value) ? ' ' : ''
      const nextValue = value + lead + '#'
      return { value: nextValue, caret: nextValue.length }
    }
    const cleanAfter = after.replace(/^[ \t]+/, '')
    const lead = before && !/\s$/u.test(before) ? ' ' : ''
    const nextValue = before + lead + '#' + cleanAfter
    return { value: nextValue, caret: before.length + lead.length + 1 }
  }

  const lead = before && /[A-Za-z0-9_.+\-]$/.test(before) ? ' ' : ''
  const nextValue = before + lead + '@' + after
  return { value: nextValue, caret: before.length + lead.length + 1 }
}

function MenuItemIcon({ id }: { id: ComposerAddMenuItemId }) {
  const cls = 'shrink-0 text-ink-2'
  switch (id) {
    case 'folders':
      return <IconFolder size={15} className={cls} aria-hidden="true" />
    case 'files':
      return <IconPaperclip size={15} className={cls} aria-hidden="true" />
    case 'clipboardImage':
      return <IconClipboard size={15} className={cls} aria-hidden="true" />
    case 'refFile':
      return <IconFile size={15} className={cls} aria-hidden="true" />
    case 'mention':
      return <IconAt size={15} className={cls} aria-hidden="true" />
    case 'skills':
      return <IconSlash size={15} className={cls} aria-hidden="true" />
    case 'mcp':
      return <IconPlug size={15} className={cls} aria-hidden="true" />
  }
}

export interface ComposerAddMenuProps {
  uiMode: UiMode
  hasProject: boolean
  canReadClipboardImage?: boolean
  showSkills?: boolean
  showMcp?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onPickFiles: () => void
  onPickFolders: () => void
  onPasteClipboardImage: () => void
  onReferenceFile: () => void
  onMentionModel: () => void
  onOpenSkills: () => void
  onOpenMcp: () => void
  onRestoreFocus: () => void
}

export function ComposerAddMenu({
  uiMode,
  hasProject,
  canReadClipboardImage = typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function',
  showSkills = true,
  showMcp = false,
  open,
  onOpenChange,
  onPickFiles,
  onPickFolders,
  onPasteClipboardImage,
  onReferenceFile,
  onMentionModel,
  onOpenSkills,
  onOpenMcp,
  onRestoreFocus
}: ComposerAddMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const groups = useMemo(
    () => buildComposerAddMenuGroups({ uiMode, hasProject, canReadClipboardImage, showSkills, showMcp }),
    [uiMode, hasProject, canReadClipboardImage, showSkills, showMcp]
  )
  const enabledItems = useMemo(
    () => groups.flatMap((group) => group.items).filter((item) => !item.disabled),
    [groups]
  )
  const [activeId, setActiveId] = useState<ComposerAddMenuItemId | null>(null)

  useEffect(() => {
    if (!open) {
      setActiveId(null)
      return
    }
    setActiveId((current) =>
      current && enabledItems.some((item) => item.id === current) ? current : (enabledItems[0]?.id ?? null)
    )
  }, [open, enabledItems])

  const effectiveActiveId =
    activeId && enabledItems.some((item) => item.id === activeId) ? activeId : (enabledItems[0]?.id ?? null)

  const runItem = (item: ComposerAddMenuItem) => {
    if (item.disabled) return
    onOpenChange(false)
    switch (item.id) {
      case 'files':
        onPickFiles()
        break
      case 'folders':
        onPickFolders()
        break
      case 'clipboardImage':
        onPasteClipboardImage()
        break
      case 'refFile':
        onReferenceFile()
        break
      case 'mention':
        onMentionModel()
        break
      case 'skills':
        onOpenSkills()
        break
      case 'mcp':
        onOpenMcp()
        break
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onOpenChange(false)
      onRestoreFocus()
      return
    }
    if (!enabledItems.length) return
    const currentIndex = Math.max(0, enabledItems.findIndex((item) => item.id === effectiveActiveId))
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = enabledItems[(currentIndex + delta + enabledItems.length) % enabledItems.length]
      setActiveId(next.id)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setActiveId(enabledItems[0].id)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setActiveId(enabledItems[enabledItems.length - 1].id)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const current = enabledItems[currentIndex]
      if (current) runItem(current)
    }
  }

  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        data-composer-add-toggle
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('wb.addMenu.trigger')}
        title={t('wb.addMenu.trigger')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onOpenChange(!open)}
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md whitespace-nowrap transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] ${
          open ? 'bg-black/[0.05] text-ink dark:bg-white/[0.07]' : 'text-ink-2'
        }`}
      >
        <IconPlus size={16} />
      </button>
      {open && (
        <AnchoredPopover
          anchor={trigger}
          onClose={() => onOpenChange(false)}
          placement="top-start"
          gap={8}
          className="as-composer-add-menu"
          label={t('wb.addMenu.trigger')}
        >
          <div
            role="menu"
            data-composer-add-menu
            data-popover-autofocus
            tabIndex={-1}
            onKeyDown={handleKeyDown}
            className="outline-none"
          >
            {groups.map((group, groupIndex) => (
              <Fragment key={group.id}>
                {groupIndex > 0 && <div role="separator" className={menuSepCls} />}
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = !item.disabled && item.id === effectiveActiveId
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        data-add-menu-item={item.id}
                        data-active={isActive ? 'true' : 'false'}
                        disabled={item.disabled}
                        title={item.disabledTitleKey ? t(item.disabledTitleKey) : undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => {
                          if (!item.disabled && activeId !== item.id) setActiveId(item.id)
                        }}
                        onClick={() => runItem(item)}
                        className={`flex h-[32px] w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-[13px] whitespace-nowrap transition-colors duration-[var(--motion-fast)] ease-[var(--ease-desktop)] disabled:cursor-not-allowed disabled:opacity-40 ${
                          isActive ? 'bg-(--as-active-bg) text-ink' : 'text-ink'
                        }`}
                      >
                        <MenuItemIcon id={item.id} />
                        <span className="min-w-0 flex-1 truncate">{t(item.labelKey)}</span>
                        {item.shortcut && (
                          <span data-add-menu-shortcut className="shrink-0 pl-2 font-mono text-[11px] text-ink-3">
                            {item.shortcut}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </Fragment>
            ))}
          </div>
        </AnchoredPopover>
      )}
    </div>
  )
}
