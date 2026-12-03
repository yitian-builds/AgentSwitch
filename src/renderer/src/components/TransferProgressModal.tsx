import { btnRow, btnRowPrimary, MODAL_SIZE_CLASSES, modalSurface, overlayLayer } from '../lib/ui'
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { TransferProgressEvent } from '@shared/transfer'
import { useLayer } from '../lib/escStack'
import { t } from '../state/i18n'
import { ModalBody, ModalFooter, ModalHeader } from './common'
import { IconFolder } from './icons'

export function TransferProgressModal({ progress, onClose }: { progress: TransferProgressEvent; onClose: () => void }) {
  const { phase, type, current, total, percent, result, error } = progress
  const success = phase === 'success'
  const failed = phase === 'error'
  const running = !success && !failed
  const determinate = success || phase === 'processing' || phase === 'importing'
  const isExport = type === 'export'
  const exported = result && 'path' in result ? result : null
  const imported = result && 'filePath' in result ? result : null
  const dialog = useRef<HTMLDialogElement>(null)
  const doneButton = useRef<HTMLButtonElement>(null)
  useLayer({ onEsc: running ? null : onClose, onClose: running ? null : onClose })

  useEffect(() => {
    const node = dialog.current
    if (!node) return
    node.showModal()
    return () => node.close()
  }, [])

  useEffect(() => {
    if (!running) doneButton.current?.focus()
  }, [running])

  const title = failed ? t(isExport ? 'xfer.exportFailed' : 'xfer.importFailed')
    : exported ? t('xfer.exportDone', { n: exported.exportedCount })
    : imported ? t('xfer.importDone', { added: imported.addedCount ?? 0, replaced: imported.replacedCount ?? 0 })
    : t(isExport ? 'xfer.exportRunning' : 'xfer.importRunning')
  const stage = phase !== 'success' && phase !== 'error' ? t(`xfer.${phase}`) : undefined

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="transfer-progress-title"
      aria-describedby={failed ? 'transfer-error' : undefined}
      onCancel={(event) => {
        event.preventDefault()
        if (!running) onClose()
      }}
      onClick={(event) => {
        if (!running && event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect()
          if (event.clientX < rect.left || event.clientX > rect.right ||
              event.clientY < rect.top || event.clientY > rect.bottom) onClose()
        }
      }}
      className={`no-drag sheet-in fixed inset-0 ${overlayLayer.priority} m-auto flex flex-col overflow-hidden not-open:hidden ${MODAL_SIZE_CLASSES.sm} p-0 text-ink backdrop:bg-(--scrim-soft) ${modalSurface}`}
    >
      <ModalHeader title={title} id="transfer-progress-title" onClose={running ? undefined : onClose} />
      <ModalBody className="space-y-4">
        {!failed && (
          <>
            {stage && <div role="status" className="text-[13px] text-ink-2">{stage}</div>}
            <div
              role="progressbar"
              aria-label={stage ?? title}
              aria-valuenow={determinate ? percent : undefined}
              className="h-2 overflow-hidden rounded-full bg-fill"
            >
              <div
                className={determinate ? 'h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none' : 'xfer-indeterminate h-full w-1/3 rounded-full bg-accent'}
                style={determinate ? { width: `${percent}%` } : undefined}
              />
            </div>
          </>
        )}
        {running && (
          <>
            {total > 0 && <p className="text-[13px] tabular-nums text-ink-2">{t('xfer.progressCount', { current, total, percent })}</p>}
            <p className="text-[12px] text-ink-3">{t('xfer.keepOpen')}</p>
          </>
        )}
        {exported && exported.manifest.attachments.skippedCount > 0 && (
          <p className="text-[13px] text-ink-2">{t('xfer.exportSkipped', { n: exported.manifest.attachments.skippedCount })}</p>
        )}
        {imported && <p className="text-[13px] text-ink-2">{t('xfer.importSkipped', { n: imported.skippedCount ?? 0 })}</p>}
        {failed && <p id="transfer-error" role="alert" className="min-w-0 text-[13px] break-words [overflow-wrap:anywhere] text-ink-2 select-text">{error}</p>}
      </ModalBody>
      {!running && (
        <ModalFooter>
            {exported && (
              <button type="button" onClick={() => void window.agentswitch.sys.showInFolder(exported.path).catch(console.error)} className={btnRow}>
                <IconFolder size={14} /> {t('common.showInFinder')}
              </button>
            )}
            <button ref={doneButton} type="button" onClick={onClose} className={btnRowPrimary}>
              {success ? t('xfer.done') : t('common.close')}
            </button>
        </ModalFooter>
      )}
    </dialog>,
    document.body
  )
}
