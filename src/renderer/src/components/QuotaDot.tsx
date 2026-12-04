import { escLayers } from '../lib/escStack'
import { POPOVER_WIDTH_CLASSES, btnRowPrimary } from '../lib/ui'
import { AnchoredPopover } from './AnchoredPopover'
import { useEffect, useRef, useState } from 'react'
import type { ProfileId, ProfileState } from '@shared/types'
import {
  QUOTA_DOT_TONE,
  resolveAccountUsageIndicator,
  resolveQuotaDotTone,
  type QuotaDotHealth,
  type QuotaDotTone
} from '../lib/accountUsageIndicator'
import { useAppData } from '../state/AppContext'
import { t } from '../state/i18n'
import { useSettings } from '../state/settings'
import { recommendSwitch, useUsage } from '../state/usage'
import { ProfileAvatar } from './common'

export { QUOTA_DOT_TONE, resolveQuotaDotTone, type QuotaDotHealth, type QuotaDotTone }

/** Level each account's usage popover was last auto-opened at (so closing it sticks). */
const autoShown = new Map<ProfileId, 'warn' | 'danger'>()

/** Usage health dot beside the driver picker (green / amber / red / neutral); click for details or switch. */
export function QuotaDot({ driver, model, onSwitch }: { driver: ProfileState | null; model?: string | null; onSwitch: (id: ProfileId) => void }) {
  const { profiles } = useAppData()
  const snap = useUsage()
  const { uiMode, quotaWarn } = useSettings()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const driverId = driver?.id ?? null
  const locale = typeof document !== 'undefined' && document.documentElement?.lang ? document.documentElement.lang : undefined
  const indicator = driver
    ? resolveAccountUsageIndicator({
        account: driver,
        usage: snap?.accounts[driver.id],
        model,
        uiMode,
        quotaWarn,
        locale,
        t
      })
    : null
  const autoLevel = indicator?.alertLevel ?? 'ok'

  // Reaching warning/danger opens the popover once per account & level.
  useEffect(() => {
    if (!driverId) return
    if (autoLevel === 'ok') return void autoShown.delete(driverId)
    if (autoShown.get(driverId) === autoLevel || escLayers() > 0) return
    autoShown.set(driverId, autoLevel)
    setOpen(true)
  }, [driverId, autoLevel])

  if (!driver || !indicator) return null

  const alt = indicator.suggestSwitch ? recommendSwitch(driver, profiles, snap, model) : null
  const tooltip = [
    `${driver.name}: ${indicator.status}`,
    ...indicator.details,
    ...indicator.extraTooltipLines,
    alt ? t('usage.canSwitch', { name: alt.name }) : ''
  ]
    .filter(Boolean)
    .join('\n')

  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="flex h-7 w-6 shrink-0 items-center justify-center rounded-md whitespace-nowrap transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
        title={tooltip}
        aria-label={`${driver.name}: ${indicator.status}`}
      >
        <span data-quota-health={indicator.health} className={`h-1.5 w-1.5 rounded-full ${indicator.tone.dotClass}`} />
      </button>
      {open && (
        <AnchoredPopover
          anchor={trigger}
          onClose={() => setOpen(false)}
          keepFocus
          className={POPOVER_WIDTH_CLASSES.detail + ' wrap-anywhere px-3 py-2.5 text-[12.5px]'}
        >
          <div className={`min-w-0 font-medium break-words [overflow-wrap:anywhere] ${indicator.tone.titleClass}`}>
            {driver.name} · {indicator.status}
          </div>
          {indicator.subtitle && (
            <div className="mt-0.5 min-w-0 break-words [overflow-wrap:anywhere] text-ink-3">{indicator.subtitle}</div>
          )}
          {indicator.details.map((d) => (
            <div key={d} className="mt-0.5 min-w-0 break-words [overflow-wrap:anywhere] text-ink-3 tabular-nums">
              {d}
            </div>
          ))}
          {!indicator.suggestSwitch ? null : alt ? (
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onSwitch(alt.id)
                setOpen(false)
              }}
              className={btnRowPrimary + ' mt-2.5 w-full'}
            >
              {t('usage.switchTo')} <ProfileAvatar profile={alt} size={14} /> {alt.name}
            </button>
          ) : (
            <div className="mt-2 text-ink-3">{t('usage.noAlt')}</div>
          )}
        </AnchoredPopover>
      )}
    </div>
  )
}
