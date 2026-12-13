import type { CapabilityCatalog } from '@shared/capabilities'
import type { ReactNode } from 'react'
import { t } from '../state/i18n'
import { SolidPortalTooltip } from './CapabilityAuthDrawer'
import { IconStore } from './icons'

/** Count enabled capabilities that currently require or have expired authorization. */
export function countEnabledNeedsAuth(catalog: CapabilityCatalog | null): number {
  if (!catalog) return 0
  return catalog.items.reduce(
    (count, item) =>
      count +
      Number(
        item.enabled &&
          (Boolean(item.auth?.needsAttention) ||
            item.auth?.credentialStatus === 'missing' ||
            item.auth?.credentialStatus === 'expired')
      ),
    0
  )
}

export function CapabilityStoreButton({
  pendingAuthCount = 0,
  onOpen
}: {
  pendingAuthCount?: number
  onOpen: () => void
}) {
  const label = t('cap.title')
  const hasPendingAuth = pendingAuthCount > 0
  const pendingCopy = hasPendingAuth ? t('cap.composer.storePendingAuth', { n: pendingAuthCount }) : null

  return (
    <SolidPortalTooltip
      side="top"
      openOnClick={false}
      trigger={
        <button
          type="button"
          data-capability-store-btn
          aria-label={pendingCopy ? `${label} · ${pendingCopy}` : label}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onOpen}
          className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-[12.5px] font-medium whitespace-nowrap text-ink-2 transition-colors hover:bg-black/[0.05] hover:text-ink dark:hover:bg-white/[0.07] @min-[560px]/chat-pane:px-2"
        >
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <IconStore size={14} className="shrink-0" />
            {hasPendingAuth && (
              <span
                data-pending-auth-dot
                aria-hidden="true"
                className="pointer-events-none absolute -top-0.5 -right-0.5 size-[5px] rounded-full bg-warn"
              />
            )}
          </span>
          <span className="hidden @min-[560px]/chat-pane:inline">{label}</span>
        </button>
      }
      content={
        <div className="space-y-1">
          <div className="font-medium text-ink">{label}</div>
          <div className="text-ink-2">{t('cap.composer.storeTooltip')}</div>
          {pendingCopy && (
            <div className="flex items-center gap-1.5 pt-0.5 text-[11px] font-medium text-warn tabular-nums">
              <span aria-hidden="true" className="size-[5px] shrink-0 rounded-full bg-warn" />
              <span>{pendingCopy}</span>
            </div>
          )}
        </div>
      }
    />
  )
}

export function ComposerToolbar({ driverPicker, quotaDot, modelCapsule, quickSkills, capabilityStore, addMenu, children }: {
  driverPicker: ReactNode
  quotaDot: ReactNode
  modelCapsule: ReactNode
  quickSkills: ReactNode
  capabilityStore?: ReactNode
  addMenu: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-0.5 px-2.5 whitespace-nowrap pt-1 pb-3 @min-[560px]/chat-pane:gap-1 @min-[560px]/chat-pane:px-3">
      {driverPicker}
      {quotaDot}
      {modelCapsule}
      {quickSkills}
      {capabilityStore}
      {addMenu}
      {children}
    </div>
  )
}
