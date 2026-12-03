import { usePopoverLayer } from './common'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitGraphCommit, GitResetMode } from '@shared/types'
import { useLayer } from '../lib/escStack'
import { clampMenuPosition } from '../lib/floatingPosition'
import { btnPrimary, btnSecondary, menuItemCls, menuSepCls, menuSurface } from '../lib/ui'
import { useAppActions } from '../state/AppContext'
import { t } from '../state/i18n'
import type { ProjectGitTools, RunGit } from '../state/useProjectGit'
import { Modal, ModalBody, ModalFooter } from './common'
import { gitInput } from './GitBranchMenu'

export type GitMenuSelection = { commit: GitGraphCommit; x: number; y: number; trigger: HTMLElement }
const resetModes: GitResetMode[] = ['soft', 'mixed', 'hard']
const resetLabels = { soft: 'git.resetSoft', mixed: 'git.resetMixed', hard: 'git.resetHard' } as const

export function GitCommitMenu({ dir, tools, selection, onClose, onBranchForm, onTagForm, onCopyHash }: {
  dir: string
  tools: ProjectGitTools | null
  selection: GitMenuSelection
  onClose: () => void
  onBranchForm: () => void
  onTagForm: () => void
  onCopyHash: (hash: string) => void
}) {
  const menuLayer = usePopoverLayer('contextMenu')
  const { confirm, toast } = useAppActions()
  const menu = useRef<HTMLDivElement>(null)
  const { commit, x, y, trigger } = selection
  const close = () => { onClose(); trigger.focus({ preventScroll: true }) }
  useLayer({ onEsc: close, onClose: close })

  useLayoutEffect(() => {
    const el = menu.current
    if (!el) return
    const fit = () => {
      const pos = clampMenuPosition({
        anchorX: x,
        anchorY: y,
        menuWidth: el.offsetWidth,
        menuHeight: el.offsetHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 8
      })
      el.style.left = `${pos.left}px`
      el.style.top = `${pos.top}px`
    }
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !el.contains(event.target)) onClose()
    }
    fit()
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('resize', fit)
    }
  }, [x, y, onClose])

  const copyMessage = async () => {
    try {
      const result = await window.agentswitch.git.commitDetail(dir, commit.hash, true)
      if (!result.ok) throw new Error(result.error)
      await window.agentswitch.sys.copy(result.commit.message)
      toast({ kind: 'success', title: t('common.copied') })
    } catch (error) {
      toast({ kind: 'error', title: t('git.copyMessageFailed'), desc: String(error) })
    }
  }
  const reset = async (mode: GitResetMode) => {
    if (!tools) return
    if (mode === 'hard') {
      const title = t(resetLabels.hard)
      if (!(await confirm({ title, confirmLabel: title, destructive: true,
        message: t('git.resetHardConfirm', { hash: commit.shortHash })
      }))) return
    }
    await tools.run({ kind: 'reset', mode, hash: commit.hash })
  }
  const item = (label: string, action: () => void, disabled = false, destructive = false) => (
    <button role="menuitem" type="button" key={label} tabIndex={-1} disabled={disabled} title={label} onClick={() => { close(); action() }}
      className={menuItemCls(destructive)}>
      <span className="min-w-0 flex-1 truncate whitespace-nowrap">{label}</span>
    </button>
  )
  return createPortal(
    <div role="menu" aria-label={t('git.commitActions', { hash: commit.shortHash })} ref={menu}
      className={`${menuSurface} ${menuLayer}`}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          event.preventDefault()
          close()
          return
        }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)'))
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
        items[next]?.focus()
      }}>
      {tools && <>
        {item(t('git.checkoutCommit'), () => void tools.run({ kind: 'checkoutCommit', hash: commit.hash }), tools.disabled)}
        {item(t('git.createBranch'), onBranchForm, tools.disabled)}
        {item(t('git.createTag'), onTagForm, tools.disabled)}
      </>}
      {item(t('git.copyFullHash'), () => onCopyHash(commit.hash))}
      {item(t('git.copyCommitMessage'), () => void copyMessage())}
      {tools && <>
        <div role="separator" className={menuSepCls} />
        {item(t('git.cherryPick'), () => void tools.run({ kind: 'cherryPick', hash: commit.hash }), tools.disabled)}
        {item(t('git.revertCommit'), () => void tools.run({ kind: 'revert', hash: commit.hash, mainline: commit.parents.length > 1 ? 1 : undefined }), tools.disabled)}
        {resetModes.filter((mode) => mode !== 'hard').map((mode) => item(t(resetLabels[mode]), () => void reset(mode), tools.disabled))}
        <div role="separator" className={menuSepCls} />
        {item(t(resetLabels.hard), () => void reset('hard'), tools.disabled, true)}
      </>}
    </div>,
    document.body
  )
}

export function GitBranchFromCommitForm({ commit, disabled, run, onClose }: {
  commit: GitGraphCommit; disabled: boolean; run: RunGit; onClose: () => void
}) {
  const [name, setName] = useState('')
  return (
    <Modal size="sm" label={t('git.branchBase', { name: commit.shortHash })} onClose={onClose}>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={async (event) => {
        event.preventDefault()
        if (disabled || !name.trim()) return
        if ((await run({ kind: 'createBranch', name: name.trim(), startPoint: commit.hash })).ok) onClose()
      }}>
        <ModalBody className="space-y-3">
          <label className="block space-y-1 text-[12px] text-ink-2">{t('git.branchName')}
            <input className={gitInput} value={name} onChange={(event) => setName(event.target.value)} autoFocus required />
          </label>
        </ModalBody>
        <ModalFooter>
          <button className={btnSecondary} type="button" onClick={onClose}>{t('common.cancel')}</button>
          <button className={btnPrimary} type="submit" disabled={disabled || !name.trim()}>{t('git.createBranch')}</button>
        </ModalFooter>
      </form>
    </Modal>
  )
}
